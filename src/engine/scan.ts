/**
 * The scan phase: lists the job's source folder recursively, a page at a time, recording every
 * file that passes the job's globs as a run item (path relative to the source folder).
 *
 * Progress lives in `scan_queue`, one row per folder (full path from the remote root) with the
 * list cursor of its next page: NULL = not listed yet, DONE = finished. Rows are kept after a
 * folder is finished, so a folder is never queued twice and an empty queue is distinguishable
 * from a finished one; the partial index `scan_queue_pending` (migration 0003) covers only the
 * unfinished rows, so finding the next folders never reads the finished ones. Counters are
 * computed in SQL from the rows each insert adds, so a page listed again — after a step died
 * between its batches, or by two attempts racing — inserts nothing and counts nothing twice.
 *
 * A step works in waves. A wave picks up to `budget.concurrency` unfinished folders, smallest
 * path first (NEXT_PENDING_SQL; default 1, clamped to 1..MAX_SCAN_CONCURRENCY), lists one page
 * of each at the same time, looks up which of all their paths the run already has in one go,
 * and records them folder after folder, in the pick's order: each folder's statement groups in
 * the order of a one-folder wave (its items with their counters, its subfolders, and last the
 * group with the folder's next cursor), all packed into `db.batch`es of at most
 * MAX_BATCH_STATEMENTS statements (`packBatches`, never splitting a group) and sent one after
 * another. So a folder's cursor moves only once all its items are in, and a wave that dies
 * between two batches leaves each folder either finished or listed again by the retry. A wave of
 * one folder is the one-folder scan, statement for statement. A wave lists each folder once, so a
 * folder's pages are still recorded in order. Errors in a wave: a folder that answers NotFound or
 * Fatal `duplicate_name` (and is not the source folder) becomes its placeholder (below) and is
 * finished; any other listing error leaves that folder pending with nothing of it written, the
 * rest of the wave is recorded, then the error is thrown; an error found while classifying a page
 * (UNUSABLE_CURSOR, a link loop) or by the too-deep cap drops that folder and every one after it
 * in the wave, records the ones before it, then is thrown. With several, the first folder's error
 * is thrown, once every listing of the wave has settled.
 *
 * Names with an empty, "." or ".." segment (possible in S3 keys) are never followed: such a file
 * becomes a failed item; such a folder is not queued, and a failed placeholder item "<folder>/"
 * (UNSUPPORTED_FOLDER) records the omission. Names with U+0000 or an unpaired surrogate become
 * failed placeholders the same way, recorded with U+FFFD in their place (`recordablePath`, as is
 * every placeholder and skipped link), so no row of the run holds U+0000; a listing cursor holding
 * U+0000 fails the scan Fatal (UNUSABLE_CURSOR). Names the provider reports in `unsupported` become
 * failed placeholders the same way: S3 folders with an empty name and objects holding data whose
 * key ends in "/" (reason "name"), and WebDAV children the server would not describe (reason
 * "undescribed", with their own messages), WebDAV children whose href segment the app cannot
 * address (reason "unaddressable": not UTF-8, "." or "..", an encoded "/"; UNADDRESSABLE_NAME, and
 * "<folder>/" UNADDRESSABLE_FOLDER for a folder, recorded at the segment as sent), S3 names with
 * "Encode special names" on that a listing ignoring the delimiter sent holding "/" (reason
 * "unaddressable" too, recorded at the name as sent), and S3 files listed without a valid size
 * (reason "size"). A file and a folder of the same name are both kept.
 * The placeholders that stand for source files the scan could not see (UNDESCRIBED_FOLDER,
 * UNDESCRIBED_FILE, FOLDER_NOT_FOUND, TOO_DEEP_FOLDER, UNADDRESSABLE_NAME, UNADDRESSABLE_FOLDER;
 * mirror deletions are skipped while one exists, src/engine/mirror.ts SCAN_GAP_ERRORS) are never
 * filtered out by the job's globs or the temp-name test: an undescribed "file" may be a folder (its
 * kind is guessed from its href), and an unaddressable name's real name is unknown.
 * A folder more than MAX_DEPTH (64) segments below the source folder (a link loop, or a tree too
 * deep) is not followed: it becomes the failed placeholder "<folder>/" (TOO_DEEP_FOLDER) and the
 * scan goes on with the rest. A link loop (a server that follows a symbolic link to a folder
 * above it) would otherwise be scanned up to 64 times over, or, with two such links in one
 * folder, never end; the scan fails Fatal LINK_LOOP (code LINK_LOOP_CODE, before anything of the
 * page is written, so a retried step fails the same way) when the too-deep folder's last
 * LOOP_WINDOW segments repeat with a period of 1 to LOOP_MAX_PERIOD segments (`endsInCycle`), or
 * when the page would bring the run's TOO_DEEP_FOLDER placeholders above MAX_TOO_DEEP_FOLDERS
 * (counted in SQL: the committed ones, plus the new ones of the wave's folders up to and
 * including this page's, in the pick's order; that folder and the ones after it are not
 * written). The scan picks the smallest unfinished paths first (NEXT_PENDING_SQL), so a loop is
 * followed downwards one level a wave, and either test trips within about 65 waves of the loop.
 * A subfolder that answers NotFound when its turn comes (deleted since its parent was listed, or
 * a server that lists a name it then cannot open) becomes a failed placeholder too
 * (FOLDER_NOT_FOUND): its files are not in the backup, and the run must say so.
 *
 * Names a cloud drive lists but cannot hand over (Plan 3C) become failed placeholders with their
 * own messages: reason "duplicate" (two items of one folder share the exact name; nothing is
 * picked) is DUPLICATE_NAME for a file and "<folder>/" DUPLICATE_FOLDER for a folder, which is
 * not scanned; reason "native" (a Google item with no downloadable form) is NOT_DOWNLOADABLE,
 * and for a folder (a pCloud Crypto folder, the only one listed so) "<folder>/"
 * PCLOUD_CRYPTO_FOLDER, not scanned and not a scan gap (the app never reads one; the index
 * holds entries under it only when a plain folder of that name was backed up before a Crypto
 * folder took its place, and mirror deleting those copies is then still right);
 * reason "export_too_large" is EXPORT_TOO_LARGE, reason "export_failed" EXPORT_FAILED. The file
 * ones pass the job's globs and the temp-name test like any file (their path is known);
 * DUPLICATE_FOLDER stands for files the scan could not see, so mirror deletions are skipped
 * while one exists. A subfolder whose own
 * listing fails Fatal with code `duplicate_name` (a folder on its path has a twin) becomes the
 * DUPLICATE_FOLDER placeholder where FOLDER_NOT_FOUND is made; at the job's source folder it
 * fails the run, as any fatal listing error does.
 *
 * Files named exactly like a temp upload (`isTempName`: `.ecs-tmp-<8 hex>-<16 hex>`) are left
 * behind by an interrupted transfer: a listed file of such a name is not made an item, nor is a
 * file of such a name the provider reports as unsupported (its failed placeholder is not made);
 * other `.ecs-tmp-…` names are kept. Each one dropped adds 1 to `runs.scan_temp_files` (migration
 * 0014), which the run's warning reports (`tempFilesWarning`). The test is on files only: a folder of such a name is
 * followed like any folder, and a link or an undescribed name still becomes its item whatever its
 * name (both below).
 * Folders named exactly `.ecs-versions` (previous versions, src/engine/versions.ts) are never
 * followed, at any depth below the source folder, and leave no placeholder; the run says so with
 * its warning SKIPPED_VERSIONS_FOLDER (owner's ruling: a job copying a backup must not drop its
 * versions unnoticed), which fails nothing; a later mirror warning is shown before it
 * (src/engine/mirror.ts WARNING_WITH_EARLIER_SQL). A folder whose name
 * only folds to it (`isReservedVersionsName`: ".ECS-Versions", ".ecs-versions.", NFKC variants)
 * is not followed either but becomes a failed placeholder "<folder>/" (RESERVED_NAME), so user
 * data is never dropped silently. A *file* of either name is an ordinary item, and a source
 * folder that is itself inside a versions folder is scanned as usual (only names below it are
 * checked).
 *
 * Names listed with reason "link" (an SFTP symbolic link to a folder, a broken link, a special
 * file; Plan 3B ruling 3) become items already skipped (`insertSkippedStmts`: action skip, status
 * skipped, size 0, error SKIPPED_LINK) at their own path, never "<path>/", counted in
 * `files_total` and `files_skipped`: never a failure, so the run can still end `succeeded`. Every
 * one does, whatever the job's globs and the temp-name test say (controller's ruling, Task 4 fix
 * 2): a link may stand where a backed-up folder was, and mirror needs the item to keep that
 * path and everything under it (src/engine/mirror.ts), as a real folder is followed whatever
 * the globs say. The step that finishes the scan sets the run's warning
 * `skippedLinksWarning(n)` from the rows (SCAN_WARNING_SQL), after SKIPPED_VERSIONS_FOLDER
 * when that one is set ("skipped N links or special files; also <it>"); a later mirror warning is
 * shown before both. Documents too large to export (EXPORT_TOO_LARGE items, Plan 3C Task 10) add
 * `exportTooLargeWarning(m)` to that text the same way ("<links>; also <export>; also <versions>"),
 * and so do the two counts below: "<links>; also <export>; also <empty folders>; also <temp
 * files>; also <versions>", each part only when its count is above 0.
 *
 * Empty folders are not recreated (the app copies files only); the run says how many. A folder
 * other than the job's source folder whose whole listing is one page with no entries and nothing
 * `unsupported` adds 1 to `runs.scan_empty_folders` (`emptyFoldersWarning`), except, on a decrypt
 * job with encrypted names, a folder whose own name has the piece shape (`isPieceSegment`,
 * FORMAT.md 6.6): an empty piece folder holds no name (plan 2026-12-04 Ruling 18). A folder
 * listed empty over several pages (a provider that pages an empty folder) is not counted:
 * telling it apart would need state across pages, and the count is a notice, never a guard.
 * Neither count makes a run item, so mirror's empty_scan guard still sees a source that holds
 * only empty folders as empty. Both counts are written in the statement group of the page's
 * `finish`, before it, and only while the folder's cursor is still the one the page was listed
 * with, so a page listed again (or by a racing attempt) counts nothing twice.
 *
 * Settling unchanged files (plan 2026-12-02 "fewer D1 writes", Tasks 6 to 8). With `settle`
 * given (the Workflow gives it on every transfer job, src/workflows/transfer-run.ts `settleFor`),
 * the wave's one lookup (`scanLookup`) answers, per listed path, whether the run has an item and
 * the job's index entry. A file whose entry this run already marked is left out (it is settled
 * and counted). A new file with an entry that `settle.decide` finds unchanged is settled, with
 * one more condition on a job whose names can clash (`foldOf` given, rule 4 of the plan; the
 * Workflow gives it when `clashCheckApplies`: plain destination names on a destination that may
 * merge names, and every decrypt job with encrypted names, whose source may hold one long name in
 * both stored forms, plan 2026-12-04 Ruling 17; the key is then `clashKeyFor` of the destination
 * path, the exact path on a destination that keeps names apart): its entry stores the file's
 * clash key and no other entry of the job stores it (`sharedFolds`); so a settled file is the
 * only stored member of its clash group, and the plan's clash rule lets it win against any row
 * of its group (src/db/items.ts `clashLookupSql`). An entry whose stored key
 * differs from the file's (NULL on entries made before migration 0019) gets the file's key
 * (`backfillFoldStmts`, in the wave's first batches) and the file takes the slow path this run.
 * A settled file gets no item: its entry is marked and counted instead (`markSeenStmts`, where
 * its insert would have gone, before the folder's placeholders and links); every other file gets
 * its row as today, and neither that insert nor an ordinary placeholder's touches a path whose
 * entry this run marked (`insertScannedStmts`' `unlessSeenBy`), so a file has a row or a mark,
 * however two attempts listed it. Two exceptions, both from two attempts that list one path
 * differently (the first settled it, the source changed before the retry), and both on purpose:
 * a link's row (it shields the entries below it from mirror deletions, `linkedFolders`) and a gap
 * placeholder's row (SCAN_GAP_PLACEHOLDERS: mirror's `scan_incomplete` guard must see it) are
 * recorded beside the mark. That path is then counted twice in `files_total` (and the link in
 * `files_skipped`, the placeholder in `files_failed`): one too many, for one run, erring towards
 * keeping files (review M1 and M2 of Tasks 5 to 7, plan 2026-12-02).
 * The wave's statements go in two runs of batches: first everything but the folders' cursor
 * groups, then, after the check below, the cursor groups. The check (I1): a mark that changed
 * fewer entries than its paths fell short (a replay, an entry removed meanwhile, a row); the
 * paths of such marks that have neither a row nor this run's mark get an ordinary row
 * (`insertScannedStmts`), unless the run is no longer active (then nothing is written). So a
 * file the scan listed ends it with a row or a mark, and a folder's cursor moves only after.
 * Without `settle` the scan is as before, statement for statement.
 *
 * Nothing here logs: paths would leak plaintext names.
 */
import { isPieceSegment } from "@storagerelay/crypto";
import {
  DUPLICATE_FOLDER,
  DUPLICATE_NAME,
  EXPORT_FAILED,
  EXPORT_TOO_LARGE,
  FOLDER_NOT_FOUND,
  INVALID_SIZE,
  LINK_LOOP,
  NOT_DOWNLOADABLE,
  PCLOUD_CRYPTO_FOLDER,
  SKIPPED_LINK,
  TOO_DEEP_FOLDER,
  TRAILING_SLASH,
  UNADDRESSABLE_FOLDER,
  UNADDRESSABLE_NAME,
  UNDESCRIBED_FILE,
  UNDESCRIBED_FOLDER,
  UNSUPPORTED_FOLDER,
  UNSUPPORTED_FOLDER_ENCODABLE,
  UNSUPPORTED_NAME,
  UNSUPPORTED_NAME_ENCODABLE,
  emptyFoldersWarning,
  tempFilesWarning,
} from "../../shared/item-messages.js";
import {
  backfillFoldStmts,
  markSeenStmts,
  markedPaths,
  scanLookup,
  seenChunks,
  sharedFolds,
  type LookupEntry,
  type SeenGroup,
} from "../db/index-entries.js";
import { existingPaths, insertScannedStmts, insertSkippedStmts } from "../db/items.js";
import type { Job } from "../db/jobs.js";
import { ACTIVE_STATUS_SQL, type Run } from "../db/runs.js";
import { Fatal, NotFound, type Entry, type ListPage, type Provider, type UnsupportedName } from "../providers/types.js";
import { matchesFilters } from "./glob.js";
import { hasUnsupportedSegment, recordablePath } from "./paths.js";
import { isTempName } from "./streams.js";
import { RESERVED_NAME, isReservedVersionsName, isVersionsDir } from "./versions.js";

/**
 * Cursor of a finished folder; NUL never occurs in a provider's list cursor (enforced: `scanStep`
 * fails Fatal UNUSABLE_CURSOR on a page whose cursor holds U+0000). Spelled as SQL
 * (`char(0) || 'done'`) in the queries below, exactly as in the partial index's WHERE clause,
 * so SQLite can use the index.
 */
const DONE = "\u0000done";
const PENDING = "(cursor IS NULL OR cursor <> char(0) || 'done')";

/**
 * The run's next unfinished folders, smallest path first (?1 run id, ?2 how many). A folder in
 * progress (a page listed, more to come) is not always among the smallest: a wave may queue
 * subfolders of one folder that sort before another folder of the same wave. It is picked again
 * in a later wave, and its pages are still listed in order (one page of a folder per wave).
 */
export const NEXT_PENDING_SQL = `SELECT dir, cursor FROM scan_queue WHERE run_id = ?1 AND ${PENDING} ORDER BY dir LIMIT ?2`;
/** Whether the run has an unfinished folder. */
export const ANY_PENDING_SQL = `SELECT 1 AS one FROM scan_queue WHERE run_id = ? AND ${PENDING} LIMIT 1`;

/** The Fatal message for a listing page whose cursor holds U+0000 (it could pass for DONE). */
export const UNUSABLE_CURSOR = "the source returned an unusable listing cursor";

/*
 * The placeholder errors (shared/item-messages.ts, re-exported here under their old home):
 * UNSUPPORTED_FOLDER (a folder the scan refused to follow), UNDESCRIBED_FILE and
 * UNDESCRIBED_FOLDER (names the server listed but would not describe), FOLDER_NOT_FOUND (a
 * subfolder that was listed but answered NotFound), INVALID_SIZE (reason "size"), TRAILING_SLASH
 * (an S3 object holding data whose key ends in "/"), DUPLICATE_NAME (reason "duplicate"),
 * DUPLICATE_FOLDER (a folder whose name is not unique, not scanned), NOT_DOWNLOADABLE (reason
 * "native"), PCLOUD_CRYPTO_FOLDER (a folder with reason "native"), EXPORT_TOO_LARGE (reason
 * "export_too_large"), EXPORT_FAILED (reason "export_failed"; not in the run's warning), SKIPPED_LINK (a skipped item), TOO_DEEP_FOLDER (a
 * folder past MAX_DEPTH), UNADDRESSABLE_NAME and UNADDRESSABLE_FOLDER (reason "unaddressable");
 * LINK_LOOP is the Fatal's message (the run's error, src/workflows/transfer-run.ts), not an item.
 */
export {
  DUPLICATE_FOLDER,
  DUPLICATE_NAME,
  EXPORT_FAILED,
  EXPORT_TOO_LARGE,
  FOLDER_NOT_FOUND,
  INVALID_SIZE,
  LINK_LOOP,
  NOT_DOWNLOADABLE,
  PCLOUD_CRYPTO_FOLDER,
  SKIPPED_LINK,
  TOO_DEEP_FOLDER,
  TRAILING_SLASH,
  UNADDRESSABLE_FOLDER,
  UNADDRESSABLE_NAME,
  UNDESCRIBED_FILE,
  UNDESCRIBED_FOLDER,
  UNSUPPORTED_FOLDER,
  UNSUPPORTED_FOLDER_ENCODABLE,
  UNSUPPORTED_NAME_ENCODABLE,
};

/**
 * The placeholder errors that stand for source files the scan could not see (src/engine/mirror.ts
 * SCAN_GAP_ERRORS: these, and the old texts of runs scanned before them). Mirror deletions are
 * skipped while a run holds one (`scan_incomplete`), so such a placeholder is recorded even at a
 * path this run settled (review M2 of Tasks 5 to 7, plan 2026-12-02): see the header.
 */
export const SCAN_GAP_PLACEHOLDERS: readonly string[] = [
  FOLDER_NOT_FOUND,
  UNDESCRIBED_FOLDER,
  UNDESCRIBED_FILE,
  DUPLICATE_FOLDER,
  TOO_DEEP_FOLDER,
  UNADDRESSABLE_NAME,
  UNADDRESSABLE_FOLDER,
];

/** The `Fatal` code with which a cloud drive refuses a path that has a duplicate name on it. */
const DUPLICATE_NAME_CODE = "duplicate_name";

/** The run's warning once the scan skipped a folder named exactly `.ecs-versions`. */
export const SKIPPED_VERSIONS_FOLDER = "skipped a folder named .ecs-versions: previous versions are not copied";

/** The run's warning for n skipped links: `skipped ${n} links or special files`. */
export const skippedLinksWarning = (n: number): string => `skipped ${n} links or special files`;

/** `skippedLinksWarning(n)` spelled in SQL over the CTE column `n` (kept identical; tested). */
const LINKS_TEXT_SQL = "'skipped ' || n || ' links or special files'";

/** The run's warning for n documents the provider would not export (Plan 3C Task 10). */
export const exportTooLargeWarning = (n: number): string => `not copied: ${n} documents too large to export`;

/** `exportTooLargeWarning(m)` spelled in SQL over the CTE column `m` (kept identical; tested). */
const EXPORT_TEXT_SQL = "'not copied: ' || m || ' documents too large to export'";

/**
 * `text(col)` as a SQL string expression over the column `col`: the catalogue's own text with its
 * number spliced in, so the SQL can never drift from it (the texts hold no U+0000).
 */
const sqlText = (text: (n: string) => string, col: string): string =>
  `'${text("\u0000").replaceAll("'", "''").replace("\u0000", `' || ${col} || '`)}'`;

/** `emptyFoldersWarning(e)` and `tempFilesWarning(k)` in SQL over the CTE columns `e` and `k`. */
const EMPTY_TEXT_SQL = sqlText(emptyFoldersWarning, "e");
const TEMP_TEXT_SQL = sqlText(tempFilesWarning, "k");

/**
 * Sets the run's scan warning from its rows and counters (?1 run id, ?2 SKIPPED_LINK, ?3
 * SKIPPED_VERSIONS_FOLDER, ?4 EXPORT_TOO_LARGE), so a retried step writes the same text. The
 * text t joins, in this order and with "; also ", each part whose count is above 0:
 * `skippedLinksWarning(n)` (n skipped links), `exportTooLargeWarning(m)` (m failed
 * EXPORT_TOO_LARGE items), `emptyFoldersWarning(e)` and `tempFilesWarning(k)` (the run's
 * `scan_empty_folders` and `scan_temp_files`). It is built as "; also <part>" per part with the
 * first 7 characters dropped, NULL when no part is. With a t, a NULL warning becomes t, the
 * versions warning becomes "t; also <it>", and anything else (this step ran before) stays.
 */
export const SCAN_WARNING_SQL = `WITH s(n) AS (
    SELECT COUNT(*) FROM run_items WHERE run_id = ?1 AND error = ?2 AND status = 'skipped'
  ), x(m) AS (
    SELECT COUNT(*) FROM run_items WHERE run_id = ?1 AND error = ?4 AND status = 'failed'
  ), c(e, k) AS (
    SELECT scan_empty_folders, scan_temp_files FROM runs WHERE id = ?1
  ), w(t) AS (
    SELECT NULLIF(substr(
        CASE WHEN n > 0 THEN '; also ' || ${LINKS_TEXT_SQL} ELSE '' END ||
        CASE WHEN m > 0 THEN '; also ' || ${EXPORT_TEXT_SQL} ELSE '' END ||
        CASE WHEN e > 0 THEN '; also ' || ${EMPTY_TEXT_SQL} ELSE '' END ||
        CASE WHEN k > 0 THEN '; also ' || ${TEMP_TEXT_SQL} ELSE '' END, 8), '') FROM s, x, c
  )
  UPDATE runs SET warning = CASE
      WHEN warning IS NULL THEN (SELECT t FROM w)
      WHEN warning = ?3 THEN (SELECT t FROM w) || '; also ' || ?3
      ELSE warning END
    WHERE id = ?1 AND (SELECT t FROM w) IS NOT NULL`;

/**
 * Adds a page's empty folder (?4, 0 or 1) and temp-named files (?5) to the run's counters (?1 run
 * id), only while the folder (?2) still has the cursor the page was listed with (?3, NULL for the
 * first page): it sits in the page's last statement group, before the statement that moves that
 * cursor, so a page listed again counts nothing twice.
 */
const SCAN_NOTES_SQL = `UPDATE runs SET scan_empty_folders = scan_empty_folders + ?4, scan_temp_files = scan_temp_files + ?5
  WHERE id = ?1 AND EXISTS (SELECT 1 FROM scan_queue WHERE run_id = ?1 AND dir = ?2 AND cursor IS ?3)`;

/** Rows per multi-row `scan_queue` insert (2 binds each, D1 allows 100). */
const QUEUE_ROWS = 49;

/**
 * Deepest folder followed, in segments below the source folder; a deeper one (a link loop, or a
 * tree too deep) becomes the failed placeholder "<folder>/" TOO_DEEP_FOLDER.
 */
export const MAX_DEPTH = 64;

/** The `Fatal` code of a scan that found a link loop; the Workflow shows LINK_LOOP for it. */
export const LINK_LOOP_CODE = "link_loop";
/** How many TOO_DEEP_FOLDER placeholders a run may hold; one more is taken for a link loop. */
export const MAX_TOO_DEEP_FOLDERS = 16;
/** The trailing segments of a too-deep folder `endsInCycle` looks at, and the longest period. */
export const LOOP_WINDOW = 32;
export const LOOP_MAX_PERIOD = 8;

/**
 * Whether `segments` end in a repeating cycle: their last LOOP_WINDOW segments are periodic with
 * a period of 1 to LOOP_MAX_PERIOD (a/l/l/l…, a/x/y/x/y…), as the paths a server makes when it
 * follows a link to a folder above it. Names are compared exactly, as the server lists them.
 */
export function endsInCycle(segments: readonly string[]): boolean {
  if (segments.length < LOOP_WINDOW) return false;
  const tail = segments.slice(-LOOP_WINDOW);
  for (let p = 1; p <= LOOP_MAX_PERIOD; p++) {
    let periodic = true;
    for (let i = p; i < tail.length && periodic; i++) periodic = tail[i] === tail[i - p];
    if (periodic) return true;
  }
  return false;
}

/** The scan's Fatal for a link loop (see the header). */
const linkLoop = () => new Fatal(LINK_LOOP, { code: LINK_LOOP_CODE });

/** Most folders one wave lists at the same time (a Worker's outgoing connections). */
export const MAX_SCAN_CONCURRENCY = 6;

export interface ScanBudget {
  /**
   * Stop starting new waves once this many entries were listed in the step (≈2000); a wave asks
   * for at most as many folders as entries are left, so with 1 a wave is one folder.
   */
  maxEntries: number;
  /** Most statements per `db.batch` (default MAX_BATCH_STATEMENTS; tests lower it). */
  batchStatements?: number;
  /** Folders listed at the same time (default 1; clamped to 1..MAX_SCAN_CONCURRENCY; not a positive integer → 1). */
  concurrency?: number;
}

/**
 * `budget.concurrency` as a wave's size: 1..MAX_SCAN_CONCURRENCY, 1 when not a positive integer.
 * Exported for the Workflow (`scanConcurrencyFor`), so the two clamps cannot drift.
 */
export function waveSize(concurrency: number | undefined): number {
  if (concurrency === undefined || !Number.isInteger(concurrency) || concurrency < 1) return 1;
  return Math.min(concurrency, MAX_SCAN_CONCURRENCY);
}

/** A row of `scan_queue`: a folder and the cursor of its next page (NULL: not listed yet). */
type QueueRow = { dir: string; cursor: string | null };

/**
 * What a wave records for one of its folders: a listed page, or the placeholder of a subfolder
 * that answered NotFound or Fatal `duplicate_name` (its `error`), finished with it.
 */
type WaveOutcome =
  | { kind: "page"; index: number; outcome: PageOutcome }
  | { kind: "gone"; index: number; row: QueueRow; error: string };

/**
 * The path of `full` relative to the source folder `root`, or null when it is not inside it.
 * `root + "/"` (an empty name directly in the source folder) is "".
 */
function relativeTo(root: string, full: string): string | null {
  if (root === "") return full;
  return full.startsWith(`${root}/`) ? full.slice(root.length + 1) : null;
}

/** The error of the failed placeholder for an unsupported file `u` (not "undescribed" or "link"). */
function fileError(u: UnsupportedName): string {
  switch (u.reason) {
    case "size":
      return INVALID_SIZE;
    case "duplicate":
      return DUPLICATE_NAME;
    case "native":
      return NOT_DOWNLOADABLE;
    case "export_too_large":
      return EXPORT_TOO_LARGE;
    case "export_failed":
      return EXPORT_FAILED;
    default:
      if (u.path.endsWith("/")) return TRAILING_SLASH;
      return u.encodable === true ? UNSUPPORTED_NAME_ENCODABLE : UNSUPPORTED_NAME;
  }
}

/** What one listed page of `row` means for the run; nothing here reads or writes D1. */
interface PageOutcome {
  row: { dir: string; cursor: string | null };
  /** `page.cursor` (undefined: the folder is finished). */
  next: string | undefined;
  /** Full paths to queue. */
  subdirs: string[];
  /** Paths relative to the source folder. */
  files: Entry[];
  /** Failed placeholder items, by their error. */
  refused: Map<string, Entry[]>;
  /** Links to folders, broken links and special files on this page (relative paths). */
  links: string[];
  /** A folder named exactly `.ecs-versions` was skipped on this page. */
  skippedVersions: boolean;
  /** Files dropped by the temp-name test on this page (each counted once). */
  temps: number;
  /** The whole listing of a folder below the source folder is this one empty page. */
  emptyFolder: boolean;
  /** What the page adds to the step's entry count: max(1, page.entries.length). */
  listed: number;
}

/**
 * Classifies one listed page of the folder `row` (see the header): its subfolders to queue, its
 * files, its failed placeholders, its links, and its notes. Throws Fatal UNUSABLE_CURSOR or the
 * link-loop Fatal before anything is returned, so nothing of the page is written.
 */
function classifyPage(job: Job, row: { dir: string; cursor: string | null }, page: ListPage): PageOutcome {
  // Before anything of the page is written: such a cursor could be stored as DONE and end the
  // folder early (only a hostile or broken source sends one).
  if (page.cursor?.includes("\u0000")) throw new Fatal(UNUSABLE_CURSOR);
  const listed = Math.max(1, page.entries.length);

  const subdirs: string[] = [];
  const files: Entry[] = [];
  /** Failed placeholder items, by their error. */
  const refused = new Map<string, Entry[]>();
  const placed = new Set<string>();
  // Recorded with U+0000 and unpaired surrogates replaced by U+FFFD (see the header); two
  // refused names that differ only there share one placeholder. A real file listed under that
  // exact path keeps it when it is on the same or an earlier page (its row goes in first, and
  // the insert ignores a path the run has); when the refused name's page comes first, the
  // placeholder holds the path and the real file is left out as already present, so it shows
  // as a failed "unsupported name" until the refused sibling goes. Never a deletion or an
  // overwrite: the path has an item in the run, and nothing is copied for it.
  const refuse = (listedPath: string, error: string, e?: Entry) => {
    const path = recordablePath(listedPath);
    if (placed.has(path)) return;
    placed.add(path);
    const list = refused.get(error) ?? [];
    list.push({ path, size: e?.size ?? 0, mtime: e?.mtime ?? null, isDir: false, validator: e?.validator ?? null });
    refused.set(error, list);
  };
  // A folder the scan does not follow shows in the run as a failed placeholder "<folder>/".
  const refuseFolder = (rel: string, error = UNSUPPORTED_FOLDER) => refuse(`${rel}/`, error);
  const nameOf = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
  const isTemp = (rel: string) => isTempName(nameOf(rel));
  // A file and a folder may share a name (S3 key "a" next to "a/b"): both are kept.
  const seen = new Set<string>();
  /** Links to folders, broken links and special files on this page (relative paths). */
  const links = new Set<string>();
  /** A folder named exactly `.ecs-versions` was skipped on this page. */
  let skippedVersions = false;
  /** Files dropped by the temp-name test on this page (relative paths; each counted once). */
  const temps = new Set<string>();
  const firstSight = (isDir: boolean, rel: string) => {
    const key = `${isDir ? "d" : "f"}:${rel}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };

  for (const e of page.entries) {
    const rel = relativeTo(job.srcPath, e.path);
    if (rel === null || !firstSight(e.isDir, rel)) continue;
    if (e.isDir) {
      if (isVersionsDir(nameOf(rel))) {
        skippedVersions = true; // previous versions: never data
        continue;
      }
      if (isReservedVersionsName(nameOf(rel))) {
        refuseFolder(rel, RESERVED_NAME);
        continue;
      }
      if (hasUnsupportedSegment(rel)) {
        refuseFolder(rel);
        continue;
      }
      const segments = rel.split("/");
      if (segments.length > MAX_DEPTH) {
        if (endsInCycle(segments)) throw linkLoop(); // nothing of the page is written yet
        refuseFolder(rel, TOO_DEEP_FOLDER); // not followed; the rest of the scan goes on
        continue;
      }
      subdirs.push(e.path);
    } else if (isTemp(rel)) {
      temps.add(rel);
    } else if (matchesFilters(rel, job.includeGlob, job.excludeGlob)) {
      if (hasUnsupportedSegment(rel)) refuse(rel, UNSUPPORTED_NAME, e);
      else files.push({ ...e, path: rel });
    }
  }
  // Names the provider could not represent as entries (S3 "a//b", data-holding "dir/" keys),
  // that the server would not describe (WebDAV children with no 2xx propstat), or that a cloud
  // drive cannot hand over (duplicate names, items with no download, exports refused).
  for (const u of page.unsupported ?? []) {
    const rel = relativeTo(job.srcPath, u.path);
    if (rel === null) continue;
    if (u.reason === "link") {
      // Skipped and counted, never failed (see the header); its own path, whatever `isDir` says.
      // Never filtered by the globs or the temp-name test: it may hide a backed-up folder.
      if (rel !== "") links.add(recordablePath(rel));
      continue;
    }
    if (u.reason === "unaddressable") {
      // Never filtered by the globs or the temp-name test: its real name is unknown, and a
      // "file" may be a folder (its kind may be guessed from its href).
      if (u.isDir) refuseFolder(rel, UNADDRESSABLE_FOLDER);
      else refuse(rel === "" ? "/" : rel, UNADDRESSABLE_NAME);
      continue;
    }
    const undescribed = u.reason === "undescribed";
    if (u.isDir && isVersionsDir(nameOf(rel))) {
      skippedVersions = true;
      continue;
    }
    if (u.isDir && isReservedVersionsName(nameOf(rel))) {
      refuseFolder(rel, RESERVED_NAME);
      continue;
    }
    if (u.isDir) {
      refuseFolder(
        rel,
        undescribed ? UNDESCRIBED_FOLDER
        : u.reason === "duplicate" ? DUPLICATE_FOLDER
        : u.reason === "native" ? PCLOUD_CRYPTO_FOLDER // only a pCloud Crypto folder (types.ts)
        : u.encodable === true ? UNSUPPORTED_FOLDER_ENCODABLE
        : UNSUPPORTED_FOLDER,
      );
    } else if (undescribed) {
      // Never filtered by the globs or the temp-name test: whether it is a file at all is only
      // a guess from its href, so it may hide a folder whose files mirror must not delete.
      refuse(rel === "" ? "/" : rel, UNDESCRIBED_FILE);
    } else if (isTemp(rel)) {
      temps.add(rel);
    } else if (matchesFilters(rel, job.includeGlob, job.excludeGlob)) {
      refuse(rel === "" ? "/" : rel, fileError(u));
    }
  }
  // The whole listing of a folder below the source folder is this one empty page (see the
  // header: an empty folder listed over several pages is not counted). On a decrypt job with
  // encrypted names, an empty piece folder (FORMAT.md 6.6: what a mirror deletion of a long
  // name leaves) holds no name and is not counted (plan 2026-12-04 Ruling 18).
  const emptyFolder =
    row.dir !== job.srcPath &&
    !(job.transform === "decrypt" && job.encryptNames && isPieceSegment(nameOf(row.dir))) &&
    row.cursor === null &&
    page.cursor === undefined &&
    page.entries.length === 0 &&
    (page.unsupported ?? []).length === 0;

  return {
    row,
    next: page.cursor,
    subdirs,
    files,
    refused,
    links: [...links],
    skippedVersions,
    temps: temps.size,
    emptyFolder,
    listed,
  };
}

/** Most statements in one scan `db.batch` (D1 limits a batch's duration, not its size). */
export const MAX_BATCH_STATEMENTS = 500;

/**
 * Packs statement groups, in order, into batches of at most MAX_BATCH_STATEMENTS statements,
 * never splitting a group. A big page (a WebDAV folder is one page however large) is then
 * recorded in several batches: the folder's cursor moves only with the last one, and every
 * insert and count before it is idempotent, so a step that dies between them lists the page
 * again and neither inserts nor counts anything twice.
 */
export function packBatches(
  groups: readonly D1PreparedStatement[][],
  max: number = MAX_BATCH_STATEMENTS,
): D1PreparedStatement[][] {
  const batches: D1PreparedStatement[][] = [];
  let current: D1PreparedStatement[] = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > max) {
      batches.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * What lets the scan settle an unchanged file (see the header): the job whose index it marks,
 * and whether a listed file (path relative to the source folder) is unchanged against its index
 * entry (the Workflow answers with the plan's own rule, `settleLocally`, src/engine/plan.ts).
 */
export interface ScanSettle {
  jobId: string;
  decide(file: Entry, entry: LookupEntry): Promise<boolean>;
}

/** `packBatches`, also telling where each group starts: `[batch, first statement]`. */
function packIndexed(
  groups: readonly D1PreparedStatement[][],
  max: number = MAX_BATCH_STATEMENTS,
): { batches: D1PreparedStatement[][]; at: [number, number][] } {
  const batches: D1PreparedStatement[][] = [];
  const at: [number, number][] = [];
  let current: D1PreparedStatement[] = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > max) {
      batches.push(current);
      current = [];
    }
    at.push([batches.length, current.length]);
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);
  return { batches, at };
}

/**
 * I1's repair (see the header) for `files`, the files of marks that fell short: those with
 * neither a row nor this run's mark get an ordinary row, unless the run is no longer this job's
 * active run (then nothing is written). Answers the subrequests it made.
 */
async function repairShortfall(
  db: D1Database,
  run: Run,
  jobId: string,
  files: readonly Entry[],
  foldOf: ((rel: string) => Promise<string | null>) | undefined,
  batchStatements: number | undefined,
): Promise<number> {
  let subrequests = 1;
  const active = await db
    .prepare(`SELECT 1 AS one FROM runs WHERE id = ? AND job_id = ? AND status IN (${ACTIVE_STATUS_SQL})`)
    .bind(run.id, jobId)
    .first();
  if (active === null) return subrequests;
  const paths = files.map((f) => f.path);
  const rows = await existingPaths(db, run.id, paths);
  const marked = await markedPaths(db, jobId, run.id, paths);
  subrequests += Math.ceil(paths.length / 99) + seenChunks(paths); // existingPaths' queries, then markedPaths'
  const missing = files.filter((f) => !rows.has(f.path) && !marked.has(f.path));
  if (missing.length === 0) return subrequests;
  let folds: Map<string, string> | undefined;
  if (foldOf !== undefined) {
    folds = new Map();
    for (const f of missing) {
      const fold = await foldOf(f.path);
      if (fold !== null) folds.set(f.path, fold);
    }
  }
  for (const batch of packBatches(insertScannedStmts(db, run.id, missing, null, folds, jobId), batchStatements)) {
    await db.batch(batch);
    subrequests++;
  }
  return subrequests;
}

/**
 * Scans up to `budget.maxEntries` entries (whole pages) of the run's source. Returns `done` when
 * every folder is finished, and `subrequests`: the D1 and list calls it made (one per list call;
 * a provider's own retries of a call are not counted); `idle` when it listed nothing at all. Safe
 * to call again after a failure or after it is done. Throws NotFound when the source folder does
 * not exist.
 *
 * `foldOf`, when given (the Workflow gives it when `clashCheckApplies`, src/engine/paths.ts),
 * answers a file's clash key (goal 8a) from its path relative to the source folder, or null when
 * it has none (a decrypt job's stray name); each new file's row stores it as `fold`. Failed
 * placeholders never get one. No subrequest: it maps names in memory. `settle`, when given, lets
 * the scan settle unchanged files (see the header).
 */
export async function scanStep(
  db: D1Database,
  run: Run,
  job: Job,
  src: Provider,
  budget: ScanBudget,
  foldOf?: (rel: string) => Promise<string | null>,
  settle?: ScanSettle,
): Promise<{ done: boolean; subrequests: number; idle?: true }> {
  let subrequests = 1;
  await db
    .prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, NULL) ON CONFLICT (run_id, dir) DO NOTHING")
    .bind(run.id, job.srcPath)
    .run();

  const next = db.prepare(NEXT_PENDING_SQL);
  // Only by the step that finishes the scan (it answers done: true); one statement.
  const warnOfLinks = () =>
    db.prepare(SCAN_WARNING_SQL).bind(run.id, SKIPPED_LINK, SKIPPED_VERSIONS_FOLDER, EXPORT_TOO_LARGE).run();
  const finish = (dir: string, cursor: string | undefined) =>
    db.prepare("UPDATE scan_queue SET cursor = ? WHERE run_id = ? AND dir = ?").bind(cursor ?? DONE, run.id, dir);

  const concurrency = waveSize(budget.concurrency);
  let listed = 0;
  while (listed < budget.maxEntries) {
    // The wave (see the header): never more folders than entries are left in the step's budget.
    const limit = Math.min(concurrency, Math.ceil(budget.maxEntries - listed));
    const { results: rows } = await next.bind(run.id, limit).all<QueueRow>();
    subrequests += 1 + rows.length; // the next folders, one list call each
    if (rows.length === 0) {
      await warnOfLinks();
      // The warning, and 1 more, as the one-folder scan has always counted this path. `idle`: the
      // step listed nothing (every folder was finished before it): it changed nothing but the
      // warning, which a repeat writes the same; the Workflow does not count it as progress.
      return listed === 0 ? { done: true, subrequests: subrequests + 2, idle: true } : { done: true, subrequests: subrequests + 2 };
    }

    // The only calls made at the same time. Each is caught into its result: nothing is thrown
    // before every listing of the wave has settled.
    const lists = await Promise.all(
      rows.map(async (row): Promise<{ row: QueueRow; page: ListPage } | { row: QueueRow; err: unknown }> => {
        try {
          return { row, page: await src.list(row.dir, row.cursor ?? undefined) };
        } catch (err) {
          return { row, err };
        }
      }),
    );

    // In the pick's order (smallest path first). `failure`: the error to throw once the wave's
    // kept folders are recorded; the first folder's in the pick's order wins.
    const kept: WaveOutcome[] = [];
    let failure: { index: number; error: unknown } | null = null;
    for (let index = 0; index < lists.length; index++) {
      const result = lists[index]!;
      if ("err" in result) {
        const { row, err } = result;
        // A subfolder that cannot be found now, or whose path holds a duplicate name, is recorded
        // as a failed placeholder, never as an empty folder (see the header); the source folder
        // itself failing is the job's problem.
        const error =
          err instanceof NotFound
            ? FOLDER_NOT_FOUND
            : err instanceof Fatal && err.code === DUPLICATE_NAME_CODE
              ? DUPLICATE_FOLDER
              : null;
        if (error !== null && row.dir !== job.srcPath) {
          kept.push({ kind: "gone", index, row, error });
          continue;
        }
        // Any other listing error: this folder stays pending, the rest of the wave goes on.
        failure ??= { index, error: err };
        continue;
      }
      try {
        // Throws (UNUSABLE_CURSOR, a link loop) before anything of the page is written: this
        // folder and the ones after it are dropped.
        kept.push({ kind: "page", index, outcome: classifyPage(job, result.row, result.page) });
      } catch (err) {
        failure ??= { index, error: err };
        break;
      }
    }

    const pages = kept.flatMap((k) => (k.kind === "page" ? [k.outcome] : []));
    const placeholdersOf = (o: PageOutcome) => [...o.refused.values()].flat();
    const lookups = pages.flatMap((o) => [...o.files, ...placeholdersOf(o)].map((f) => f.path));
    let existing: Set<string>;
    let entries = new Map<string, LookupEntry>();
    if (settle === undefined) {
      subrequests += Math.ceil(lookups.length / 99); // existence checks (≤ 99 paths a query)
      existing = await existingPaths(db, run.id, lookups);
    } else {
      // The existence checks and the index entries in one lookup (see the header).
      const found = await scanLookup(db, run.id, settle.jobId, lookups);
      subrequests += found.queries;
      existing = found.present;
      entries = found.entries;
    }
    // Too many too-deep folders: a branching link loop. Checked before the wave is written, from
    // the committed placeholders plus the new ones of each folder in the pick's order: the folder
    // that brings the total above the cap and every one after it are dropped, so a retried step
    // picks it again and fails the same way. A folder's placeholder is new only when neither the
    // run nor an earlier folder of the wave records its path (under any error): one at a time,
    // that earlier folder's rows would be in `existing`. Paths of different folders rarely meet
    // (a provider reporting a name below another folder of the wave), but the count must not
    // differ from the one-at-a-time scan when they do.
    const earlier = new Set<string>();
    const newTooDeep = kept.map((k) => {
      if (k.kind === "gone") {
        const rel = relativeTo(job.srcPath, k.row.dir);
        if (rel !== null) earlier.add(`${rel}/`);
        return 0;
      }
      const { files, refused, links } = k.outcome;
      let n = 0;
      for (const f of refused.get(TOO_DEEP_FOLDER) ?? []) if (!existing.has(f.path) && !earlier.has(f.path)) n++;
      for (const f of [...files, ...placeholdersOf(k.outcome)]) earlier.add(f.path);
      for (const l of links) earlier.add(l);
      return n;
    });
    if (newTooDeep.some((n) => n > 0)) {
      subrequests++;
      const held = await db
        .prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND error = ? AND status = 'failed'")
        .bind(run.id, TOO_DEEP_FOLDER)
        .first<{ n: number }>();
      let total = held?.n ?? 0;
      for (let k = 0; k < kept.length; k++) {
        total += newTooDeep[k]!;
        if (total > MAX_TOO_DEEP_FOLDERS) {
          const index = kept[k]!.index;
          if (failure === null || index < failure.index) failure = { index, error: linkLoop() };
          kept.length = k;
          break;
        }
      }
    }

    // With `settle`: the wave's files that are settled (see the header), decided before anything
    // is written. On a job whose names can clash (`foldOf` given), rule 4: a file is settled only
    // when its entry stores the file's clash key and no other entry of the job stores it
    // (`sharedFolds`, one query per chunk for the whole wave); an entry whose stored key differs
    // (NULL on entries made before migration 0019) gets it (`backfillFoldStmts`) and the file
    // takes the slow path this run (a row), so the plan's clash rule sees it.
    const settled = new Set<string>();
    const backfill: { path: string; fold: string }[] = [];
    if (settle !== undefined) {
      const candidates: { path: string; fold: string | null }[] = [];
      for (const k of kept) {
        if (k.kind !== "page") continue;
        for (const f of k.outcome.files) {
          const entry = entries.get(f.path);
          if (existing.has(f.path) || entry === undefined || entry.seenRunId === run.id) continue;
          let fold: string | null = null;
          if (foldOf !== undefined) {
            fold = await foldOf(f.path);
            if (fold === null) continue; // a name that does not map is never unchanged
            if (entry.fold !== fold) {
              backfill.push({ path: f.path, fold });
              continue;
            }
          }
          if (await settle.decide(f, entry)) candidates.push({ path: f.path, fold });
        }
      }
      const folds = candidates.flatMap((c) => (c.fold === null ? [] : [c.fold]));
      let shared = new Set<string>();
      if (folds.length > 0) {
        subrequests += seenChunks(folds);
        shared = await sharedFolds(db, settle.jobId, folds);
      }
      for (const c of candidates) if (c.fold === null || !shared.has(c.fold)) settled.add(c.path);
    }

    // Groups of statements that must commit together (an item insert and its counter), folder
    // after folder in the pick's order, each folder's cursor in its own last group.
    const groups: D1PreparedStatement[][] = [];
    // Each backfilled key on its own (any order, idempotent), before everything else of the wave.
    if (settle !== undefined && backfill.length > 0) {
      for (const stmt of backfillFoldStmts(db, settle.jobId, backfill)) groups.push([stmt]);
    }
    // With `settle`: the cursor groups go after every other group and after I1's check, and the
    // mark groups are remembered with the files they intend to mark.
    const cursorGroups: D1PreparedStatement[][] = [];
    const marks: { index: number; group: SeenGroup; files: Entry[] }[] = [];
    let warnedOfVersions = false;
    for (const k of kept) {
      if (k.kind === "gone") {
        // The placeholder and the folder's end commit together.
        const rel = relativeTo(job.srcPath, k.row.dir);
        const placeholder: Entry = { path: `${rel}/`, size: 0, mtime: null, isDir: false, validator: null };
        const inserts = rel === null ? [] : insertScannedStmts(db, run.id, [placeholder], k.error);
        groups.push([...inserts.flat(), finish(k.row.dir, undefined)]);
        listed++;
        continue;
      }
      const { row, subdirs, files, refused, links, skippedVersions, temps, emptyFolder } = k.outcome;
      listed += k.outcome.listed;
      let fresh = files.filter((f) => !existing.has(f.path));
      if (settle !== undefined) {
        const unchanged: Entry[] = [];
        const rest: Entry[] = [];
        for (const f of fresh) {
          if (entries.get(f.path)?.seenRunId === run.id) continue; // settled already (a page listed again)
          if (settled.has(f.path)) unchanged.push(f);
          else rest.push(f);
        }
        fresh = rest;
        const byPath = new Map(unchanged.map((f) => [f.path, f]));
        for (const g of markSeenStmts(db, run.id, settle.jobId, unchanged.map((f) => f.path))) {
          marks.push({ index: groups.length, group: g, files: g.paths.map((p) => byPath.get(p)!) });
          groups.push(g.stmts);
        }
      }
      let folds: Map<string, string> | undefined;
      if (foldOf !== undefined) {
        folds = new Map();
        for (const f of fresh) {
          const fold = await foldOf(f.path);
          if (fold !== null) folds.set(f.path, fold);
        }
      }
      groups.push(...insertScannedStmts(db, run.id, fresh, null, folds, settle?.jobId));
      for (const [error, list] of refused) {
        // A gap placeholder is recorded even at a path this run settled (see the header).
        const unlessSeenBy = SCAN_GAP_PLACEHOLDERS.includes(error) ? undefined : settle?.jobId;
        groups.push(...insertScannedStmts(db, run.id, list.filter((f) => !existing.has(f.path)), error, undefined, unlessSeenBy));
      }
      groups.push(...insertSkippedStmts(db, run.id, links, SKIPPED_LINK));
      for (let i = 0; i < subdirs.length; i += QUEUE_ROWS) {
        const chunk = subdirs.slice(i, i + QUEUE_ROWS);
        groups.push([
          db
            .prepare(
              `INSERT INTO scan_queue (run_id, dir, cursor) VALUES ${chunk.map(() => "(?, ?, NULL)").join(", ")}
               ON CONFLICT (run_id, dir) DO NOTHING`,
            )
            .bind(...chunk.flatMap((d) => [run.id, d])),
        ]);
      }
      if (skippedVersions && !warnedOfVersions) {
        // Set once (a page listed again changes nothing), before any mirror warning exists.
        warnedOfVersions = true;
        groups.push([
          db.prepare("UPDATE runs SET warning = ? WHERE id = ? AND warning IS NULL").bind(SKIPPED_VERSIONS_FOLDER, run.id),
        ]);
      }
      // The counters ride in the cursor's own group, before it (never split by packBatches).
      const last: D1PreparedStatement[] = [];
      if (emptyFolder || temps > 0) {
        last.push(db.prepare(SCAN_NOTES_SQL).bind(run.id, row.dir, row.cursor, emptyFolder ? 1 : 0, temps));
      }
      last.push(finish(row.dir, k.outcome.next));
      (settle === undefined ? groups : cursorGroups).push(last);
    }
    if (settle === undefined) {
      const batches = packBatches(groups, budget.batchStatements);
      subrequests += batches.length;
      // One after another, never at the same time: a folder's cursor commits after its items.
      for (const batch of batches) await db.batch(batch);
    } else {
      const { batches, at } = packIndexed(groups, budget.batchStatements);
      subrequests += batches.length;
      const results: D1Result[][] = [];
      for (const batch of batches) results.push(await db.batch(batch));
      // I1: every listed file has a row or a mark before any cursor of the wave moves.
      const short: Entry[] = [];
      for (const m of marks) {
        const [b, first] = at[m.index]!;
        const mark = results[b]![first + 1]!;
        if (mark.meta.changes < m.group.paths.length) short.push(...m.files);
      }
      if (short.length > 0) subrequests += await repairShortfall(db, run, settle.jobId, short, foldOf, budget.batchStatements);
      const cursors = packBatches(cursorGroups, budget.batchStatements);
      subrequests += cursors.length;
      for (const batch of cursors) await db.batch(batch);
    }
    if (failure !== null) throw failure.error;
  }

  const left = await db.prepare(ANY_PENDING_SQL).bind(run.id).first();
  if (left === null) {
    await warnOfLinks();
    return { done: true, subrequests: subrequests + 2 };
  }
  return { done: false, subrequests: subrequests + 1 };
}
