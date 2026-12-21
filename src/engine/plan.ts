/**
 * The plan phase: decides, for each scanned item, whether it is copied or skipped.
 *
 * - A path with an empty, "." or ".." segment, or one the destination cannot hold, fails. So
 *   does a destination path whose first segment below the job's destination folder is
 *   `.ecs-versions`, also as a case-insensitive or Windows-like server would fold it
 *   (`isReservedVersionsName`; RESERVED_NAME: the previous versions live there), and, on a job
 *   that keeps versions, one whose version path the destination could not hold
 *   (VERSION_PATH_TOO_LONG). With "Encode special names" on, a file whose name the destination
 *   would store as an empty name it cannot hold or list back fails too (`names.emptyNames`:
 *   standard `‛` on Google Drive anywhere, on S3 as the whole key or as a zero-byte file;
 *   `emptyNativeName`), never a run failure.
 * - Goal 8a: of the files whose destination paths a destination ignoring case or Unicode form
 *   would take for one (the same `fold`, which the scan stores only when `clashCheckApplies`),
 *   one goes on: a file of the group the run's scan settled (unchanged, so it has no item; its
 *   index entry stores the fold and carries the run's mark; plan 2026-12-02 "fewer D1 writes",
 *   Ruling 5), else the one the job's index already holds (it was backed up, so a twin that
 *   appears later never takes its place), or, when none or several are indexed, the first in
 *   code-point order of their source paths (src/db/items.ts `clashTwins`). A winner whose destination path
 *   breaks the destination's limits is never written, so it blocks nobody: the plan then reads
 *   the group (`clashGroup`, at most CLASH_GROUP_LIMIT members; a larger group keeps the rule
 *   above) and the first member in code-point order whose path fits wins. Every other one fails
 *   with `nameClash`, naming the winner's segment where the two destination paths differ (the
 *   folder variant when that segment is a folder; a name over 100 characters cut, ending with
 *   "…"; "end" when the two segments differ in the dots or spaces at their end), and records a
 *   destination path only on a decrypt job (as every failure after the mapping). Checked after
 *   the name mapping and the limits (a file the destination cannot hold fails with that reason,
 *   not the clash), and looked up only when `clashCheckApplies` (a job
 *   whose names cannot clash runs no clash query). Nothing is overwritten. Files in folders that
 *   differ only in case but with different names do not clash (whole paths are compared).
 * - F2: on a destination that may drop the dots and spaces at the end of a name
 *   (`trailingDotsSpacesMayFold`: WebDAV, SFTP, whose servers may run on Windows) the key drops
 *   them too (`clashKeyFor`), so `x` and `x.` are one group above. And a file the job's index does
 *   not hold fails ("end") when another entry of the job stores its key at a destination path that
 *   differs from its own beyond case or Unicode form (`heldTwins`): the copy of a file deleted at
 *   the source, which the server would overwrite. Two names that differ only in case or form keep
 *   the rule above (such a deleted twin does not hold a new file back). Entries migration 0020
 *   marked FOLD_PENDING (no key: written before migration 0019) get their key from their
 *   destination path first, PENDING_FOLDS_PAGE a page: a page that wrote a full one plans nothing.
 * - Two stored forms of one name (plan 2026-12-04 Ruling 17): a decrypt job with encrypted names
 *   is checked on every destination (`clashCheckApplies`), since a source may hold one long name
 *   both whole and split (FORMAT.md 6.6) and both decrypt to one destination path; on a
 *   destination that keeps names apart the key is that exact path (`clashKeyFor`). The winner is
 *   chosen by the rule above (settled, else indexed, else the first source path in code-point
 *   order); a member whose destination path is exactly the winner's fails with
 *   DUPLICATE_STORED_NAME (a fixed text), never with the clash text of the case or Unicode form.
 * - A file whose index entry is flagged for repair is copied: no unchanged check, no key
 *   re-proof, no adoption, and no destination request. A verify run sets the flag when it finds
 *   the live copy missing or damaged (`index_entries.repair`, src/db/verify.ts); a successful
 *   copy clears it, a failed one leaves it for the next run.
 * - Skip when the index entry still describes this file AND its copy where this job now puts it:
 *   same size; same validator when both sides have one; same mtime, or (when either mtime is
 *   unknown) a shared validator — never size alone; the entry's destination path and size are
 *   the ones the job maps the file to today; and, for encrypt jobs, the entry records the key id
 *   of the MASTER_KEY in use. An encrypt entry with another key id (MASTER_KEY replaced) or none
 *   (written before migration 0005) is re-proved with the adoption checks below: skipped, and its
 *   key id recorded, only when the destination header opens under this key; otherwise copied, so
 *   a backup is never reported complete while sealed under a key the app no longer has. Plain
 *   and decrypt copies hold no key: what they hold is the source's plaintext under any
 *   MASTER_KEY, so their key id is null and never checked.
 * - When the job's index held nothing before this run (first run, lost D1, re-created job, or an
 *   edit that cleared the index), an existing destination file is adopted — skip, and an index
 *   entry is written so later runs compare against it — only if all of these hold:
 *   - it has exactly the expected size;
 *   - it is not older than the source, when both modification times are known (compared to the
 *     second, like the transfer's own change check): an older copy predates the source's last
 *     change, e.g. a same-size file modified in place;
 *   - for encrypt jobs, its ECS1 header (one ranged read of the first 96 bytes) opens under this
 *     MASTER_KEY: the key id matches and the wrapped file key authenticates (FORMAT.md §2.4, §3),
 *     and it describes the source's plaintext size. A copy made under another key (a rotated or
 *     re-pasted MASTER_KEY) is never adopted: it could not be restored with the key in use.
 *   Plain and decrypt copies have no header to check; size and age decide. A folder where the
 *   file would go fails the item; it is never adopted or overwritten.
 *   What is at the destination path (adopting, or re-proving an entry of another key id) comes
 *   from the step's `DstView` (src/engine/dst-view.ts): what `dst.stat` would answer, taken from
 *   a listing when the listing settles it (a folder on the way absent, or a complete listing of
 *   the file's folder that shows the name as a file, or no spelling the server could take for
 *   it), else from `dst.stat` itself. The job's destination folder is listed on the first lookup;
 *   a folder below it is asked with `stat` on the first lookup of a file directly in it and listed
 *   on the second, within the view's memory cap and request bound (speed plan 2026-12-18, Task 4).
 *   The Workflow passes one view per step (plan 2026-11-23 "transfer speed", R12); without one,
 *   every answer is a `dst.stat`.
 * - Anything else → copy.
 *
 * Goal 5 (§5.3.14): on a `decrypt` job with encrypted names, a source path with a segment that is
 * not an encrypted name of this key (`NotEncryptedName`: .DS_Store, Thumbs.db, a README, a name
 * sealed under another MASTER_KEY) is skipped, never failed (also on a strict job): status
 * `skipped`, no destination path, error NOT_ENCRYPTED_BY_APP, counted in `files_skipped`. It is
 * never a mirror deletion candidate (its path is in the run) and never in the index. The step
 * that finishes the plan writes the run's warning `notEncryptedWarning(n)` once, and, when no item
 * of the run has a destination path (none was a name of this key: every failure after the name
 * mapped records the mapped path on such a job), answers `noneOurs` — the Workflow then fails
 * the run with NONE_ENCRYPTED_BY_THIS_KEY, so a wrong key or a wrong folder never looks like
 * success. A run with no files, or with no stray, never trips it.
 *
 * Strays that are backup files (security audit 2, C L-2; owner's middle way, 2026-12-16), read
 * through `src` with one ranged read of at most MAGIC.length bytes (`startsLikeEcs1`, the CLI's
 * rule). Only a stray whose stored path does not even have the shape of encrypted names (a damaged
 * name, a file under a folder that is not an encrypted name; the CLI's `hasEncryptedPathShape`)
 * and is not empty is ever read: a name of that shape that does not decrypt (another MASTER_KEY,
 * a forged name) stays a stray unread, so a wrong key still trips the guard above.
 * - The run holds names of this key (`runHoldsOurs`: an item the scan gave a fold, which on such
 *   a job is exactly a path that maps, or a file the scan settled): each such stray is read, and
 *   one that starts like ECS1 fails on its own with BACKUP_FILE_UNDER_BAD_NAME, no destination
 *   path, as the CLI's restore fails it: a backup file the storage renamed never vanishes as a
 *   stray. Any other stray is skipped as above.
 * - It holds none: every stray is skipped unread, and the step that finishes reads one of them,
 *   the largest such stray that is not a file a system adds (`isSystemFile`: `.DS_Store`,
 *   `Thumbs.db`, …, which would otherwise often be the largest and decide nothing), and
 *   answers `plainNames` beside `noneOurs` when it starts like ECS1: the Workflow then fails the
 *   run with NAMES_NOT_ENCRYPTED (the backup was most likely made without encrypted names)
 *   instead of NONE_ENCRYPTED_BY_THIS_KEY. One read per finishing step, never one per file.
 * For either read, NotFound or another refusal that is not retryable counts as "not ECS1"; a
 * retryable error fails the step.
 *
 * Any other unmappable name or a non-retryable provider error (Fatal, NotFound, AuthExpired) fails
 * just that item with a fixed message (a provider error's is the catalogue text of
 * provider-errors.ts). Retryable provider errors (Transient, RateLimited) fail
 * the step, which the Workflow retries; any other error is a bug and fails the step too, with a
 * log line naming the run and the error class only.
 *
 * Files the scan settled (plan 2026-12-02 "fewer D1 writes": on every transfer job, a file
 * `settleLocally` finds unchanged gets no item; its index entry is marked and it is counted at the
 * scan; on a job whose names can clash, only when its entry stores its clash key and no other
 * entry of the job stores it, rule 4, src/engine/scan.ts) never reach the plan. The plan decides
 * the rest by the same rule, and the rows of a run scanned before that change as before.
 *
 * Each step records its decisions, adopted index entries and counters (skipped files count as
 * done bytes) in one `db.batch`, and only changes and counts items that are still unplanned
 * (the counters are computed in SQL from those rows), so a retried step — or two attempts of
 * one step racing — neither redoes nor recounts. Nothing here logs: paths would leak plaintext
 * names.
 */
import {
  FormatError,
  HEADER_LENGTH,
  IntegrityError,
  KeyError,
  MAGIC,
  hasStoredNameShape,
  openFile,
  storedPathNames,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  BACKUP_FILE_UNDER_BAD_NAME,
  DUPLICATE_STORED_NAME,
  FOLDER_IN_THE_WAY,
  NOT_ENCRYPTED_BY_APP,
  emptyNativeName,
  nameClash,
  notEncryptedWarning,
} from "../../shared/item-messages.js";
import {
  PENDING_FOLDS_PAGE,
  backfillFoldStmts,
  copyKeyId,
  getEntries,
  hasEntries,
  pendingFolds,
  upsertEntryStmt,
  type IndexEntry,
  type LookupEntry,
  type PlannedEntry,
} from "../db/index-entries.js";
import {
  CLASH_GROUP_LIMIT,
  clashGroup,
  clashTwins,
  countPlannedStmt,
  heldTwins,
  nextItems,
  planItemStmt,
  type PlanDecision,
  type RunItem,
} from "../db/items.js";
import type { Job } from "../db/jobs.js";
import type { Run } from "../db/runs.js";
import type { RemoteType } from "../providers/registry.js";
import {
  NotFound,
  ProviderError,
  isConnectFatal,
  type Capabilities,
  type Entry,
  type Provider,
  type ProviderNames,
} from "../providers/types.js";
import { DstView } from "./dst-view.js";
import {
  NotEncryptedName,
  UNSUPPORTED_NAME,
  UnmappableName,
  checkLimits,
  clashCheckApplies,
  clashKey,
  clashKeyFor,
  hasUnsupportedSegment,
  joinRel,
  recordablePath,
  relBelow,
  type PathMapper,
} from "./paths.js";
import { providerItemError } from "./provider-errors.js";
import { RESERVED_NAME, VERSION_PATH_TOO_LONG, isReservedVersionsName, versionLimitError } from "./versions.js";

export interface PlanBudget {
  /** Items planned per step (≈500). */
  maxItems: number;
}

/**
 * Path bytes (UTF-8) one step plans at most, past its first item (M16): the counter statement
 * binds the step's paths as JSON, and D1 caps one bound value at 2 MB; JSON escaping can grow a
 * path up to 6 times.
 */
export const PLAN_PATH_BYTES = 256 * 1024;
const utf8 = new TextEncoder();
/** Destination stats (and header reads, and the source reads of strays) in flight at once. */
const STAT_CONCURRENCY = 4;

/** Private copy of the ECS1 magic, taken before any caller could change the export. */
const ECS1_MAGIC = MAGIC.slice();

/**
 * Whether every name of the stored path `path` has the shape of an encrypted name (the CLI's
 * `hasEncryptedPathShape`, packages/cli/src/commands/restore.ts: a group of pieces is one name,
 * FORMAT.md 6.6). Says nothing about authenticity.
 */
const hasEncryptedPathShape = (path: string): boolean => storedPathNames(path).every(hasStoredNameShape);

/** The scan snapshot still matches what the index remembers about the source file. */
function unchanged(item: SettleFile, entry: Pick<IndexEntry, "size" | "mtime" | "validator">): boolean {
  if (item.size !== entry.size) return false;
  const sharedValidator = item.validator !== null && entry.validator !== null;
  if (sharedValidator && item.validator !== entry.validator) return false;
  if (item.mtime === null || entry.mtime === null) return sharedValidator;
  return item.mtime === entry.mtime;
}

/** Whole seconds: listings may carry milliseconds where a HEAD or another provider does not. */
const toSecond = (ms: number) => Math.floor(ms / 1000);

/** The destination copy predates the source's last change (only when both times are known). */
function olderThanSource(item: RunItem, existing: Entry): boolean {
  return item.mtime !== null && existing.mtime !== null && toSecond(existing.mtime) < toSecond(item.mtime);
}

/** The first `n` bytes of `stream` (fewer at its end); the rest is cancelled, never read. */
async function prefixOf(stream: ReadableStream<Uint8Array>, n: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const out = new Uint8Array(n);
  let got = 0;
  try {
    while (got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, n - got);
      out.set(value.subarray(0, take), got);
      got += take;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.subarray(0, got);
}

/**
 * Whether the ECS1 file at `dstPath` was encrypted under `subkeys` for a `plaintextSize`-byte
 * source: one ranged read of its 96-byte header, then `openFile` (key id, then the wrapped file
 * key's GCM tag). Anything that does not open — another key, not ECS1, a damaged header, a file
 * gone since the stat — answers false, so the item is copied. Provider errors other than
 * NotFound propagate (the caller fails the item or the step, as for the stat).
 */
async function opensUnderThisKey(dst: Provider, dstPath: string, subkeys: Subkeys, plaintextSize: number): Promise<boolean> {
  let header: Uint8Array;
  try {
    header = await prefixOf(await dst.read(dstPath, { start: 0, end: HEADER_LENGTH }), HEADER_LENGTH);
  } catch (err) {
    if (err instanceof NotFound) return false;
    throw err;
  }
  try {
    const opened = await openFile(subkeys, header);
    return opened.header.plaintextSize === plaintextSize;
  } catch (err) {
    if (err instanceof FormatError || err instanceof KeyError || err instanceof IntegrityError) return false;
    throw err;
  }
}

/**
 * Whether the `size`-byte source file at `srcPath` starts like an ECS1 file, by the CLI's rule
 * (`startsLikeEcs1` in packages/cli/src/commands/restore.ts): not empty, and its first
 * min(MAGIC.length, size) bytes are a prefix of the magic. One ranged read of at most
 * MAGIC.length bytes; an empty file is never read. A retryable error, a connect failure no retry
 * can fix and anything that is not a provider error propagate (the step is retried, or the run
 * ends, as for a destination stat); any other provider error (the file gone since the scan, a
 * refusal) answers false: the file stays a stray, as an unread stray is.
 */
async function startsLikeEcs1(src: Pick<Provider, "read">, srcPath: string, size: number): Promise<boolean> {
  if (size <= 0) return false;
  const n = Math.min(ECS1_MAGIC.length, size);
  let prefix: Uint8Array;
  try {
    prefix = await prefixOf(await src.read(srcPath, { start: 0, end: n }), n);
  } catch (err) {
    if (isConnectFatal(err) || !(err instanceof ProviderError) || err.retryable) throw err;
    return false;
  }
  return prefix.length > 0 && prefix.every((b, i) => b === ECS1_MAGIC[i]);
}

/** The destination size a `size`-byte source maps to, or null when none can (not an ECS1 size). */
function expectedSize(mapper: PathMapper, size: number): number | null {
  try {
    return mapper.expectedDstSize(size);
  } catch {
    return null;
  }
}

/** What `settleLocally` reads of a scanned file: a run item's, or a listing entry's, snapshot. */
export type SettleFile = Pick<RunItem, "path" | "size" | "mtime" | "validator">;

/**
 * What `settleLocally` needs of the job and its destination, built once per step (`settleEnv`).
 * The destination's capabilities and name rules only: no request can be made through it.
 */
export interface SettleEnv {
  job: Job;
  mapper: PathMapper;
  caps: Capabilities;
  names: ProviderNames | undefined;
  /** `copyKeyId(job.transform, subkeys)`: the key id a copy made now records. */
  keyId: string | null;
  /** The options of `checkLimits` for this job and destination. */
  limitOpts: { names?: ProviderNames; encryptedNames: boolean };
}

export function settleEnv(job: Job, mapper: PathMapper, dst: Pick<Provider, "capabilities" | "names">, subkeys: Subkeys): SettleEnv {
  return {
    job,
    mapper,
    caps: dst.capabilities,
    names: dst.names,
    keyId: copyKeyId(job.transform, subkeys),
    // Lengths are measured on the names the destination stores (its name set, when it has one);
    // with encrypted names the messages offer plain names as a remedy.
    limitOpts: {
      ...(dst.names === undefined ? {} : { names: dst.names }),
      encryptedNames: job.transform === "encrypt" && job.encryptNames,
    },
  };
}

/**
 * Where `settleLocally` stopped. `before-clash`: a decision taken before the clash check (an
 * unsupported segment or a name that does not map, `dstPath` null; a path over the
 * destination's limits, `dstPath` the mapped path), or a decrypt job's stray (goal 5). The rest
 * are `after-clash`: the name mapped to `rel` (below the job's destination folder) and `dstPath`,
 * and the clash check, when the job has one, comes first: `fail` (an empty native name, a
 * reserved first segment, a version path too long), `repair` (copy again), `unchanged` (the
 * index entry describes this file and its copy under this key: skip), or `open` (anything else:
 * the plan adopts, re-proves `indexed` under this key, or copies; `expected` is the copy's size,
 * null when no copy can have this source size). `E`: the entry type given to `settleLocally`.
 */
export type Settled<E extends LookupEntry = PlannedEntry> =
  | { stage: "before-clash"; kind: "stray" }
  | { stage: "before-clash"; kind: "fail"; error: string; dstPath: string | null }
  | { stage: "after-clash"; kind: "fail"; error: string; rel: string; dstPath: string }
  | { stage: "after-clash"; kind: "repair"; rel: string; dstPath: string }
  | { stage: "after-clash"; kind: "unchanged"; rel: string; dstPath: string }
  | { stage: "after-clash"; kind: "open"; rel: string; dstPath: string; expected: number | null; indexed: E | null };

/**
 * The plan's checks that need no destination request, in today's order (the plan's header):
 * unsupported segment → name mapping (a stray of a decrypt job; another unmappable name fails) →
 * limits → [the clash check, the caller's] → empty native name → reserved first segment →
 * version path → repair flag → the index comparison. `entry` is the job's index entry for
 * `file.path`, if any. Pure but for the name mapping; never throws an UnmappableName (any other
 * error of the mapper propagates, as in the plan step). The plan step (`decide`) and the scan
 * (plan 2026-12-02 "fewer D1 writes": a file it settles needs `after-clash` + `unchanged`, and
 * no clash) share it, so both apply one rule. The scan's entries (LookupEntry) lack the job id
 * and the last run, which no check here reads; the plan's (PlannedEntry) come back whole in
 * `indexed`.
 */
export async function settleLocally<E extends LookupEntry>(file: SettleFile, entry: E | undefined, env: SettleEnv): Promise<Settled<E>> {
  if (hasUnsupportedSegment(file.path)) return { stage: "before-clash", kind: "fail", error: UNSUPPORTED_NAME, dstPath: null };
  let rel: string;
  try {
    rel = await env.mapper.toDst(file.path);
  } catch (err) {
    // Goal 5: not an encrypted name of this key — skipped, never failed.
    if (err instanceof NotEncryptedName) return { stage: "before-clash", kind: "stray" };
    if (err instanceof UnmappableName) return { stage: "before-clash", kind: "fail", error: err.message, dstPath: null };
    throw err;
  }
  const { job, caps, names } = env;
  const dstPath = joinRel(job.dstPath, rel);
  // The limits first: a file the destination cannot hold fails with its own reason, never the clash's.
  const limit = checkLimits(dstPath, caps, env.limitOpts);
  if (limit !== null) return { stage: "before-clash", kind: "fail", error: limit, dstPath };
  const fail = (error: string): Settled<E> => ({ stage: "after-clash", kind: "fail", error, rel, dstPath });
  const expected = expectedSize(env.mapper, file.size);
  // Measured on the copy's size (a zero-byte copy matters on S3); unknown: the source's.
  const emptyNames = names?.emptyNames;
  if (emptyNames?.refuses(dstPath, expected ?? file.size) === true) return fail(emptyNativeName(emptyNames.storage));
  if (isReservedVersionsName(rel.split("/")[0]!)) return fail(RESERVED_NAME);
  if (job.keepVersions > 0 && versionLimitError(job, dstPath, caps, names) !== null) return fail(VERSION_PATH_TOO_LONG);
  // A verify run found this copy missing or damaged: copy it again, whatever the index remembers.
  if (entry?.repair === true) return { stage: "after-clash", kind: "repair", rel, dstPath };
  const indexed =
    entry !== undefined && unchanged(file, entry) && entry.dstPath === dstPath && expected !== null && entry.dstSize === expected
      ? entry
      : null;
  if (indexed !== null && indexed.keyId === env.keyId) return { stage: "after-clash", kind: "unchanged", rel, dstPath };
  return { stage: "after-clash", kind: "open", rel, dstPath, expected, indexed };
}

/** Longest other name a clash message quotes, in characters (code points). */
const CLASH_NAME_CHARS = 100;

/**
 * The clash message for the destination-relative path `rel`, whose group's winner maps to
 * `firstRel` (goal 8a): it names the other item's segment where the two paths first differ,
 * recorded as the scan records names; a name longer than CLASH_NAME_CHARS is cut there and ends
 * with "…". The folder variant when that segment is a folder on the path (not the file's own
 * name). "form" when the two segments are one name in NFC, "case" when they have one `clashKey`,
 * else "end" (F2: they differ in the dots or spaces at their end). When some segment's `clashKey`
 * differs (only F2's key lets two such paths meet), that segment is the one named, as "end": in
 * `A/x.` and `a/x` it is `x.`, not the folder that differs only in case. When the two paths are
 * one (two stored forms of one name at a decrypt job's source, Ruling 17 of plan 2026-12-04):
 * DUPLICATE_STORED_NAME, which names no file.
 */
function clashMessage(rel: string, firstRel: string): string {
  if (rel === firstRel) return DUPLICATE_STORED_NAME;
  const mine = rel.split("/");
  const theirs = firstRel.split("/");
  let i = 0;
  while (i < theirs.length - 1 && clashKey(mine[i] ?? "") === clashKey(theirs[i]!)) i++;
  // No segment differs beyond case or form: the first that differs at all.
  if (clashKey(mine[i] ?? "") === clashKey(theirs[i]!)) {
    i = 0;
    while (i < theirs.length - 1 && mine[i] === theirs[i]) i++;
  }
  const a = mine[i] ?? "";
  const b = theirs[i]!;
  const kind = a.normalize("NFC") === b.normalize("NFC") ? "form" : clashKey(a) === clashKey(b) ? "case" : "end";
  const chars = Array.from(recordablePath(b));
  const other = chars.length > CLASH_NAME_CHARS ? `${chars.slice(0, CLASH_NAME_CHARS).join("")}…` : chars.join("");
  return nameClash(kind, other, i < mine.length - 1 ? "folder" : "file");
}

/** What `decide` knows of an item's destination path when it throws (see the plan step). */
interface Mapped {
  /** The path a failure records: the mapped path for a decrypt job, else null. */
  dstPath: string | null;
  /** The mapped destination path, set once the name maps; only tested, never recorded. */
  tested?: string;
}

/**
 * The item error for a failure that concerns this item only (an unmappable name, or a
 * non-retryable provider error: Fatal, NotFound, AuthExpired), or null when the error must fail
 * the step instead (retryable provider errors, a connect failure no retry can fix — it ends the
 * run, `isConnectFatal` — and anything unexpected, i.e. a bug). Fixed texts, never a path or
 * provider detail: a provider error is the destination's catalogue text (provider-errors.ts).
 * `dstPath`: the item's destination path once mapped, only tested (a WebDAV 405 for a name with
 * a character beyond the BMP, review of 2a61807 M3), never part of the text.
 */
function itemError(err: unknown, dstType: RemoteType, dstPath?: string): string | null {
  if (isConnectFatal(err)) return null; // rethrown by the caller: the run ends, no item fails
  if (err instanceof UnmappableName) return err.message;
  if (!(err instanceof ProviderError) || err.retryable) return null;
  return providerItemError(err, "destination", dstType, dstPath);
}

/**
 * What a plan step answers: `noneOurs`, and with it `plainNames`, only on the step that finishes
 * it (see the header).
 */
export type PlanStepResult = { done: boolean; noneOurs?: true; plainNames?: true };

/** How many of the largest strays `finish` looks at for one not of encrypted-name shape. */
const PLAIN_NAMES_CANDIDATES = 20;

/**
 * Whether a stored path is a file an operating system or archiver adds to a folder: a basename
 * of `.DS_Store`, one starting with `._`, `Thumbs.db` or `desktop.ini` (these two
 * case-insensitively), or anything inside a folder named `__MACOSX`. A private copy of the CLI's
 * `isJunk` (packages/cli/src/commands/restore.ts; neither side imports the other); here it only
 * keeps such a file from being the one `finish` reads.
 */
function isSystemFile(path: string): boolean {
  const segments = path.split("/");
  const name = segments[segments.length - 1]!;
  if (segments.slice(0, -1).includes("__MACOSX")) return true;
  if (name === ".DS_Store" || name.startsWith("._")) return true;
  const lower = name.toLowerCase();
  return lower === "thumbs.db" || lower === "desktop.ini";
}

/**
 * The query of `runHoldsOurs` (?1: the run id): one seek of the partial index run_items_fold,
 * pinned as src/db/items.ts pins it, and one of the runs row. A test reads its query plan.
 */
export const HOLDS_OURS_SQL = `SELECT (EXISTS (SELECT 1 FROM run_items INDEXED BY run_items_fold WHERE run_id = ?1 AND fold IS NOT NULL)
          OR (SELECT files_unchanged FROM runs WHERE id = ?1) > 0) AS ours`;

/**
 * Whether the run holds a name of this key: an item the scan gave a fold (on a decrypt job with
 * encrypted names the scan stores one for exactly the paths that map, `foldsFor` in
 * src/workflows/transfer-run.ts) or a file the scan settled (`files_unchanged`). The scan is over
 * before the plan begins, so the answer cannot change while the run plans: it is asked once per
 * Workflow step (`oursByView`, keyed by the step's DstView), and only when a stray may be read.
 */
async function runHoldsOurs(db: D1Database, runId: string): Promise<boolean> {
  const row = await db.prepare(HOLDS_OURS_SQL).bind(runId).first<{ ours: number }>();
  return row?.ours === 1;
}

/** `runHoldsOurs` per step: one DstView per Workflow step attempt, shared by its pages. */
const oursByView = new WeakMap<DstView, Promise<boolean>>();

/** The job skips the source names that are not encrypted names of this key (goal 5). */
const skipsStrays = (job: Job) => job.transform === "decrypt" && job.encryptNames;

/**
 * Called once the plan has nothing left to decide (and again when that last step runs again): on
 * a job that skips strays with `n` > 0 of them in the run, the run's warning
 * `notEncryptedWarning(n)` — after any warning already there, written once however often this
 * runs — and `noneOurs` when no item of the run has a destination path and the scan settled no
 * file either (`files_unchanged`: a settled file is a name of this key; plan 2026-12-02 "fewer D1
 * writes", Ruling 8). With `noneOurs`, and `src` given, `plainNames` when the largest stray not of
 * encrypted-name shape and not a system file starts like ECS1 (one read, counted on `view`; see
 * the header).
 */
async function finish(
  db: D1Database,
  run: Run,
  job: Job,
  src?: Pick<Provider, "read">,
  view?: DstView,
): Promise<PlanStepResult> {
  if (!skipsStrays(job)) return { done: true };
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM run_items WHERE run_id = ?1 AND status = 'skipped' AND error = ?2) AS n,
              (EXISTS (SELECT 1 FROM run_items WHERE run_id = ?1 AND action <> 'delete' AND dst_path IS NOT NULL)
                OR (SELECT files_unchanged FROM runs WHERE id = ?1) > 0) AS ours`,
    )
    .bind(run.id, NOT_ENCRYPTED_BY_APP)
    .first<{ n: number; ours: number }>();
  const n = row?.n ?? 0;
  if (n === 0) return { done: true };
  await db
    .prepare(
      `UPDATE runs SET warning = CASE WHEN warning IS NULL THEN ?2 ELSE warning || '; also ' || ?2 END
       WHERE id = ?1 AND (warning IS NULL OR instr(warning, ?2) = 0)`,
    )
    .bind(run.id, notEncryptedWarning(n))
    .run();
  if (row?.ours !== 0) return { done: true };
  if (src === undefined) return { done: true, noneOurs: true };
  const { results } = await db
    .prepare(
      `SELECT path, size FROM run_items WHERE run_id = ?1 AND status = 'skipped' AND error = ?2 AND size > 0
        ORDER BY size DESC, path LIMIT ?3`,
    )
    .bind(run.id, NOT_ENCRYPTED_BY_APP, PLAIN_NAMES_CANDIDATES)
    .all<{ path: string; size: number }>();
  const candidate = results.find((r) => !hasEncryptedPathShape(r.path) && !isSystemFile(r.path));
  if (candidate === undefined) return { done: true, noneOurs: true };
  view?.note();
  return (await startsLikeEcs1(src, joinRel(job.srcPath, candidate.path), candidate.size))
    ? { done: true, noneOurs: true, plainNames: true }
    : { done: true, noneOurs: true };
}

export async function planStep(
  db: D1Database,
  run: Run,
  job: Job,
  mapper: PathMapper,
  dst: Provider,
  budget: PlanBudget,
  subkeys: Subkeys,
  /** The destination remote's type (TransferCtx `dstType`), for a provider error's item text. */
  dstType: RemoteType,
  /**
   * What the step knows of the destination (one per Workflow step, shared by its pages). Absent:
   * a view that lists nothing, so every destination check is one `dst.stat`, as before.
   */
  view?: DstView,
  /**
   * The job's source, read only for strays whose stored path is not of encrypted-name shape
   * (`startsLikeEcs1`, see the header). The Workflow always passes it; absent (tests about other
   * rules), every stray is skipped unread and the run is never told `plainNames`.
   */
  src?: Pick<Provider, "read">,
): Promise<PlanStepResult> {
  const v = view ?? new DstView(dst, job.dstPath, { listNothing: true });
  const fetched = await nextItems(db, run.id, { status: "pending", action: "pending" }, budget.maxItems);
  if (fetched.length === 0) return finish(db, run, job, src, v);
  // F2: a destination that may drop the dots and spaces at the end of a name (see the header).
  const ends = clashCheckApplies(job, dst.capabilities) && dst.capabilities.trailingDotsSpacesMayFold === true;
  if (ends) {
    // Keys first, for the entries migration 0020 left without one: a held twin is found by its key.
    const pending = await pendingFolds(db, job.id);
    if (pending.length > 0) {
      const keyOf = clashKeyFor(job, dst.capabilities);
      const pairs = pending.map((e) => ({ path: e.path, fold: keyOf(relBelow(job.dstPath, e.dstPath) ?? e.dstPath) }));
      await db.batch(backfillFoldStmts(db, job.id, pairs));
      if (pending.length === PENDING_FOLDS_PAGE) return { done: false };
    }
  }
  // A prefix of them (the running sum only grows), never fewer than one; the rest wait for the next step.
  let pathBytes = 0;
  const items = fetched.filter((item, i) => {
    pathBytes += utf8.encode(item.path).length;
    return pathBytes <= PLAN_PATH_BYTES || i === 0;
  });
  const adopting = !(await hasEntries(db, job.id, run.id));
  const index = await getEntries(db, job.id, items.map((i) => i.path));
  const env = settleEnv(job, mapper, dst, subkeys);
  const { keyId, limitOpts } = env;
  // Items of a group that a destination ignoring case or Unicode form would merge, other than the
  // group's winner (goal 8a), and that winner. Only items the scan gave a fold take part, and only
  // a job whose names can clash looks them up.
  const twins = clashCheckApplies(job, dst.capabilities)
    ? await clashTwins(db, run.id, job.id, items.map((i) => i.path))
    : new Map<string, string>();
  // F2: the entries at other paths that store the key of a file the index does not hold.
  const held = ends
    ? await heldTwins(db, run.id, job.id, items.filter((i) => !index.has(i.path)).map((i) => i.path))
    : new Map<string, string[]>();

  // Asked once per step (the step's view; a page without one has its own), and only when a stray
  // may be read (see the header).
  const holdsOurs = (): Promise<boolean> => {
    let ours = oursByView.get(v);
    if (ours === undefined) {
      ours = runHoldsOurs(db, run.id);
      oursByView.set(v, ours);
    }
    return ours;
  };

  const decisions: PlanDecision[] = [];
  const adopted: IndexEntry[] = [];
  const skipped: RunItem[] = [];
  const fail = (item: RunItem, dstPath: string | null, error: string) =>
    decisions.push({ path: item.path, action: "copy", status: "failed", dstPath, error });
  const skip = (item: RunItem, dstPath: string | null, error: string | null = null) => {
    decisions.push({ path: item.path, action: "skip", status: "skipped", dstPath, error });
    skipped.push(item);
  };
  // A decrypt job's failures after the name mapped keep the mapped path: the guard's "a name of
  // this key" is an item with a destination path (see the header). Other jobs record none, as before.
  const keepsMapped = job.transform === "decrypt";

  /** `path` mapped to its destination-relative path, and whether the destination can hold it. */
  const mappedFits = async (path: string): Promise<{ rel: string; fits: boolean }> => {
    // The scan stored a fold only for a path that maps (foldsFor), so every member of a group maps.
    const rel = await mapper.toDst(path);
    return { rel, fits: checkLimits(joinRel(job.dstPath, rel), dst.capabilities, limitOpts) === null };
  };

  /**
   * The clash message for `item` (destination-relative `rel`, within the destination's limits),
   * whose group's winner is `winner` (`clashTwins`), or null when `item` goes on after all. The
   * winner is never written when the destination cannot hold its path, so then it blocks nobody:
   * the group is read (Decision 6) and the first member in code-point order whose path the
   * destination can hold wins instead. A group of more than CLASH_GROUP_LIMIT members keeps the
   * rule without limits: every member but the winner fails.
   */
  const clashWith = async (item: RunItem, rel: string, winner: string): Promise<string | null> => {
    const first = await mappedFits(winner);
    if (first.fits) return clashMessage(rel, first.rel);
    const group = await clashGroup(db, run.id, job.id, item.path, CLASH_GROUP_LIMIT);
    if (group.length > CLASH_GROUP_LIMIT) return clashMessage(rel, first.rel);
    for (const member of group) {
      if (member === item.path) return null; // `item` fits: no member before it does
      const other = await mappedFits(member);
      if (other.fits) return clashMessage(rel, other.rel);
    }
    // Not reached (`item` is a member of its own group); if it were, failing never overwrites.
    return clashMessage(rel, first.rel);
  };

  /**
   * Decides `item`; `mapped.dstPath` is the path a failure thrown after the mapping records, and
   * `mapped.tested` the destination path itself (also for a job that records none), for itemError.
   */
  const decide = async (item: RunItem, mapped: Mapped): Promise<void> => {
    // Today's checks in today's order (settleLocally); the clash check stays between its stages.
    const s = await settleLocally(item, index.get(item.path), env);
    if (s.stage === "before-clash") {
      if (s.kind === "stray") {
        // Read only beside names of this key, and only a path not of encrypted-name shape (C L-2);
        // the read is paced like a stat.
        if (src !== undefined && item.size > 0 && !hasEncryptedPathShape(item.path) && (await holdsOurs())) {
          v.note();
          if (await startsLikeEcs1(src, joinRel(job.srcPath, item.path), item.size)) {
            return void fail(item, null, BACKUP_FILE_UNDER_BAD_NAME);
          }
        }
        return void skip(item, null, NOT_ENCRYPTED_BY_APP);
      }
      if (s.dstPath === null) return void fail(item, null, s.error);
      mapped.dstPath = keepsMapped ? s.dstPath : null;
      mapped.tested = s.dstPath;
      return void fail(item, mapped.dstPath, s.error);
    }
    const { rel, dstPath } = s;
    const failedAt = keepsMapped ? dstPath : null;
    mapped.dstPath = failedAt;
    mapped.tested = dstPath;
    const winner = twins.get(item.path);
    if (winner !== undefined) {
      const clash = await clashWith(item, rel, winner);
      if (clash !== null) return void fail(item, failedAt, clash);
    }
    // F2: a copy the job holds under a name the server would take for this one (a file deleted at
    // the source, say); a name that differs only in case or form keeps the rule above.
    for (const heldDst of held.get(item.path) ?? []) {
      const heldRel = relBelow(job.dstPath, heldDst);
      if (heldRel !== null && clashKey(heldRel) !== clashKey(rel)) return void fail(item, failedAt, clashMessage(rel, heldRel));
    }
    if (s.kind === "fail") return void fail(item, failedAt, s.error);
    if (s.kind === "repair") {
      decisions.push({ path: item.path, action: "copy", status: "pending", dstPath, error: null });
      return;
    }
    if (s.kind === "unchanged") return void skip(item, dstPath);
    const { expected, indexed } = s;
    // `indexed` here: an encrypt entry made under another key id, or none (see the header).
    if (adopting || indexed !== null) {
      const existing = await v.lookup(dstPath);
      if (existing?.isDir) return void fail(item, dstPath, FOLDER_IN_THE_WAY);
      /** The header read is a destination request of its own: the view counts it. */
      const opens = (): Promise<boolean> => {
        v.note();
        return opensUnderThisKey(dst, dstPath, subkeys, item.size);
      };
      if (
        existing !== null &&
        expected !== null &&
        existing.size === expected &&
        !olderThanSource(item, existing) &&
        (job.transform !== "encrypt" || (await opens()))
      ) {
        skip(item, dstPath);
        adopted.push({
          jobId: job.id,
          path: item.path,
          size: item.size,
          mtime: item.mtime,
          validator: item.validator,
          dstPath,
          dstSize: existing.size,
          // A re-proved entry keeps the run that made the copy; an adopted one names this run.
          lastRunId: indexed?.lastRunId ?? run.id,
          keyId,
        });
        return;
      }
    }
    decisions.push({ path: item.path, action: "copy", status: "pending", dstPath, error: null });
  };

  // A few destination requests at a time: the Worker allows 6 connections, D1 needs headroom.
  // The first error that is not the item's own ends the step; nothing has been written yet.
  let nextIndex = 0;
  let aborted = false;
  const worker = async () => {
    while (!aborted && nextIndex < items.length) {
      const item = items[nextIndex++]!;
      const mapped: Mapped = { dstPath: null };
      try {
        await decide(item, mapped);
      } catch (err) {
        const error = itemError(err, dstType, mapped.tested);
        if (error === null) {
          aborted = true;
          throw err;
        }
        fail(item, mapped.dstPath, error);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, items.length) }, worker));
  } catch (err) {
    if (!(err instanceof ProviderError)) {
      // A bug: fail loudly, naming the run and the error class only (messages may carry paths).
      const name = err instanceof Error ? err.name : typeof err;
      console.error(`plan step failed for run ${run.id}: unexpected ${name}`);
    }
    throw err;
  }

  // The counters first: they count, in SQL, only the items the decisions after them will change.
  const stats = countPlannedStmt(
    db,
    run.id,
    skipped.map((i) => i.path),
    decisions.filter((d) => d.status === "failed").map((d) => d.path),
  );
  const stmts = [
    ...(stats === null ? [] : [stats]),
    ...decisions.map((d) => planItemStmt(db, run.id, d)),
    // An adopted entry stores the clash key of this run's item (Ruling 6 of plan 2026-12-02).
    ...adopted.map((e) => upsertEntryStmt(db, e, run.id)),
  ];
  await db.batch(stmts);
  const done = items.length === fetched.length && fetched.length < budget.maxItems;
  return done ? finish(db, run, job, src, v) : { done: false };
}
