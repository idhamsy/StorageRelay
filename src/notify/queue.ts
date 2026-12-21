/**
 * The tick's share of email notifications (email notifications v1, plan Task 4): produce the rows
 * that are due (src/notify/produce.ts), drop what is stale, then send (`sendDue`). The scheduler
 * calls `runNotifications` last, after the jobs, the history cleanup and the OAuth sweep, so email
 * never holds up a schedule.
 *
 * - Off (To or From not set, src/notify/config.ts) or no `send_email` binding: every pending row is
 *   dropped, nothing is made or sent (nothing is kept for later).
 * - Limits (plan R5): at most MAX_SENDS_PER_TICK emails a tick, MAX_SENDS_PER_DAY in any 24 hours
 *   (more wait, pending); the tick stops sending at its first refusal, so a broken setup costs one
 *   attempt per tick; a row still pending STALE_AFTER_MS after it was made is dropped.
 * - Retries (plan R6): a row is claimed before its send (src/db/notifications.ts), is retried after
 *   BACKOFF_MS, and is `failed` after MAX_ATTEMPTS refusals.
 * - Producers, each in its own `try`: the run outcomes (Tasks 4, 5), then the remotes' access
 *   (Task 6: expiry reminders and "Reconnect needed"). The `skipped` rows are made by the
 *   scheduler itself (src/scheduler.ts), when it skips a job's third occurrence in a row (Task 8,
 *   detail `streak`) or does not start one because a remote of the job needs a reconnect
 *   (Task 8b, detail `reconnect`).
 * - Rendered when sent (plan R8), from the rows as they are then: a row whose subject is gone (its
 *   run, job or remote deleted or pruned), or of a kind this build does not render, is dropped and
 *   the next row goes on. Task 6 adds two checks: an `expiry` row is dropped once the remote was
 *   reconnected, its expiry cleared, or its step is no longer the one due now; a `reconnect` row once the
 *   remote is no longer flagged. Task 8: a `skipped` (`streak`) row is dropped once its run has
 *   ended (stale news). Task 8b: a `skipped` (`reconnect`) row once the remote no longer
 *   `blocksRuns` or was reconnected since, or the job is gone or no longer uses the remote.
 * - Settings: a send records `notify.last_sent_at` and clears `notify.last_error`; a refusal
 *   records `notify.last_error` as `{code, at}` (a code, never a message), as the test email does
 *   (src/api/notifications.ts). `binding_missing` (the binding gone between the check and the
 *   send) is never stored there: Settings shows a missing binding from the binding itself.
 *
 * Log lines carry the error class only (src/http/errors.ts errorClass), never a message.
 */
import { claimNotification, dropPending, dueNotifications, markDropped, markFailed, markSent, type NotificationRow, sentSince } from "../db/notifications.js";
import { getJob, scheduledJobsUsingRemote, SKIP_STREAK } from "../db/jobs.js";
import { type AccessState, listAccessStates } from "../db/oauth.js";
import { getRemoteRow } from "../db/remotes.js";
import { getRun, isActive } from "../db/runs.js";
import { putSettingsStmts } from "../db/settings.js";
import type { Env } from "../env.js";
import { errorClass } from "../http/errors.js";
import { accessExpiresAt, blocksRuns } from "../oauth/expiry.js";
import { isOAuthType } from "../providers/registry.js";
import { KEYS, type NotifyConfig, notifyConfig } from "./config.js";
import { expiryStep } from "./expiry-steps.js";
import { produceAccess, produceRunOutcomes } from "./produce.js";
import { BINDING_MISSING, type Email, sendEmail } from "./send.js";
import {
  type ReasonRemote,
  type RunFacts,
  refusedSide,
  renderExpiry,
  renderReconnect,
  renderReconnectSkip,
  renderRun,
  renderSkipped,
  runReason,
} from "./texts.js";

export { BACKOFF_MS, KEEP_MS, MAX_ATTEMPTS, STALE_AFTER_MS } from "../db/notifications.js";

export const MAX_SENDS_PER_TICK = 5;
export const MAX_SENDS_PER_DAY = 50;
const DAY_MS = 86_400_000;

export interface SendCount {
  sent: number;
  /** Refused sends (at most one a tick: the first ends the sending). */
  failed: number;
}

/** A producer's failure is logged by class and the others, and the sending, still run. */
async function produce(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(`notifications: ${name} failed:`, errorClass(err));
  }
}

/** The tick's whole share: produce, then send. Never throws: a failure is logged by class. */
export async function runNotifications(env: Env, now: number): Promise<SendCount> {
  try {
    const db = env.DB;
    const cfg = await notifyConfig(db);
    if (cfg === null || env.EMAIL === undefined) {
      await dropPending(db, now, true);
      return { sent: 0, failed: 0 };
    }
    await produce("run outcomes", () => produceRunOutcomes(db, cfg, now));
    await produce("access", () => produceAccess(db, now));
    await dropPending(db, now, false);
    return await sendDue(env, cfg, now);
  } catch (err) {
    console.error("notifications: failed:", errorClass(err));
    return { sent: 0, failed: 0 };
  }
}

const MAILED_STATUSES: readonly string[] = ["failed", "succeeded_with_errors", "succeeded"];

/** The email for `row` as the tables are now, or null when it cannot be made (the row is dropped). */
async function render(db: D1Database, row: NotificationRow, origin: string, now: number): Promise<Email | null> {
  switch (row.kind) {
    case "run":
      return renderRunRow(db, row, origin);
    case "expiry":
      return renderExpiryRow(db, row, origin, now);
    case "reconnect":
      return renderReconnectRow(db, row, origin);
    case "skipped":
      // Dispatched before renderSkippedRow, which drops every detail but `streak`.
      return row.detail === "reconnect" ? renderReconnectSkipRow(db, row, origin, now) : renderSkippedRow(db, row, origin);
    default:
      return null;
  }
}

/**
 * Task 8b: a `skipped` row with detail `reconnect` (a scheduled run not started because the job's
 * remote needs a reconnect) is sent only while it still holds: dropped when the remote is gone or
 * no longer `blocksRuns` (reconnected, or a refresh healed its expiry), when it was reconnected
 * since (the key's generation is not the current one: that generation has its own row), or when
 * the job is gone or no longer uses the remote (edited since).
 */
async function renderReconnectSkipRow(db: D1Database, row: NotificationRow, origin: string, now: number): Promise<Email | null> {
  if (row.jobId === null) return null;
  const s = await accessStateOf(db, row.remoteId);
  if (s === null || !blocksRuns(s, now)) return null;
  if (row.dedupeKey !== `skipped-reconnect:${row.jobId}:${s.remoteId}:${s.connectedAt ?? 0}`) return null;
  const job = await getJob(db, row.jobId);
  if (job === null || (job.srcRemoteId !== s.remoteId && job.dstRemoteId !== s.remoteId)) return null;
  return renderReconnectSkip({ jobName: job.name, remoteName: s.name, type: s.type, jobId: job.id }, origin);
}

/**
 * Task 8: a `skipped` row with detail `streak` (three skips in a row against one active run) is
 * sent only while that run is still running: once it has ended the news is stale and the row is
 * dropped, as when the run or the job is gone. Another detail (a later build's) is dropped too.
 */
async function renderSkippedRow(db: D1Database, row: NotificationRow, origin: string): Promise<Email | null> {
  if (row.detail !== "streak" || row.runId === null || row.jobId === null) return null;
  const run = await getRun(db, row.runId);
  if (run === null || run.endedAt !== null || !isActive(run.status) || run.jobId !== row.jobId) return null;
  const job = await getJob(db, row.jobId);
  if (job === null) return null;
  return renderSkipped({ jobName: job.name, skips: SKIP_STREAK, runStartedAt: run.startedAt ?? run.createdAt, runId: run.id, jobId: job.id }, origin);
}

/**
 * The remote's access state now, or null when the remote (or its token row) is gone, or its type
 * is one this build does not know (a row a newer build queued: this build has no text for it).
 */
async function accessStateOf(db: D1Database, remoteId: string | null): Promise<AccessState | null> {
  if (remoteId === null) return null;
  const s = (await listAccessStates(db)).find((x) => x.remoteId === remoteId) ?? null;
  return s !== null && isOAuthType(s.type) ? s : null;
}

/**
 * Task 6: an expiry row is sent only while it still holds. Dropped when the remote is gone, when
 * it has been reconnected since (the key's generation is not the current one), when its expiry is
 * now null (healed, R9), or when the step due now is not the row's step: none any more (e.g. first
 * tried 4 days after the expiry), or a later one (the row waited while sends were refused; its
 * successor has its own row, review M1). The row's own key is compared with the key the current
 * generation gives its step, so the key is never parsed.
 */
async function renderExpiryRow(db: D1Database, row: NotificationRow, origin: string, now: number): Promise<Email | null> {
  const s = await accessStateOf(db, row.remoteId);
  if (s === null) return null;
  const expiresAt = accessExpiresAt(s);
  // The step due now must still be the row's own: a row whose step was superseded while it waited
  // (sends refused for hours) is dropped, so its successor is not mailed twice (review M1).
  if (expiresAt === null || expiryStep(expiresAt, now) !== row.detail) return null;
  if (row.dedupeKey !== `expiry:${s.remoteId}:${s.connectedAt ?? 0}:${row.detail}`) return null;
  const jobs = await scheduledJobsUsingRemote(db, s.remoteId);
  return renderExpiry({ remoteName: s.name, type: s.type, expiresAt, now, jobs }, origin);
}

/** Task 6: a "Reconnect needed" row is sent only while the remote exists and is still flagged. */
async function renderReconnectRow(db: D1Database, row: NotificationRow, origin: string): Promise<Email | null> {
  const s = await accessStateOf(db, row.remoteId);
  if (s === null || s.reconnect === null) return null;
  const jobs = await scheduledJobsUsingRemote(db, s.remoteId);
  return renderReconnect({ remoteName: s.name, type: s.type, jobs }, origin);
}

/** A run email (Tasks 4 and 5): dropped when the run or its job is gone or it is not a mailed status. */
async function renderRunRow(db: D1Database, row: NotificationRow, origin: string): Promise<Email | null> {
  if (row.runId === null) return null;
  const run = await getRun(db, row.runId);
  if (run === null || run.endedAt === null || !MAILED_STATUSES.includes(run.status)) return null;
  const job = await getJob(db, run.jobId);
  if (job === null) return null;
  // A failed run's reason (`runReason`: fixed texts only). A refused access names the remote of
  // its side only while the job is as it was when the run began (a run does not record its
  // remotes; an edit may have moved the job to another one), as the run page does.
  let reason: string | null = null;
  if (run.status === "failed") {
    const side = refusedSide(run.error);
    let remote: ReasonRemote | null = null;
    if (side !== null && job.updatedAt <= run.createdAt) {
      const row = await getRemoteRow(db, side === "source" ? job.srcRemoteId : job.dstRemoteId);
      if (row !== null) remote = { name: row.name, type: row.type };
    }
    reason = runReason(run.error, remote);
  }
  // The counters, kind, status, times, the job's name and that reason; nothing else of the run
  // (never its warning text).
  return renderRun(
    {
      jobName: job.name,
      kind: run.kind,
      status: run.status as RunFacts["status"],
      filesDone: run.filesDone,
      filesSkipped: run.filesSkipped,
      filesFailed: run.filesFailed,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      runId: run.id,
      reason,
    },
    origin,
  );
}

/**
 * Sends the due rows within the limits (see the header). Throws only on a D1 failure (the caller
 * logs it); a refused send is a code on the row and in the settings.
 */
export async function sendDue(env: Env, cfg: NotifyConfig, now: number): Promise<SendCount> {
  const db = env.DB;
  const count: SendCount = { sent: 0, failed: 0 };
  // Accepted (Task 4 review 5, 7): two overlapping ticks each read this budget before either
  // sends, so together they may pass the limits by one tick's share (each row is still sent once);
  // a lost claim or a dropped row uses one of the budget's rows.
  const budget = Math.min(MAX_SENDS_PER_TICK, MAX_SENDS_PER_DAY - (await sentSince(db, now - DAY_MS)));
  if (budget <= 0) return count;
  for (const row of await dueNotifications(db, now, budget)) {
    // Claimed first (attempt counted, next try set): a tick that loses the claim skips the row.
    if (!(await claimNotification(db, row, now))) continue;
    const email = await render(db, row, cfg.origin, now);
    if (email === null) {
      await markDropped(db, row.id);
      continue;
    }
    const result = await sendEmail(env, cfg, email);
    if (result.ok) {
      await markSent(db, row.id, now);
      await db.batch(putSettingsStmts(db, { [KEYS.lastError]: null, [KEYS.lastSentAt]: String(now) }, now));
      count.sent++;
      continue;
    }
    // The row keeps the code (binding_missing too) and waits for its next try, or is failed.
    await markFailed(db, row.id, result.code);
    count.failed++;
    if (result.code !== BINDING_MISSING) {
      await db.batch(putSettingsStmts(db, { [KEYS.lastError]: JSON.stringify({ code: result.code, at: now }) }, now));
    }
    // R5: the first refusal ends the tick's sending.
    break;
  }
  return count;
}
