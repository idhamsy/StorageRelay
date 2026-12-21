/**
 * The `run_items` table: one row per source file a run scanned, keyed by (run_id, path), plus
 * (action `delete`) one row per destination file the mirror phase considers deleting.
 * `session_sealed` holds a persisted upload plan, sealed; it never leaves the Worker.
 */
import type { Entry } from "../providers/types.js";
import { ACTIVE_STATUS_SQL } from "./runs.js";

export type ItemAction = "pending" | "copy" | "skip" | "delete";
export type ItemStatus = "pending" | "active" | "done" | "skipped" | "failed";

export const ITEM_STATUSES: readonly ItemStatus[] = ["pending", "active", "done", "skipped", "failed"];
export const ITEM_ACTIONS: readonly ItemAction[] = ["pending", "copy", "skip", "delete"];

export interface RunItem {
  runId: string;
  path: string;
  size: number;
  mtime: number | null;
  validator: string | null;
  action: ItemAction;
  status: ItemStatus;
  dstPath: string | null;
  partsTotal: number;
  partsDone: number;
  partInFlight: number | null;
  sessionSealed: string | null;
  error: string | null;
  attempts: number;
}

/** The columns `updateItem` may change. */
export type ItemPatch = Partial<Omit<RunItem, "runId" | "path">>;

export interface ItemFilter {
  status?: ItemStatus | readonly ItemStatus[];
  action?: ItemAction | readonly ItemAction[];
}

interface DbRow {
  run_id: string;
  path: string;
  size: number;
  mtime: number | null;
  validator: string | null;
  action: ItemAction;
  status: ItemStatus;
  dst_path: string | null;
  parts_total: number;
  parts_done: number;
  part_in_flight: number | null;
  session_sealed: string | null;
  error: string | null;
  attempts: number;
}

const COLUMNS = `run_id, path, size, mtime, validator, action, status, dst_path, parts_total, parts_done,
  part_in_flight, session_sealed, error, attempts`;

const PATCH_COLUMNS: Record<keyof ItemPatch, string> = {
  size: "size",
  mtime: "mtime",
  validator: "validator",
  action: "action",
  status: "status",
  dstPath: "dst_path",
  partsTotal: "parts_total",
  partsDone: "parts_done",
  partInFlight: "part_in_flight",
  sessionSealed: "session_sealed",
  error: "error",
  attempts: "attempts",
};

const toItem = (r: DbRow): RunItem => ({
  runId: r.run_id,
  path: r.path,
  size: r.size,
  mtime: r.mtime,
  validator: r.validator,
  action: r.action,
  status: r.status,
  dstPath: r.dst_path,
  partsTotal: r.parts_total,
  partsDone: r.parts_done,
  partInFlight: r.part_in_flight,
  sessionSealed: r.session_sealed,
  error: r.error,
  attempts: r.attempts,
});

/** Statements per `db.batch` when inserting scanned entries. */
const UPSERT_BATCH = 100;

/**
 * Records scanned files (folders are ignored). A path already recorded for the run gets the
 * new size, mtime and validator while it is still pending; handled items are left alone.
 */
export async function upsertScanned(db: D1Database, runId: string, entries: readonly Entry[]): Promise<void> {
  const files = entries.filter((e) => !e.isDir);
  const stmt = db.prepare(
    `INSERT INTO run_items (run_id, path, size, mtime, validator) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (run_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
       validator = excluded.validator
     WHERE run_items.status = 'pending'`,
  );
  for (let i = 0; i < files.length; i += UPSERT_BATCH) {
    await db.batch(
      files.slice(i, i + UPSERT_BATCH).map((e) => stmt.bind(runId, e.path, e.size, e.mtime, e.validator)),
    );
  }
}

/** D1 binds at most 100 parameters per statement. */
const MAX_BINDS = 100;
const LOOKUP_PATHS = MAX_BINDS - 1;

/**
 * Of `paths`, those the run already has items for. Run before a scan batch so the batch can count
 * exactly the files it adds.
 */
export async function existingPaths(db: D1Database, runId: string, paths: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += LOOKUP_PATHS) {
    const chunk = paths.slice(i, i + LOOKUP_PATHS);
    const { results } = await db
      .prepare(`SELECT path FROM run_items WHERE run_id = ? AND path IN (${chunk.map(() => "?").join(", ")})`)
      .bind(runId, ...chunk)
      .all<{ path: string }>();
    for (const r of results) found.add(r.path);
  }
  return found;
}

/** Paths one clash lookup binds at most (the run id and the job id are the other binds). */
export const CLASH_LOOKUP_PATHS = MAX_BINDS - 3;

/**
 * The clash lookup for `n` paths (?1 the run id, ?2 the job id, ?3… the paths): for each of them
 * the run has, the winner of its group (`first`) — the run's paths with the same fold, delete
 * items (mirror) never counting, and the job's index entries with that fold that this run's scan
 * settled (`seen_run_id` = the run, no item of the run at their path; plan 2026-12-02 "fewer D1
 * writes", Ruling 5). A settled member always wins: it is unchanged and backed up, and the scan
 * settles a file only when no other entry of the job stores its fold, so a group holds at most
 * one (the smallest path if ever more). Without one, the winner is the one member the job's
 * index already holds (it was backed up: a name that appears later beside it must not take its
 * place); when none or several are indexed, the smallest path. SQLite compares TEXT as UTF-8
 * bytes: code-point order. `first` is NULL for a path without a fold (`b.fold = NULL` holds for
 * no row), and the path itself when it wins.
 *
 * The plan is pinned, not left to estimates (without ANALYZE statistics): each path is found by the
 * primary key (the outer query has no fold term, so the partial index run_items_fold cannot serve
 * it), its group through run_items_fold by (run_id, fold) — `INDEXED BY` names it, and
 * `b.fold IS NOT NULL` is the term its WHERE needs — and each member's index entry by the
 * primary key of index_entries; the settled members through index_entries_fold by (job_id,
 * fold), pinned the same way, each checked for an item by the primary key of run_items. Left to
 * estimates, SQLite may prefer the primary key's run_id range for the group, which reads every
 * path of the run.
 */
export function clashLookupSql(n: number): string {
  return `WITH p(path) AS (VALUES ${Array.from({ length: n }, (_, k) => `(?${k + 3})`).join(", ")})
SELECT a.path AS path,
       COALESCE(
         (SELECT MIN(s.path)
            FROM index_entries s INDEXED BY index_entries_fold
           WHERE s.job_id = ?2 AND s.fold IS NOT NULL AND s.fold = a.fold AND s.seen_run_id = ?1
             AND NOT EXISTS (SELECT 1 FROM run_items r WHERE r.run_id = ?1 AND r.path = s.path)),
         (SELECT CASE WHEN COUNT(e.path) = 1 THEN MAX(e.path) ELSE MIN(b.path) END
            FROM run_items b INDEXED BY run_items_fold
            LEFT JOIN index_entries e ON e.job_id = ?2 AND e.path = b.path
           WHERE b.run_id = ?1 AND b.fold IS NOT NULL AND b.fold = a.fold
             AND b.action <> 'delete')) AS first
  FROM p JOIN run_items a ON a.run_id = ?1 AND a.path = p.path`;
}

/**
 * Of `paths`, those that clash with another path of the run (goal 8a: the same `fold`, the clash
 * key under which a destination that may ignore case or Unicode form sees them as one name) or
 * with a file the run's scan settled, and do not win their group (`clashLookupSql`: the settled
 * one, else the one the job's index holds, else the first in code-point order), mapped to the
 * winner — which may sort before or after them. A path without
 * a fold, or the winner itself, is absent. One query per CLASH_LOOKUP_PATHS paths.
 */
export async function clashTwins(
  db: D1Database,
  runId: string,
  jobId: string,
  paths: readonly string[],
): Promise<Map<string, string>> {
  const twins = new Map<string, string>();
  for (let i = 0; i < paths.length; i += CLASH_LOOKUP_PATHS) {
    const chunk = paths.slice(i, i + CLASH_LOOKUP_PATHS);
    const { results } = await db
      .prepare(clashLookupSql(chunk.length))
      .bind(runId, jobId, ...chunk)
      .all<{ path: string; first: string | null }>();
    for (const r of results) if (r.first !== null && r.first !== r.path) twins.set(r.path, r.first);
  }
  return twins;
}

/**
 * `heldTwins`' query (?1 the run id, ?2 the job id, ?3 a JSON array of paths): for each of the
 * paths the run has with a fold, the destination paths of the job's index entries at another path
 * that store the same fold. The order is forced with CROSS JOIN (SQLite never reorders its left
 * side): each path of the list, then its item by the primary key of run_items, then the entries
 * by (job_id, fold = the item's) through index_entries_fold, pinned with `INDEXED BY` as in
 * `clashLookupSql` (`h.fold IS NOT NULL` is the term the partial index needs). Left free, SQLite
 * drove it from a range of index_entries_fold, nearly every entry of the job. A test reads its
 * query plan.
 */
export const HELD_TWINS_SQL = `SELECT a.path AS path, h.dst_path AS held
  FROM json_each(?3) p
  CROSS JOIN run_items a
  CROSS JOIN index_entries h INDEXED BY index_entries_fold
 WHERE a.run_id = ?1 AND a.path = p.value
   AND h.job_id = ?2 AND h.fold IS NOT NULL AND h.fold = a.fold AND h.path <> a.path`;

/**
 * F2: of `paths` (files of run `runId` the job's index does not hold), those whose fold another
 * index entry of the job stores, mapped to those entries' destination paths in code-unit order.
 * Such an entry may be a file deleted at the source whose copy is still at the destination: the
 * plan fails a new file that the destination would store under that copy's name, when the two
 * names differ in the dots or spaces at a segment's end (src/engine/plan.ts). One query: a plan
 * page holds at most PLAN_PATH_BYTES of paths, well inside D1's limit for one bound value.
 */
export async function heldTwins(
  db: D1Database,
  runId: string,
  jobId: string,
  paths: readonly string[],
): Promise<Map<string, string[]>> {
  const held = new Map<string, string[]>();
  if (paths.length === 0) return held;
  const { results } = await db
    .prepare(HELD_TWINS_SQL)
    .bind(runId, jobId, JSON.stringify(paths))
    .all<{ path: string; held: string }>();
  for (const r of results) {
    const list = held.get(r.path);
    if (list === undefined) held.set(r.path, [r.held]);
    else list.push(r.held);
  }
  for (const list of held.values()) list.sort();
  return held;
}

/** Members of a clash group `clashGroup` reads at most before the plan keeps today's rule (Decision 6). */
export const CLASH_GROUP_LIMIT = 16;

/**
 * The clash group of `path` (goal 8a, `path` included): the run's paths with the same `fold`,
 * delete items (mirror) never counting, in code-point order (SQLite compares TEXT as UTF-8
 * bytes), after the job's index entries with that fold that this run's scan settled (no item at
 * their path; they win, Ruling 5 of plan 2026-12-02 "fewer D1 writes", as in `clashLookupSql`),
 * at most `limit + 1` of them so the caller can tell a group larger than `limit`. Empty when the
 * run has no `path` or it has no fold. The plan reads it only for a group whose winner the
 * destination cannot hold (src/engine/plan.ts); a settled member is never such a winner (the
 * scan settles only a file the destination can hold), so in practice the group holds none. The
 * rows are found through run_items_fold by (run_id, fold) and the settled entries through
 * index_entries_fold by (job_id, fold), each pinned with `INDEXED BY` as in `clashLookupSql`;
 * the fold of `path` by the primary key.
 */
export async function clashGroup(
  db: D1Database,
  runId: string,
  jobId: string,
  path: string,
  limit: number = CLASH_GROUP_LIMIT,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT path FROM (
         SELECT path, 1 AS settled FROM (
           SELECT s.path AS path
             FROM index_entries s INDEXED BY index_entries_fold
            WHERE s.job_id = ?2 AND s.fold IS NOT NULL
              AND s.fold = (SELECT a.fold FROM run_items a WHERE a.run_id = ?1 AND a.path = ?3)
              AND s.seen_run_id = ?1
              AND NOT EXISTS (SELECT 1 FROM run_items r WHERE r.run_id = ?1 AND r.path = s.path)
            ORDER BY s.path
            LIMIT ?4)
         UNION ALL
         SELECT path, 0 AS settled FROM (
           SELECT b.path AS path
             FROM run_items b INDEXED BY run_items_fold
            WHERE b.run_id = ?1 AND b.fold IS NOT NULL
              AND b.fold = (SELECT a.fold FROM run_items a WHERE a.run_id = ?1 AND a.path = ?3)
              AND b.action <> 'delete'
            ORDER BY b.path
            LIMIT ?4))
       ORDER BY settled DESC, path
       LIMIT ?4`,
    )
    .bind(runId, jobId, path, limit + 1)
    .all<{ path: string }>();
  return results.map((r) => r.path);
}

/**
 * The SET clause taking a failed transfer item's size out of the run's `bytes_total`, for a
 * counter UPDATE whose `?1` is the run id and `?2` the item's path (`countStmt` of
 * src/engine/transfer-whole.ts, `runsIfSession` of src/engine/transfer-parts.ts). Put it in the
 * statement that adds the item to `files_failed`, so the guard that makes that count exactly-once
 * makes this one exactly-once too. The invariant: a transfer run's `bytes_total` holds the sizes
 * of its done, skipped, pending and active items; a failed item's size is in neither
 * `bytes_total` nor `bytes_done`, so the progress reaches 100 % and nothing failed counts as left.
 * A mirror's delete item (action `delete`) was never in `bytes_total`: it subtracts nothing, as
 * does a path the run does not have (no row: 0, never NULL).
 */
export const LEAVES_TOTAL_SQL =
  "bytes_total = MAX(0, bytes_total - COALESCE((SELECT size FROM run_items " +
  "WHERE run_id = ?1 AND path = ?2 AND action <> 'delete'), 0))";

/**
 * Statements inserting scanned files (folders are ignored) and counting them, for use in
 * `db.batch`: one group per chunk of rows, each a counter UPDATE followed by the INSERT. A path
 * the run already has is left as it is and not counted, so a retried scan page — or two
 * attempts of one step racing — changes and counts nothing twice. The counter runs first and
 * counts exactly the rows its INSERT is about to add (a batch is one transaction), adding them
 * to `files_total` and `bytes_total`; with `error`, to `files_total` and `files_failed` instead:
 * such files are inserted already failed (action copy, status failed) with that message, and a
 * failed file's size is never in `bytes_total` (`LEAVES_TOTAL_SQL`). `folds` gives a row its
 * `fold` (the clash key of goal 8a, src/engine/paths.ts `clashKeyFor`) by path; a path it lacks, or
 * no map, stores NULL. Keep each group in one batch.
 *
 * `unlessSeenBy` (a job id; plan 2026-12-02 "fewer D1 writes", M1): a path whose index entry in
 * that job carries this run's mark (the scan settled it: counted, never an item) is neither
 * inserted nor counted either, so a file ends the scan with a row or a mark, never both, however
 * two attempts listed it. Without it the statements are exactly as before.
 */
export function insertScannedStmts(
  db: D1Database,
  runId: string,
  entries: readonly Entry[],
  error: string | null = null,
  folds?: ReadonlyMap<string, string>,
  unlessSeenBy?: string,
): D1PreparedStatement[][] {
  const files = entries.filter((e) => !e.isDir);
  const groups: D1PreparedStatement[][] = [];
  const failed = error !== null;
  const seen = unlessSeenBy !== undefined;
  // Without a map the fold is a literal NULL: no bind, so the rows a group holds stay as before.
  const withFolds = folds !== undefined;
  const rowSize = 5 + (withFolds ? 1 : 0) + (failed ? 1 : 0);
  // The mark test binds the job id and the run id after the rows.
  const rows = Math.floor((MAX_BINDS - (seen ? 2 : 0)) / rowSize);
  const row = `(?, ?, ?, ?, ?, ${withFolds ? "?" : "NULL"}${failed ? ", 'copy', 'failed', ?" : ""})`;
  const bindsOf = (e: Entry) => [
    runId,
    e.path,
    e.size,
    e.mtime,
    e.validator,
    ...(withFolds ? [folds?.get(e.path) ?? null] : []),
    ...(failed ? [error] : []),
  ];
  for (let i = 0; i < files.length; i += rows) {
    const chunk = files.slice(i, i + rows);
    const jobParam = 2 * chunk.length + 2;
    const unmarked = seen
      ? ` AND NOT EXISTS (SELECT 1 FROM index_entries e WHERE e.job_id = ?${jobParam} AND e.path = n.path AND e.seen_run_id = ?1)`
      : "";
    const fresh = `FROM n WHERE NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = ?1 AND i.path = n.path)${unmarked}`;
    // A failed file counts as failed, and its size stays out of bytes_total.
    const counted = failed
      ? `files_failed = files_failed + (SELECT COUNT(*) ${fresh})`
      : `bytes_total = bytes_total + (SELECT COALESCE(SUM(size), 0) ${fresh})`;
    const columns = `run_id, path, size, mtime, validator, fold${failed ? ", action, status, error" : ""}`;
    // Today's statement, text for text (whitespace included).
    const plainInsert = `INSERT INTO run_items (${columns})
           VALUES ${chunk.map(() => row).join(", ")}
           ON CONFLICT (run_id, path) DO NOTHING`;
    groups.push([
      db
        .prepare(
          `WITH n(path, size) AS (VALUES ${chunk.map((_, k) => `(?${2 * k + 2}, ?${2 * k + 3})`).join(", ")})
           UPDATE runs SET files_total = files_total + (SELECT COUNT(*) ${fresh}), ${counted}
           WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})`,
        )
        .bind(runId, ...chunk.flatMap((e) => [e.path, e.size]), ...(seen ? [unlessSeenBy] : [])),
      seen
        ? db
            .prepare(
              // VALUES rows as a subquery name their columns column1, column2, …: column2 is the path.
              `INSERT INTO run_items (${columns})
               SELECT * FROM (VALUES ${chunk.map(() => row).join(", ")}) AS v
               WHERE NOT EXISTS (SELECT 1 FROM index_entries e WHERE e.job_id = ? AND e.path = v.column2 AND e.seen_run_id = ?)
               ON CONFLICT (run_id, path) DO NOTHING`,
            )
            .bind(...chunk.flatMap(bindsOf), unlessSeenBy, runId)
        : db.prepare(plainInsert).bind(...chunk.flatMap(bindsOf)),
    ]);
  }
  return groups;
}

/**
 * Items the scan records as already skipped (action 'skip', status 'skipped', size 0, `error` a
 * fixed text): links to folders, broken links and special files (src/engine/scan.ts
 * SKIPPED_LINK). For use in `db.batch`, as `insertScannedStmts`: one group per chunk of paths, a
 * counter UPDATE adding to `files_total` and `files_skipped` exactly the rows its INSERT is about
 * to add, then the INSERT. A path the run already has is left as it is and not counted, so a page
 * listed again counts nothing twice. Keep each group in one batch.
 */
export function insertSkippedStmts(
  db: D1Database,
  runId: string,
  paths: readonly string[],
  error: string,
): D1PreparedStatement[][] {
  const unique = [...new Set(paths)];
  const rows = MAX_BINDS - 2; // the run id and the error, then one bind per path
  const groups: D1PreparedStatement[][] = [];
  for (let i = 0; i < unique.length; i += rows) {
    const chunk = unique.slice(i, i + rows);
    const fresh = `FROM n WHERE NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = ?1 AND i.path = n.path)`;
    groups.push([
      db
        .prepare(
          `WITH n(path) AS (VALUES ${chunk.map((_, k) => `(?${k + 2})`).join(", ")})
           UPDATE runs SET files_total = files_total + (SELECT COUNT(*) ${fresh}),
             files_skipped = files_skipped + (SELECT COUNT(*) ${fresh})
           WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})`,
        )
        .bind(runId, ...chunk),
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, error)
           VALUES ${chunk.map((_, k) => `(?1, ?${k + 3}, 0, NULL, NULL, 'skip', 'skipped', ?2)`).join(", ")}
           ON CONFLICT (run_id, path) DO NOTHING`,
        )
        .bind(runId, error, ...chunk),
    ]);
  }
  return groups;
}

/**
 * The counter UPDATE for a plan step, to run in its `db.batch` *before* the decisions it counts:
 * of `skipped` and `failed` (paths), it counts only the items still unplanned — exactly the rows
 * the `planItemStmt`s after it will change, so two attempts of one step racing count each item
 * once. Skipped files add their size to `bytes_done`; failed files take theirs out of
 * `bytes_total` (`LEAVES_TOTAL_SQL`). Null when both lists are empty.
 */
export function countPlannedStmt(
  db: D1Database,
  runId: string,
  skipped: readonly string[],
  failed: readonly string[],
): D1PreparedStatement | null {
  if (skipped.length === 0 && failed.length === 0) return null;
  const unplanned = (list: string) =>
    `FROM run_items WHERE run_id = ?1 AND action = 'pending' AND status = 'pending' AND path IN (SELECT value FROM json_each(${list}))`;
  return db
    .prepare(
      `UPDATE runs SET files_skipped = files_skipped + (SELECT COUNT(*) ${unplanned("?2")}),
         bytes_done = bytes_done + (SELECT COALESCE(SUM(size), 0) ${unplanned("?2")}),
         files_failed = files_failed + (SELECT COUNT(*) ${unplanned("?3")}),
         bytes_total = MAX(0, bytes_total - (SELECT COALESCE(SUM(size), 0) ${unplanned("?3")}))
       WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})`,
    )
    .bind(runId, JSON.stringify(skipped), JSON.stringify(failed));
}

/** Delete items per INSERT (6 binds each; D1 allows 100). */
const DELETION_ROWS = 16;

/**
 * Statements inserting the mirror's delete items (action `delete`; `size` = the copy's size at
 * the destination), for use in one `db.batch`. A path the run already has is left alone, so a
 * repeated plan page inserts nothing twice. No counter: pending and skipped delete items count
 * nowhere (only a deletion's outcome does, src/engine/mirror.ts). `deferred` rows go in already
 * `skipped` with that error; the others `pending`.
 */
export function insertDeletionStmts(
  db: D1Database,
  runId: string,
  rows: readonly { path: string; dstPath: string; size: number; deferred?: string }[],
): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += DELETION_ROWS) {
    const chunk = rows.slice(i, i + DELETION_ROWS);
    stmts.push(
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, dst_path, action, status, error)
           VALUES ${chunk.map(() => "(?, ?, ?, ?, 'delete', ?, ?)").join(", ")}
           ON CONFLICT (run_id, path) DO NOTHING`,
        )
        .bind(
          ...chunk.flatMap((r) => [
            runId,
            r.path,
            r.size,
            r.dstPath,
            r.deferred === undefined ? "pending" : "skipped",
            r.deferred ?? null,
          ]),
        ),
    );
  }
  return stmts;
}

/** What the plan decided for one pending item. */
export interface PlanDecision {
  path: string;
  action: "copy" | "skip";
  status: "pending" | "skipped" | "failed";
  dstPath: string | null;
  error: string | null;
}

/** Records a plan decision, for use in a `db.batch`; only an item still unplanned is changed. */
export function planItemStmt(db: D1Database, runId: string, d: PlanDecision): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE run_items SET action = ?, status = ?, dst_path = ?, error = ?
       WHERE run_id = ? AND path = ? AND action = 'pending' AND status = 'pending'`,
    )
    .bind(d.action, d.status, d.dstPath, d.error, runId, d.path);
}

function inClause(column: string, values: string | readonly string[] | undefined, binds: unknown[]): string | null {
  if (values === undefined) return null;
  const list = typeof values === "string" ? [values] : values;
  if (list.length === 0) return "0";
  const marks = list.map((v) => {
    binds.push(v);
    return "?";
  });
  return `${column} IN (${marks.join(", ")})`;
}

/** Up to `limit` items of the run matching `filter`, by path. */
export async function nextItems(db: D1Database, runId: string, filter: ItemFilter, limit: number): Promise<RunItem[]> {
  const binds: unknown[] = [runId];
  const where = ["run_id = ?"];
  for (const clause of [inClause("status", filter.status, binds), inClause("action", filter.action, binds)]) {
    if (clause !== null) where.push(clause);
  }
  binds.push(limit);
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM run_items WHERE ${where.join(" AND ")} ORDER BY path LIMIT ?`)
    .bind(...binds)
    .all<DbRow>();
  return results.map(toItem);
}

/**
 * Up to `limit` items of the run matching `where` (an SQL condition on `run_items` columns whose
 * `?` placeholders take `binds`), in `orderBy` order (default: path), skipping `offset`. For the
 * engine's own queries: `where` and `orderBy` must be constant SQL, never built from input.
 */
export async function selectItems(
  db: D1Database,
  runId: string,
  q: { where: string; binds?: readonly unknown[]; orderBy?: string; limit: number; offset?: number },
): Promise<RunItem[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM run_items WHERE run_id = ? AND (${q.where})
       ORDER BY ${q.orderBy ?? "path"} LIMIT ? OFFSET ?`,
    )
    .bind(runId, ...(q.binds ?? []), q.limit, q.offset ?? 0)
    .all<DbRow>();
  return results.map(toItem);
}

/** Sets the patched columns of one item. Returns false when the item does not exist. */
export async function updateItem(db: D1Database, runId: string, path: string, patch: ItemPatch): Promise<boolean> {
  const sets: string[] = [];
  const binds: unknown[] = [];
  for (const [key, column] of Object.entries(PATCH_COLUMNS) as [keyof ItemPatch, string][]) {
    if (!Object.hasOwn(patch, key) || patch[key] === undefined) continue;
    sets.push(`${column} = ?`);
    binds.push(patch[key]);
  }
  if (sets.length === 0) {
    const row = await db.prepare("SELECT 1 FROM run_items WHERE run_id = ? AND path = ?").bind(runId, path).first();
    return row !== null;
  }
  const res = await db
    .prepare(`UPDATE run_items SET ${sets.join(", ")} WHERE run_id = ? AND path = ?`)
    .bind(...binds, runId, path)
    .run();
  return res.meta.changes === 1;
}

/**
 * One page of the run's items by path (only those with `status` and `action`, when given),
 * after `cursor` (the last path of the previous page). `cursor` in the result is set when more
 * items may follow.
 */
export async function listItems(
  db: D1Database,
  runId: string,
  opts: { status?: ItemStatus; action?: ItemAction; cursor?: string; limit: number },
): Promise<{ items: RunItem[]; cursor?: string }> {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw new RangeError("listItems: limit must be at least 1");
  const binds: unknown[] = [runId];
  const where = ["run_id = ?"];
  if (opts.status !== undefined) {
    where.push("status = ?");
    binds.push(opts.status);
  }
  if (opts.action !== undefined) {
    where.push("action = ?");
    binds.push(opts.action);
  }
  if (opts.cursor !== undefined) {
    where.push("path > ?");
    binds.push(opts.cursor);
  }
  binds.push(opts.limit + 1);
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM run_items WHERE ${where.join(" AND ")} ORDER BY path LIMIT ?`)
    .bind(...binds)
    .all<DbRow>();
  const items = results.slice(0, opts.limit).map(toItem);
  return results.length > opts.limit ? { items, cursor: items[items.length - 1]!.path } : { items };
}

/**
 * One page of the run's items by path, as listItems, for the API. `afterId` is the row id of the
 * previous page's last item: the row is read with `WHERE rowid = ?1 AND run_id = ?2` and the page
 * continues after its path. null when no such row is in this run (another run's id, a pruned row).
 * `nextId` (the last item's row id) is set when more items may follow.
 */
export async function listItemsPage(
  db: D1Database,
  runId: string,
  opts: { status?: ItemStatus; action?: ItemAction; afterId?: number; limit: number },
): Promise<{ items: RunItem[]; nextId?: number } | null> {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw new RangeError("listItemsPage: limit must be at least 1");
  const binds: unknown[] = [runId];
  const where = ["run_id = ?"];
  if (opts.afterId !== undefined) {
    if (!Number.isSafeInteger(opts.afterId) || opts.afterId < 0) {
      throw new RangeError("listItemsPage: afterId must be a non-negative integer");
    }
    const row = await db
      .prepare("SELECT path FROM run_items WHERE rowid = ?1 AND run_id = ?2")
      .bind(opts.afterId, runId)
      .first<{ path: string }>();
    if (row === null) return null;
    where.push("path > ?");
    binds.push(row.path);
  }
  if (opts.status !== undefined) {
    where.push("status = ?");
    binds.push(opts.status);
  }
  if (opts.action !== undefined) {
    where.push("action = ?");
    binds.push(opts.action);
  }
  binds.push(opts.limit + 1);
  const { results } = await db
    .prepare(`SELECT rowid AS row_id, ${COLUMNS} FROM run_items WHERE ${where.join(" AND ")} ORDER BY path LIMIT ?`)
    .bind(...binds)
    .all<DbRow & { row_id: number }>();
  const page = results.slice(0, opts.limit);
  const items = page.map(toItem);
  return results.length > opts.limit ? { items, nextId: page[page.length - 1]!.row_id } : { items };
}
