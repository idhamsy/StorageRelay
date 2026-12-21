/**
 * The `runs` table. At most one run per job is active: the partial unique index
 * `runs_one_active_per_job` covers every ACTIVE_STATUSES value, so a second active run fails
 * to insert (409 run_active) however many requests race.
 */
import { ApiError } from "../http/errors.js";
import { auditStmt } from "./audit.js";
import { initialVerifyState } from "./verify.js";

export type RunStatus =
  | "queued"
  | "scanning"
  | "planning"
  | "transferring"
  | "finalizing"
  | "succeeded"
  | "succeeded_with_errors"
  | "failed"
  | "cancelling"
  | "cancelled";

/** The statuses `runs_one_active_per_job` covers. */
export const ACTIVE_STATUSES: readonly RunStatus[] = [
  "queued",
  "scanning",
  "planning",
  "transferring",
  "finalizing",
  "cancelling",
];
export const TERMINAL_STATUSES: readonly RunStatus[] = ["succeeded", "succeeded_with_errors", "failed", "cancelled"];
export const RUN_STATUSES: readonly RunStatus[] = [...ACTIVE_STATUSES, ...TERMINAL_STATUSES];

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
/** ACTIVE_STATUSES as an SQL list, for `status IN (…)`. */
export const ACTIVE_STATUS_SQL = sqlList(ACTIVE_STATUSES);
const TERMINAL_STATUS_SQL = sqlList(TERMINAL_STATUSES);

export type TriggeredBy = "manual" | "schedule";

/**
 * The `mirror_state` of a run whose scan settled an unchanged file (plan 2026-12-02 "fewer D1
 * writes", Ruling 12): the mirror decision is not made yet, and new code treats it exactly as
 * NULL; a Worker older than migration 0019 sees a decided state that is not `go` and deletes
 * nothing for the run. The API shows it as null.
 */
export const MIRROR_SETTLED = "settled";

/** What a run does: copy the source to the destination, or check the destination (Plan 3D). */
export type RunKind = "transfer" | "verify";
export const RUN_KINDS: readonly RunKind[] = ["transfer", "verify"];
/** How deep a verify run checks (decision 11). */
export type VerifyMode = "quick" | "full";

export interface Run {
  id: string;
  jobId: string;
  workflowInstanceId: string | null;
  status: RunStatus;
  filesTotal: number;
  filesDone: number;
  filesSkipped: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  /** Destination files the mirror phase deleted (counted nowhere else). */
  filesDeleted: number;
  /**
   * Files the scan found unchanged and settled without a run item (migration 0019, plan
   * 2026-12-02 "fewer D1 writes"); they are counted in `filesSkipped` (and `filesTotal`) too.
   * Their bytes (`runs.bytes_unchanged`) are read by nothing outside this file.
   */
  filesUnchanged: number;
  error: string | null;
  /** A fixed text shown with the run (e.g. why deletions were skipped), never a path. */
  warning: string | null;
  /** The one-shot approval, given with Run now, to delete more files than the mirror limit. */
  allowLargeDelete: boolean;
  /**
   * On an approved run, the count it approved (the `mirrorPending` of the job's latest finished
   * run): it deletes only while its own pending deletions are at most this many. Else null.
   */
  allowDeleteMax: number | null;
  /**
   * The mirror decision: null (not made), `go`, or `skipped:<code>`; or MIRROR_SETTLED, the
   * sentinel a scan that settled a file stores while the decision is not made (read as null).
   */
  mirrorState: string | null;
  /** The pending deletions of a run skipped as `skipped:too_many` (what an approval approves), else null. */
  mirrorPending: number | null;
  triggeredBy: TriggeredBy;
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  kind: RunKind;
  /** quick or full on a verify run, null on a transfer run. */
  verifyMode: VerifyMode | null;
  /** The position of a verify run (src/db/verify.ts), null on a transfer run. Never sent by the API. */
  verifyState: string | null;
}

export type RunStats = Pick<
  Run,
  "filesTotal" | "filesDone" | "filesSkipped" | "filesFailed" | "bytesTotal" | "bytesDone" | "filesDeleted"
>;

interface DbRow {
  id: string;
  job_id: string;
  workflow_instance_id: string | null;
  status: RunStatus;
  files_total: number;
  files_done: number;
  files_skipped: number;
  files_failed: number;
  bytes_total: number;
  bytes_done: number;
  files_deleted: number;
  files_unchanged: number;
  error: string | null;
  warning: string | null;
  allow_large_delete: number;
  allow_delete_max: number | null;
  mirror_state: string | null;
  mirror_pending: number | null;
  triggered_by: TriggeredBy;
  created_by: string;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  kind: RunKind;
  verify_mode: VerifyMode | null;
  verify_state: string | null;
}

const COLUMNS = `id, job_id, workflow_instance_id, status, files_total, files_done, files_skipped, files_failed,
  bytes_total, bytes_done, files_deleted, files_unchanged, error, warning, allow_large_delete, allow_delete_max, mirror_state,
  mirror_pending, triggered_by, created_by, created_at, started_at, ended_at, kind, verify_mode, verify_state`;

const toRun = (r: DbRow): Run => ({
  id: r.id,
  jobId: r.job_id,
  workflowInstanceId: r.workflow_instance_id,
  status: r.status,
  filesTotal: r.files_total,
  filesDone: r.files_done,
  filesSkipped: r.files_skipped,
  filesFailed: r.files_failed,
  bytesTotal: r.bytes_total,
  bytesDone: r.bytes_done,
  filesDeleted: r.files_deleted,
  filesUnchanged: r.files_unchanged,
  error: r.error,
  warning: r.warning,
  allowLargeDelete: r.allow_large_delete !== 0,
  allowDeleteMax: r.allow_delete_max,
  mirrorState: r.mirror_state,
  mirrorPending: r.mirror_pending,
  triggeredBy: r.triggered_by,
  createdBy: r.created_by,
  createdAt: r.created_at,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  kind: r.kind,
  verifyMode: r.verify_mode,
  verifyState: r.verify_state,
});

const STAT_COLUMNS: Record<keyof RunStats, string> = {
  filesTotal: "files_total",
  filesDone: "files_done",
  filesSkipped: "files_skipped",
  filesFailed: "files_failed",
  bytesTotal: "bytes_total",
  bytesDone: "bytes_done",
  filesDeleted: "files_deleted",
};

export const isActive = (s: RunStatus) => ACTIVE_STATUSES.includes(s);
export const isTerminal = (s: RunStatus) => TERMINAL_STATUSES.includes(s);

function isActiveRunViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed: runs\.job_id/.test(err.message);
}

function isForeignKeyViolation(err: unknown): boolean {
  return err instanceof Error && /FOREIGN KEY constraint failed/.test(err.message);
}

/** What a refused approval answers: the confirmed count is not the one waiting to be approved. */
export const NOTHING_TO_APPROVE =
  "nothing to approve: the job's last finished run did not skip this many deletions as too many";

/**
 * Inserts a `queued` run of `jobId`, audited (`run.start`) as `actor`. The job already has an
 * active run → ApiError(409, "run_active"); unknown job → 404. Starting its Workflow is the
 * caller's job (see `startRun` in api/runs.ts).
 *
 * With `opts.allowLargeDelete` the run carries the one-shot approval to exceed the mirror deletion
 * limit, bound to a count (review I-3): it is accepted only when the job's latest finished run
 * ended `skipped:too_many` with exactly `opts.approvedCount` pending deletions (the count the
 * user saw and confirmed: a run that finished since with another count is not approved), and
 * that count becomes the new run's `allow_delete_max`, all in the one INSERT … SELECT, so nothing
 * can slip in between the check and the insert. `approvedCount` must then be a positive integer
 * (RangeError otherwise, before any write). The run and its audit rows (`run.start`,
 * `run.allow_large_delete`) land together or not at all; when the latest finished run is anything
 * else, or skipped another count → ApiError(409, "nothing_to_approve"). Only transfer runs count
 * as "the latest finished run": a verify run finished since changes nothing.
 *
 * With `opts.verify` the run is a verify run (`kind` verify, its `verify_mode`, `verify_state` =
 * `initialVerifyState(versions)`), audited `run.verify` instead of `run.start`. It takes the job's
 * one active-run slot like any run. `verify` together with `allowLargeDelete`, or a mode other than
 * quick or full → RangeError, before any write.
 */
export async function createRun(
  db: D1Database,
  jobId: string,
  actor: string,
  triggeredBy: TriggeredBy = "manual",
  opts: { allowLargeDelete?: boolean; approvedCount?: number; verify?: { mode: VerifyMode; versions: boolean } } = {},
): Promise<Run> {
  const verify = opts.verify;
  if (verify !== undefined) {
    if (opts.allowLargeDelete === true) throw new RangeError("createRun: a verify run carries no deletion approval");
    if (verify.mode !== "quick" && verify.mode !== "full") throw new RangeError("createRun: verify mode must be quick or full");
    if (typeof verify.versions !== "boolean") throw new RangeError("createRun: verify versions must be a boolean");
  }
  if (opts.allowLargeDelete === true) {
    const count = opts.approvedCount;
    if (count === undefined || !Number.isSafeInteger(count) || count < 1) {
      throw new RangeError("createRun: an approval needs the positive count it approves");
    }
    return createApprovedRun(db, jobId, actor, triggeredBy, count);
  }
  const run: Run = {
    id: crypto.randomUUID(),
    jobId,
    workflowInstanceId: null,
    status: "queued",
    filesTotal: 0,
    filesDone: 0,
    filesSkipped: 0,
    filesFailed: 0,
    bytesTotal: 0,
    bytesDone: 0,
    filesDeleted: 0,
    filesUnchanged: 0,
    error: null,
    warning: null,
    allowLargeDelete: false,
    allowDeleteMax: null,
    mirrorState: null,
    mirrorPending: null,
    triggeredBy,
    createdBy: actor,
    createdAt: Date.now(),
    startedAt: null,
    endedAt: null,
    kind: verify === undefined ? "transfer" : "verify",
    verifyMode: verify?.mode ?? null,
    verifyState: verify === undefined ? null : initialVerifyState(verify.versions),
  };
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, kind, verify_mode, verify_state)
           VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(run.id, jobId, triggeredBy, actor, run.createdAt, run.kind, run.verifyMode, run.verifyState),
      auditStmt(db, actor, verify === undefined ? "run.start" : "run.verify", run.id),
    ]);
  } catch (err) {
    throw insertError(err);
  }
  return run;
}

function insertError(err: unknown): unknown {
  if (isActiveRunViolation(err)) return new ApiError(409, "run_active", "job already has an active run");
  if (isForeignKeyViolation(err)) return new ApiError(404, "not_found", "job not found");
  return err;
}

/** createRun with `allowLargeDelete` and the `approvedCount` it approves (see there). */
async function createApprovedRun(
  db: D1Database,
  jobId: string,
  actor: string,
  triggeredBy: TriggeredBy,
  approvedCount: number,
): Promise<Run> {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  let res: D1Result[];
  try {
    res = await db.batch([
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, allow_large_delete, allow_delete_max)
           SELECT ?1, ?2, 'queued', ?3, ?4, ?5, 1, prev.mirror_pending
           FROM (SELECT mirror_state, mirror_pending FROM runs
                 WHERE job_id = ?2 AND kind = 'transfer' AND status IN (${TERMINAL_STATUS_SQL})
                 ORDER BY created_at DESC, rowid DESC LIMIT 1) AS prev
           WHERE prev.mirror_state = 'skipped:too_many' AND prev.mirror_pending = ?6`,
        )
        .bind(id, jobId, triggeredBy, actor, createdAt, approvedCount),
      // Each audit row only when the statement before it wrote one: the run, then run.start.
      auditStmt(db, actor, "run.start", id, { ifChanged: true }),
      auditStmt(db, actor, "run.allow_large_delete", id, { ifChanged: true }),
    ]);
  } catch (err) {
    throw insertError(err);
  }
  if ((res[0]?.meta.changes ?? 0) !== 1) throw new ApiError(409, "nothing_to_approve", NOTHING_TO_APPROVE);
  const run = await getRun(db, id);
  if (run === null) throw new ApiError(409, "nothing_to_approve", NOTHING_TO_APPROVE);
  return run;
}

export async function getRun(db: D1Database, id: string): Promise<Run | null> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM runs WHERE id = ?`).bind(id).first<DbRow>();
  return row === null ? null : toRun(row);
}

/** The newest `limit` runs of `jobId` (of every job when null), newest first; only those of `kind` when given. */
export async function listRuns(db: D1Database, jobId: string | null, limit: number, kind?: RunKind): Promise<Run[]> {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (jobId !== null) {
    where.push("job_id = ?");
    binds.push(jobId);
  }
  if (kind !== undefined) {
    if (!RUN_KINDS.includes(kind)) throw new RangeError(`unknown run kind ${kind}`);
    where.push("kind = ?");
    binds.push(kind);
  }
  const clause = where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`;
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM runs ${clause} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
    .bind(...binds, limit)
    .all<DbRow>();
  return results.map(toRun);
}

/** Records the Workflow instance that executes the run. */
export async function setWorkflowInstance(db: D1Database, runId: string, instanceId: string): Promise<void> {
  await db.prepare("UPDATE runs SET workflow_instance_id = ? WHERE id = ?").bind(instanceId, runId).run();
}

/**
 * Records `instanceId` only while the run has none: the Workflow's first step calls it, so a run
 * whose `startRun` could not record its instance (a D1 blip after `create`) still gets one.
 */
export async function recordWorkflowInstance(db: D1Database, runId: string, instanceId: string): Promise<void> {
  await db
    .prepare("UPDATE runs SET workflow_instance_id = ? WHERE id = ? AND workflow_instance_id IS NULL")
    .bind(instanceId, runId)
    .run();
}

/** The job's active run, if it has one (at most one: `runs_one_active_per_job`). */
export async function getActiveRun(db: D1Database, jobId: string): Promise<Run | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM runs WHERE job_id = ? AND status IN (${ACTIVE_STATUS_SQL})`)
    .bind(jobId)
    .first<DbRow>();
  return row === null ? null : toRun(row);
}

/** What `workflowEnded` needs of the TRANSFER_RUN binding. */
export interface WorkflowLookup {
  get(id: string): Promise<{ status(): Promise<{ status: string }> }>;
}

/** Workflow statuses after which the instance does nothing more. */
const ENDED_WORKFLOW_STATUSES: readonly string[] = ["errored", "terminated", "complete"];

/** The error code the Workflows binding reports for an unknown instance id. */
const INSTANCE_NOT_FOUND = /\binstance\.not_found\b/;

/**
 * Whether the run's Workflow instance (the recorded one, else the run id, which `startRun` uses)
 * no longer exists or has ended. Only the binding's own `instance.not_found` code counts as "does
 * not exist"; any other probe failure (another "not found" included) answers false: an
 * unanswered probe is never taken for a dead engine.
 */
export async function workflowEnded(workflow: WorkflowLookup, run: Run): Promise<boolean> {
  let instance: Awaited<ReturnType<WorkflowLookup["get"]>>;
  try {
    instance = await workflow.get(run.workflowInstanceId ?? run.id);
  } catch (err) {
    if (err instanceof Error && INSTANCE_NOT_FOUND.test(err.message)) return true;
    console.error(`run ${run.id}: workflow probe failed:`, err instanceof Error ? err.name : typeof err);
    return false;
  }
  try {
    return ENDED_WORKFLOW_STATUSES.includes((await instance.status()).status);
  } catch (err) {
    console.error(`run ${run.id}: workflow status probe failed:`, err instanceof Error ? err.name : typeof err);
    return false;
  }
}

/**
 * Whether no engine will ever finish the active `run`: its Workflow instance ended or does not
 * exist. A run with no instance recorded is not judged until NEVER_STARTED_AFTER_MS after its
 * creation (its `startRun` may be between inserting it and creating the instance).
 */
export async function engineGone(run: Run, ended: (run: Run) => Promise<boolean>, now = Date.now()): Promise<boolean> {
  if (!isActive(run.status)) return false;
  if (run.workflowInstanceId === null && run.createdAt >= now - NEVER_STARTED_AFTER_MS) return false;
  return ended(run);
}

/**
 * Finishes an active run whose engine is gone (see `engineGone`) as `status`, audited as
 * `action` by `actor`, in one batch. A compare-and-set on the status and instance id it was
 * judged by: a run that moved on meanwhile (finished, cancelled, continued in a new instance)
 * is left alone. An error stored earlier is kept. Returns whether the run was finished.
 */
export async function finishGoneRun(
  db: D1Database,
  run: Run,
  status: "failed" | "cancelled",
  error: string,
  actor: string,
  action: string,
): Promise<boolean> {
  if (!isActive(run.status)) return false;
  const [res] = await db.batch([
    db
      .prepare(
        `UPDATE runs SET status = ?1, ended_at = COALESCE(ended_at, ?2), error = COALESCE(error, ?3)
         WHERE id = ?4 AND status = ?5 AND workflow_instance_id IS ?6`,
      )
      .bind(status, Date.now(), error, run.id, run.status, run.workflowInstanceId),
    auditStmt(db, actor, action, run.id, { ifChanged: true }),
  ]);
  return res!.meta.changes === 1;
}

/** The forward order of a working run; a run never moves back in it. */
const PROGRESS_ORDER: readonly RunStatus[] = ["queued", "scanning", "planning", "transferring", "finalizing"];
const PROGRESS_RANK_SQL = `CASE status ${PROGRESS_ORDER.map((s, i) => `WHEN '${s}' THEN ${i}`).join(" ")} ELSE 99 END`;

/**
 * Moves a run to `status`, stamping `started_at` the first time it reaches scanning, planning,
 * transferring or finalizing, and `ended_at` on a terminal status; `error`, when given,
 * replaces the stored error. The move from queued or scanning to planning also credits the
 * bytes of the files the scan settled (`bytes_unchanged`) to `bytes_done`, once: an UPDATE's
 * right-hand sides read the row before the change, so a repeated planning (a continuation's
 * plan-start) credits nothing (plan 2026-12-02 "fewer D1 writes", Ruling 9). Refused (returns false): any change to a finished run; a
 * `cancelling` run moving to anything but a terminal status (the engine cannot overwrite a
 * cancel request); a backwards move in queued < scanning < planning < transferring < finalizing
 * (so nothing returns to `queued`). Repeating the current status is a no-op that succeeds,
 * except that a `cancelling` run asked to move to `cancelling` returns false. With
 * `unlessCancelling`, a `cancelling` run is refused too (the engine's own ending must not
 * overwrite a pending cancel). Returns whether the run was updated.
 */
export async function setStatus(
  db: D1Database,
  runId: string,
  status: RunStatus,
  error?: string,
  opts: { unlessCancelling?: boolean } = {},
): Promise<boolean> {
  const res = await setStatusStmt(db, runId, status, error, opts).run();
  return res.meta.changes === 1;
}

/** `setStatus` as a statement, for use in a `db.batch` (its result's `meta.changes` is 1 when applied). */
export function setStatusStmt(
  db: D1Database,
  runId: string,
  status: RunStatus,
  error?: string,
  opts: { unlessCancelling?: boolean } = {},
): D1PreparedStatement {
  if (!RUN_STATUSES.includes(status)) throw new RangeError(`unknown run status ${status}`);
  const now = Date.now();
  const terminal = isTerminal(status);
  const rank = PROGRESS_ORDER.indexOf(status);
  const starts = rank > 0;
  return db
    .prepare(
      `UPDATE runs SET status = ?2,
         bytes_done = bytes_done + CASE WHEN ?2 = 'planning' AND status IN ('queued', 'scanning') THEN bytes_unchanged ELSE 0 END,
         started_at = CASE WHEN started_at IS NULL AND ?6 THEN ?3 ELSE started_at END,
         ended_at = CASE WHEN ?4 THEN COALESCE(ended_at, ?3) ELSE ended_at END,
         error = COALESCE(?5, error)
       WHERE id = ?1 AND status NOT IN (${TERMINAL_STATUS_SQL})
         AND (status <> 'cancelling' OR (?4 AND NOT ?8))
         AND (?7 IS NULL OR ${PROGRESS_RANK_SQL} <= ?7)`,
    )
    .bind(
      runId,
      status,
      now,
      terminal ? 1 : 0,
      error ?? null,
      starts ? 1 : 0,
      rank < 0 ? null : rank,
      opts.unlessCancelling === true ? 1 : 0,
    );
}

/**
 * The UPDATE adding `delta` (non-negative integers) to the run's counters, for use inside a
 * `db.batch` together with the rows the counters describe; null when there is nothing to add.
 * A finished run's counters are frozen.
 */
export function addStatsStmt(db: D1Database, runId: string, delta: Partial<RunStats>): D1PreparedStatement | null {
  const sets: string[] = [];
  const values: number[] = [];
  for (const [key, column] of Object.entries(STAT_COLUMNS) as [keyof RunStats, string][]) {
    const d = delta[key];
    if (d === undefined) continue;
    if (!Number.isSafeInteger(d) || d < 0) throw new RangeError(`addStats: ${key} must be a non-negative integer`);
    if (d === 0) continue;
    values.push(d);
    sets.push(`${column} = ${column} + ?${values.length + 1}`);
  }
  if (sets.length === 0) return null;
  return db
    .prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?1 AND status NOT IN (${TERMINAL_STATUS_SQL})`)
    .bind(runId, ...values);
}

/**
 * Adds `delta` (non-negative integers) to the run's counters in one UPDATE, so concurrent calls
 * never lose an increment. A finished run's counters are frozen. Returns whether the run was updated.
 */
export async function addStats(db: D1Database, runId: string, delta: Partial<RunStats>): Promise<boolean> {
  const stmt = addStatsStmt(db, runId, delta);
  if (stmt === null) return false;
  const res = await stmt.run();
  return res.meta.changes === 1;
}

/** A queued run with no Workflow instance recorded this long after creation never started. */
export const NEVER_STARTED_AFTER_MS = 60_000;
const NEVER_STARTED = "run never started";
const WORKFLOW_ENDED = "the run's workflow had already ended";

/**
 * Asks an active run to stop, audited (`run.cancel`) as `actor`. Normally its status becomes
 * `cancelling` and the engine finishes it as `cancelled`. A run that no engine will ever finish
 * is set `cancelled` at once, so one click stops it blocking its job:
 *   - a queued run with no Workflow instance recorded NEVER_STARTED_AFTER_MS after creation;
 *   - a run in any active status whose engine is gone (`engineGone` with `workflowEnded`): its
 *     instance ended (errored, terminated, complete) or does not exist. A live or unanswered
 *     instance is never finished this way.
 * Already cancelling (and not stuck) → unchanged; finished → ApiError(409, "run_finished");
 * unknown → 404. Returns the run.
 */
export async function cancelRun(
  db: D1Database,
  runId: string,
  actor: string,
  workflowEnded?: (run: Run) => Promise<boolean>,
): Promise<Run> {
  const run = await getRun(db, runId);
  if (run === null) throw new ApiError(404, "not_found", "run not found");
  if (isTerminal(run.status)) throw new ApiError(409, "run_finished", `run already ended (${run.status})`);

  const now = Date.now();
  let finished = false;
  if (run.status === "queued" && run.workflowInstanceId === null) {
    if (run.createdAt < now - NEVER_STARTED_AFTER_MS) {
      const [res] = await db.batch([
        db
          .prepare(
            `UPDATE runs SET status = 'cancelled', ended_at = COALESCE(ended_at, ?), error = COALESCE(error, ?)
             WHERE id = ? AND status = 'queued' AND workflow_instance_id IS NULL AND created_at < ?`,
          )
          .bind(now, NEVER_STARTED, runId, now - NEVER_STARTED_AFTER_MS),
        auditStmt(db, actor, "run.cancel", runId, { ifChanged: true }),
      ]);
      finished = res!.meta.changes === 1;
    }
  } else if (workflowEnded !== undefined && (await engineGone(run, workflowEnded, now))) {
    finished = await finishGoneRun(db, run, "cancelled", WORKFLOW_ENDED, actor, "run.cancel");
  }
  if (!finished) {
    const cancellable = ACTIVE_STATUSES.filter((s) => s !== "cancelling");
    await db.batch([
      db.prepare(`UPDATE runs SET status = 'cancelling' WHERE id = ? AND status IN (${sqlList(cancellable)})`).bind(runId),
      auditStmt(db, actor, "run.cancel", runId, { ifChanged: true }),
    ]);
  }
  const after = await getRun(db, runId);
  if (after === null) throw new ApiError(404, "not_found", "run not found");
  if (!finished && isTerminal(after.status)) {
    throw new ApiError(409, "run_finished", `run already ended (${after.status})`);
  }
  return after;
}

/**
 * Progress in whole percent: 100 for a successful run; otherwise by bytes once sizes are
 * known, else by files handled, else 0. A failed file's bytes are not in a transfer run's
 * `bytes_total` (src/db/items.ts `LEAVES_TOTAL_SQL`), so the bytes reach the total.
 */
export function percentOf(run: Run): number {
  if (run.status === "succeeded" || run.status === "succeeded_with_errors") return 100;
  let p = 0;
  if (run.bytesTotal > 0) p = (run.bytesDone / run.bytesTotal) * 100;
  else if (run.filesTotal > 0) p = ((run.filesDone + run.filesSkipped + run.filesFailed) / run.filesTotal) * 100;
  return Math.min(100, Math.max(0, Math.floor(p)));
}
