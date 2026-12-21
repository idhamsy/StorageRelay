/**
 * Retention (spec §11; owner decisions 2026-11-10 and 2026-11-28): every 5-minute cron tick
 * deletes one bounded batch of history, so D1 stops growing with every scheduled run.
 *
 * A run's rank is its place among its job's runs of the same kind (transfer, verify), newest
 * first (`created_at`, then insertion order), counting every run, active or finished. History is
 * kept per job and kind (Plan 3D decision 22), so verifying never pushes a backup's file list out.
 * A finished run (a terminal status: a run never leaves one, so an active run, whatever its rank,
 * is never touched):
 * - rank 1 to KEEP_FULL_RUNS (2): kept whole;
 * - rank up to KEEP_RUNS (5), transfer run: trimmed. It keeps the items that say something
 *   happened (copied, failed, a deletion done, skipped or failed) and loses those that say
 *   nothing did: `skipped` items of action `skip` (links or files that are not ours, and the
 *   unchanged files of a run scanned before plan 2026-12-02: the run's figures and warning still
 *   count them) and `pending` items (files the run never reached). A `pending` item still holding an upload session, and an `active` item, stay
 *   for the next run's clean-up (`cleanUpDeadRuns`, workflows/transfer-run.ts), which reads them;
 *   once it has cleared them they are plain `pending` and the next chunk drops them. Its
 *   `scan_queue` rows go too (nothing reads them). Both trims are decided from the index
 *   `run_items_status (run_id, status, action)` alone, so a run already trimmed costs two empty
 *   index seeks and needs no marker. A verify run's findings are never trimmed;
 * - beyond KEEP_RUNS: loses its `run_items`, its `verify_findings` and any `scan_queue` rows
 *   left over. Once it has none, the run row is deleted too, even when an index entry still
 *   names it (`last_run_id`; review N2): such a dangling id is harmless, as `last_run_id` is only
 *   compared with `<>` (`hasEntries`, `countEntries`). Index entries are never deleted here.
 * A run's figures (`files_*`, `bytes_*`, `warning`, `mirror_*`) are stored on its row and frozen
 * once it has finished; nothing here changes them.
 *
 * What a transfer run stores (plan 2026-12-02 "fewer D1 writes"): a file its scan found unchanged
 * has no item at all. It is counted on the run's row (`files_unchanged`, also in `files_skipped`)
 * and its index entry carries the run's id (`seen_run_id`). So the trims find nothing of such
 * files, and cost no row written for them; the run row goes at rank KEEP_RUNS + 1 as before. The
 * marks are left on the index entries (only `= this run` is ever tested, so an id of a deleted run
 * is harmless; the job's next run overwrites it). The unchanged rows of runs scanned before the
 * change are trimmed and deleted as those runs age, as before.
 * - Audit rows older than AUDIT_DAYS are deleted.
 * - Email queue rows (`notifications`, db/notifications.ts) made more than KEEP_MS (30 days) ago
 *   are deleted, at most NOTIFICATIONS_PRUNE_LIMIT a tick: one statement after the chunks, so
 *   neither the chunks' limits nor their time budget change.
 *
 * The work is done in chunks (`pruneChunk`): one `db.batch` of seven DELETE statements (one
 * subrequest), each capped by a LIMIT (1,000 rows, as Cloudflare advises for large deletes). A
 * tick (`pruneHistory`) repeats chunks until nothing is left, its time budget (PRUNE_BUDGET_MS,
 * about 10 s) has elapsed, or it ran MAX_CHUNKS, so a large backlog shrinks fast and the rest
 * waits for the next tick. The scheduler runs it after starting the due jobs, which keep
 * priority. Every statement deletes only what is prunable when it runs, so a repeated,
 * overlapping or failed tick is harmless (a batch is one transaction: it applies whole or not at
 * all).
 *
 * Both also answer `written`: the rows their statements wrote as D1 reports them
 * (`meta.rows_written`: the figure Cloudflare documents as billed, compared with the billing side
 * at Gate A), so the scheduler's cleanup line says what the cleanup cost (plan 2026-12-02 "fewer
 * D1 writes", Task 1). The local runtime reports 1 per
 * deleted row, without the row's index entries, and 0 for a statement that deletes nothing
 * (test/worker/retention.test.ts); what production reports for a delete is read at Gate A.
 */
import { KEEP_FULL_RUNS, KEEP_RUNS } from "../../shared/history-limits.js";
import { rowsWritten } from "../engine/timing.js";
import { KEEP_MS } from "./notifications.js";
import { isTerminal, type Run, TERMINAL_STATUSES } from "./runs.js";

export { KEEP_FULL_RUNS, KEEP_RUNS };
/** Audit rows are kept this many days. */
export const AUDIT_DAYS = 90;
const DAY_MS = 86_400_000;

/** Most rows one chunk deletes, per statement (`trim`: per trim statement, there are two). */
export interface RetentionLimits {
  items: number;
  trim: number;
  queue: number;
  findings: number;
  runs: number;
  audit: number;
}

/**
 * 1,000 rows per statement, as Cloudflare advises for large deletes, so a chunk deletes at most
 * 3,000 item rows (`items` plus the two trims). Raise only from a measured chunk time.
 */
export const RETENTION_LIMITS: RetentionLimits = { items: 1_000, trim: 1_000, queue: 1_000, findings: 1_000, runs: 100, audit: 1_000 };
/** Time one tick may spend deleting chunks (a chunk under way is finished). */
export const PRUNE_BUDGET_MS = 10_000;
/** Chunks one tick runs at most, whatever the clock says (bounds its subrequests). */
export const MAX_CHUNKS = 200;
/** Email queue rows one tick deletes at most. */
export const NOTIFICATIONS_PRUNE_LIMIT = 1_000;

/**
 * Rows deleted, per statement (`trimmed`: both trim statements together). The trims act from
 * rank KEEP_FULL_RUNS + 1 on, so `trimmed` also counts `skipped`/`skip` and `pending` rows of runs
 * beyond KEEP_RUNS that the items statement has not reached yet: only `items + trimmed` is the
 * exact count of item rows deleted, not each on its own.
 */
export interface RetentionResult {
  items: number;
  trimmed: number;
  queue: number;
  findings: number;
  runs: number;
  audit: number;
}

const TERMINAL_SQL = TERMINAL_STATUSES.map((s) => `'${s}'`).join(", ");

/** Finished runs older than their job's newest ?1 runs of the same kind, as `r(id, job_id)`. */
const PRUNABLE_RUNS = `(SELECT id, job_id FROM (
    SELECT id, job_id, status,
      ROW_NUMBER() OVER (PARTITION BY job_id, kind ORDER BY created_at DESC, rowid DESC) AS n
    FROM runs)
  WHERE n > ?1 AND status IN (${TERMINAL_SQL})) AS r`;

/**
 * Every item of finished runs older than their job's newest ?1 of the kind (bound to KEEP_RUNS).
 * `CROSS JOIN` keeps the runs subquery the outer loop on every database, statistics or not (as
 * in the two trim statements), so run_items is only ever sought by run_id; the query-plan test
 * (test/worker/retention.test.ts) checks that it is never scanned. Exported for that test.
 */
export const PRUNE_ITEMS_SQL = `DELETE FROM run_items WHERE rowid IN (
  SELECT i.rowid FROM ${PRUNABLE_RUNS} CROSS JOIN run_items i ON i.run_id = r.id LIMIT ?2)`;

/*
 * The two trim statements. `CROSS JOIN` keeps the runs subquery the outer loop and `INDEXED BY`
 * pins the index (as `clashLookupSql`, db/items.ts), so each prunable run costs one seek of
 * run_items_status by (run_id, status[, action]) and a run already trimmed reads no row.
 */

/** Unchanged and skipped files of finished runs older than their job's newest ?1 of the kind. */
export const TRIM_SKIPPED_SQL = `DELETE FROM run_items WHERE rowid IN (
  SELECT i.rowid FROM ${PRUNABLE_RUNS} CROSS JOIN run_items i INDEXED BY run_items_status
    ON i.run_id = r.id AND i.status = 'skipped' AND i.action = 'skip'
  LIMIT ?2)`;

/** Files such a run never reached. A row still holding an upload session waits for the janitor. */
export const TRIM_PENDING_SQL = `DELETE FROM run_items WHERE rowid IN (
  SELECT i.rowid FROM ${PRUNABLE_RUNS} CROSS JOIN run_items i INDEXED BY run_items_status
    ON i.run_id = r.id AND i.status = 'pending' AND i.session_sealed IS NULL
  LIMIT ?2)`;

/**
 * Runs of job ?1 and kind ?2 newer than the run ?4 created at ?3 (the order of PRUNABLE_RUNS:
 * `created_at`, then rowid), counted up to ?5. Served by runs_job_kind (job_id, kind, created_at).
 */
const NEWER_RUNS_SQL = `SELECT COUNT(*) AS n FROM (
  SELECT 1 FROM runs
  WHERE job_id = ?1 AND kind = ?2
    AND (created_at > ?3 OR (created_at = ?3 AND rowid > (SELECT rowid FROM runs WHERE id = ?4)))
  LIMIT ?5)`;

/**
 * Whether `run` is a finished transfer run older than its job's newest KEEP_FULL_RUNS transfer
 * runs: the runs TRIM_SKIPPED_SQL and TRIM_PENDING_SQL act on (same order: created_at, then
 * rowid). False without a query for an active run or a verify run.
 */
export async function itemsTrimmed(
  db: D1Database,
  run: Pick<Run, "id" | "jobId" | "kind" | "status" | "createdAt">,
): Promise<boolean> {
  if (run.kind !== "transfer" || !isTerminal(run.status)) return false;
  const row = await db
    .prepare(NEWER_RUNS_SQL)
    .bind(run.jobId, run.kind, run.createdAt, run.id, KEEP_FULL_RUNS)
    .first<{ n: number }>();
  return (row?.n ?? 0) >= KEEP_FULL_RUNS;
}

export interface PruneOptions {
  limits?: RetentionLimits;
  budgetMs?: number;
  maxChunks?: number;
  /** Milliseconds, for the budget only (tests inject one). */
  clock?: () => number;
}

const total = (r: RetentionResult) => r.items + r.trimmed + r.queue + r.findings + r.runs + r.audit;

/** The database's size in bytes after a statement, as D1 reports it; null when it gave none. */
const sizeAfter = (res: D1Result | undefined): number | null => {
  const size: unknown = res?.meta?.size_after;
  return typeof size === "number" ? size : null;
};

/**
 * One tick's cleanup at `now` (ms; the audit and email queue cutoffs): chunks until nothing is
 * left, the budget has elapsed or MAX_CHUNKS ran, then one bounded delete of old email queue rows.
 * Returns the rows deleted, the chunks run, `written` (the rows every statement of the tick
 * wrote, as D1 reports them) and `size`, the database's size in bytes after the last chunk (null
 * when D1 gave none). Throws on a D1 failure (what earlier chunks deleted stays deleted); the
 * scheduler logs and carries on.
 */
export async function pruneHistory(
  db: D1Database,
  now: number,
  opts: PruneOptions = {},
): Promise<RetentionResult & { chunks: number; notifications: number; written: number; size: number | null }> {
  const clock = opts.clock ?? Date.now;
  const budget = opts.budgetMs ?? PRUNE_BUDGET_MS;
  const maxChunks = opts.maxChunks ?? MAX_CHUNKS;
  const sum = { items: 0, trimmed: 0, queue: 0, findings: 0, runs: 0, audit: 0, chunks: 0, written: 0 };
  let size: number | null = null;
  const start = clock();
  while (sum.chunks < maxChunks) {
    const r = await pruneChunk(db, now, opts.limits);
    sum.chunks++;
    sum.items += r.items;
    sum.trimmed += r.trimmed;
    sum.queue += r.queue;
    sum.findings += r.findings;
    sum.runs += r.runs;
    sum.audit += r.audit;
    sum.written += r.written;
    size = r.size;
    if (total(r) === 0 || clock() - start >= budget) break;
  }
  const notifications = await db
    .prepare("DELETE FROM notifications WHERE id IN (SELECT id FROM notifications WHERE created_at < ?1 ORDER BY created_at LIMIT ?2)")
    .bind(now - KEEP_MS, NOTIFICATIONS_PRUNE_LIMIT)
    .run();
  return { ...sum, notifications: notifications.meta.changes, written: sum.written + rowsWritten(notifications), size };
}

/**
 * One chunk of the cleanup at `now` (ms): at most `limits` rows per statement, in one batch.
 * Also returns `written`, the rows the batch wrote as D1 reports them (see the header), and
 * `size`, the database's size in bytes after the batch (null when D1 gave none); it is not a
 * count.
 */
export async function pruneChunk(
  db: D1Database,
  now: number,
  limits: RetentionLimits = RETENTION_LIMITS,
): Promise<RetentionResult & { written: number; size: number | null }> {
  const results = await db.batch([
    db.prepare(PRUNE_ITEMS_SQL).bind(KEEP_RUNS, limits.items),
    db.prepare(TRIM_SKIPPED_SQL).bind(KEEP_FULL_RUNS, limits.trim),
    db.prepare(TRIM_PENDING_SQL).bind(KEEP_FULL_RUNS, limits.trim),
    // A finished run's leftover scan queue goes as soon as the run is trimmed: nothing reads it.
    db
      .prepare(
        `DELETE FROM scan_queue WHERE rowid IN (
           SELECT q.rowid FROM ${PRUNABLE_RUNS} JOIN scan_queue q ON q.run_id = r.id LIMIT ?2)`,
      )
      .bind(KEEP_FULL_RUNS, limits.queue),
    db
      .prepare(
        `DELETE FROM verify_findings WHERE rowid IN (
           SELECT f.rowid FROM ${PRUNABLE_RUNS} JOIN verify_findings f ON f.run_id = r.id LIMIT ?2)`,
      )
      .bind(KEEP_RUNS, limits.findings),
    // Only runs with nothing left under them, so the cascades delete nothing and the count is exact.
    db
      .prepare(
        `DELETE FROM runs WHERE id IN (
           SELECT r.id FROM ${PRUNABLE_RUNS}
           WHERE NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id)
             AND NOT EXISTS (SELECT 1 FROM scan_queue q WHERE q.run_id = r.id)
             AND NOT EXISTS (SELECT 1 FROM verify_findings f WHERE f.run_id = r.id)
           LIMIT ?2)`,
      )
      .bind(KEEP_RUNS, limits.runs),
    db
      .prepare("DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE at < ?1 ORDER BY at LIMIT ?2)")
      .bind(now - AUDIT_DAYS * DAY_MS, limits.audit),
  ]);
  const [items, trimSkipped, trimPending, queue, findings, runs, audit] = results;
  return {
    items: items!.meta.changes,
    trimmed: trimSkipped!.meta.changes + trimPending!.meta.changes,
    queue: queue!.meta.changes,
    findings: findings!.meta.changes,
    runs: runs!.meta.changes,
    audit: audit!.meta.changes,
    written: results.reduce((n, r) => n + rowsWritten(r), 0),
    size: sizeAfter(audit),
  };
}
