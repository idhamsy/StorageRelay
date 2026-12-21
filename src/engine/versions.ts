/**
 * Previous versions: before a job with `keepVersions > 0` overwrites (or the mirror deletes) a
 * destination file, the file there is kept under the job's versions folder:
 *
 *   <job.dstPath>/.ecs-versions/<dstPath relative to job.dstPath>/<stamp>
 *
 * where `<stamp>` is the run's `created_at` in UTC ("20261111T093000123Z"), so one run keeps at
 * most one version per path, under a name a retried step computes again. A destination with an
 * atomic move (WebDAV) moves the old file there; otherwise (S3) it is copied server side and
 * stays in place until the new one replaces it. Each version is a `file_versions` row.
 *
 * `.ecs-versions` is never data: the scan never follows a folder of that name (and fails a folder
 * whose name only folds to it, `isReservedVersionsName`), the plan fails an item whose
 * destination path would start with such a name, and pruning deletes only paths inside the job's
 * own versions folder (byte-exact). Pruning is two-phase (`markVersions`, then `pruneVersions`
 * page by page); `keepVersions = 0` prunes nothing at all — no marking by count or by age, and
 * not even rows an earlier run already marked expired: switching the feature off never deletes a
 * version. Folders under `.ecs-versions` that pruning empties are left in place.
 *
 * Every D1 call here goes through `d1()`: a D1 failure is a DbError (the step retries), never an
 * item failure. Provider errors propagate untouched unless stated. Nothing here logs: paths would
 * leak plaintext names.
 */
import { RESERVED_NAME, VERSION_PATH_TOO_LONG, VERSION_TOO_LARGE } from "../../shared/item-messages.js";
import type { Job } from "../db/jobs.js";
import {
  MAX_DELETE_IDS,
  deleteVersionsStmt,
  expiredVersions,
  insertVersionStmt,
  listVersions,
  markExpiredVersions,
  type FileVersion,
  type VersionReason,
} from "../db/versions.js";
import {
  AuthExpired,
  NotFound,
  ProviderError,
  isConnectFatal,
  type Capabilities,
  type Entry,
  type Provider,
  type ProviderNames,
} from "../providers/types.js";
import { ItemFailure, d1 } from "./errors.js";
import { checkLimits, hasUnsupportedSegment, joinRel } from "./paths.js";
import type { TransferCtx } from "./transfer-whole.js";

export const VERSIONS_DIR = ".ecs-versions";
export const isVersionsDir = (name: string): boolean => name === VERSIONS_DIR;

/**
 * `segment` is `.ecs-versions` once folded as a case-insensitive or Windows-like server might:
 * NFKC, lower case, trailing dots and spaces stripped. The plan refuses such a first destination
 * segment; the scan skips the exact name silently and fails any other folded variant visibly.
 */
export function isReservedVersionsName(segment: string): boolean {
  return segment.normalize("NFKC").toLowerCase().replace(/[. ]+$/, "") === VERSIONS_DIR;
}

/** 2026-11-11T09:30:00.123Z → "20261111T093000123Z" (UTC, 19 characters). */
export function versionStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, "");
}

/** `<job.dstPath>/.ecs-versions/<dstPath relative to job.dstPath>/<stamp>`. */
export function versionPathFor(job: Pick<Job, "dstPath">, dstPath: string, stampMs: number): string {
  let rel: string;
  if (job.dstPath === "") rel = dstPath;
  else if (dstPath.startsWith(`${job.dstPath}/`)) rel = dstPath.slice(job.dstPath.length + 1);
  else throw new RangeError("versionPathFor: the path is not inside the job's destination folder");
  if (rel === "") throw new RangeError("versionPathFor: empty path");
  return joinRel(joinRel(job.dstPath, VERSIONS_DIR), joinRel(rel, versionStamp(stampMs)));
}

/** The code of OneDrive's refusal of a path that differs only in case (src/providers/onedrive.ts). */
const NAME_CASE_CONFLICT = "name_case_conflict";

// Item errors from the shared catalogue (one text for the Worker and the UI).
export { RESERVED_NAME, VERSION_PATH_TOO_LONG, VERSION_TOO_LARGE };

/**
 * VERSION_PATH_TOO_LONG when the version path of `dstPath` breaks the destination's limits, else
 * null. `names`: the destination's `Provider.names` (lengths are measured on the native form).
 */
export function versionLimitError(
  job: Pick<Job, "dstPath">,
  dstPath: string,
  caps: Capabilities,
  names?: ProviderNames,
): string | null {
  // Every stamp has the same 19 characters, so any one measures them all. A version is moved into
  // .ecs-versions (keepReplaced: a move or a copy), never uploaded, so no temp name stands beside
  // it: `noTemp` (the pCloud plan of 2026-11-29, 10.1); its own form is still measured.
  const opts = names === undefined ? { noTemp: true } : { names, noTemp: true };
  return checkLimits(versionPathFor(job, dstPath, 0), caps, opts) === null ? null : VERSION_PATH_TOO_LONG;
}

export const VERSION_KEEP_FAILED = "could not keep the previous version";
/** 100 GiB: the largest old object copied (not moved) into .ecs-versions. */
export const MAX_VERSION_COPY_BYTES = 100 * 1024 * 1024 * 1024;
/** Something this run did not record already sits at the version path (WebDAV); never clobbered. */
export const VERSION_PATH_TAKEN = "could not keep the previous version (its name is taken)";

export type KeepResult = "kept" | "already" | "absent";

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/**
 * Records the version in one batch; on an atomic-move destination, a "replaced" version also
 * drops the path's index entry (the destination no longer holds the copy it describes; the
 * successful transfer writes it again). The move path has already deleted it before moving; the
 * DELETE here is idempotent and covers the recovery of a copy found already moved.
 */
async function record(
  ctx: TransferCtx,
  path: string,
  dstPath: string,
  versionPath: string,
  reason: VersionReason,
  kept: { size: number; validator: string | null },
): Promise<void> {
  const { db, job, run } = ctx;
  const stmts = [
    insertVersionStmt(db, {
      jobId: job.id,
      path,
      dstPath,
      versionPath,
      size: kept.size,
      validator: kept.validator,
      reason,
      createdAt: run.createdAt,
      runId: run.id,
    }),
  ];
  if (ctx.dst.capabilities.atomicMove && reason === "replaced") {
    stmts.push(db.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ?").bind(job.id, path));
  }
  await d1(db.batch(stmts));
}

/**
 * Answers "absent", first recording it durably on this run's item (`run_items.version_state`), so
 * a retried attempt answers "absent" again without looking: by then the replacement may have
 * landed, and keeping it would make a version of the *new* file.
 */
async function absent(ctx: TransferCtx, path: string): Promise<KeepResult> {
  await d1(
    ctx.db
      .prepare("UPDATE run_items SET version_state = 'absent' WHERE run_id = ? AND path = ?")
      .bind(ctx.run.id, path)
      .run(),
  );
  return "absent";
}

/**
 * Nothing (any more) at `dstPath`: on an atomic-move destination, a file at `versionPath` was
 * moved there by an earlier attempt of this run that died before recording it → record it.
 */
async function recover(
  ctx: TransferCtx,
  path: string,
  dstPath: string,
  versionPath: string,
  reason: VersionReason,
): Promise<KeepResult> {
  if (!ctx.dst.capabilities.atomicMove) return absent(ctx, path);
  const v = await ctx.dst.stat(versionPath);
  if (v === null || v.isDir) return absent(ctx, path);
  await record(ctx, path, dstPath, versionPath, reason, { size: v.size, validator: null });
  return "kept";
}

/**
 * Keeps the file now at `dstPath` (the copy of source item `path`) as a previous version, before
 * it is overwritten or deleted. Called only on jobs with `keepVersions > 0`, for a path that is
 * an item of this run (RangeError otherwise, before any I/O); it needs no index entry: whatever
 * file is at the destination is kept.
 *
 * - "already": this run already kept a version of `path` (it never copies or moves twice: after
 *   its replacement was written, a copy would keep the new object), or (copy semantics) the
 *   newest version already holds the object now at the destination; that row is then claimed
 *   for this run, so every later attempt of the run answers "already" too.
 * - "absent": nothing to keep (no file there, a folder there, or it vanished meanwhile). Recorded
 *   on the run's item before answering; every later attempt of the run answers "absent" at once.
 * - "kept": the version was made and recorded.
 *
 * `old`: not passed → the destination is stat'd; null → the caller just saw nothing there (no
 * stat, but the atomic-move recovery stat still runs); an Entry → used as it is.
 *
 * WebDAV (move): the version path is stat'd first. Anything already there (a file or a folder
 * this run has no row for) is never overwritten (MOVE with Overwrite: T would) and never
 * recorded: the item fails VERSION_PATH_TAKEN, the file at `dstPath` is neither moved nor
 * overwritten, and the index entry stays (nothing was moved). A retried attempt stats the same
 * path and fails the same way. Otherwise a "replaced" version first deletes the job's index entry
 * for the path (the destination is about to stop holding the copy it describes), then moves the
 * file aside.
 *
 * S3 (copy): a copy answering NotFound is "absent" only when a fresh stat of `dstPath` finds
 * nothing (or a folder) there; a file still there fails the item ItemFailure(VERSION_KEEP_FAILED)
 * with nothing recorded (no `version_state`), so the caller neither overwrites nor deletes it.
 *
 * Throws ItemFailure(VERSION_TOO_LARGE) before any copy for an old object over
 * MAX_VERSION_COPY_BYTES (copy semantics), ItemFailure(VERSION_PATH_TAKEN) as above,
 * ItemFailure(VERSION_KEEP_FAILED) as above, DbError for a D1 failure, and provider errors as they are.
 */
export async function keepVersion(
  ctx: TransferCtx,
  path: string,
  dstPath: string,
  reason: VersionReason,
  old?: Entry | null,
): Promise<KeepResult> {
  const { db, job, run, dst } = ctx;
  const versionPath = versionPathFor(job, dstPath, run.createdAt);
  const item = await d1(
    db
      .prepare("SELECT version_state FROM run_items WHERE run_id = ? AND path = ?")
      .bind(run.id, path)
      .first<{ version_state: string | null }>(),
  );
  if (item === null) throw new RangeError("keepVersion: the run has no such item");
  if (item.version_state === "absent") return "absent";
  const rows = await d1(listVersions(db, job.id, path));
  if (rows.some((r) => r.runId === run.id)) return "already";

  const before = old === undefined ? await dst.stat(dstPath) : old;
  if (before === null) return recover(ctx, path, dstPath, versionPath, reason);
  if (before.isDir) return absent(ctx, path);

  if (dst.capabilities.atomicMove) {
    // Never recorded and never clobbered: a retry stats the same path and fails the same way.
    if ((await dst.stat(versionPath)) !== null) throw new ItemFailure(VERSION_PATH_TAKEN);
    if (reason === "replaced") {
      await d1(db.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ?").bind(job.id, path).run());
    }
    await dst.mkdirs(parentOf(versionPath));
    try {
      await dst.move(dstPath, versionPath);
    } catch (e) {
      // The file went away since the stat: maybe moved by a racing attempt of this run.
      if (e instanceof NotFound) return recover(ctx, path, dstPath, versionPath, reason);
      throw e;
    }
  } else {
    if (before.size > MAX_VERSION_COPY_BYTES) throw new ItemFailure(VERSION_TOO_LARGE);
    const newest = rows[0];
    if (
      newest !== undefined &&
      !newest.expired &&
      newest.validator !== null &&
      newest.validator === before.validator &&
      newest.size === before.size
    ) {
      await d1(
        db
          .prepare("UPDATE file_versions SET run_id = ? WHERE id = ? AND job_id = ?")
          .bind(run.id, newest.id, job.id)
          .run(),
      );
      return "already";
    }
    try {
      await dst.copy(dstPath, versionPath, { size: before.size, validator: before.validator });
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
      // A 404 is "absent" only once a fresh stat agrees (review I-1): an S3-compatible store may
      // answer 404 to a copy for other reasons, and taking it as "nothing to keep" would let the
      // caller overwrite or delete the object without its version.
      const now = await dst.stat(dstPath);
      if (now === null || now.isDir) return absent(ctx, path);
      throw new ItemFailure(VERSION_KEEP_FAILED);
    }
  }
  await record(ctx, path, dstPath, versionPath, reason, { size: before.size, validator: before.validator });
  return "kept";
}

/**
 * keepVersion(…, "replaced") for a transfer about to overwrite `dstPath`: a non-retryable
 * provider error other than AuthExpired fails the item (`could not keep the previous version
 * (<error name>)`; OneDrive's `name_case_conflict` is rethrown as it is, so the item shows that
 * message), so the destination is never overwritten without its version. A connect
 * failure no retry can fix (`isConnectFatal`) is rethrown as it is: it ends the run.
 */
export async function keepReplaced(ctx: TransferCtx, path: string, dstPath: string): Promise<KeepResult> {
  try {
    return await keepVersion(ctx, path, dstPath, "replaced");
  } catch (e) {
    if (isConnectFatal(e)) throw e;
    // OneDrive's name-case refusal (the file at the destination is another source file's): the
    // item fails with that message, which says what to do; nothing is overwritten either way.
    if (e instanceof ProviderError && e.code === NAME_CASE_CONFLICT) throw e;
    if (e instanceof ProviderError && !e.retryable && !(e instanceof AuthExpired)) {
      throw new ItemFailure(`${VERSION_KEEP_FAILED} (${e.name})`);
    }
    throw e;
  }
}

/** Versions pruned per page: ≤ 99 ids in one DELETE. */
export const PRUNE_PAGE = 90;
export const PRUNE_CONCURRENCY = 4;

/**
 * Marks what is beyond the job's limits; answers whether any expired row waits. keepVersions 0
 * prunes nothing (Deviation 8): it marks nothing, by count or by age, and answers no pending
 * rows even when an earlier run already marked some expired — those stay until versions are on
 * again.
 */
export async function markVersions(ctx: TransferCtx, now: number): Promise<{ pending: boolean }> {
  const { db, job } = ctx;
  if (job.keepVersions < 1) return { pending: false };
  const cutoff = job.keepVersionDays === null ? null : now - job.keepVersionDays * 86_400_000;
  await d1(markExpiredVersions(db, job.id, job.keepVersions, cutoff));
  const row = await d1(
    db.prepare("SELECT 1 AS one FROM file_versions WHERE job_id = ? AND expired = 1 LIMIT 1").bind(job.id).first(),
  );
  return { pending: row !== null };
}

/**
 * Whether the version object of `row` is gone (deleted now, or already missing). Never touches a
 * path outside `root` (the job's versions folder) or a folder; a provider error leaves it for a
 * later run. A connect failure no retry can fix (`isConnectFatal`: a changed SFTP host key, a
 * refused login) is not this version's: it is rethrown, as everywhere else in the engine (Plan
 * 3B Task 4), so pruning stops at once instead of passing over every row in silence.
 */
async function removeObject(dst: Provider, row: FileVersion, root: string): Promise<boolean> {
  const p = row.versionPath;
  if (!p.startsWith(root) || hasUnsupportedSegment(p)) return false;
  try {
    if (dst.capabilities.atomicMove) {
      // A WebDAV DELETE of a collection removes everything in it: look first.
      const e = await dst.stat(p);
      if (e === null) return true;
      if (e.isDir) return false;
    }
    await dst.delete(p);
    return true;
  } catch (e) {
    if (isConnectFatal(e)) throw e;
    if (e instanceof ProviderError) return false;
    throw e;
  }
}

/**
 * Deletes one page of the job's expired versions (ids above `afterId`), PRUNE_CONCURRENCY at a
 * time, and the rows of those whose object is gone. A row pointing outside
 * `<job.dstPath>/.ecs-versions/`, at a folder, or whose delete failed is kept. With keepVersions
 * 0 it deletes nothing at all (defence in depth: markVersions already reports nothing pending).
 * A connect failure no retry can fix is thrown, and the page's rows are all kept.
 */
export async function pruneVersions(
  ctx: TransferCtx,
  afterId: number,
  limit = PRUNE_PAGE,
): Promise<{ more: boolean; after: number; deleted: number }> {
  const { db, job, dst } = ctx;
  if (job.keepVersions < 1) return { more: false, after: afterId, deleted: 0 };
  const rows = await d1(expiredVersions(db, job.id, afterId, limit));
  const root = `${joinRel(job.dstPath, VERSIONS_DIR)}/`;
  const removed: number[] = [];
  let next = 0;
  let aborted = false;
  const worker = async () => {
    while (!aborted && next < rows.length) {
      const row = rows[next++]!;
      try {
        if (await removeObject(dst, row, root)) removed.push(row.id);
      } catch (e) {
        aborted = true;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRUNE_CONCURRENCY, rows.length) }, worker));
  if (removed.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < removed.length; i += MAX_DELETE_IDS) {
      stmts.push(deleteVersionsStmt(db, removed.slice(i, i + MAX_DELETE_IDS)));
    }
    await d1(db.batch(stmts));
  }
  const last = rows[rows.length - 1];
  return { more: rows.length === limit, after: last === undefined ? afterId : last.id, deleted: removed.length };
}
