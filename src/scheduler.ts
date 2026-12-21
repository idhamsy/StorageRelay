/**
 * The 5-minute cron tick (spec §8.3, wrangler.jsonc `triggers.crons`): starts the scheduled
 * backup jobs that are due.
 *
 * For every enabled backup job with a schedule, each minute in (now − 60 min, now] (spec §8.3:
 * a dropped or late tick is caught up, an outage never causes a burst) is matched against its
 * cron expression in its own time zone. Of the matching minutes the latest wall time is the
 * occurrence to start (several in the window collapse into one run). It is claimed with `claimScheduledKey`, an atomic compare-and-set that only moves the
 * job's last claimed minute key forward, so overlapping or repeated ticks start an occurrence at
 * most once and a repeated fall-back wall time runs once. The winner starts the run exactly like
 * "Run now" (`startRun`, actor "scheduler", triggered_by "schedule"), with one check first (email
 * notifications v1, Task 8b, R19): when the job's source or destination needs a reconnect
 * (`blocksRuns`: flagged, or past an expiry the provider reported; the source first, through the
 * same `firstBlocking` as Run now), the run is not started: no run row, no Workflow. The claim is
 * kept, so the occurrence is skipped once (a reconnect a few minutes later does not start it late),
 * audited as `schedule.skipped_reconnect`, counted in `skippedReconnect`, noted on the job
 * (`recordReconnectSkip`) and its email queued, one per job and remote until that remote is
 * reconnected (key `skipped-reconnect:<job>:<remote>:<connected_at or 0>`; a row of that key that
 * ended without an email is re-armed by the next skip, a sent one never is); the note and the
 * email each in their own `try`, logged by class only. The check comes before the active-run
 * test, so a job with both is noted as this skip. The access states are read once per tick, at
 * the first claim won; when the check itself fails (the job or the states cannot be read), that is
 * logged by class and the run is started as before: an email feature never stops a backup. A job
 * on remotes that are not OAuth, or have no token row, is never held back. Before that check, a job
 * whose source or destination is a remote of a type this build does not know (audit A L1) is not
 * started either: the claim is kept, `schedule.skipped_unknown_type` audited, and the skip noted on
 * the job with that remote (reason `unknown_type`); no email. A job whose previous run is
 * still active is skipped for this occurrence and audited as `schedule.skipped_active`; after that
 * audit row the skip is noted on the job (email notifications v1, Task 8, R13: `recordSkip` counts
 * the skips that met the same active run, and from the third on the tick queues the
 * `skipped-streak` email: one per run, at most one per job in 24 hours), each
 * step in its own `try` and logged by error class only, so it never changes what the tick did;
 * when the active run cannot be named (its lookup failed) nothing is noted. When the
 * run in the way is a verify run (Plan 3D decision 21), the claim is released instead (to the
 * minute before the occurrence, as below) and the tick audits `schedule.deferred_verify`: every
 * later tick inside the 60-minute window claims and tries again, so the backup starts at the first
 * tick after the verify ended (a verify still running when the window closes does skip that
 * occurrence); so is it when the run in the way has ended by the time it is looked up
 * (`schedule.deferred_ended`); a deferred occurrence is not a skip and notes nothing on the job.
 * Either way the job counts in `skippedActive` for that tick — unless
 * that run's engine is gone (`engineGone`: its Workflow instance errored, was terminated,
 * completed or does not exist while the run row is still active, e.g. D1 was down when it tried
 * to record its failure). Such a run would block the job forever, so it is finished `failed`
 * ("the run stopped unexpectedly"; `cancelled` if a cancel was pending, the cancel wins) with a
 * compare-and-set, audited `run.stopped` by the scheduler, and the run is started once more. If its
 * Workflow instance could not be created (`run_start_failed`: nothing is running), the claim is
 * released to the minute before the occurrence (compare-and-set), so the next tick retries
 * while it is still inside the window — at most 12 tries. Any other failure keeps the claim: an
 * instance may already exist, and retrying could run a short job twice.
 *
 * Jobs are handled one by one and independently: a failure is logged with the job id and the
 * error class only (never a message, which could carry a path) and the next job goes on.
 *
 * After the jobs (which keep priority), the tick deletes old history for up to about 10 s, in
 * bounded chunks (`pruneHistory`, see db/retention.ts: each job keeps its newest KEEP_RUNS runs
 * of each kind, transfer and verify, of which the newest KEEP_FULL_RUNS keep their whole file
 * list, and audit rows 90 days). When it deleted anything it logs one line of numbers only (the
 * rows per kind, the chunks, `written` (the rows its statements wrote as D1 reports them: the
 * figure Cloudflare documents as billed, compared with the billing side at Gate A), the time it
 * took and the database's size in bytes). A failure there
 * is logged by error class only and never affects the schedules.
 * Then it sweeps the OAuth tables (`sweepOAuth`, see db/oauth.ts): connect flows that have expired
 * (and failed sign-ins kept for a retry whose 15 minutes are over: the same table) and Google
 * export sizes not seen for 90 days, at most 1,000 rows of each in one batch. That runs
 * in its own `try` after the jobs and the history cleanup, so a failure there (logged by error
 * class only) never affects the schedules or the history cleanup.
 *
 * Last come email notifications (`runNotifications`, see notify/queue.ts: produce the run emails
 * and the remotes' access emails, expiry reminders and "Reconnect needed", then send at most 5,
 * the skip emails the jobs loop queued included), in their own `try`, so email never holds up a
 * schedule; without the binding or the settings they only drop what is pending. A failure there
 * is logged by error class only.
 */
import { STOPPED_UNEXPECTEDLY } from "../shared/run-errors.js";
import { startRun } from "./api/runs.js";
import { audit } from "./db/audit.js";
import {
  claimScheduledKey,
  getJob,
  listScheduledJobs,
  recordReconnectSkip,
  recordSkip,
  releaseScheduledKey,
  SKIP_STREAK,
  type ScheduledJob,
} from "./db/jobs.js";
import { enqueueReconnectSkipStmt, enqueueSkipStreakStmt } from "./db/notifications.js";
import { type AccessState, listAccessStates, sweepOAuth } from "./db/oauth.js";
import { pruneHistory } from "./db/retention.js";
import { engineGone, finishGoneRun, getActiveRun, workflowEnded } from "./db/runs.js";
import { latestMatchKey, parseCron } from "./engine/cron.js";
import type { Env } from "./env.js";
import { ApiError, errorClass } from "./http/errors.js";
import { runNotifications } from "./notify/queue.js";
import { firstBlocking } from "./oauth/expiry.js";
import { isRemoteType } from "./providers/registry.js";

/** Minutes examined per tick: (now − LOOKBACK_MINUTES min, now]. */
export const LOOKBACK_MINUTES = 60;
export const SCHEDULER_ACTOR = "scheduler";
/** Stored on an active run the scheduler finds with its Workflow gone (shared/run-errors.ts). */
export { STOPPED_UNEXPECTEDLY };

export interface SchedulerResult {
  /** Jobs a run was started for. */
  started: string[];
  /** Jobs that were due but still had an active run. */
  skippedActive: string[];
  /** Jobs that were due but not started because their source or destination needs a reconnect (Task 8b, R19). */
  skippedReconnect: string[];
}

/** The OAuth remotes' access states by remote id (nothing unsealed), shared by one tick's jobs. */
export type AccessStates = () => Promise<ReadonlyMap<string, AccessState>>;

/** Reads the access states on the first call only; every later call answers the same read (or its failure). */
function accessStatesOnce(db: D1Database): AccessStates {
  let read: Promise<ReadonlyMap<string, AccessState>> | undefined;
  return () => {
    read ??= listAccessStates(db).then((list) => new Map(list.map((s) => [s.remoteId, s])));
    return read;
  };
}

/**
 * One job's share of a tick at `now`, from `job` as listed at the start of the tick (exported for
 * tests that hand it a stale row). Throws on failure; `runScheduler` logs and carries on.
 * `accessStates` is the tick's shared read (`runScheduler` passes one for all its jobs); a call
 * without it reads its own.
 */
export async function tickJob(
  env: Env,
  job: ScheduledJob,
  now: Date,
  result: SchedulerResult,
  accessStates: AccessStates = accessStatesOnce(env.DB),
): Promise<void> {
  const key = latestMatchKey(parseCron(job.cron), job.tz, now, LOOKBACK_MINUTES);
  if (key === null || (job.lastKey !== null && key <= job.lastKey)) return;
  if (!(await claimScheduledKey(env.DB, job.id, job.cron, job.tz, key, SCHEDULER_ACTOR))) return;
  // Audit A L1: a remote of a type this build does not know (the database was written by a newer
  // build) could only fail the run, after opening its config. The claim is kept, as below. Before
  // the reconnect check: such a remote cannot be reconnected, so its skip is never a reconnect's.
  const unknown = await unknownTypeRemote(env.DB, job.id);
  if (unknown !== null) {
    await audit(env.DB, SCHEDULER_ACTOR, "schedule.skipped_unknown_type", job.id);
    try {
      await recordReconnectSkip(env.DB, job.id, unknown, now.getTime(), "unknown_type");
    } catch (err) {
      console.error(`scheduler: job ${job.id}: could not note the skip:`, errorClass(err));
    }
    return;
  }
  // R19: after the claim was won and before the first start. The claim is kept: the occurrence is
  // skipped once, and a job that also has an active run is noted as this skip.
  const blocking = await blockingRemote(env.DB, job.id, now.getTime(), accessStates);
  if (blocking !== null) {
    result.skippedReconnect.push(job.id);
    await audit(env.DB, SCHEDULER_ACTOR, "schedule.skipped_reconnect", job.id);
    await noteReconnectSkip(env.DB, job.id, blocking, now.getTime());
    return;
  }
  try {
    try {
      await startRun(env, job.id, SCHEDULER_ACTOR, "schedule");
    } catch (err) {
      if (!(isRunActive(err) && (await finishStuckRun(env, job.id)))) throw err;
      await startRun(env, job.id, SCHEDULER_ACTOR, "schedule");
    }
    result.started.push(job.id);
  } catch (err) {
    if (isRunActive(err)) {
      result.skippedActive.push(job.id);
      const { kind: blocker, runId } = await blockingRun(env, job.id);
      if (blocker !== "transfer") {
        // A verify never silently costs a scheduled backup inside the window (decision 21). Nor
        // does a run that ended between the start attempt and this lookup ("none"): the claim is
        // released too, so a transfer that just ended now gives the backup one tick later
        // instead of skipping the occurrence.
        try {
          await releaseScheduledKey(env.DB, job.id, key);
        } catch (releaseErr) {
          console.error(`scheduler: job ${job.id}: could not release its claim:`, errorClass(releaseErr));
        }
        const action = blocker === "verify" ? "schedule.deferred_verify" : "schedule.deferred_ended";
        await audit(env.DB, SCHEDULER_ACTOR, action, job.id);
        return;
      }
      await audit(env.DB, SCHEDULER_ACTOR, "schedule.skipped_active", job.id);
      // A failed lookup knows no run: nothing is noted (R13).
      if (runId !== null) await noteSkip(env.DB, job.id, runId, now.getTime());
      return;
    }
    if (err instanceof ApiError && err.code === "run_start_failed") {
      try {
        await releaseScheduledKey(env.DB, job.id, key);
      } catch (releaseErr) {
        console.error(`scheduler: job ${job.id}: could not release its claim:`, errorClass(releaseErr));
      }
    }
    throw err;
  }
}

const isRunActive = (err: unknown) => err instanceof ApiError && err.code === "run_active";

/**
 * Task 8b (R19): the access state of the job's remote that needs a reconnect at `now` (the tick's
 * time), the source before the destination (`firstBlocking`, as Run now), or null. A remote with no
 * token row (not OAuth) never blocks, and with no token row at all the job is not even read. A job
 * that is gone answers null (`startRun` then refuses it, as before). A failure of the check itself
 * (the states or the job cannot be read) is logged by class and answers null: the run is started
 * as before, since an email feature never stops a backup.
 */
async function blockingRemote(db: D1Database, jobId: string, now: number, accessStates: AccessStates): Promise<AccessState | null> {
  try {
    const states = await accessStates();
    if (states.size === 0) return null;
    const job = await getJob(db, jobId);
    if (job === null) return null;
    return firstBlocking(states, [job.srcRemoteId, job.dstRemoteId], now);
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not check its remotes:`, errorClass(err));
    return null;
  }
}

/**
 * The id of the job's source or destination remote (the source first) whose stored type this build
 * does not know, or null: one read, the job joined to its two remotes. Nothing is unsealed. A job
 * that is gone answers null (`startRun` then refuses it), and so does a failure of the check,
 * logged by class: the run is then started, and its first step refuses the remote before opening
 * its config (src/db/remotes.ts `loadRemote`).
 */
async function unknownTypeRemote(db: D1Database, jobId: string): Promise<string | null> {
  try {
    const { results } = await db
      .prepare(
        `SELECT r.id AS id, r.type AS type, r.id = j.src_remote_id AS isSource
           FROM jobs j JOIN remotes r ON r.id IN (j.src_remote_id, j.dst_remote_id)
          WHERE j.id = ?
          ORDER BY isSource DESC`,
      )
      .bind(jobId)
      .all<{ id: string; type: string }>();
    return results.find((r) => !isRemoteType(r.type))?.id ?? null;
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not check its remotes' types:`, errorClass(err));
    return null;
  }
}

/**
 * Task 8b (R19): notes the skip on the job (`recordReconnectSkip`, `now` being the tick's scheduled
 * time) and queues its email: kind `skipped`, detail `reconnect`, the job and the remote, key
 * `skipped-reconnect:<job>:<remote>:<connected_at or 0>` (`enqueueReconnectSkipStmt`), so a job is
 * mailed once per remote and token generation (until that remote is reconnected): a later skip
 * finds the key taken, and only re-arms a row that ended without an email (dropped or failed;
 * review I1). Each step in its own `try`, logged by class only: the skip and its audit row stand whatever
 * happens here. Unlike the streak email, the row does not depend on the count, so a failed note
 * still queues it.
 */
async function noteReconnectSkip(db: D1Database, jobId: string, remote: AccessState, now: number): Promise<void> {
  try {
    await recordReconnectSkip(db, jobId, remote.remoteId, now);
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not note the skip:`, errorClass(err));
  }
  try {
    await enqueueReconnectSkipStmt(db, jobId, remote.remoteId, remote.connectedAt ?? 0, now).run();
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not queue the skip email:`, errorClass(err));
  }
}

/**
 * The kind and id of the job's active run, or "none" when it has none any more (it ended after the
 * start was refused). A failed lookup answers "transfer" with no id (the occurrence is then
 * skipped, the behaviour before verify runs existed), logged by class.
 */
async function blockingRun(env: Env, jobId: string): Promise<{ kind: "transfer" | "verify" | "none"; runId: string | null }> {
  try {
    const run = await getActiveRun(env.DB, jobId);
    return run === null ? { kind: "none", runId: null } : { kind: run.kind, runId: run.id };
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not read its active run:`, errorClass(err));
    return { kind: "transfer", runId: null };
  }
}

/**
 * Task 8 (R13): notes the skip on the job (`recordSkip`, `now` being the tick's scheduled time)
 * and, from the SKIP_STREAK-th skip against the same run on, queues the streak email
 * (`enqueueSkipStreakStmt`: `skipped-streak:<job>:<run>`, kind `skipped`, detail `streak`). The key
 * and the statement's 24-hour rule keep that to one row per run and at most one per job a day, so
 * trying again at every later skip only heals an insert that failed at the third. Each step in its
 * own `try`, logged by class only: an email feature never changes what the tick did, and a failed
 * note inserts nothing.
 */
async function noteSkip(db: D1Database, jobId: string, runId: string, now: number): Promise<void> {
  let count: number;
  try {
    count = await recordSkip(db, jobId, runId, now);
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not note the skip:`, errorClass(err));
    return;
  }
  if (count < SKIP_STREAK) return;
  try {
    await enqueueSkipStreakStmt(db, jobId, runId, now).run();
  } catch (err) {
    console.error(`scheduler: job ${jobId}: could not queue the skip email:`, errorClass(err));
  }
}

/**
 * Finishes the job's active run if its engine is gone (see the header). Returns whether the job
 * may have no active run now (finished here, or it ended meanwhile), so starting again is worth it.
 */
async function finishStuckRun(env: Env, jobId: string): Promise<boolean> {
  const run = await getActiveRun(env.DB, jobId);
  if (run === null) return true;
  if (!(await engineGone(run, (r) => workflowEnded(env.TRANSFER_RUN, r)))) return false;
  const [status, error] =
    run.status === "cancelling" ? (["cancelled", "the run's workflow had already ended"] as const) : (["failed", STOPPED_UNEXPECTEDLY] as const);
  await finishGoneRun(env.DB, run, status, error, SCHEDULER_ACTOR, "run.stopped");
  return true;
}

/** One tick at `now` (the controller's scheduled time). Never rejects. */
export async function runScheduler(env: Env, now: Date): Promise<SchedulerResult> {
  const result: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
  let jobs: ScheduledJob[] = [];
  try {
    jobs = await listScheduledJobs(env.DB);
  } catch (err) {
    console.error("scheduler: could not list scheduled jobs:", errorClass(err));
  }
  // One read of the access states for the whole tick, made only once a job's claim is won (Task 8b).
  const accessStates = accessStatesOnce(env.DB);
  for (const job of jobs) {
    try {
      await tickJob(env, job, now, result, accessStates);
    } catch (err) {
      console.error(`scheduler: job ${job.id} skipped this tick:`, errorClass(err));
    }
  }
  try {
    const began = Date.now();
    const r = await pruneHistory(env.DB, now.getTime());
    const deleted = r.items + r.trimmed + r.queue + r.findings + r.runs + r.audit + r.notifications;
    if (deleted > 0) {
      // Numbers only: never a path, a name or an id.
      const line = {
        chunks: r.chunks,
        items: r.items,
        trimmed: r.trimmed,
        queue: r.queue,
        findings: r.findings,
        runs: r.runs,
        audit: r.audit,
        notifications: r.notifications,
        written: r.written,
        ms: Date.now() - began,
        size: r.size,
      };
      console.log(`scheduler: history cleanup ${JSON.stringify(line)}`);
    }
  } catch (err) {
    console.error("scheduler: history cleanup failed:", errorClass(err));
  }
  try {
    await sweepOAuth(env.DB, now.getTime());
  } catch (err) {
    console.error("scheduler: oauth cleanup failed:", errorClass(err));
  }
  try {
    // Never rejects (it logs its own failures); the `try` keeps the tick's rule that each stage
    // stands alone.
    await runNotifications(env, now.getTime());
  } catch (err) {
    console.error("scheduler: notifications failed:", errorClass(err));
  }
  return result;
}
