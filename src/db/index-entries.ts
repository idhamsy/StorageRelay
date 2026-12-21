/**
 * The `index_entries` table: per job, what each source file (path relative to the job's source
 * folder) looked like when it was last copied or adopted, and where its copy lives. It is the
 * incremental-sync memory the plan compares a scan against.
 *
 * `repair` (migration 0011) is 1 when a verify run found the entry's live copy missing or damaged
 * (shared/verify-findings.ts REPAIR_CODES; set in `advanceVerify`, src/db/verify.ts): the plan
 * then copies the file again, whatever the rest of the entry says. Only a successful copy clears
 * it (`upsertEntryStmt`), or the row's removal; a later verify never does. Only the plan reads
 * it (`getEntries`); `getEntry`, `entriesAfter` and `IndexEntry` leave it out.
 *
 * Migration 0019 (plan 2026-12-02 "fewer D1 writes"): `seen_run_id` is the run whose scan last
 * found the file unchanged and settled it without a run item (only `= this run` is ever tested;
 * in no index; written by `markSeenStmts`, which the scan runs, src/engine/scan.ts; read by the
 * mirror phase, the decrypt guard, Ruling 7's count and the plan's clash lookup), and `fold` the
 * clash key of the entry's destination path on jobs whose names can clash (NULL elsewhere, and on
 * entries written before it; the scan stores it then, `backfillFoldStmts`, and settles a file of
 * such a job only when its entry stores its key and no other entry does, `sharedFolds`). `getEntries` reads both, `getEntry`
 * the first (the mirror's last check before a deletion).
 *
 * The mirror (plan 2026-12-04 Ruling 17) reads the `fold` of *other* entries of the job, never the
 * key of the entry it is about to delete: `entriesSharingCopy` tells whether another entry stores
 * the key of a delete item's copy (computed from the item's destination path, so an entry with a
 * NULL key is protected too), and `removeSharedEntryStmt` removes an entry whose copy an entry
 * that stays still names. `getEntry` and StoredEntry still leave `fold` out.
 */
import type { Subkeys } from "@storagerelay/crypto";
import type { Transform } from "./jobs.js";
import { ACTIVE_STATUS_SQL, MIRROR_SETTLED } from "./runs.js";

export interface IndexEntry {
  jobId: string;
  path: string;
  size: number;
  mtime: number | null;
  validator: string | null;
  dstPath: string;
  dstSize: number;
  lastRunId: string;
  /**
   * Encrypt jobs: the key id (fingerprint, FORMAT.md §2.2) of the MASTER_KEY the copy was made
   * under. Null for plain and decrypt copies, and for rows from before migration 0005.
   */
  keyId: string | null;
}

/** An entry as `getEntry` reads it: with the run that last settled it unchanged (`seen_run_id`), or null. */
export interface StoredEntry extends IndexEntry {
  seenRunId: string | null;
}

/**
 * An entry as the plan and the scan read it: `repair` is true when a verify run found its live
 * copy missing or damaged; `seenRunId` as in StoredEntry; `fold` the clash key it stores, or null.
 */
export interface PlannedEntry extends StoredEntry {
  repair: boolean;
  fold: string | null;
}

/** The key id an index entry records for a copy made now by a `transform` job (see `keyId`). */
export const copyKeyId = (transform: Transform, subkeys: Subkeys): string | null =>
  transform === "encrypt" ? subkeys.fingerprint : null;

interface DbRow {
  job_id: string;
  path: string;
  size: number;
  mtime: number | null;
  validator: string | null;
  dst_path: string;
  dst_size: number;
  last_run_id: string;
  key_id: string | null;
}

const COLUMNS = "job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id";

const toEntry = (r: DbRow): IndexEntry => ({
  jobId: r.job_id,
  path: r.path,
  size: r.size,
  mtime: r.mtime,
  validator: r.validator,
  dstPath: r.dst_path,
  dstSize: r.dst_size,
  lastRunId: r.last_run_id,
  keyId: r.key_id,
});

export async function getEntry(db: D1Database, jobId: string, path: string): Promise<StoredEntry | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS}, seen_run_id FROM index_entries WHERE job_id = ? AND path = ?`)
    .bind(jobId, path)
    .first<DbRow & { seen_run_id: string | null }>();
  return row === null ? null : { ...toEntry(row), seenRunId: row.seen_run_id };
}

/**
 * The clash key a new entry stores: the `fold` of the item of run `?10` at path `?2` (NULL when
 * the run has no such item, or the item none). Ruling 6 of plan 2026-12-02 "fewer D1 writes": it
 * goes in the INSERT's values only, never in `DO UPDATE SET` (the key depends on the path alone;
 * rewriting it would touch index_entries_fold on every re-copy). Shared with `claimedEntryStmt`
 * (src/engine/transfer-whole.ts).
 */
export const ITEM_FOLD_SQL = "(SELECT fold FROM run_items WHERE run_id = ?10 AND path = ?2)";

/**
 * The statement `upsertEntry` runs, for use inside a `db.batch`; `runId` is the run recording it
 * (a new row takes the clash key of that run's item, ITEM_FOLD_SQL). A new row gets `repair` 0
 * (the column default); a replaced one has it set back to 0: the copy it records is a good one.
 * A replaced row keeps its `fold` and its `seen_run_id`: neither is ever written here.
 */
export function upsertEntryStmt(db: D1Database, e: IndexEntry, runId: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO index_entries (${COLUMNS}, fold) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ${ITEM_FOLD_SQL})
       ON CONFLICT (job_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
         validator = excluded.validator, dst_path = excluded.dst_path, dst_size = excluded.dst_size,
         last_run_id = excluded.last_run_id, key_id = excluded.key_id, repair = 0`,
    )
    .bind(e.jobId, e.path, e.size, e.mtime, e.validator, e.dstPath, e.dstSize, e.lastRunId, e.keyId, runId);
}

/** Creates or replaces the entry of (`e.jobId`, `e.path`), recorded by `runId` (default: `e.lastRunId`). */
export async function upsertEntry(db: D1Database, e: IndexEntry, runId: string = e.lastRunId): Promise<void> {
  await upsertEntryStmt(db, e, runId).run();
}

/**
 * How many entries the job's index holds; with `exceptRunId`, only those last written by other
 * runs (so a run can tell whether the index was empty before it started).
 */
export async function countEntries(db: D1Database, jobId: string, exceptRunId?: string): Promise<number> {
  const row =
    exceptRunId === undefined
      ? await db.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ?").bind(jobId).first<{ n: number }>()
      : await db
          .prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ? AND last_run_id <> ?")
          .bind(jobId, exceptRunId)
          .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Whether the job's index holds any entry last written by a run other than `exceptRunId`. */
export async function hasEntries(db: D1Database, jobId: string, exceptRunId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS one FROM index_entries WHERE job_id = ? AND last_run_id <> ? LIMIT 1")
    .bind(jobId, exceptRunId)
    .first();
  return row !== null;
}

/** D1 binds at most 100 parameters per statement. */
const LOOKUP_PATHS = 99;

/** A row of `index_entries` with the columns a PlannedEntry needs. */
type PlannedRow = DbRow & { repair: number; seen_run_id: string | null; fold: string | null };

const plannedOf = (r: PlannedRow): PlannedEntry => ({
  ...toEntry(r),
  seenRunId: r.seen_run_id,
  repair: r.repair === 1,
  fold: r.fold,
});

/** The job's entries for `paths` that exist, by path, with their `repair` flag, `seenRunId` and `fold`. */
export async function getEntries(db: D1Database, jobId: string, paths: readonly string[]): Promise<Map<string, PlannedEntry>> {
  const out = new Map<string, PlannedEntry>();
  for (let i = 0; i < paths.length; i += LOOKUP_PATHS) {
    const chunk = paths.slice(i, i + LOOKUP_PATHS);
    const { results } = await db
      .prepare(
        `SELECT ${COLUMNS}, repair, seen_run_id, fold FROM index_entries WHERE job_id = ? AND path IN (${chunk.map(() => "?").join(", ")})`,
      )
      .bind(jobId, ...chunk)
      .all<PlannedRow>();
    for (const r of results) out.set(r.path, plannedOf(r));
  }
  return out;
}

/** An index entry with its row id (the paging cursor of a verify run). */
export interface IndexRow extends IndexEntry {
  id: number;
}

/**
 * Up to `limit` entries of the job with a row id above `afterId`, by row id. `index_entries_job`
 * (job_id alone, so ordered by job_id then rowid) makes each page a range seek.
 */
export async function entriesAfter(db: D1Database, jobId: string, afterId: number, limit: number): Promise<IndexRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("entriesAfter: limit must be at least 1");
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new RangeError("entriesAfter: afterId must be a non-negative integer");
  const { results } = await db
    .prepare(`SELECT rowid AS id, ${COLUMNS} FROM index_entries WHERE job_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
    .bind(jobId, afterId, limit)
    .all<DbRow & { id: number }>();
  return results.map((r) => ({ ...toEntry(r), id: r.id }));
}

/** How many entries the job's index holds and the stored bytes of their copies. */
export async function sumEntries(db: D1Database, jobId: string): Promise<{ files: number; bytes: number }> {
  const row = await db
    .prepare("SELECT COUNT(*) AS files, COALESCE(SUM(dst_size), 0) AS bytes FROM index_entries WHERE job_id = ?")
    .bind(jobId)
    .first<{ files: number; bytes: number }>();
  return { files: row?.files ?? 0, bytes: row?.bytes ?? 0 };
}

// ------------------------------------------------- entries seen by a run (plan 2026-12-02)

/**
 * Path bytes (UTF-8) one mark group binds at most, past its first path: the same bound as a plan
 * step's (PLAN_PATH_BYTES, src/engine/plan.ts; D1 caps one bound value at 2 MB, and JSON
 * escaping can grow a path up to 6 times).
 */
export const SEEN_PATH_BYTES = 256 * 1024;

/**
 * Paths one chunk holds at most, whatever their length (final review I2 of plan 2026-12-02): a
 * chunk is cut at SEEN_PATH_BYTES or at SEEN_PATHS paths, whichever comes first.
 *
 * - Memory: the Worker has 128 MB per isolate, and one very large single-page folder (the
 *   README's limit is about 50,000 entries) already holds its listing and one entry per file for
 *   the whole wave. A lookup's result is held twice while it is read (D1's JSON text and its row
 *   objects); with encrypted names a row (path, destination path, validator, key id, mark, key)
 *   is well under 1 KB, so a chunk of 5,000 rows stays under about 10 MB even counted twice. By
 *   bytes alone, short names (about 10 bytes each) would fill SEEN_PATH_BYTES with about 25,000
 *   paths: one result five times as large, held at once.
 * - D1: one mark then changes, and one lookup returns, at most 5,000 rows, each a primary-key
 *   seek: far below D1's 30 s per query. The bound JSON array stays under D1's 2 MB per value
 *   with any names: SEEN_PATH_BYTES × 6 (escaping) plus 3 bytes per path (quotes and a comma)
 *   is under 1.6 MB.
 * - Subrequests: one lookup per 5,000 listed files (a 50,000-file page makes 10), and a mark group
 *   is 2 statements of a batch: far inside the instance's 10,000,000.
 */
export const SEEN_PATHS = 5_000;

const utf8 = new TextEncoder();

/**
 * `items` in chunks of at most SEEN_PATH_BYTES (each item's `bytesOf`) and at most SEEN_PATHS
 * items (never fewer than one item).
 */
function chunksOf<T>(items: Iterable<T>, bytesOf: (item: T) => number): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const n = bytesOf(item);
    if (chunk.length > 0 && (bytes + n > SEEN_PATH_BYTES || chunk.length >= SEEN_PATHS)) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(item);
    bytes += n;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/**
 * `paths` without repeats, in chunks of at most SEEN_PATH_BYTES and at most SEEN_PATHS paths
 * (never fewer than one path).
 */
function pathChunks(paths: readonly string[]): string[][] {
  return chunksOf(new Set(paths), (p) => utf8.encode(p).length);
}

/** How many chunks (`pathChunks`) `paths` makes: the queries `sharedFolds` or `markedPaths` makes for them. */
export const seenChunks = (paths: readonly string[]): number => pathChunks(paths).length;

/**
 * P(t), the one predicate of the mark and of its counter (?1 the run id, ?2 the job id, ?3 a JSON
 * array of paths), on the index entry `t`: one of the group's paths in this job, not yet marked
 * by this run, with no item of the run at its path, and the run is this job's active run (C1:
 * only the job's one active run ever writes the job's marks, so a late attempt of a finished
 * run changes nothing, whatever run came after it).
 */
const seenPredicate = (t: string) =>
  `${t}.job_id = ?2 AND ${t}.path IN (SELECT value FROM json_each(?3)) AND ${t}.seen_run_id IS NOT ?1
   AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = ?1 AND i.path = ${t}.path)
   AND EXISTS (SELECT 1 FROM runs r WHERE r.id = ?1 AND r.job_id = ?2 AND r.status IN (${ACTIVE_STATUS_SQL}))`;

/** One group of `markSeenStmts`: the counter, then the mark; `paths` the paths it intends to mark. */
export interface SeenGroup {
  paths: string[];
  stmts: [D1PreparedStatement, D1PreparedStatement];
}

/**
 * The statements with which the scan settles unchanged files (plan 2026-12-02 "fewer D1 writes",
 * Rulings 1 to 3 and 9): one group per chunk of `paths` (SEEN_PATH_BYTES or SEEN_PATHS; a path
 * given twice counts once), each a counter UPDATE on the run and then the mark, both under
 * `seenPredicate`. Keep each group in one batch (a batch is one transaction): the counter counts, in SQL, exactly
 * the entries the mark after it is about to change, so a page listed again or two attempts racing
 * count nothing twice. The counter adds them to `files_total`, `files_skipped` and
 * `files_unchanged`, their sizes to `bytes_total` and `bytes_unchanged`, and to `bytes_done` too
 * once the run has gone on to planning or later (the move to planning credits `bytes_unchanged`
 * itself, Ruling 9; a run `cancelling` is credited nothing, so a run cancelled while scanning
 * stays at 0 %, at the price of a late attempt during a cancel from a later phase); the first
 * count also sets `mirror_state` MIRROR_SETTLED when it is NULL (Ruling 12). It writes nothing
 * when there is nothing to count. The mark sets `seen_run_id` (in no index: one row written per
 * entry). A mark whose `meta.changes` is below its group's `paths.length` fell short (I1). Most
 * often that is a replay: the entries already carry this run's mark (a page listed again, a
 * retried step, two attempts racing). Otherwise: a path without an entry, a path the run has a
 * row for, or the run no longer active. `markedPaths` then tells which paths carry the mark.
 */
export function markSeenStmts(db: D1Database, runId: string, jobId: string, paths: readonly string[]): SeenGroup[] {
  return pathChunks(paths).map((chunk) => {
    const json = JSON.stringify(chunk);
    const counter = db
      .prepare(
        `UPDATE runs SET files_total = files_total + c.n, files_skipped = files_skipped + c.n,
           files_unchanged = files_unchanged + c.n, bytes_total = bytes_total + c.b,
           bytes_unchanged = bytes_unchanged + c.b,
           bytes_done = bytes_done + CASE WHEN status IN ('queued', 'scanning', 'cancelling') THEN 0 ELSE c.b END,
           mirror_state = CASE WHEN mirror_state IS NULL THEN '${MIRROR_SETTLED}' ELSE mirror_state END
         FROM (SELECT COUNT(*) AS n, COALESCE(SUM(e.size), 0) AS b FROM index_entries e WHERE ${seenPredicate("e")}) AS c
         WHERE runs.id = ?1 AND runs.job_id = ?2 AND runs.status IN (${ACTIVE_STATUS_SQL}) AND c.n > 0`,
      )
      .bind(runId, jobId, json);
    const mark = db
      .prepare(`UPDATE index_entries SET seen_run_id = ?1 WHERE ${seenPredicate("index_entries")}`)
      .bind(runId, jobId, json);
    return { paths: chunk, stmts: [counter, mark] };
  });
}

/** Of `paths`, those whose entry in the job carries run `runId`'s mark (one query per chunk). */
export async function markedPaths(db: D1Database, jobId: string, runId: string, paths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const chunk of pathChunks(paths)) {
    const { results } = await db
      .prepare("SELECT path FROM index_entries WHERE job_id = ?1 AND path IN (SELECT value FROM json_each(?3)) AND seen_run_id = ?2")
      .bind(jobId, runId, JSON.stringify(chunk))
      .all<{ path: string }>();
    for (const r of results) out.add(r.path);
  }
  return out;
}

/** How many of the job's entries carry run `runId`'s mark (Ruling 7's count): through index_entries_job. */
export async function countSeen(db: D1Database, jobId: string, runId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM index_entries INDEXED BY index_entries_job WHERE job_id = ? AND seen_run_id = ?")
    .bind(jobId, runId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/**
 * Statements storing the clash key `fold` of each entry of `pairs` where the stored one differs
 * (NULL on entries made before migration 0019, or a changed `clashKey`): a primary-key seek
 * each, for use in a `db.batch`. The key depends on the path alone, so a repeated or late
 * statement is harmless.
 */
export function backfillFoldStmts(db: D1Database, jobId: string, pairs: readonly { path: string; fold: string }[]): D1PreparedStatement[] {
  const stmt = db.prepare("UPDATE index_entries SET fold = ?3 WHERE job_id = ?1 AND path = ?2 AND fold IS NOT ?3");
  return pairs.map((p) => stmt.bind(jobId, p.path, p.fold));
}

/**
 * The `fold` migration 0020 gives an entry that had none (written before migration 0019) on a job
 * to a WebDAV or SFTP destination whose names can clash (F2): not a key (`clashKey` lower-cases
 * every ASCII letter, so no key holds an upper-case one), so it matches no file's key. The plan
 * replaces it with the entry's key (`pendingFolds`) before it looks for a held twin.
 */
export const FOLD_PENDING = "PENDING";

/** Entries `pendingFolds` reads at most per call. */
export const PENDING_FOLDS_PAGE = 500;

/**
 * Up to `limit` of the job's entries whose fold is FOLD_PENDING, with their destination paths,
 * through index_entries_fold by (job_id, fold): one seek, and nothing read once there are none.
 */
export async function pendingFolds(
  db: D1Database,
  jobId: string,
  limit: number = PENDING_FOLDS_PAGE,
): Promise<{ path: string; dstPath: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT path, dst_path AS dstPath FROM index_entries INDEXED BY index_entries_fold
        WHERE job_id = ?1 AND fold IS NOT NULL AND fold = ?2 LIMIT ?3`,
    )
    .bind(jobId, FOLD_PENDING, limit)
    .all<{ path: string; dstPath: string }>();
  return results;
}

/** Of `folds`, those that more than one entry of the job stores, found through index_entries_fold. */
export async function sharedFolds(db: D1Database, jobId: string, folds: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const chunk of pathChunks(folds)) {
    const { results } = await db
      .prepare(
        `SELECT fold FROM index_entries INDEXED BY index_entries_fold
          WHERE job_id = ?1 AND fold IS NOT NULL AND fold IN (SELECT value FROM json_each(?2))
          GROUP BY fold HAVING COUNT(*) > 1`,
      )
      .bind(jobId, JSON.stringify(chunk))
      .all<{ fold: string }>();
    for (const r of results) out.add(r.fold);
  }
  return out;
}

/** A delete item's source path and the key of its copy (`entriesSharingCopy`). */
export interface CopyKey {
  path: string;
  fold: string;
}

/**
 * `entriesSharingCopy`'s query (?1 the job id, ?2 a JSON array of [path, key] pairs): the paths
 * of the pairs whose key another entry of the job (`o.path <>` the pair's path) stores. The other
 * entries are found through index_entries_fold by (job_id, fold), pinned with `INDEXED BY` as
 * `sharedFolds` and `clashLookupSql` pin theirs (src/db/items.ts: left to estimates, without
 * ANALYZE statistics, SQLite may take the primary key's job_id range and read every entry of the
 * job); `o.fold IS NOT NULL` is the term the partial index needs.
 */
const ENTRIES_SHARING_COPY_SQL = `SELECT json_extract(j.value, '$[0]') AS path
  FROM json_each(?2) j
 WHERE EXISTS (SELECT 1 FROM index_entries o INDEXED BY index_entries_fold
                WHERE o.job_id = ?1 AND o.fold IS NOT NULL AND o.fold = json_extract(j.value, '$[1]')
                  AND o.path <> json_extract(j.value, '$[0]'))`;

/**
 * Of `pairs` (a delete item's source path and the key of its copy, `clashKeyFor` of its
 * destination path; plan 2026-12-04 Ruling 17), the paths whose key another entry of the job
 * stores: that entry names the same copy. The asked path's own entry is not read, so an entry
 * whose key is NULL (written before migration 0019, or when the job's names could not clash) is
 * answered like any other; another entry whose key is NULL is not seen (the scan back-fills the
 * key of every file with an entry that it lists, `backfillFoldStmts`, before it records the file).
 * One query per chunk (SEEN_PATH_BYTES of path and key, or SEEN_PATHS pairs).
 */
export async function entriesSharingCopy(db: D1Database, jobId: string, pairs: readonly CopyKey[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const chunk of chunksOf(pairs, (p) => utf8.encode(p.path).length + utf8.encode(p.fold).length)) {
    const { results } = await db
      .prepare(ENTRIES_SHARING_COPY_SQL)
      .bind(jobId, JSON.stringify(chunk.map((p) => [p.path, p.fold])))
      .all<{ path: string }>();
    for (const r of results) out.add(r.path);
  }
  return out;
}

/**
 * The statement that removes the job's entry at `path` whose copy is at `dstPath` and whose key is
 * `fold` (plan 2026-12-04 Ruling 17), only when another entry of the job stores that key and stays:
 * its file is at the source in run `runId` (the run marked it, or has an item at its path that is
 * not a deletion), or its path sorts after `path` (code-point order). So of several entries of
 * one copy whose files are all gone, the last in path order keeps its entry and the copy is never
 * left without an entry naming it; once the others are removed, its deletion is an ordinary one.
 * An entry that names another destination path now is never removed. For use in a `db.batch`;
 * repeating it is harmless. The deleted row is found by the primary key, the other entry through
 * index_entries_fold (pinned, `o.fold IS NOT NULL` as in ENTRIES_SHARING_COPY_SQL) and the run's
 * item by the primary key of run_items.
 */
export function removeSharedEntryStmt(
  db: D1Database,
  jobId: string,
  runId: string,
  path: string,
  dstPath: string,
  fold: string,
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM index_entries
        WHERE job_id = ?1 AND path = ?3 AND dst_path = ?4
          AND EXISTS (
            SELECT 1 FROM index_entries o INDEXED BY index_entries_fold
             WHERE o.job_id = ?1 AND o.fold IS NOT NULL AND o.fold = ?5 AND o.path <> ?3
               AND (o.path > ?3 OR o.seen_run_id = ?2
                    OR EXISTS (SELECT 1 FROM run_items i
                                WHERE i.run_id = ?2 AND i.path = o.path AND i.action <> 'delete')))`,
    )
    .bind(jobId, runId, path, dstPath, fold);
}

/**
 * An entry as the scan's lookup reads it (`scanLookup`): a PlannedEntry without its job id (the
 * caller's) and without the run that last wrote it, which no rule of the scan reads (final review
 * I2 of plan 2026-12-02: two ids fewer per listed file held for the whole wave).
 */
export type LookupEntry = Omit<PlannedEntry, "jobId" | "lastRunId">;

/**
 * `scanLookup`'s query (?1 run id, ?2 job id, ?3 a JSON array of paths). `dst_path` is NOT NULL
 * in index_entries: NULL here means the path has no entry. Exported for its query-plan test.
 */
export const SCAN_LOOKUP_SQL = `SELECT j.value AS path,
       EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = ?1 AND i.path = j.value) AS present,
       e.size, e.mtime, e.validator, e.dst_path, e.dst_size, e.key_id, e.repair, e.seen_run_id, e.fold
  FROM json_each(?3) j LEFT JOIN index_entries e ON e.job_id = ?2 AND e.path = j.value`;

/** A row of SCAN_LOOKUP_SQL: the entry's columns are NULL when the path has none. */
type LookupRow = { path: string; present: number; dst_path: string | null } & Omit<
  PlannedRow,
  "job_id" | "path" | "last_run_id" | "dst_path"
>;

/**
 * The scan's one lookup per wave when it may settle files (plan 2026-12-02, Task 6): for each of
 * `paths` (relative to the source folder), whether run `runId` has an item for it (`present`,
 * as `existingPaths` answers) and the job's index entry for it (`entries`, as `getEntries`
 * answers, less the job id and the last run: LookupEntry). One query per chunk of paths
 * (`pathChunks`: SEEN_PATH_BYTES or SEEN_PATHS; `queries`): the paths as one JSON array, each
 * item and entry found by its primary key.
 */
export async function scanLookup(
  db: D1Database,
  runId: string,
  jobId: string,
  paths: readonly string[],
): Promise<{ present: Set<string>; entries: Map<string, LookupEntry>; queries: number }> {
  const present = new Set<string>();
  const entries = new Map<string, LookupEntry>();
  let queries = 0;
  for (const chunk of pathChunks(paths)) {
    queries++;
    const { results } = await db.prepare(SCAN_LOOKUP_SQL).bind(runId, jobId, JSON.stringify(chunk)).all<LookupRow>();
    for (const r of results) {
      if (r.present === 1) present.add(r.path);
      if (r.dst_path === null) continue;
      entries.set(r.path, {
        path: r.path,
        size: r.size,
        mtime: r.mtime,
        validator: r.validator,
        dstPath: r.dst_path,
        dstSize: r.dst_size,
        keyId: r.key_id,
        seenRunId: r.seen_run_id,
        repair: r.repair === 1,
        fold: r.fold,
      });
    }
  }
  return { present, entries, queries };
}
