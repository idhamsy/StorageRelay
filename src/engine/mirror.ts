/**
 * Mirror deletions: after the transfer phase, a job with `mirror` on deletes the destination
 * copies of source files that are gone. It is off by default and guarded; every rule below
 * errs towards keeping a file.
 *
 * What can be deleted. Only a copy the job itself recorded: a candidate is an `index_entries`
 * row of this job whose path this run has no item for and that this run did not mark (the scan
 * did not see it: a file the scan found unchanged gets no item, its entry is marked instead,
 * `seen_run_id`, plan 2026-12-02 "fewer D1 writes"; a mark of an earlier run means nothing), that the job's
 * globs still include (a path the globs now exclude just stops syncing), with no empty, "." or
 * ".." segment, and that is not merely unscanned:
 *   - no segment of its source path, at any depth, is a versions-folder name
 *     (`isReservedVersionsName`: exact or folded) — the scan hides such folders, so entries a
 *     job from before 3A copied from them are never seen;
 *   - no folder above it has a failed scan placeholder "<folder>/" in this run, whatever its
 *     error (the folder was not scanned; only the three kinds below skip the whole run);
 *   - no folder above it is a skipped link in this run (an item "<folder>" with SKIPPED_LINK,
 *     src/engine/scan.ts): a backed-up folder that became a link to a folder was not scanned
 *     through the link, so its entries are unscanned, not gone (controller's ruling, Plan 3B
 *     Task 4 fix 1; LEGACY_SKIPPED_LINK for a run scanned before this version). Its own
 *     entry, if a file was backed up at that path, stays too: the run has an item for it. The scan records every link whatever the job's globs, so this holds for
 *     a glob-filtered or temp-named folder too. Looked up by primary key on every plan page
 *     that has nested candidates;
 *   - its destination path lies inside the job's destination folder but not in its
 *     `.ecs-versions` folder (checked for every job, encrypted names too).
 * A destination file no entry names is never read, so it can never become a candidate.
 * Candidates become delete items (action `delete`, `size` = the copy's size), listed with the
 * run. The delete step checks the path rules again before touching the destination.
 *
 * When nothing is deleted. The mirror phase is skipped, with a fixed warning and
 * `mirror_state = 'skipped:<code>'`, when (first match wins):
 *   - plain_names: destination names are plaintext (not an encrypt job with encrypted names)
 *     and the destination does not declare `caseSensitiveNames === true` — a rename that only
 *     changes case would write the new name and then delete the same file under the old one;
 *   - empty_scan: the scan found nothing at all, neither an item nor a file it settled
 *     (`files_unchanged`) (a vanished or emptied source must not wipe the
 *     backup). Empty folders and temp-named files are only counted on the run
 *     (`runs.scan_empty_folders`, `runs.scan_temp_files`), never items, so a source that holds
 *     only empty folders is still found empty;
 *   - scan_incomplete: the run has a failed item standing for source files the scan could not
 *     see — exactly the placeholders FOLDER_NOT_FOUND (a subfolder that answered NotFound),
 *     UNDESCRIBED_FOLDER and UNDESCRIBED_FILE (WebDAV names the server would not describe; a
 *     "file" may be a folder), DUPLICATE_FOLDER (a cloud-drive folder whose name is not
 *     unique, not scanned), TOO_DEEP_FOLDER (a folder past the scan's depth limit, not scanned),
 *     and UNADDRESSABLE_NAME and UNADDRESSABLE_FOLDER (WebDAV names sent in a form the app cannot
 *     address, and with "Encode special names" on, S3 names holding "/" from a listing that
 *     ignores the delimiter: their real name, hence the index path they stand for, is unknown);
 *     for a run scanned before this version, also the old texts of the first four and of the
 *     two UNADDRESSABLE ones (LEGACY_*).
 *     Nothing else blocks: a file that failed to copy, an unmappable or over-long name,
 *     UNSUPPORTED_NAME, TRAILING_SLASH, INVALID_SIZE, DUPLICATE_NAME, NOT_DOWNLOADABLE,
 *     EXPORT_TOO_LARGE and EXPORT_FAILED keep their own path out of the candidates (the run has
 *     an item for it), and UNSUPPORTED_FOLDER hides nothing the index could hold: it stands for
 *     a folder name the remote's current name option cannot represent (S3 "a//b" or a Drive
 *     name holding "/" with the option off), and turning the option on or off clears the index.
 *     PCLOUD_CRYPTO_FOLDER does not block either: an app's token never reads a pCloud Crypto
 *     folder, and entries under it (a plain folder of that name backed up before a Crypto folder
 *     took its place) are copies whose source is gone, so deleting them is right.
 *     A skipped link (SKIPPED_LINK: an item already skipped, never failed) blocks nothing either
 *     and keeps its own path out of the candidates the same way. Any other listing failure
 *     already failed the run;
 *   - too_many: more pending deletions than half the entries the job had before this run
 *     (`2 × n > total`, no minimum: a one-file backup losing its file needs approval too; the
 *     owner's decision), unless the run carries an approval for at least n (which lifts this
 *     guard only). The run stores n (`mirror_pending`); "allow large deletions" on the next Run
 *     now approves exactly that count (`allow_delete_max`, src/db/runs.ts createRun), and the
 *     approved run goes only while its own n is at most it, else it is skipped:too_many again
 *     with its new n (review I-3). The delete items stay listed, `skipped`, so the owner can
 *     read what would go;
 *   - seen_mismatch: the entries this run marked are not exactly the `files_unchanged` it
 *     counted (marks lost, or a bug: an entry may look deleted). Checked in mirrorCheck and again
 *     in mirrorDecide right before `go` is stored (plan 2026-12-02, Ruling 7); there it skips the
 *     pending delete items as too_many does.
 * A decision is "not stored" while `mirror_state` is NULL or the scan's sentinel `settled`
 * (MIRROR_SETTLED, Ruling 12): every test of the state here reads the two alike.
 * The fifth skip is a pending cancel: every Workflow step enters through `enter()`, which
 * cancels a `cancelling` run before any body here runs; deletions go 20 per step, so a cancel
 * stops them within one page.
 *
 * Renames (review C2): a candidate whose source size (> 0) equals the size of a file that
 * failed in this run may be that file under a new name: it is recorded already `skipped`
 * (NOT_DELETED_MAYBE_RENAMED), does not count toward the limit, and is reconsidered by every
 * later run; once the failed file copies, the old name is deleted.
 *
 * A copy another entry names (plan 2026-12-04 Ruling 17): a decrypt job with encrypted names can
 * hold two entries of one copy, one per stored form of a long name (FORMAT.md 6.6, whole and
 * split), when its source held both. Mirror never deletes a copy that another index entry of the
 * job also names, and finds that out from the delete item, never from the entry being deleted:
 * the copy's key is `clashKeyFor` of the item's destination path below the job's folder
 * (`copyKeyOf`), so an entry whose own key is NULL (written before migration 0019, or while the
 * job stored no key) is protected like any other; the copy is *shared* when another entry of the job stores
 * that key (`entriesSharingCopy`, through index_entries_fold). A shared candidate goes in already
 * `skipped` with NOT_DELETED_SHARED (this wins over the rename deferral), so it never counts
 * toward the limit, and the file is not touched. In the same batch its entry is removed, only
 * when an entry that stays names the copy (`removeSharedEntryStmt`: the other entry's file is at
 * the source in this run, or the other entry's path sorts after this one's): of several entries
 * of one copy whose files are all gone, the last in path order keeps its entry and is deleted as
 * an ordinary candidate, in this run (a later page) or the next; the copy is never left without
 * an entry. The large-deletion guard counts the entries after this step, so a removal lowers its
 * total, which errs towards asking for an approval. `deleteCopy` asks again as its last check
 * before the destination is touched; the item is then `skipped` with NOT_DELETED_SHARED and its
 * entry removed by the same rule, with no counter. The check runs only where both hold: mirror
 * deletes at all and `clashCheckApplies` (in effect a decrypt job with encrypted names to a
 * destination that keeps names apart); no other job runs a statement for it.
 *
 * What a delete checks, per item: the index entry still names this destination path and this
 * run did not mark it (Ruling 14: a file the scan found is never deleted; NOT_DELETED_CHANGED); no
 * other entry of the job names the copy (Ruling 17 of plan 2026-12-04; NOT_DELETED_SHARED); the
 * destination path is still outside `.ecs-versions` and inside the job's folder; the
 * destination holds a file (a folder is never deleted: a WebDAV DELETE removes its whole tree)
 * of the size the index recorded (another size → not the copy this job made). Missing counts as
 * deleted. With versions on, the copy is kept first (`keepVersion`, reason "deleted"). Success
 * removes the index entry and counts `files_deleted`; a failure keeps the entry and counts
 * `files_failed` and `files_total`, both in SQL in the same batch, guarded so a retried step
 * counts once. A shared copy (NOT_DELETED_SHARED) counts nowhere.
 *
 * Nothing here logs, and messages are fixed texts: paths would leak plaintext names.
 */
import { countEntries, entriesSharingCopy, getEntry, removeSharedEntryStmt, type CopyKey } from "../db/index-entries.js";
import { insertDeletionStmts, nextItems, type RunItem } from "../db/items.js";
import type { Job } from "../db/jobs.js";
import { ACTIVE_STATUS_SQL, MIRROR_SETTLED } from "../db/runs.js";
import { AuthExpired, ProviderError, isConnectFatal } from "../providers/types.js";
import { DbError, ItemFailure, d1 } from "./errors.js";
import { matchesFilters } from "./glob.js";
import { clashCheckApplies, clashKeyFor, hasUnsupportedSegment } from "./paths.js";
import { SCAN_GAP_PLACEHOLDERS, SKIPPED_LINK } from "./scan.js";
import type { TransferCtx } from "./transfer-whole.js";
import { isReservedVersionsName, keepVersion } from "./versions.js";

export const MIRROR_PLAN_PAGE = 500;
/** Small on purpose: every step re-reads the run, so a cancel stops deletions within one page. */
export const MIRROR_DELETE_PAGE = 20;
export const MIRROR_DELETE_CONCURRENCY = 4;
export const MIRROR_MAX_FRACTION = 0.5;

/**
 * The most deletions a run may make without the one-time approval: half the entries, rounded
 * down, with no minimum (owner's decision). `n > mirrorLimit(total)` is exactly `2 × n > total`.
 */
export const mirrorLimit = (indexEntries: number): number => Math.floor(indexEntries * MIRROR_MAX_FRACTION);

export type MirrorSkip = "plain_names" | "empty_scan" | "scan_incomplete" | "too_many" | "seen_mismatch";

/*
 * The texts these placeholders had before this version (main de3f00c, src/engine/scan.ts). They
 * cover a run scanned before the deploy whose mirror phase runs after it: its rows still hold the
 * old wording, and the guards below must recognise it. Not messages of their own (not in
 * DOCUMENTED_MESSAGES); used only by the mirror guards.
 */
export const LEGACY_UNDESCRIBED_FILE = "server did not describe this file (permission denied?)";
export const LEGACY_UNDESCRIBED_FOLDER = "server did not describe this folder (permission denied?) — not scanned";
export const LEGACY_FOLDER_NOT_FOUND =
  "folder not found while scanning (deleted, or the server cannot open it) — not scanned";
export const LEGACY_DUPLICATE_FOLDER = "two folders share this name — rename one; nothing inside was copied";
export const LEGACY_SKIPPED_LINK = "symbolic link to a folder, broken link or special file — skipped";
/** The two UNADDRESSABLE texts as main e70f1ec wrote them (reworded for S3 listings since). */
export const LEGACY_UNADDRESSABLE_NAME =
  "not copied: the server sent this name in a form the app cannot address (not valid UTF-8, a . or .. part, or an encoded /). Rename it at the server with UTF-8 characters";
export const LEGACY_UNADDRESSABLE_FOLDER =
  "folder not scanned, nothing inside was copied: the server sent its name in a form the app cannot address (not valid UTF-8, a . or .. part, or an encoded /). Rename it at the server with UTF-8 characters";

/**
 * Item errors that stand for source files the scan could not see (imported from scan.ts), with
 * the old texts of a run scanned before this version.
 */
export const SCAN_GAP_ERRORS: readonly string[] = [
  ...SCAN_GAP_PLACEHOLDERS,
  LEGACY_FOLDER_NOT_FOUND,
  LEGACY_UNDESCRIBED_FOLDER,
  LEGACY_UNDESCRIBED_FILE,
  LEGACY_DUPLICATE_FOLDER,
  LEGACY_UNADDRESSABLE_NAME,
  LEGACY_UNADDRESSABLE_FOLDER,
];

/** The run's warning per skip; `too_many` is completed with three numbers (never a path). */
export const MIRROR_WARNINGS: Record<MirrorSkip, string> = {
  plain_names:
    "mirror deletions skipped: this destination may treat names that differ only in case as one file — use encrypted names to mirror here",
  empty_scan: "mirror deletions skipped: the source scan found no files — check the source folder",
  scan_incomplete:
    "mirror deletions skipped: part of the source could not be listed in this run — nothing is deleted until a scan is complete",
  too_many:
    "mirror deletions skipped: {n} of {total} backed-up files would be deleted, more than half — check the source, then approve once to go ahead",
  seen_mismatch:
    "mirror deletions skipped: the run's record of unchanged files changed while it ran; nothing was deleted. Run the job again",
};

/** MIRROR_WARNINGS.too_many with its numbers (review M-2: "more than half", no limit number). */
export const tooManyWarning = (n: number, total: number): string =>
  MIRROR_WARNINGS.too_many.replace("{n}", String(n)).replace("{total}", String(total));

/**
 * The run's warning once `mirror` is set beside a warning already stored (the scan's
 * SKIPPED_VERSIONS_FOLDER and its skipped-links warning `skippedLinksWarning(n)`, alone or as
 * "skipped N links or special files; also <SKIPPED_VERSIONS_FOLDER>", src/engine/scan.ts): all are
 * shown, the mirror's first — "<mirror>; also <earlier>". As SQL over `warning`, with the mirror
 * text bound as ?2.
 */
export const WARNING_WITH_EARLIER_SQL = "CASE WHEN warning IS NULL THEN ?2 ELSE ?2 || '; also ' || warning END";

export const NOT_DELETED_CHANGED = "not deleted: the destination file is not the copy this job recorded";
export const NOT_DELETED_FOLDER = "not deleted: the destination path is a folder";
export const NOT_DELETED_SKIPPED = "not deleted: mirror deletions were skipped for this run";
export const NOT_DELETED_MAYBE_RENAMED =
  "not deleted: a file of the same size failed to copy in this run — it may be this file under a new name";
/** Another index entry of the job names this copy (Ruling 17 of plan 2026-12-04; owner approved, O1). */
export const NOT_DELETED_SHARED = "not deleted: another file of the source is stored at this destination path";
/**
 * A destination path in the versions folder, outside the job's folder, or with an empty, . or ..
 * segment; or a source path with a versions-folder segment (re-checked before any delete).
 */
export const NOT_DELETED_RESERVED = "not deleted: the path is in the previous-versions folder or outside the job's folder";
export const NOT_DELETED_AUTH = "not deleted: authentication failed on destination — reconnect the remote";
export const NOT_DELETED_TRANSIENT = "not deleted: transient error persisted";

/** The `mirror_state` written for a skip. */
const skippedState = (code: MirrorSkip) => `skipped:${code}`;

/**
 * No mirror decision is stored: NULL, or the scan's sentinel MIRROR_SETTLED (plan 2026-12-02
 * "fewer D1 writes", Ruling 12: new code reads it exactly as NULL), in JavaScript and in SQL.
 */
const undecided = (state: string | null): boolean => state === null || state === MIRROR_SETTLED;
const UNDECIDED_SQL = `(mirror_state IS NULL OR mirror_state = '${MIRROR_SETTLED}')`;

/**
 * Ruling 7 of plan 2026-12-02 (?1 the run id, ?2 the job id): the entries this run marked (files
 * its scan settled without an item, counted through index_entries_job, as `countSeen`) are
 * exactly the files it counted as settled (`runs.files_unchanged`). One expression, so the two
 * figures are read in one statement (review M4 of Tasks 5 to 7): a late mark committed between
 * two reads cannot make a false mismatch.
 */
const SEEN_MATCH_SQL = `(SELECT COUNT(*) FROM index_entries INDEXED BY index_entries_job WHERE job_id = ?2 AND seen_run_id = ?1)
  = (SELECT files_unchanged FROM runs WHERE id = ?1)`;

/**
 * Ruling 7: whether the marks add up (SEEN_MATCH_SQL). Otherwise marks were lost (or a bug), an
 * entry may look deleted, and the phase is skipped. Read in `mirrorCheck` and again in
 * `mirrorDecide`, whose `go` update also carries the comparison (at the time of use): three reads
 * of the job's index per mirror run at most.
 */
async function seenMatches(db: D1Database, job: Job, runId: string): Promise<boolean> {
  const row = await d1(db.prepare(`SELECT ${SEEN_MATCH_SQL} AS ok`).bind(runId, job.id).first<{ ok: number }>());
  return row?.ok === 1;
}

/** Sizes (or paths) per lookup: ≤ 99 plus the run id in one statement. */
const SIZE_LOOKUP = 99;

/** A code shown in `not deleted: … (CODE)`: one word, no "." (as CODE in provider-errors.ts). */
const CODE = /^[A-Za-z][\w-]{0,63}$/;
const safeCode = (s: unknown): string | null => (typeof s === "string" && CODE.test(s) ? s : null);
const codeOf = (e: ProviderError): string => safeCode(e.code) ?? safeCode(e.name) ?? "ProviderError";

/** `dstPath` relative to the job's destination folder, or null when it is not inside it. */
function relativeDst(job: Pick<Job, "dstPath">, dstPath: string): string | null {
  if (job.dstPath === "") return dstPath === "" ? null : dstPath;
  return dstPath.startsWith(`${job.dstPath}/`) ? dstPath.slice(job.dstPath.length + 1) : null;
}

/** Whether mirror may ever delete `dstPath`: inside the job's folder, never in its versions folder. */
function deletableDst(job: Pick<Job, "dstPath">, dstPath: string): boolean {
  if (hasUnsupportedSegment(dstPath)) return false;
  const rel = relativeDst(job, dstPath);
  return rel !== null && rel !== "" && !isReservedVersionsName(rel.split("/")[0]!);
}

/**
 * The key under which the job's index entries store the copy at `dstPath` (Ruling 17 of plan
 * 2026-12-04), or null when the job has no such check: null unless `clashCheckApplies` (mirror
 * reaches its deletions only on a destination that keeps names apart, so in effect a decrypt job
 * with encrypted names); else `clashKeyFor` of `dstPath` below the job's destination folder, the
 * inverse of the join that made it (the scan's key is `clashKeyFor` of the same relative path).
 * Read from the item's destination path, never from the entry: an entry with a NULL key is
 * protected too. Called only for a path `deletableDst` placed inside the job's folder.
 */
function copyKeyOf(ctx: Pick<TransferCtx, "job" | "dst">, dstPath: string): string | null {
  const { job, dst } = ctx;
  if (!clashCheckApplies(job, dst.capabilities)) return null;
  const rel = relativeDst(job, dstPath);
  return rel === null ? null : clashKeyFor(job, dst.capabilities)(rel);
}

/** Whether a source path has a versions-folder name (exact or folded) as any segment. */
const reservedSource = (path: string): boolean => path.split("/").some(isReservedVersionsName);

/**
 * Whether the index entry (`path`, `dstPath`) may be a candidate by its paths alone, given that
 * the run did not scan it (folder placeholders are checked separately).
 */
function candidatePath(job: Job, path: string, dstPath: string): boolean {
  if (!matchesFilters(path, job.includeGlob, job.excludeGlob)) return false;
  if (hasUnsupportedSegment(path)) return false;
  // The scan never follows a folder of that name: such an entry is unscanned, not gone.
  if (reservedSource(path)) return false;
  return deletableDst(job, dstPath);
}

/** The folder placeholders that would stand above `path`: "a/b/c" → "a/", "a/b/". */
function folderPlaceholders(path: string): string[] {
  const out: string[] = [];
  for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) out.push(path.slice(0, i + 1));
  return out;
}

/** Of `paths`, those the run has a failed item for (`path IN`, ≤ 99 per query). */
async function failedPaths(db: D1Database, runId: string, paths: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += SIZE_LOOKUP) {
    const chunk = paths.slice(i, i + SIZE_LOOKUP);
    const { results } = await d1(
      db
        .prepare(
          `SELECT path FROM run_items WHERE run_id = ? AND status = 'failed' AND action <> 'delete'
             AND path IN (${chunk.map(() => "?").join(", ")})`,
        )
        .bind(runId, ...chunk)
        .all<{ path: string }>(),
    );
    for (const r of results) found.add(r.path);
  }
  return found;
}

/**
 * Of the folder placeholders `dirs` ("a/", "a/b/"), those whose folder is a skipped link in the
 * run (an item "a" with SKIPPED_LINK, or LEGACY_SKIPPED_LINK for a run scanned before this
 * version), by primary key (`path IN`, ≤ 97 per query).
 */
async function linkedFolders(db: D1Database, runId: string, dirs: readonly string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const per = SIZE_LOOKUP - 2; // the run id and the two errors, then one bind per path
  for (let i = 0; i < dirs.length; i += per) {
    const chunk = dirs.slice(i, i + per).map((d) => d.slice(0, -1));
    const { results } = await d1(
      db
        .prepare(
          `SELECT path FROM run_items WHERE run_id = ?1 AND status = 'skipped' AND action = 'skip' AND error IN (?2, ?3)
             AND path IN (${chunk.map((_, k) => `?${k + 4}`).join(", ")})`,
        )
        .bind(runId, SKIPPED_LINK, LEGACY_SKIPPED_LINK, ...chunk)
        .all<{ path: string }>(),
    );
    for (const r of results) found.add(`${r.path}/`);
  }
  return found;
}

/** The run's `mirror_state` as stored now. */
async function storedState(db: D1Database, runId: string): Promise<string | null> {
  const row = await d1(db.prepare("SELECT mirror_state FROM runs WHERE id = ?").bind(runId).first<{ mirror_state: string | null }>());
  return row?.mirror_state ?? null;
}

/** The first guard that holds, or null. */
async function guard(ctx: TransferCtx): Promise<MirrorSkip | null> {
  const { db, job, run, dst } = ctx;
  const encryptedNames = job.transform === "encrypt" && job.encryptNames;
  // Fails closed: only a destination that declares case-sensitive names may mirror plaintext names.
  if (!encryptedNames && dst.capabilities.caseSensitiveNames !== true) return "plain_names";
  // A file the scan settled has no item: it counts as found (files_unchanged, Ruling 8).
  const scanned = await d1(
    db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM run_items WHERE run_id = ?1 AND action <> 'delete') AS item,
                (SELECT files_unchanged FROM runs WHERE id = ?1) AS settled`,
      )
      .bind(run.id)
      .first<{ item: number; settled: number | null }>(),
  );
  if (scanned === null || (scanned.item === 0 && (scanned.settled ?? 0) === 0)) return "empty_scan";
  const gap = await d1(
    db
      .prepare(
        `SELECT 1 AS one FROM run_items WHERE run_id = ? AND status = 'failed'
           AND error IN (${SCAN_GAP_ERRORS.map(() => "?").join(", ")}) LIMIT 1`,
      )
      .bind(run.id, ...SCAN_GAP_ERRORS)
      .first(),
  );
  if (gap !== null) return "scan_incomplete";
  if (!(await seenMatches(db, job, run.id))) return "seen_mismatch";
  return null;
}

/**
 * Whether the run has a mirror phase, and where it resumes. `ctx.run` is the row the step just
 * read. "plan" when deletions may go ahead; "delete" when the decision was already `go` (a
 * continuation); "none" otherwise. A guard that holds is recorded on the run (warning and
 * `skipped:<code>`, only while no decision is stored).
 */
export async function mirrorCheck(ctx: TransferCtx): Promise<{ next: "plan" | "delete" | "none" }> {
  const { db, job, run } = ctx;
  if (!job.mirror) return { next: "none" };
  if (run.mirrorState === "go") return { next: "delete" };
  if (!undecided(run.mirrorState)) return { next: "none" };
  if ((await d1(countEntries(db, job.id))) === 0) return { next: "none" };
  const skip = await guard(ctx);
  if (skip === null) return { next: "plan" };
  await d1(
    db
      .prepare(`UPDATE runs SET warning = ${WARNING_WITH_EARLIER_SQL}, mirror_state = ?3 WHERE id = ?1 AND ${UNDECIDED_SQL}`)
      .bind(run.id, MIRROR_WARNINGS[skip], skippedState(skip))
      .run(),
  );
  return { next: "none" };
}

interface PlanRow {
  id: number;
  path: string;
  size: number;
  dst_path: string;
  dst_size: number;
  present: number;
}

/**
 * Pages by row id, so the cursor only ever grows: the Workflow refuses a page whose `after` does
 * not (review C-1: a page ordered by path but answered with a row id moved the cursor backwards
 * and ended the plan early, so the size limit saw only part of the candidates). A cursor whose
 * row has gone meanwhile still means "after this id"; nothing restarts from the first page.
 * `index_entries_job` (migration 0007, on job_id alone, so ordered by job_id then rowid) makes
 * each page a range seek. Exported for the query-plan test.
 */
export const PLAN_SQL = `SELECT e.rowid AS id, e.path, e.size, e.dst_path, e.dst_size,
       (e.seen_run_id IS ?2 OR EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = ?2 AND i.path = e.path)) AS present
  FROM index_entries e
  WHERE e.job_id = ?1 AND e.rowid > ?3
  ORDER BY e.rowid LIMIT ?4`;

/**
 * One page of the job's index entries (by row id, those after `afterId`; 0 = from the start):
 * its candidates become delete items, those whose copy another entry names (NOT_DELETED_SHARED,
 * with the removal of their entry where Ruling 17 allows it) or that may be a renamed failed file
 * already skipped. Running it again inserts nothing twice and removes nothing more. `after` is
 * the last row's id (`afterId` for an empty page), so it never decreases; `done` once a page
 * comes back short.
 */
export async function mirrorPlanStep(
  ctx: TransferCtx,
  afterId: number,
  limit = MIRROR_PLAN_PAGE,
): Promise<{ done: boolean; after: number }> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("mirrorPlanStep: limit must be at least 1");
  const { db, job, run } = ctx;
  const { results: rows } = await d1(db.prepare(PLAN_SQL).bind(job.id, run.id, afterId, limit).all<PlanRow>());
  const byPath = rows.filter((r) => !r.present && candidatePath(job, r.path, r.dst_path));
  // An entry under a folder the scan could not follow (a failed "<folder>/" placeholder, any error) is unscanned.
  // One query first tells whether the run has any folder placeholder; only then are ancestors looked up.
  const nested = byPath.some((r) => r.path.includes("/"));
  const anyFolderPlaceholder =
    nested &&
    (await d1(
      db
        .prepare(
          "SELECT 1 AS one FROM run_items WHERE run_id = ? AND status = 'failed' AND action <> 'delete' AND path LIKE '%/' LIMIT 1",
        )
        .bind(run.id)
        .first(),
    )) !== null;
  const ancestors = nested ? [...new Set(byPath.flatMap((r) => folderPlaceholders(r.path)))] : [];
  const shields = anyFolderPlaceholder ? await failedPaths(db, run.id, ancestors) : new Set<string>();
  // An entry under a folder that is now a skipped link is unscanned too (see the header).
  if (nested) {
    for (const d of await linkedFolders(db, run.id, ancestors)) shields.add(d);
  }
  const candidates =
    shields.size === 0 ? byPath : byPath.filter((r) => !folderPlaceholders(r.path).some((f) => shields.has(f)));

  // Rename deferral (C2): sizes of files that failed in this run. Zero-byte files never match.
  const sizes = [...new Set(candidates.filter((c) => c.size > 0).map((c) => c.size))];
  const failedSizes = new Set<number>();
  for (let i = 0; i < sizes.length; i += SIZE_LOOKUP) {
    const chunk = sizes.slice(i, i + SIZE_LOOKUP);
    const { results } = await d1(
      db
        .prepare(
          `SELECT DISTINCT size FROM run_items WHERE run_id = ? AND status = 'failed' AND action <> 'delete'
             AND size IN (${chunk.map(() => "?").join(", ")})`,
        )
        .bind(run.id, ...chunk)
        .all<{ size: number }>(),
    );
    for (const r of results) failedSizes.add(r.size);
  }

  // Ruling 17 of plan 2026-12-04: a candidate whose copy another entry of the job names (one
  // lookup for the page, only on a job with the check: `copyKeyOf` is null for every other job).
  const keyed: (CopyKey & { dstPath: string })[] = [];
  for (const c of candidates) {
    const fold = copyKeyOf(ctx, c.dst_path);
    if (fold !== null) keyed.push({ path: c.path, fold, dstPath: c.dst_path });
  }
  const shared = keyed.length === 0 ? new Set<string>() : await d1(entriesSharingCopy(db, job.id, keyed));

  const stmts = [
    ...insertDeletionStmts(
      db,
      run.id,
      candidates.map((c) => ({
        path: c.path,
        dstPath: c.dst_path,
        size: c.dst_size,
        ...(shared.has(c.path)
          ? { deferred: NOT_DELETED_SHARED }
          : c.size > 0 && failedSizes.has(c.size)
            ? { deferred: NOT_DELETED_MAYBE_RENAMED }
            : {}),
      })),
    ),
    // In the same batch: the entry of a shared candidate goes when an entry that stays names the copy.
    ...keyed.filter((k) => shared.has(k.path)).map((k) => removeSharedEntryStmt(db, job.id, run.id, k.path, k.dstPath, k.fold)),
  ];
  if (stmts.length > 0) await d1(db.batch(stmts));
  const last = rows[rows.length - 1];
  return { done: rows.length < limit, after: last === undefined ? afterId : last.id };
}

/**
 * Decides once per run whether the pending delete items go: a decision already stored is
 * answered as it is. No pending item → no decision (`go: false`). More than half of the entries
 * the job had before this run (no minimum), unless the run's approval covers this many
 * (`allowDeleteMax ≥ n`, review I-3) → every pending delete item is skipped, the run gets the
 * too_many warning and stores n (`mirror_pending`, what the next approval approves); otherwise
 * `go`.
 */
export async function mirrorDecide(ctx: TransferCtx): Promise<{ go: boolean }> {
  const { db, job, run } = ctx;
  if (!job.mirror) return { go: false };
  const state = await storedState(db, run.id);
  if (!undecided(state)) return { go: state === "go" };
  const row = await d1(
    db
      .prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND action = 'delete' AND status = 'pending'")
      .bind(run.id)
      .first<{ n: number }>(),
  );
  const n = row?.n ?? 0;
  if (n === 0) return { go: false };
  // Ruling 7 again, right before `go` can be stored: marks lost since mirrorCheck skip the phase.
  if (!(await seenMatches(db, job, run.id))) {
    await d1(skipPending(db, run.id, MIRROR_WARNINGS.seen_mismatch, skippedState("seen_mismatch"), null));
    return { go: (await storedState(db, run.id)) === "go" };
  }
  // Only entries from before this run (C1): those it just wrote must not raise the limit.
  const total = await d1(countEntries(db, job.id, run.id));
  // An approval is for the count it was given for (review I-3): never for more deletions.
  const approved = run.allowLargeDelete && run.allowDeleteMax !== null && n <= run.allowDeleteMax;
  // More than half (owner's decision, no minimum): 1 of 1 and 3 of 4 need approval, 2 of 4 does not.
  if (2 * n > total && !approved) {
    await d1(skipPending(db, run.id, tooManyWarning(n, total), skippedState("too_many"), n));
  } else {
    // Ruling 7 a last time, in the statement that stores `go`: marks lost since the check above
    // leave the state undecided, and the phase is skipped as above.
    const set = await d1(
      db.prepare(`UPDATE runs SET mirror_state = 'go' WHERE id = ?1 AND ${UNDECIDED_SQL} AND ${SEEN_MATCH_SQL}`).bind(run.id, job.id).run(),
    );
    if (set.meta.changes === 0 && undecided(await storedState(db, run.id))) {
      await d1(skipPending(db, run.id, MIRROR_WARNINGS.seen_mismatch, skippedState("seen_mismatch"), null));
    }
  }
  // A racing attempt may have decided first: answer what is stored.
  return { go: (await storedState(db, run.id)) === "go" };
}

/**
 * Skips every pending delete item of the run and stores the skip (`warning`, `state`, and
 * `mirror_pending` = `pending`), in one batch, only while no decision is stored.
 */
function skipPending(db: D1Database, runId: string, warning: string, state: string, pending: number | null): Promise<D1Result[]> {
  return db.batch([
    db
      .prepare(
        `UPDATE run_items SET status = 'skipped', error = ?2
         WHERE run_id = ?1 AND action = 'delete' AND status = 'pending'
           AND EXISTS (SELECT 1 FROM runs WHERE id = ?1 AND ${UNDECIDED_SQL})`,
      )
      .bind(runId, NOT_DELETED_SKIPPED),
    db
      .prepare(
        `UPDATE runs SET warning = ${WARNING_WITH_EARLIER_SQL}, mirror_state = ?3, mirror_pending = ?4
         WHERE id = ?1 AND ${UNDECIDED_SQL}`,
      )
      .bind(runId, warning, state, pending),
  ]);
}

/** Deletes one item's copy; returns null when it is gone, else the item's error. Throws what the caller sorts. */
async function deleteCopy(ctx: TransferCtx, item: RunItem): Promise<string | null> {
  const { db, job, dst } = ctx;
  const dstPath = item.dstPath;
  if (dstPath === null || reservedSource(item.path) || !deletableDst(job, dstPath)) return NOT_DELETED_RESERVED;
  const entry = await d1(getEntry(db, job.id, item.path));
  if (entry === null || entry.dstPath !== dstPath) return NOT_DELETED_CHANGED;
  // The run's scan settled this file (Ruling 14 of plan 2026-12-02): it is at the source; never deleted.
  if (entry.seenRunId === ctx.run.id) return NOT_DELETED_CHANGED;
  // Ruling 17 of plan 2026-12-04, the last check before the destination is touched: another entry
  // of the job names this copy (one may have been written since the delete items were made).
  const fold = copyKeyOf(ctx, dstPath);
  if (fold !== null && (await d1(entriesSharingCopy(db, job.id, [{ path: item.path, fold }]))).has(item.path)) {
    return NOT_DELETED_SHARED;
  }
  const old = await dst.stat(dstPath);
  if (old?.isDir === true) return NOT_DELETED_FOLDER;
  if (old !== null && old.size !== entry.dstSize) return NOT_DELETED_CHANGED;
  if (job.keepVersions > 0) {
    // Also records a move an earlier attempt made but did not record (old is then null).
    await keepVersion(ctx, item.path, dstPath, "deleted", old);
    if (!dst.capabilities.atomicMove && old !== null) await dst.delete(dstPath);
  } else if (old !== null) {
    await dst.delete(dstPath);
  }
  return null;
}

/** The item's outcome: null (deleted) or its error; rethrows a retryable error unless this is the last attempt. */
async function outcomeOf(ctx: TransferCtx, item: RunItem, lastAttempt: boolean): Promise<string | null> {
  try {
    return await deleteCopy(ctx, item);
  } catch (e) {
    if (e instanceof DbError) throw e;
    // A connect failure no retry can fix ends the run (the step answers fatal), no item fails.
    if (isConnectFatal(e)) throw e;
    if (e instanceof ItemFailure) return `not deleted: ${e.itemError}`;
    if (e instanceof ProviderError) {
      if (e.retryable) {
        if (lastAttempt) return `${NOT_DELETED_TRANSIENT} (${codeOf(e)})`;
        throw e;
      }
      if (e instanceof AuthExpired) return NOT_DELETED_AUTH;
      return `not deleted: destination error (${e.name})`;
    }
    throw e; // a bug stops the run
  }
}

/**
 * Records an item's outcome, counter first; only a still-pending item is changed or counted. A
 * shared copy (NOT_DELETED_SHARED, Ruling 17 of plan 2026-12-04) is no failure and no deletion:
 * the item is `skipped` with that text and its entry removed where `removeSharedEntryStmt`
 * allows it, in one batch, with no counter.
 */
async function recordOutcome(ctx: TransferCtx, item: RunItem, error: string | null): Promise<void> {
  const { db, job, run } = ctx;
  if (error === NOT_DELETED_SHARED) {
    const fold = item.dstPath === null ? null : copyKeyOf(ctx, item.dstPath);
    await d1(
      db.batch([
        db
          .prepare(
            `UPDATE run_items SET status = 'skipped', error = ?
             WHERE run_id = ? AND path = ? AND action = 'delete' AND status = 'pending'`,
          )
          .bind(error, run.id, item.path),
        ...(item.dstPath === null || fold === null ? [] : [removeSharedEntryStmt(db, job.id, run.id, item.path, item.dstPath, fold)]),
      ]),
    );
    return;
  }
  const counter = (sets: string) =>
    db
      .prepare(
        `UPDATE runs SET ${sets} WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})
           AND EXISTS (SELECT 1 FROM run_items WHERE run_id = ?1 AND path = ?2 AND action = 'delete' AND status = 'pending')`,
      )
      .bind(run.id, item.path);
  const finish = db
    .prepare(
      `UPDATE run_items SET status = ?, error = ?
       WHERE run_id = ? AND path = ? AND action = 'delete' AND status = 'pending'`,
    )
    .bind(error === null ? "done" : "failed", error, run.id, item.path);
  if (error === null) {
    await d1(
      db.batch([
        counter("files_deleted = files_deleted + 1"),
        finish,
        db
          .prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ? AND dst_path = ?")
          .bind(job.id, item.path, item.dstPath),
      ]),
    );
  } else {
    // Deviations 7: a failed deletion enters the total it fails in; the index entry is kept.
    await d1(db.batch([counter("files_failed = files_failed + 1, files_total = files_total + 1"), finish]));
  }
}

/**
 * Deletes one page (MIRROR_DELETE_PAGE, by path) of the run's pending delete items,
 * MIRROR_DELETE_CONCURRENCY at a time. `done` once none is left (or the run's decision is not
 * `go`). A retryable provider error is rethrown after the page's other items finished, leaving
 * its item pending, unless `opts.lastAttempt`, when it fails the item. A DbError or a bug
 * propagates.
 */
export async function mirrorDeleteStep(ctx: TransferCtx, opts: { lastAttempt: boolean }): Promise<{ done: boolean }> {
  const { db, job, run } = ctx;
  // Defence in depth: never delete without a stored `go`.
  if (!job.mirror || (await storedState(db, run.id)) !== "go") return { done: true };
  const items = await d1(nextItems(db, run.id, { action: "delete", status: "pending" }, MIRROR_DELETE_PAGE));
  if (items.length === 0) return { done: true };

  const fatal: unknown[] = [];
  const retry: ProviderError[] = [];
  let next = 0;
  const worker = async () => {
    while (fatal.length === 0 && next < items.length) {
      const item = items[next++]!;
      try {
        await recordOutcome(ctx, item, await outcomeOf(ctx, item, opts.lastAttempt));
      } catch (e) {
        if (e instanceof ProviderError && e.retryable) retry.push(e);
        else fatal.push(e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MIRROR_DELETE_CONCURRENCY, items.length) }, worker));
  if (fatal.length > 0) throw fatal[0];
  if (retry.length > 0) throw retry[0]!;
  return { done: false };
}
