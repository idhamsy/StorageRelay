/**
 * Browse (Plan 3D): what a remote holds, with names decrypted where they can be, and what one
 * file is, without writing anything. Everything here takes a `ReadOnlyProvider` (built by the API
 * through `withRemote`, src/api/remotes.ts) and calls only `list`, `stat` and `read`.
 *
 * Names are decrypted by trying (decision 1): a name with the shape of an encrypted name
 * (canonical lower-case base32 of at least 28 bytes, `hasStoredNameShape`) is opened with
 * `decryptName`; success is proof, since the name is AES-GCM authenticated under this key, and
 * anything else is shown as stored. The client always sends stored paths; this module turns them
 * into display names.
 *
 * Long names (docs/FORMAT.md 6.6, plan 2026-12-04 Rulings 9 to 11): a name too long for its
 * storage is stored as nested segments, pieces `0…` and a last piece `1…`. A stored path is cut
 * into names by `storedPathNames` (the crypto package's one grouping rule): a group is one name,
 * shown once, its `stored` the segments joined with "/". A listing replaces each piece folder in
 * its page by what it holds: about BROWSE_PIECE_LISTS extra list requests a page, 103 at most.
 *
 * Nothing here names a remote type, logs, or folds letter case (decision 25): stored paths are
 * compared exactly as a listing or the index gave them.
 *
 * Downloads (decision 4): `offerDownload` decides what one file would be sent as, `sealTicket`
 * binds that to the actor for TICKET_TTL_MS under the session key, and the GET opens the ticket
 * (`openTicket`), names the file (`downloadName`, `contentDisposition`) and streams
 * `openDownload`, closing the provider through `whenDone` when the body is done (decision 23).
 */
import {
  FormatError,
  HEADER_LENGTH,
  IntegrityError,
  KeyError,
  MAGIC,
  ciphertextSize,
  createDecryptStream,
  decryptName,
  decryptPath,
  encryptPath,
  hasStoredNameShape,
  isPieceSegment,
  openFile,
  storedPathNames,
  type Subkeys,
} from "@storagerelay/crypto";
import type { Job } from "../db/jobs.js";
import { versionsOfIndexPath, type VersionReason } from "../db/versions.js";
import { ApiError } from "../http/errors.js";
import type { ReadOnlyProvider } from "../providers/read-only.js";
import {
  AuthExpired,
  NotFound,
  ProviderError,
  isConnectFatal,
  type Entry,
  type ListPage,
  type ProviderNames,
  type UnsupportedName,
} from "../providers/types.js";
import { open as openSealed, seal } from "../secrets.js";
import { KNOWN_NAME_LIMITS, hasUnsupportedSegment } from "./paths.js";
import { BodyLengthError, isTempName, peekPrefix } from "./streams.js";
import { isReservedVersionsName, versionPathFor, versionStamp } from "./versions.js";

/** Entries per page of `POST /api/browse/list` (decision 3). */
export const BROWSE_PAGE_SIZE = 200;
/** The largest file a single download serves (decision 5): plaintext size for ECS1, else stored size. */
export const MAX_DOWNLOAD_BYTES = 1024 ** 3;

/**
 * List requests one API page of `listFolder` spends on piece folders: once they are spent, no
 * further piece folder is started (plan 2026-12-04 Ruling 10, owner decision O2). For real data
 * (each long name one chain of pieces) that is about 40 a page: 40 long names of up to 149 bytes,
 * 20 of 150 to 238, 16 of 239 to 255 on a 255-byte storage (48 requests at most there). Whatever
 * the storage holds, a page makes at most BROWSE_PIECE_LISTS - 1 + BROWSE_PIECE_CONCURRENCY *
 * BROWSE_PIECE_DEPTH = 103 such requests: one piece folder spends at most BROWSE_PIECE_DEPTH.
 */
export const BROWSE_PIECE_LISTS = 40;
/** Piece folders a listing follows at once (each one to its end, one request at a time). */
export const BROWSE_PIECE_CONCURRENCY = 4;
/**
 * Levels of piece folders one chain is followed through (the listed piece folder is level 1), and
 * the most list requests one piece folder of a page spends, however many piece folders it holds.
 */
export const BROWSE_PIECE_DEPTH = 16;

/** The last segment of a stored path. */
const lastSegment = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * The plaintext name when `name` (one segment, or a group of the split form joined with "/") is
 * an encrypted name under this key, else null. Never throws for bad input.
 */
export async function tryDecryptName(subkeys: Subkeys, name: string): Promise<string | null> {
  if (!hasStoredNameShape(name)) return null;
  try {
    return await decryptName(subkeys, name);
  } catch (err) {
    if (err instanceof FormatError || err instanceof IntegrityError) return null;
    throw err;
  }
}

/** One name of a stored path as the UI shows it. */
export interface DisplaySegment {
  /**
   * The name as stored (what the client sends back): one segment, or for a long name stored in
   * the split form its segments joined with "/" (so joining the `stored` of a path's display
   * segments with "/" gives the stored path back).
   */
  stored: string;
  /** The decrypted name, or `stored` when it is not an encrypted name under this key (each through a NameShow). */
  name: string;
  decrypted: boolean;
}

/**
 * How a standard name is shown (name encoding, spec 2026-11-17 §5.2.3): a segment shown as stored
 * goes through `stored` (the browsed remote's codec display), a decrypted one through `decrypted`
 * (in a job that encrypts names, the job's source remote's codec display). Only `name` changes:
 * `stored`, `storedName` and `path` stay standard, since that is what the client sends back.
 */
export interface NameShow {
  /** For a segment shown as stored. */
  stored(segment: string): string;
  /** For a decrypted segment. */
  decrypted(segment: string): string;
}

const asIs = (segment: string): string => segment;
/** Every name shown as it is (no codec on either side). */
export const SHOW_AS_IS: NameShow = Object.freeze({ stored: asIs, decrypted: asIs });

/**
 * How a segment is shown as stored on a provider with these `names` (`Provider.names`): through
 * its codec's display, else as it is. The one copy for /api/browse and the picker's
 * `POST /api/remotes/:id/list`.
 */
export const storedShow = (names: ProviderNames | undefined): ((segment: string) => string) =>
  names === undefined ? asIs : (segment) => names.display(segment);

/** The name `show` gives one stored segment whose plaintext is `plain` (null: not decrypted). */
const shownName = (show: NameShow, stored: string, plain: string | null): string =>
  plain !== null ? show.decrypted(plain) : show.stored(stored);

/** One display segment of one stored name (a segment or a group). */
async function displaySegment(subkeys: Subkeys, stored: string, show: NameShow): Promise<DisplaySegment> {
  const plain = await tryDecryptName(subkeys, stored);
  return { stored, name: shownName(show, stored, plain), decrypted: plain !== null };
}

/**
 * The breadcrumb of `path` ("" has none): one display segment per *name* (plan 2026-12-04 Ruling
 * 11). The segments of `root` (the listing's root: "" for a remote, the job's destination folder
 * for a job) are one display segment each, never grouped, so a client that skips
 * `root.split("/").length` segments stays right; below it, `storedPathNames` groups each long name
 * into one segment, and every other segment (a piece with no last piece after it, a plain folder
 * named `01-archive`) is one display segment as stored. A `root` that `path` is not in is ignored.
 */
export async function displayPath(
  subkeys: Subkeys,
  path: string,
  show: NameShow = SHOW_AS_IS,
  root = "",
): Promise<DisplaySegment[]> {
  if (path === "") return [];
  let head: string[] = [];
  let rest = path;
  if (root !== "" && path === root) {
    head = path.split("/");
    rest = "";
  } else if (root !== "" && path.startsWith(`${root}/`)) {
    head = root.split("/");
    rest = path.slice(root.length + 1);
  }
  const names = [...head, ...(rest === "" ? [] : storedPathNames(rest))];
  return Promise.all(names.map((stored) => displaySegment(subkeys, stored, show)));
}

export interface BrowseEntry {
  /** The display name: decrypted when `nameDecrypted`, else the stored name (each through a NameShow). */
  name: string;
  /**
   * The name as stored: the last segment of `path`, or for a long name stored in the split form
   * the whole group, its segments joined with "/" (so `path` ends with "/" + storedName, or is it).
   */
  storedName: string;
  /** The stored path from the remote's root (what the client sends back). */
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
  nameDecrypted: boolean;
  /** The previous-versions folder name (`.ecs-versions`, or a variant a server may fold to it). */
  reserved: boolean;
  /** From Entry.sizeMayDiffer: a document the provider exports when it is read; `size` is an estimate (decision 24). */
  exported: boolean;
}

/**
 * Our list cursor (decision 3): a provider page (`p`, absent for the first) and an offset into it
 * (`o`), because one provider page (a whole WebDAV folder) can exceed one API page.
 */
export interface ListCursor {
  p?: string;
  o: number;
}

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Folders first, then by display name (case-insensitive, numbers in numeric order), ties by code unit. */
function compareEntries(a: BrowseEntry, b: BrowseEntry): number {
  if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
  return collator.compare(a.name, b.name) || byCodeUnit(a.name, b.name) || byCodeUnit(a.storedName, b.storedName);
}

/** The entry of `e` shown as stored (its last segment), or decrypted when that segment is an encrypted name. */
async function browseEntry(subkeys: Subkeys | null, e: Entry, show: NameShow): Promise<BrowseEntry> {
  const storedName = lastSegment(e.path);
  const plain = subkeys === null ? null : await tryDecryptName(subkeys, storedName);
  return entryOf(e, storedName, shownName(show, storedName, plain), plain !== null);
}

function entryOf(e: Entry, storedName: string, name: string, nameDecrypted: boolean): BrowseEntry {
  return {
    name,
    storedName,
    path: e.path,
    isDir: e.isDir,
    size: e.size,
    mtime: e.mtime,
    nameDecrypted,
    reserved: isReservedVersionsName(storedName),
    exported: e.sizeMayDiffer === true,
  };
}

/**
 * The entry of `e` when its path ends in a group (pieces, then `e`'s own last piece) whose name
 * decrypts under this key: the real name, `storedName` the whole group. Null otherwise.
 */
async function groupEntry(subkeys: Subkeys, e: Entry, show: NameShow): Promise<BrowseEntry | null> {
  const name = storedPathNames(e.path).at(-1)!;
  if (!name.includes("/")) return null;
  const plain = await tryDecryptName(subkeys, name);
  return plain === null ? null : entryOf(e, name, show.decrypted(plain), true);
}

/**
 * A listing error that no retry and no reconnect changes, so one piece folder that answers it is
 * shown as stored instead of failing its parent's page: a provider error that is not retryable,
 * not NotFound (handled on its own), not AuthExpired (the remote must be reconnected) and not a
 * connect failure (`isConnectFatal`: the remote itself is unusable).
 */
const refusedForGood = (err: unknown): boolean =>
  err instanceof ProviderError && !err.retryable && !(err instanceof NotFound) && !(err instanceof AuthExpired) && !isConnectFatal(err);

/** What one piece folder of a listing holds, followed to its end. */
interface PieceExpansion {
  /** The long names found in it (each a `1` child whose group decrypts). */
  entries: BrowseEntry[];
  /** It holds something else too: the piece folder is also shown as stored. */
  raw: boolean;
  /** List requests spent. */
  lists: number;
}

/**
 * Follows the piece folder `path` (plan 2026-12-04 Ruling 10): lists it (its first provider page)
 * and each `0` child of the piece shape below it, in listing order, one request at a time, at most
 * BROWSE_PIECE_DEPTH levels and BROWSE_PIECE_DEPTH requests in all (a real long name is one chain:
 * it never reaches that; a tree that branches, which only someone writing to the storage can
 * make, is cut there). A `1` child whose group decrypts is a long name; a temp upload is ignored;
 * anything else (a child that does not decrypt, a stray file, a deeper level, a folder not
 * followed for the request cap, more than one provider page, an unsupported name) makes the
 * folder `raw`. A folder gone meanwhile (NotFound) holds nothing. A folder the storage refuses to
 * list for good (a non-retryable error other than NotFound, an expired login or a connect failure
 * no retry can fix) is also `raw`: it is shown as stored and the rest of the page is listed. A
 * retryable error, an expired login and such a connect failure still fail the page, as they do
 * for the listed folder itself.
 */
async function expandPieceFolder(p: ReadOnlyProvider, subkeys: Subkeys, path: string, show: NameShow): Promise<PieceExpansion> {
  const out: PieceExpansion = { entries: [], raw: false, lists: 0 };
  const follow = async (dir: string, level: number): Promise<void> => {
    let page: ListPage;
    if (out.lists >= BROWSE_PIECE_DEPTH) {
      out.raw = true;
      return;
    }
    out.lists++;
    try {
      page = await p.list(dir);
    } catch (err) {
      if (err instanceof NotFound) return;
      if (refusedForGood(err)) {
        out.raw = true;
        return;
      }
      throw err;
    }
    if (page.cursor !== undefined || (page.unsupported?.length ?? 0) > 0) out.raw = true;
    for (const child of page.entries) {
      const segment = lastSegment(child.path);
      if (!child.isDir && isTempName(segment)) continue;
      if (child.isDir && isPieceSegment(segment)) {
        if (level < BROWSE_PIECE_DEPTH) await follow(child.path, level + 1);
        else out.raw = true;
        continue;
      }
      const entry = await groupEntry(subkeys, child, show);
      if (entry === null) out.raw = true;
      else out.entries.push(entry);
    }
  };
  await follow(path, 1);
  return out;
}

/**
 * What a listing reports it cannot represent: the provider's reason, "name" when it gave none
 * (every reason of `UnsupportedName`, "unaddressable" included: the web picker's `UnsupportedEntry`
 * in web/src/api.ts lists the same set).
 */
export interface ListedUnsupported {
  path: string;
  isDir: boolean;
  reason: NonNullable<UnsupportedName["reason"]>;
}

/**
 * One page of `dir`: the provider page `cursor.p`, sorted as the folder picker sorts (by display
 * name), from offset `cursor.o`, at most `pageSize` entries. `next` continues in the same provider
 * page or starts the next one. `unsupported` comes once per provider page, on its first API page.
 * `subkeys` null (the folder picker, which shows stored names): no name is decrypted, every
 * display name is `show.stored` of the stored name, so the order is the order of those, and no
 * piece folder is followed.
 *
 * Long names (plan 2026-12-04 Ruling 10): a folder whose stored name has the piece shape sorts as
 * a folder under its stored name and, when it falls in the page, is replaced where it sorted by
 * what `expandPieceFolder` finds in it, and is also shown as stored when it holds anything else;
 * one that holds nothing is left out. The page's piece folders are followed in order,
 * BROWSE_PIECE_CONCURRENCY at a time; once BROWSE_PIECE_LISTS requests are spent no further ones
 * are started, the page ends before the first one not started and `next.o` points at it (a page
 * may then hold no entry and a cursor). When `dir` itself ends in a piece, a `1` child whose group
 * (the pieces of `dir` and its own segment) decrypts is shown by its real name, `storedName` the
 * whole group. A folder with no piece folder costs one request, as any listing.
 */
export async function listFolder(
  p: ReadOnlyProvider,
  subkeys: Subkeys | null,
  dir: string,
  cursor: ListCursor,
  pageSize: number,
  show: NameShow = SHOW_AS_IS,
): Promise<{ entries: BrowseEntry[]; next?: ListCursor; unsupported?: ListedUnsupported[] }> {
  const page = await p.list(dir, cursor.p);
  // Inside a piece folder, a child's group starts in `dir`.
  const groupKeys = subkeys !== null && isPieceSegment(lastSegment(dir)) ? subkeys : null;
  const entryFor = async (e: Entry): Promise<BrowseEntry> => {
    if (groupKeys !== null && !isPieceSegment(lastSegment(e.path))) {
      const grouped = await groupEntry(groupKeys, e, show);
      if (grouped !== null) return grouped;
    }
    return browseEntry(subkeys, e, show);
  };
  const all = (await Promise.all(page.entries.map(entryFor))).sort(compareEntries);
  const end = cursor.o + pageSize;
  const stop = Math.min(end, all.length);

  // The page's piece folders, followed a few at a time until the request budget is spent.
  const expanded = new Map<number, PieceExpansion>();
  let cut: number | undefined;
  if (subkeys !== null) {
    const keys = subkeys;
    const pieces: number[] = [];
    for (let i = cursor.o; i < stop; i++) if (all[i]!.isDir && isPieceSegment(all[i]!.storedName)) pieces.push(i);
    let spent = 0;
    for (let b = 0; b < pieces.length; b += BROWSE_PIECE_CONCURRENCY) {
      if (spent >= BROWSE_PIECE_LISTS) {
        cut = pieces[b];
        break;
      }
      const batch = pieces.slice(b, b + BROWSE_PIECE_CONCURRENCY);
      const found = await Promise.all(batch.map((i) => expandPieceFolder(p, keys, all[i]!.path, show)));
      for (let k = 0; k < batch.length; k++) {
        expanded.set(batch[k]!, found[k]!);
        spent += found[k]!.lists;
      }
    }
  }

  const entries: BrowseEntry[] = [];
  for (let i = cursor.o; i < (cut ?? stop); i++) {
    const x = expanded.get(i);
    if (x === undefined) entries.push(all[i]!);
    else {
      entries.push(...x.entries);
      if (x.raw) entries.push(all[i]!);
    }
  }
  const samePage = cursor.p === undefined ? {} : { p: cursor.p };
  const next: ListCursor | undefined =
    cut !== undefined ? { ...samePage, o: cut }
    : end < all.length ? { ...samePage, o: end }
    : page.cursor !== undefined ? { p: page.cursor, o: 0 }
    : undefined;
  const out: { entries: BrowseEntry[]; next?: ListCursor; unsupported?: ListedUnsupported[] } = { entries };
  if (next !== undefined) out.next = next;
  if (cursor.o === 0 && page.unsupported !== undefined && page.unsupported.length > 0) {
    out.unsupported = page.unsupported.map((u) => ({ path: u.path, isDir: u.isDir, reason: u.reason ?? "name" }));
  }
  return out;
}

export interface Inspection {
  isDir: boolean;
  size: number;
  mtime: number | null;
  /**
   * An ECS1 file whose header opened under this key (its sizes below are then set). False
   * whenever `problem` is set, so a UI must read `problem` first: an ECS1 file of another key is
   * `encrypted: false, problem: "wrong_key"`, not a plain file.
   */
  encrypted: boolean;
  /** Set when `encrypted`: the header opened under this key. */
  plaintextSize?: number;
  chunkSize?: number;
  /**
   * Set when the file starts like ECS1 but does not open: "wrong_key" (another key's file),
   * "bad_header" (malformed or cut short), "corrupt" (the wrapped file key does not open, or the
   * stored size is not the one the header implies). "not_encrypted" is never set by
   * `inspectFile`: `inEncryptingJob` sets it in the scope of a job that encrypts, for a file
   * that is neither ECS1 nor exported (final-wave ruling A-I2).
   */
  problem?: "wrong_key" | "bad_header" | "corrupt" | "not_encrypted";
  validator: string | null;
  /** From Entry.sizeMayDiffer: `size` is an estimate, `validator` is null, and the header is not read (never ECS1). */
  exported: boolean;
}

function startsLikeEcs1(prefix: Uint8Array): boolean {
  if (prefix.length < MAGIC.length) return false;
  for (let i = 0; i < MAGIC.length; i++) if (prefix[i] !== MAGIC[i]) return false;
  return true;
}

/** What the first bytes of a `size`-byte file say about it. */
async function classify(
  subkeys: Subkeys,
  prefix: Uint8Array,
  size: number,
): Promise<Pick<Inspection, "encrypted" | "plaintextSize" | "chunkSize" | "problem">> {
  if (!startsLikeEcs1(prefix)) return { encrypted: false };
  if (prefix.length < HEADER_LENGTH) return { encrypted: false, problem: "bad_header" };
  try {
    const { header } = await openFile(subkeys, prefix.subarray(0, HEADER_LENGTH));
    if (ciphertextSize(header.plaintextSize, header.chunkSize) !== size) return { encrypted: false, problem: "corrupt" };
    return { encrypted: true, plaintextSize: header.plaintextSize, chunkSize: header.chunkSize };
  } catch (err) {
    if (err instanceof KeyError) return { encrypted: false, problem: "wrong_key" };
    if (err instanceof FormatError) return { encrypted: false, problem: "bad_header" };
    if (err instanceof IntegrityError) return { encrypted: false, problem: "corrupt" };
    throw err;
  }
}

/**
 * The first `n` bytes of `path` (n ≤ its size): a ranged read [0, n) when the provider has
 * `rangeRead`, else a whole read; either way the rest of the body is cancelled.
 */
async function readPrefix(p: ReadOnlyProvider, path: string, n: number): Promise<Uint8Array> {
  const stream = p.capabilities.rangeRead ? await p.read(path, { start: 0, end: n }) : await p.read(path);
  const { prefix, rest } = await peekPrefix(stream, n);
  await rest.cancel().catch(() => undefined);
  return prefix;
}

/**
 * stat + the first min(96, size) bytes: a ranged read [0, min(96, size)), never past the size the
 * stat gave (OneDrive answers Fatal to a range past the end), or a whole read cancelled after the
 * prefix on a provider without rangeRead; no read at all for a folder, an empty file or an
 * `exported` entry. NotFound → null.
 */
export async function inspectFile(p: ReadOnlyProvider, subkeys: Subkeys, path: string): Promise<Inspection | null> {
  let entry: Entry | null;
  try {
    entry = await p.stat(path);
  } catch (err) {
    if (err instanceof NotFound) return null;
    throw err;
  }
  if (entry === null) return null;
  const exported = entry.sizeMayDiffer === true;
  const base = { isDir: entry.isDir, size: entry.size, mtime: entry.mtime, validator: exported ? null : entry.validator, exported };
  if (entry.isDir || exported || entry.size === 0) return { ...base, encrypted: false };
  let prefix: Uint8Array;
  try {
    prefix = await readPrefix(p, path, Math.min(HEADER_LENGTH, entry.size));
  } catch (err) {
    if (err instanceof NotFound) return null; // deleted between the stat and the read
    throw err;
  }
  return { ...base, ...(await classify(subkeys, prefix, entry.size)) };
}

/**
 * `i` as seen in the scope of a job whose transform is "encrypt" (final-wave ruling A-I2): every
 * file such a job writes, previous versions included, is ECS1, so a file there that is neither
 * ECS1 (opened or not) nor an exported document was not written by the job, or was replaced at
 * the storage. It gets the problem "not_encrypted": not downloadable as an ordinary file under
 * its decrypted name, only as stored. A folder, an ECS1 file and a file with another problem
 * are returned unchanged. Remote scope never uses this (decision 1: mixed folders are shown as
 * they are).
 */
export function inEncryptingJob(i: Inspection): Inspection {
  if (i.isDir || i.exported || i.encrypted || i.problem !== undefined) return i;
  return { ...i, problem: "not_encrypted" };
}

/** Whether one inspected item can be downloaded (decision 5), and why not. */
export function downloadVerdict(i: Inspection): { downloadable: boolean; reason?: "too_large" | "problem" | "is_folder" } {
  if (i.isDir) return { downloadable: false, reason: "is_folder" };
  if (i.problem !== undefined) return { downloadable: false, reason: "problem" };
  const size = i.encrypted && i.plaintextSize !== undefined ? i.plaintextSize : i.size;
  if (size > MAX_DOWNLOAD_BYTES) return { downloadable: false, reason: "too_large" };
  return { downloadable: true };
}

/**
 * The job's index paths a stored destination path may have (the inverse of pathMapper.toDst; plan
 * 2026-12-04 Ruling 9), or an empty list outside the job: not strictly inside `job.dstPath`
 * (compared exactly, decision 25), inside its versions folder, or a name the job could not have
 * written. An encrypt job's and a plain job's answer is one path. A decrypt job with encrypted
 * names indexes the stored source path, whose form is not known without the source (a long name
 * is whole on a storage with long names, split on one without): its candidates are the encrypted
 * path with no limit and with each of KNOWN_NAME_LIMITS, duplicates removed (one unless the path
 * holds a name of more than 255 characters stored; at most three). No remote is loaded. The path
 * below `job.dstPath` is all that is mapped: nothing of `job.srcPath` is read (Ruling 20).
 */
export async function indexPathsOf(job: Job, subkeys: Subkeys, dstStoredPath: string): Promise<string[]> {
  let rel: string;
  if (job.dstPath === "") rel = dstStoredPath;
  else if (dstStoredPath.startsWith(`${job.dstPath}/`)) rel = dstStoredPath.slice(job.dstPath.length + 1);
  else return [];
  if (rel === "" || hasUnsupportedSegment(rel)) return [];
  if (isReservedVersionsName(rel.split("/")[0]!)) return [];
  try {
    switch (job.transform) {
      case "encrypt":
        return [job.encryptNames ? await decryptPath(subkeys, rel) : rel];
      case "decrypt": {
        if (!job.encryptNames) return [rel];
        const forms = await Promise.all([
          encryptPath(subkeys, rel),
          ...KNOWN_NAME_LIMITS.map((splitOver) => encryptPath(subkeys, rel, { splitOver })),
        ]);
        return [...new Set(forms)];
      }
      case "plain":
        return [rel];
    }
  } catch (err) {
    if (err instanceof FormatError || err instanceof IntegrityError) return [];
    throw err;
  }
}

// ------------------------------------------------------------------------------- downloads

/** How long a download ticket opens (decision 4). */
export const TICKET_TTL_MS = 120_000;
/** The additional data every ticket is sealed with: a ticket opens as nothing else, nothing else as a ticket. */
export const TICKET_AAD = "browse-download:v1";
/** The longest ticket made or opened (decision 4). */
export const MAX_TICKET_LENGTH = 8192;

/**
 * What a download ticket binds (decision 4), sealed under the session key. No file name: the GET
 * derives it from `p` with `downloadName`.
 * - `r` remote id, `p` stored path of the object, `k` what it is, `s` stored size, `v` validator
 *   (the GET reads with ifMatch on it), `d` decrypt, `ps` bytes to send, `a` actor, `e` expiry (ms).
 * - `u`: the size is not settled (Inspection.exported, decision 24): `s` and `ps` are estimates,
 *   `v` is null, `d` is false, and the GET sends no Content-Length.
 * - `st`: asked for as stored (`asStored`): `d` is false and the file is offered under its stored
 *   name (a version: versionedName of the file's stored name and the stamp), never a decrypted
 *   one, because its bytes are not decrypted.
 */
export interface Ticket {
  r: string;
  p: string;
  k: "file" | "version";
  s: number;
  v: string | null;
  d: boolean;
  ps: number;
  u: boolean;
  st: boolean;
  a: string;
  e: number;
}

const toBase64Url = (b64: string) => b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64Url = (s: string) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  return b64 + "=".repeat((4 - (b64.length % 4)) % 4);
};
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** base64url; ApiError(400, "path_too_long") when the result would exceed MAX_TICKET_LENGTH. */
export async function sealTicket(key: CryptoKey, t: Ticket): Promise<string> {
  const ticket = toBase64Url(await seal(key, t, TICKET_AAD));
  if (ticket.length > MAX_TICKET_LENGTH) {
    throw new ApiError(400, "path_too_long", "the path is too long to download this file from here");
  }
  return ticket;
}

const isSize = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function isTicket(x: unknown): x is Ticket {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const t = x as Record<string, unknown>;
  return (
    typeof t.r === "string" &&
    typeof t.p === "string" &&
    (t.k === "file" || t.k === "version") &&
    isSize(t.s) &&
    (t.v === null || typeof t.v === "string") &&
    typeof t.d === "boolean" &&
    isSize(t.ps) &&
    typeof t.u === "boolean" &&
    typeof t.st === "boolean" &&
    typeof t.a === "string" &&
    isSize(t.e)
  );
}

/**
 * The ticket `raw` as sealed for `actor`. Longer than MAX_TICKET_LENGTH or not base64url →
 * ApiError(403, "ticket_invalid") before any decryption; then (403, "ticket_invalid") for a
 * ticket that does not open, of another shape or of another actor, and (410, "ticket_expired")
 * once `now` is past its expiry.
 */
export async function openTicket(key: CryptoKey, raw: string, now: number, actor: string): Promise<Ticket> {
  const invalid = () => new ApiError(403, "ticket_invalid", "this download link is not valid — start the download again");
  if (raw.length > MAX_TICKET_LENGTH || !BASE64URL.test(raw)) throw invalid();
  let t: unknown;
  try {
    t = await openSealed<unknown>(key, fromBase64Url(raw), TICKET_AAD);
  } catch {
    throw invalid();
  }
  if (!isTicket(t) || t.a !== actor) throw invalid();
  if (now > t.e) throw new ApiError(410, "ticket_expired", "this download link has expired — start the download again");
  return t;
}

/**
 * k "file": the display name of p's last name; k "version": versionedName(display name of the
 * name before the stamp, the stamp), as the CLI names a restored version. A name is a segment, or
 * a long name's group (`storedPathNames`), decrypted when it is an encrypted name under this key;
 * one that does not decrypt is named by its last stored segment. `st` (as stored): the same with
 * the segments exactly as stored, never grouped or decrypted (final-wave ruling A-M3: a version
 * keeps its file's stored name, so two versions of two files cannot get the same bare stamp).
 */
export async function downloadName(subkeys: Subkeys, t: Pick<Ticket, "p" | "k" | "st">): Promise<string> {
  const names = t.st ? t.p.split("/") : storedPathNames(t.p);
  const shown = async (name: string) => (t.st ? name : ((await tryDecryptName(subkeys, name)) ?? lastSegment(name)));
  const last = names.at(-1)!;
  if (t.k === "file" || names.length < 2) return shown(last);
  return versionedName(await shown(names.at(-2)!), last);
}

/** The longest file name, in UTF-8 bytes, that common file systems accept. */
const MAX_NAME_BYTES = 255;
const utf8Length = (s: string): number => new TextEncoder().encode(s).length;
const hasNonDot = (s: string): boolean => /[^.]/.test(s);

/** The longest prefix of `s`, in whole code points, of at most `max` UTF-8 bytes. */
function cutToBytes(s: string, max: number): string {
  let out = "";
  let used = 0;
  for (const cp of s) {
    const n = utf8Length(cp);
    if (used + n > max) break;
    out += cp;
    used += n;
  }
  return out;
}

/**
 * The file name a previous version is downloaded under, `<stem>.<stamp><ext>`: the CLI's rule
 * (packages/cli/src/commands/versions.ts `versionedName`, decision 20); both are tested against
 * test/vectors/versioned-name.json.
 *
 * 1. The extension is the last "." and what follows it, when at least one character follows it
 *    and the text before it has a character other than "."; otherwise the stamp is appended.
 * 2. The result is at most 255 UTF-8 bytes: the stem is cut, by whole code points, to fit; if
 *    what is left of it would be empty or only dots, the whole name is cut instead and the stamp
 *    appended with no extension. The stamp is never cut.
 */
export function versionedName(name: string, stamp: string): string {
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1 && hasNonDot(name.slice(0, dot));
  const stem = hasExt ? name.slice(0, dot) : name;
  const tail = `.${stamp}${hasExt ? name.slice(dot) : ""}`;
  if (utf8Length(stem) + utf8Length(tail) <= MAX_NAME_BYTES) return stem + tail;
  const cut = cutToBytes(stem, MAX_NAME_BYTES - utf8Length(tail));
  if (hasNonDot(cut)) return cut + tail;
  return `${cutToBytes(name, MAX_NAME_BYTES - utf8Length(`.${stamp}`))}.${stamp}`;
}

/**
 * Characters no file name offered for download may hold: control characters, path separators,
 * and the bidirectional controls (U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069; format
 * characters, `Cf`), which can make a saved name read reversed (`invoice\u202Efdp.exe` shows as
 * "invoiceexe.pdf"). The email texts drop the same bidi set (src/notify/texts.ts `cleanName`);
 * pre-release audit B I6, audit 2 A2 I4.
 */
const UNSAFE_IN_NAME = /[\p{Cc}/\\\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * `attachment; filename="<ASCII fallback>"; filename*=UTF-8''<RFC 5987>`. Control characters,
 * "/", "\" and the bidi controls become "_" in both forms first; the fallback also replaces every
 * non-ASCII character, '"' and '%' with "_"; the RFC 5987 form percent-encodes everything but
 * attr-chars. So no control character, bidi control, quote (other than the fallback's own two),
 * "/" or "\" is ever in the header. An empty name, "." or ".." becomes "download".
 */
export function contentDisposition(name: string): string {
  let clean = name.toWellFormed().replace(UNSAFE_IN_NAME, "_");
  if (clean === "" || clean === "." || clean === "..") clean = "download";
  let ascii = "";
  for (const ch of clean) {
    const code = ch.codePointAt(0)!;
    ascii += code >= 0x20 && code <= 0x7e && ch !== '"' && ch !== "%" ? ch : "_";
  }
  const encoded = encodeURIComponent(clean).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** What `offerDownload` decides: the ticket's fields that describe the object. */
export type DownloadOffer = Pick<Ticket, "s" | "v" | "d" | "ps" | "u" | "st">;

const PROBLEM_TEXT: Record<NonNullable<Inspection["problem"]>, string> = {
  wrong_key: "this file was encrypted under another key",
  bad_header: "this file starts like an encrypted file, but its header does not open",
  corrupt: "this encrypted file is damaged",
  not_encrypted: "this file is not encrypted by this app, although this job encrypts: it may have been replaced at the storage",
};

/** 413 too_large (decision 5); a previous version is restored in bulk or above 1 GiB by the CLI (decision 8). */
export const tooLargeToDownload = (kind: Ticket["k"]) =>
  new ApiError(
    413,
    "too_large",
    kind === "version"
      ? "larger than 1 GiB: restore this version with the offline CLI (storagerelay versions restore)"
      : "larger than 1 GiB: restore it with a restore job",
  );

/**
 * What a download of `path` would send (decision 5), from `inspectFile` (the stat and the first
 * min(96, size) bytes only: nothing else is read). Missing → 404 not_found, unless a listing of
 * `path` holds anything: a folder that exists only as a prefix (S3) has no stat of its own; a
 * folder → 400 is_folder; an exported document → the provider's export as it is (`u`, never ECS1); an ECS1
 * file that opens → its plaintext (`d`); a file whose inspection reports a problem (it starts
 * with the bytes "ECS1" but does not open under this key) → 409 not_decryptable naming the
 * problem, unless `asStored`; any other file, or any file with `asStored` → its stored bytes.
 * More than MAX_DOWNLOAD_BYTES to send → 413 too_large. Provider errors propagate.
 * `encryptingJob` (the target is a job whose transform is "encrypt"): the inspection is seen
 * through `inEncryptingJob`, so a file that is neither ECS1 nor exported is 409 not_decryptable
 * (not_encrypted) unless `asStored` (final-wave ruling A-I2).
 *
 * `asStored` (controller note, Task 2 review): a plain file that happens to begin with "ECS1",
 * a copy of another deployment's encrypted file, or a damaged one, is otherwise not downloadable
 * at all. Its stored bytes are what any listing already exposes, and the answer says
 * `decrypted: false`, so the caller asks for them explicitly and is never handed ciphertext in
 * place of a decrypted file; the ticket's `st` offers them under the stored name. `kind` picks
 * the 413 text.
 */
export async function offerDownload(
  p: ReadOnlyProvider,
  subkeys: Subkeys,
  path: string,
  opts: { asStored?: boolean; kind?: Ticket["k"]; encryptingJob?: boolean } = {},
): Promise<DownloadOffer> {
  const found = await inspectPath(p, subkeys, path);
  if (found === null) throw new ApiError(404, "not_found", "not found on the remote");
  const i = opts.encryptingJob === true ? inEncryptingJob(found) : found;
  if (i.isDir) throw new ApiError(400, "is_folder", "this is a folder: only a file can be downloaded");
  const st = opts.asStored === true;
  let offer: DownloadOffer;
  if (i.exported) offer = { s: i.size, v: null, d: false, ps: i.size, u: true, st };
  else if (st || (!i.encrypted && i.problem === undefined)) {
    offer = { s: i.size, v: i.validator, d: false, ps: i.size, u: false, st };
  } else if (i.problem !== undefined) {
    throw new ApiError(409, "not_decryptable", `${PROBLEM_TEXT[i.problem]} (${i.problem}) — download it as stored instead`);
  } else offer = { s: i.size, v: i.validator, d: true, ps: i.plaintextSize!, u: false, st };
  if (offer.ps > MAX_DOWNLOAD_BYTES) throw tooLargeToDownload(opts.kind ?? "file");
  return offer;
}

/**
 * `inspectFile`, and where it finds nothing, a folder when a listing of `path` holds anything (a
 * folder that exists only as a prefix, on S3, has no stat of its own): `isDir: true`, size 0, no
 * mtime or validator. Null when there is neither. What `/inspect` and `offerDownload` use.
 */
export async function inspectPath(p: ReadOnlyProvider, subkeys: Subkeys, path: string): Promise<Inspection | null> {
  const found = await inspectFile(p, subkeys, path);
  if (found !== null || !(await holdsAnything(p, path))) return found;
  return { isDir: true, size: 0, mtime: null, encrypted: false, validator: null, exported: false };
}

/**
 * Whether a listing of `path` (its first provider page) holds any entry or unsupported name: the
 * path is then a folder, even where a folder has no stat (an S3 prefix). NotFound → false; other
 * provider errors propagate.
 */
async function holdsAnything(p: ReadOnlyProvider, path: string): Promise<boolean> {
  try {
    const page = await p.list(path);
    return page.entries.length > 0 || (page.unsupported?.length ?? 0) > 0;
  } catch (err) {
    if (err instanceof NotFound) return false;
    throw err;
  }
}

/**
 * `stream`, passing at most `max` bytes: errors with BodyLengthError (and cancels `stream`)
 * instead of passing the piece that goes past it. With `exact`, it also errors when the stream
 * ends short of `max`, and the piece that completes `max` bytes is held until the stream has
 * ended and `until()` resolved, so a body that fails at its very end (bytes after the last
 * chunk, a failed `done`) never looks complete. Plain JS, pulled one piece at a time.
 */
function bounded(
  stream: ReadableStream<Uint8Array>,
  max: number,
  exact: boolean,
  until: () => Promise<unknown> = async () => undefined,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let seen = 0;
  const tooLong = async () => {
    await reader.cancel().catch(() => undefined);
    return new BodyLengthError();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (exact && seen !== max) throw new BodyLengthError();
          await until();
          controller.close();
          return;
        }
        if (value.length === 0) continue;
        seen += value.length;
        if (seen > max) throw await tooLong();
        if (!exact || seen < max) {
          controller.enqueue(value);
          return;
        }
        // The last piece: nothing may follow it, and it waits for `until`.
        for (;;) {
          const after = await reader.read();
          if (after.done) break;
          if (after.value.length > 0) throw await tooLong();
        }
        await until();
        controller.enqueue(value);
        controller.close();
        return;
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * The body to send: the object read whole (no range) with ifMatch = t.v when there is one,
 * decrypted when t.d, exactly t.ps bytes (an integrity failure, a length that differs or bytes
 * after the last chunk error the stream before its last piece). With t.u: the bytes as the
 * provider sends them, the stream erroring once more than `limit` (MAX_DOWNLOAD_BYTES; lower only
 * in tests) would have passed. A read error before the stream exists (NotFound,
 * PreconditionFailed, …) is thrown. It does not close the provider: the route does, when the
 * body is done (decision 23).
 */
export async function openDownload(
  p: ReadOnlyProvider,
  subkeys: Subkeys,
  t: Ticket,
  limit: number = MAX_DOWNLOAD_BYTES,
): Promise<ReadableStream<Uint8Array>> {
  const raw = await p.read(t.p, undefined, t.v === null ? undefined : { ifMatch: t.v });
  if (t.u) return bounded(raw, limit, false);
  if (!t.d) return bounded(raw, t.ps, true);
  const decrypt = createDecryptStream(subkeys);
  return bounded(raw.pipeThrough(decrypt), t.ps, true, () => decrypt.done);
}

/**
 * `body`, with `done()` called exactly once when it ends, errors or is cancelled (the download
 * route closes the provider with it). `done` never makes the body fail: its rejection is dropped.
 */
export function whenDone(body: ReadableStream<Uint8Array>, done: () => Promise<void>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let called: Promise<void> | null = null;
  const finish = () => (called ??= done().catch(() => undefined));
  // A read in flight when the consumer cancels settles after the stream is closed: the controller
  // then refuses every call, and there is nothing left to tell anyone.
  const quietly = (fn: () => void) => {
    try {
      fn();
    } catch {
      // Cancelled meanwhile.
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (err) {
        quietly(() => controller.error(err));
        await finish();
        return;
      }
      if (next.done) {
        quietly(() => controller.close());
        await finish();
        return;
      }
      const value = next.value;
      quietly(() => controller.enqueue(value));
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {
        // The body had already failed: nothing more to release.
      } finally {
        await finish();
      }
    },
  });
}

// ------------------------------------------------------------------------ previous versions

const STAMP = /^\d{8}T\d{9}Z$/;

/** "20261111T093000123Z" → its time in ms; null unless `name` is the stamp of a real UTC time (as versionStamp writes it). */
export function parseStamp(name: string): number | null {
  if (!STAMP.test(name)) return null;
  const d = (from: number, to: number) => name.slice(from, to);
  const iso = `${d(0, 4)}-${d(4, 6)}-${d(6, 8)}T${d(9, 11)}:${d(11, 13)}:${d(13, 15)}.${d(15, 18)}Z`;
  const ms = Date.parse(iso);
  // The round trip refuses what Date.parse would roll over (February 30, hour 24, ...).
  return Number.isNaN(ms) || new Date(ms).toISOString() !== iso ? null : ms;
}

/**
 * One previous version of a file (decision 7). `at` is the time in its name (the `created_at` of
 * the run that kept it); `size` the stored size (recorded, or listed for an unrecorded object, 0
 * for an unrecorded duplicate); `reason` null when there is no row.
 * - present: a row and its object; missing: a row whose object is gone; unrecorded: an object
 *   with a stamp name and no row (it can still be downloaded); duplicate: the provider lists two
 *   objects under this version's name (its listing reason "duplicate"), so none can be picked and
 *   there is no download; unchecked: a row whose object the listing did not reach (it stopped at
 *   VERSION_LIST_PAGES with more to come), so it may be present or missing.
 */
export interface VersionView {
  at: number;
  stamp: string;
  size: number;
  reason: VersionReason | null;
  state: "present" | "missing" | "unrecorded" | "duplicate" | "unchecked";
}

/** What `versionsOf` answers: `incomplete` when the listing stopped with more pages to come. */
export interface FileVersions {
  versions: VersionView[];
  incomplete: boolean;
}

/** Provider pages one versions listing reads at most. */
export const VERSION_LIST_PAGES = 3;
/** Most versions one answer shows (as many as the rows it reads). */
export const MAX_VERSION_VIEWS = 200;

/** ApiError(400, "invalid_path") for a path the job could not have written. */
export const notAFileOfTheJob = () => new ApiError(400, "invalid_path", "path is not a file of this job");

/**
 * The versions of the file at `dstStoredPath` (a stored destination path of `job`), newest first,
 * at most MAX_VERSION_VIEWS: the rows of `versionsOfIndexPath` for each of its index paths
 * (`indexPathsOf`, merged by time, one per stamp; a path it cannot map → 400 invalid_path) joined
 * with one listing, of at most VERSION_LIST_PAGES
 * provider pages, of its versions folder (`<job.dstPath>/.ecs-versions/<rel>`). NotFound on the
 * listing is an empty folder; any other provider error propagates. Names that are not stamps,
 * folders, and unsupported names other than "duplicate" are ignored. A listing cut at
 * VERSION_LIST_PAGES with a cursor still to follow is `incomplete`: a row whose object it did not
 * see is `unchecked`, never `missing`, and objects past the cut are not listed.
 */
export async function versionsOf(
  p: ReadOnlyProvider,
  db: D1Database,
  job: Job,
  subkeys: Subkeys,
  dstStoredPath: string,
): Promise<FileVersions> {
  const indexPaths = await indexPathsOf(job, subkeys, dstStoredPath);
  if (indexPaths.length === 0) throw notAFileOfTheJob();
  const rows = (await Promise.all(indexPaths.map((path) => versionsOfIndexPath(db, job.id, path))))
    .flat()
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
  const sample = versionPathFor(job, dstStoredPath, 0);
  const folder = sample.slice(0, sample.lastIndexOf("/"));
  const stampOf = (path: string) => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    return parseStamp(name) === null ? null : name;
  };

  const objects = new Map<string, Entry>();
  const duplicates = new Set<string>();
  let incomplete = false;
  try {
    let cursor: string | undefined;
    for (let page = 0; page < VERSION_LIST_PAGES; page++) {
      const listed = await p.list(folder, cursor);
      for (const e of listed.entries) {
        const stamp = e.isDir ? null : stampOf(e.path);
        if (stamp !== null) objects.set(stamp, e);
      }
      for (const u of listed.unsupported ?? []) {
        const stamp = u.reason === "duplicate" && !u.isDir ? stampOf(u.path) : null;
        if (stamp !== null) duplicates.add(stamp);
      }
      cursor = listed.cursor;
      if (cursor === undefined) break;
    }
    incomplete = cursor !== undefined;
  } catch (err) {
    if (!(err instanceof NotFound)) throw err;
  }

  const views: VersionView[] = [];
  const recorded = new Set<string>();
  for (const r of rows) {
    const stamp = versionStamp(r.createdAt);
    // Both stored forms of one name kept a version in one run: one view (the newer row).
    if (recorded.has(stamp)) continue;
    recorded.add(stamp);
    const state =
      duplicates.has(stamp) ? "duplicate"
      : objects.has(stamp) ? "present"
      : incomplete ? "unchecked"
      : "missing";
    views.push({ at: r.createdAt, stamp, size: r.size, reason: r.reason, state });
  }
  for (const stamp of new Set([...objects.keys(), ...duplicates])) {
    if (recorded.has(stamp)) continue;
    const duplicate = duplicates.has(stamp);
    views.push({
      at: parseStamp(stamp)!,
      stamp,
      size: duplicate ? 0 : objects.get(stamp)!.size,
      reason: null,
      state: duplicate ? "duplicate" : "unrecorded",
    });
  }
  views.sort((a, b) => b.at - a.at || (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
  return { versions: views.slice(0, MAX_VERSION_VIEWS), incomplete };
}
