/**
 * The `file_versions` table: one row per previous version of a file kept at the destination
 * (src/engine/versions.ts). A row is unique per (job, path, run): the version's name carries the
 * run's `created_at`, so a retried step makes the same row again and it is ignored.
 *
 * Pruning is two-phase: `markExpiredVersions` flags the rows past the job's limits in one
 * statement, then the engine deletes their objects page by page (`expiredVersions`) and drops
 * each page's rows (`deleteVersionsStmt`) once the objects are gone.
 */

export type VersionReason = "replaced" | "deleted";

export interface FileVersion {
  id: number;
  jobId: string;
  /** Relative to the job's source folder, as `index_entries.path`. */
  path: string;
  /** Where the live copy was at the destination. */
  dstPath: string;
  /** Where the version is at the destination. */
  versionPath: string;
  size: number;
  validator: string | null;
  reason: VersionReason;
  /** The `created_at` of the run that kept it (ms), also the time in `versionPath`. */
  createdAt: number;
  runId: string;
  /** Past the job's limits; its object is about to be deleted. */
  expired: boolean;
}

interface DbRow {
  id: number;
  job_id: string;
  path: string;
  dst_path: string;
  version_path: string;
  size: number;
  validator: string | null;
  reason: VersionReason;
  created_at: number;
  run_id: string;
  expired: number;
}

const COLUMNS = "id, job_id, path, dst_path, version_path, size, validator, reason, created_at, run_id, expired";

const toVersion = (r: DbRow): FileVersion => ({
  id: r.id,
  jobId: r.job_id,
  path: r.path,
  dstPath: r.dst_path,
  versionPath: r.version_path,
  size: r.size,
  validator: r.validator,
  reason: r.reason,
  createdAt: r.created_at,
  runId: r.run_id,
  expired: r.expired !== 0,
});

/** Most ids `deleteVersionsStmt` takes: D1 binds at most 100 parameters per statement. */
export const MAX_DELETE_IDS = 99;

/**
 * Records a kept version, for use in a `db.batch`. A row for the same (job, path, run) already
 * there is left as it is (a retried step), so its result's `meta.changes` is 0.
 */
export function insertVersionStmt(db: D1Database, v: Omit<FileVersion, "id" | "expired">): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, validator, reason, created_at, run_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (job_id, path, run_id) DO NOTHING`,
    )
    .bind(v.jobId, v.path, v.dstPath, v.versionPath, v.size, v.validator, v.reason, v.createdAt, v.runId);
}

/** The versions of `path` in job `jobId`, newest first (expired ones included). */
export async function listVersions(db: D1Database, jobId: string, path: string): Promise<FileVersion[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM file_versions WHERE job_id = ? AND path = ? ORDER BY created_at DESC, id DESC`)
    .bind(jobId, path)
    .all<DbRow>();
  return results.map(toVersion);
}

/**
 * Marks as expired, in one statement, every version of the job that is older than `cutoffMs`
 * (when given) or lies beyond the newest `keep` of its path. Already expired rows are not
 * counted again, so a repeated call returns 0. Returns the number of rows marked.
 */
export async function markExpiredVersions(
  db: D1Database,
  jobId: string,
  keep: number,
  cutoffMs: number | null,
): Promise<number> {
  // keep 0 would expire every version of the job; keep_versions = 0 must never prune (callers skip it).
  if (!Number.isSafeInteger(keep) || keep < 1) throw new RangeError("markExpiredVersions: keep must be a positive integer");
  if (cutoffMs !== null && !Number.isSafeInteger(cutoffMs)) {
    throw new RangeError("markExpiredVersions: cutoffMs must be an integer or null");
  }
  const res = await db
    .prepare(
      `UPDATE file_versions SET expired = 1 WHERE job_id = ?1 AND expired = 0 AND (created_at < ?2 OR id IN (
         SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY path ORDER BY created_at DESC, id DESC) AS n
                         FROM file_versions WHERE job_id = ?1) WHERE n > ?3))`,
    )
    .bind(jobId, cutoffMs ?? 0, keep)
    .run();
  return res.meta.changes;
}

/** Up to `limit` expired versions of the job with an id above `afterId`, by id. */
export async function expiredVersions(
  db: D1Database,
  jobId: string,
  afterId: number,
  limit: number,
): Promise<FileVersion[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("expiredVersions: limit must be at least 1");
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM file_versions WHERE job_id = ? AND expired = 1 AND id > ? ORDER BY id LIMIT ?`)
    .bind(jobId, afterId, limit)
    .all<DbRow>();
  return results.map(toVersion);
}

/** Deletes the rows `ids` (1 to MAX_DELETE_IDS of them), for use in a `db.batch`. */
export function deleteVersionsStmt(db: D1Database, ids: readonly number[]): D1PreparedStatement {
  if (ids.length < 1 || ids.length > MAX_DELETE_IDS) {
    throw new RangeError(`deleteVersionsStmt: takes 1 to ${MAX_DELETE_IDS} ids`);
  }
  return db.prepare(`DELETE FROM file_versions WHERE id IN (${ids.map(() => "?").join(", ")})`).bind(...ids);
}

/**
 * Up to `limit` versions of the job that are not expired, by id: those above `afterId`, oldest
 * first; with `newestFirst`, those below `afterId` (0: from the newest), newest first. With
 * `reason`, only versions kept for that reason. `file_versions_job` (job_id, id) serves both orders.
 */
export async function versionsAfter(
  db: D1Database,
  jobId: string,
  afterId: number,
  limit: number,
  opts: { reason?: VersionReason; newestFirst?: boolean } = {},
): Promise<FileVersion[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("versionsAfter: limit must be at least 1");
  if (!Number.isSafeInteger(afterId) || afterId < 0) throw new RangeError("versionsAfter: afterId must be a non-negative integer");
  const binds: unknown[] = [jobId];
  const where = ["job_id = ?", "expired = 0"];
  if (opts.newestFirst === true) {
    if (afterId > 0) {
      where.push("id < ?");
      binds.push(afterId);
    }
  } else {
    where.push("id > ?");
    binds.push(afterId);
  }
  if (opts.reason !== undefined) {
    where.push("reason = ?");
    binds.push(opts.reason);
  }
  binds.push(limit);
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM file_versions WHERE ${where.join(" AND ")}
       ORDER BY id ${opts.newestFirst === true ? "DESC" : "ASC"} LIMIT ?`,
    )
    .bind(...binds)
    .all<DbRow>();
  return results.map(toVersion);
}

/** How many versions of the job are not expired, and their stored bytes. */
export async function sumVersions(db: D1Database, jobId: string): Promise<{ files: number; bytes: number }> {
  const row = await db
    .prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM file_versions WHERE job_id = ? AND expired = 0")
    .bind(jobId)
    .first<{ files: number; bytes: number }>();
  return { files: row?.files ?? 0, bytes: row?.bytes ?? 0 };
}

/** Most rows `versionsOfIndexPath` returns. */
export const MAX_PATH_VERSIONS = 200;

/**
 * WHERE job_id = ? AND path = ? AND expired = 0, newest first, LIMIT 200. `indexPath` is `file_versions.path`
 * (relative to the source folder): the caller gets the candidates from `indexPathsOf(job, subkeys, dstStoredPath)`.
 * The unique index (job_id, path, run_id) serves it; nothing is looked up by dst_path, which has no index.
 */
export async function versionsOfIndexPath(db: D1Database, jobId: string, indexPath: string): Promise<FileVersion[]> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM file_versions WHERE job_id = ? AND path = ? AND expired = 0
       ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(jobId, indexPath, MAX_PATH_VERSIONS)
    .all<DbRow>();
  return results.map(toVersion);
}
