import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { isMainThread } from "node:worker_threads";
import {
  HEADER_LENGTH,
  KeyError,
  MAGIC,
  constantTimeEqual,
  decryptPath,
  deriveSubkeys,
  fingerprintOf,
  hasStoredNameShape,
  readHeader,
  storedPathNames,
  type FileHeader,
  type Subkeys,
} from "@storagerelay/crypto";
import type { CliIo } from "../main.js";
import {
  asFsError,
  fileReadable,
  FsError,
  printable,
  readPrefix,
  systemErrorCode,
  tagFs,
} from "../io.js";
import { decryptTo } from "./decrypt.js";

/** Both directories as real paths (symlinks resolved). */
export interface RestoreDirs {
  encryptedDir: string;
  outputDir: string;
}

export interface RestoreOptions {
  /** Stored names are plaintext: use them as they are instead of decrypting them. */
  plainNames: boolean;
  /** Replace an output file that already existed before this run (otherwise: "output exists"). */
  overwrite?: boolean;
}

export interface RestoreResult {
  /** Regular files found under the encrypted directory (restored, failed, skipped or leftover). */
  files: number;
  ok: number;
  failed: number;
  /** Files that are not encrypted backup files at all (e.g. a Finder .DS_Store). */
  skipped: number;
  /** How many of the failures were KeyError (file encrypted under another key). */
  keyErrors: number;
  /**
   * Entries inside a top-level `.ecs-versions` folder (previous versions the app keeps), left
   * out of the restore and out of every count above.
   */
  versions: number;
  /** Temporary uploads an interrupted run left behind (isTempUploadName): not decrypted, not failures. */
  leftovers: number;
}

const OUTSIDE = "refusing to write outside output directory";
const NOT_A_DIRECTORY = "an output path component is not a directory";

function errnoCode(err: unknown): unknown {
  return (err as { code?: unknown } | null)?.code;
}

/** True if `child` is strictly inside `parent` (both absolute and normalized). */
function isInside(child: string, parent: string): boolean {
  return child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** realpath of `p`; for a path that does not exist yet, of its nearest existing ancestor. */
async function realpathAllowMissing(p: string): Promise<string> {
  const abs = resolve(p);
  try {
    return await realpath(abs);
  } catch (err) {
    const parent = dirname(abs);
    if (errnoCode(err) !== "ENOENT" || parent === abs) throw err;
    return join(await realpathAllowMissing(parent), basename(abs));
  }
}

/** The encrypted directory as a real path (symlinks resolved); it must be a directory. */
export async function resolveEncryptedDir(encryptedDir: string): Promise<string> {
  const enc = await tagFs("input", realpath(encryptedDir));
  if (!(await tagFs("input", stat(enc))).isDirectory()) {
    throw new Error("encrypted-dir is not a directory");
  }
  return enc;
}

/**
 * Resolves both directories to real paths. Returns null if they are the same or
 * either is inside the other. The output directory need not exist yet.
 */
export async function resolveRestoreDirs(
  encryptedDir: string,
  outputDir: string,
): Promise<RestoreDirs | null> {
  const enc = await resolveEncryptedDir(encryptedDir);
  const out = await tagFs("output", realpathAllowMissing(outputDir));
  if (enc === out || isInside(out, enc) || isInside(enc, out)) return null;
  return { encryptedDir: enc, outputDir: out };
}

export interface Entry {
  /** Stored relative path, "/"-separated. */
  rel: string;
  /** Set when the entry is not restored. */
  problem?: unknown;
  /** Set for a top-level versions folder (see isVersionsFolderName): not walked into. */
  versions?: true;
}

/** The folder, at the root of a job's destination, where the app keeps previous versions. */
export const VERSIONS_FOLDER = ".ecs-versions";

/**
 * Whether a top-level folder name is the versions folder, folded the way the app reserves it
 * (a case-insensitive or Windows-like server may store a variant): NFKC, lower case, trailing
 * dots and spaces stripped. The app never writes backup data under such a name, and its
 * contents are stored under plaintext stamps, so restoring them would only fail. A private copy
 * of the Worker's rule: this package never imports Worker code.
 */
export function isVersionsFolderName(name: string): boolean {
  return name.normalize("NFKC").toLowerCase().replace(/[. ]+$/, "") === VERSIONS_FOLDER;
}

/**
 * Walks `root` depth-first in sorted order without following symlinks: regular
 * files are yielded plainly, anything else (symlink, FIFO, socket, device, or an
 * unreadable subdirectory) with a problem. A directory directly under `root` whose name is
 * the versions folder (isVersionsFolderName) is yielded once, marked `versions`, and not
 * walked into; a folder of that name deeper in the tree is walked like any other.
 */
export async function* walk(root: string, rel = ""): AsyncGenerator<Entry> {
  let entries: Dirent[];
  try {
    entries = await readdir(rel === "" ? root : join(root, ...rel.split("/")), {
      withFileTypes: true,
    });
  } catch (err) {
    if (rel === "") throw asFsError("input", err);
    yield { rel, problem: asFsError("input", err) };
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isSymbolicLink()) yield { rel: childRel, problem: "skipped symlink" };
    else if (entry.isDirectory() && rel === "" && isVersionsFolderName(entry.name)) {
      yield { rel: childRel, versions: true };
    } else if (entry.isDirectory()) yield* walk(root, childRel);
    else if (entry.isFile()) yield { rel: childRel };
    else yield { rel: childRel, problem: "skipped non-regular file" };
  }
}

/** How many entries `walk` yields under the stored folder `rel` (files, symlinks, ...). */
async function countEntries(root: string, rel: string): Promise<number> {
  let n = 0;
  for await (const _ of walk(root, rel)) n++;
  return n;
}

/**
 * True if every name of the stored path `rel` has the shape of an encrypted name (FORMAT.md 6.3
 * step 1, 6.6): the path is grouped first (storedPathNames), so a long name stored as piece
 * folders and a last piece is one name, and each name, whole or joined, must be canonical base32
 * of at least 28 bytes (exactly what decryptName checks before authenticating). A `0…` or `1…`
 * segment outside a group (pieces without their last piece, a plain folder `0abc`) is a name on
 * its own and fails. Says nothing about authenticity; a name of this shape that fails to decrypt
 * is a failure (it may be tampering), not a stray file.
 */
export function hasEncryptedPathShape(rel: string): boolean {
  return storedPathNames(rel).every(hasStoredNameShape);
}

/** Private copy of the ECS1 magic, taken before any caller could mutate the export. */
const ECS1_MAGIC = MAGIC.slice();

/**
 * Whether a file's first bytes could be the start of an ECS1 file: it is non-empty and its first
 * min(4, size) bytes are a prefix of the magic. Such a file is never skipped, even under a junk
 * name: it may be a backed-up file (a real `._report.pdf`) or a damaged one, so it is restored
 * or fails. An empty file is not ECS1 content: the smallest ECS1 file is 112 bytes (a 96-byte
 * header plus one 16-byte tag), so an empty junk-named file cannot be a backup and is skipped.
 */
function startsLikeEcs1(prefix: Uint8Array): boolean {
  const n = Math.min(ECS1_MAGIC.length, prefix.length);
  if (n === 0) return false;
  for (let i = 0; i < n; i++) if (prefix[i] !== ECS1_MAGIC[i]) return false;
  return true;
}

/**
 * Whether a stored path is a well-known file that an operating system or archiver adds to a
 * downloaded folder: a basename of `.DS_Store`, one starting with `._` (AppleDouble), `Thumbs.db`
 * or `desktop.ini` (these two case-insensitively), or anything inside a directory named
 * `__MACOSX`. A name match alone does not skip a file: see startsLikeEcs1.
 */
function isJunk(rel: string): boolean {
  const segments = rel.split("/");
  const name = segments[segments.length - 1] as string;
  if (segments.slice(0, -1).includes("__MACOSX")) return true;
  if (name === ".DS_Store" || name.startsWith("._")) return true;
  const lower = name.toLowerCase();
  return lower === "thumbs.db" || lower === "desktop.ini";
}

/**
 * The name of a temporary upload: `.ecs-tmp-<8 hex>-<16 hex>`. A private copy of the Worker's
 * TEMP_NAME (src/engine/streams.ts): this package never imports Worker code;
 * test/name-restore.test.ts pins the two patterns equal.
 */
export const TEMP_UPLOAD_NAME = /^\.ecs-tmp-[0-9a-f]{8}-[0-9a-f]{16}$/;

/** Whether `name` (one path segment) is exactly a temporary upload's name. */
export function isTempUploadName(name: string): boolean {
  return TEMP_UPLOAD_NAME.test(name);
}

/** The last line of a restore that exits 0 (printed by main.ts). */
export const RESTORE_NOTE =
  "note: restore only knows the files in this folder; a file the app could not copy is not in it " +
  "(the app lists the failed files on the page of the job's last run)\n";

/**
 * Throws KeyError if the header in `prefix` names another master key. With encrypted
 * names this is what turns a wrong key into a KeyError rather than a name
 * authentication failure. Any other problem is left to the full decryption.
 */
export function checkKeyId(subkeys: Subkeys, prefix: Uint8Array): void {
  let header: FileHeader;
  try {
    header = readHeader(prefix);
  } catch {
    return;
  }
  if (!constantTimeEqual(header.keyId, subkeys.keyId)) {
    throw new KeyError(
      `file was encrypted with key ${fingerprintOf(header.keyId)}, ` +
        `provided key is ${subkeys.fingerprint}`,
    );
  }
}

/**
 * Creates `segments` under `root` one directory at a time (mode 0700) and returns
 * the resulting directory's real path. A directory already in the output tree may
 * be a symlink: it is followed only if it leads to a place inside `root`, and
 * nothing is created before that is checked. Used by writeByPath only: the path it
 * returns is resolved again by every later step.
 */
async function makeParents(root: string, segments: string[]): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") throw err;
    }
    if ((await lstat(current)).isSymbolicLink()) {
      current = await realpath(current);
      if (current !== root && !isInside(current, root)) throw new Error(OUTSIDE);
    }
    if (!(await stat(current)).isDirectory()) throw new Error(NOT_A_DIRECTORY);
  }
  return current;
}

/**
 * Whether output files are written from inside the folders restore checked (writeAnchored):
 * on macOS and Linux, in the main thread (process.chdir is not available in a worker thread).
 * Otherwise (Windows) they are written by path (writeByPath), which re-checks the folder right
 * before each step but cannot rule out a folder swapped for a link in between.
 */
const ANCHORED = process.platform !== "win32" && isMainThread;

/** "", "." or "..": never a name in the output tree. */
function isDotSegment(segment: string): boolean {
  return segment === "" || segment === "." || segment === "..";
}

/**
 * Fails with FsError("output", "ENAMETOOLONG") if the system refuses the absolute path `abs` as
 * too long; any other outcome is ignored. writeAnchored uses names relative to the folder it is
 * in, which the system accepts at any depth: this keeps the limit an absolute path has
 * (PATH_MAX), so every restored file can still be reached by its full path.
 */
async function refuseTooLong(abs: string): Promise<void> {
  try {
    await lstat(abs);
  } catch (err) {
    if (errnoCode(err) === "ENAMETOOLONG") throw new FsError("output", "ENAMETOOLONG");
  }
}

/**
 * Makes the output folder the working directory and checks that it is still the folder
 * openOutputTree opened (the same fileId), not something put at its path since. Returns its fileId.
 */
async function enterRoot(tree: OutputTree): Promise<string> {
  process.chdir(tree.root);
  if (fileId(await stat(".")) !== tree.id) throw new Error(OUTSIDE);
  return tree.id;
}

/**
 * Enters the folder `name` of the working directory (whose fileId is `here`) and returns the
 * entered folder's fileId. `name` must be a directory, not a symlink, and once entered its parent
 * must still be `here`: a folder swapped for a symlink (or moved away) between the check and the
 * chdir is refused.
 */
async function enterChild(name: string, here: string): Promise<string> {
  const st = await lstat(name);
  if (st.isSymbolicLink()) throw new Error(OUTSIDE);
  if (!st.isDirectory()) throw new Error(NOT_A_DIRECTORY);
  process.chdir(name);
  if (fileId(await stat("..")) !== here) throw new Error(OUTSIDE);
  return fileId(await stat("."));
}

/**
 * Enters `<tree.root>/<segments...>` one checked folder at a time, creating each missing one
 * (mode 0700), and returns its absolute path as the checks resolved it (for refuseTooLong). A
 * folder already in the output tree may be a symlink: it is followed only if its real path is
 * inside the tree, by entering that real path again from the output folder, one checked folder
 * at a time; nothing is created before that is checked.
 */
async function enterParents(tree: OutputTree, segments: string[]): Promise<string> {
  let here = await enterRoot(tree);
  let abs = tree.root;
  for (const segment of segments) {
    if (isDotSegment(segment)) throw new Error(OUTSIDE);
    abs = join(abs, segment);
    await refuseTooLong(abs);
    try {
      await mkdir(segment, { mode: 0o700 });
    } catch (err) {
      if (errnoCode(err) !== "EEXIST") throw err;
    }
    if ((await lstat(segment)).isSymbolicLink()) {
      const real = await realpath(segment);
      if (real !== tree.root && !isInside(real, tree.root)) throw new Error(OUTSIDE);
      here = await enterRoot(tree);
      for (const part of relative(tree.root, real).split(sep)) {
        if (part !== "") here = await enterChild(part, here);
      }
      abs = real;
    } else {
      here = await enterChild(segment, here);
    }
  }
  return abs;
}

/** The anchored write in progress: writes that change the working directory run one at a time. */
let anchoredQueue: Promise<void> = Promise.resolve();

function oneAtATime(write: () => Promise<void>): Promise<void> {
  const next = anchoredQueue.then(write);
  anchoredQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

/** Open flags for a stored file: read-only, refusing a symlink swapped in after the walk. */
const SOURCE_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** The first HEADER_LENGTH bytes (or fewer) of a stored file, opened like openSource. */
export function readSourcePrefix(path: string): Promise<Uint8Array> {
  return readPrefix(path, HEADER_LENGTH, SOURCE_FLAGS);
}

/** Opens a stored file for reading, refusing a symlink swapped in after the walk. */
async function openSource(path: string): Promise<ReadableStream<Uint8Array>> {
  return fileReadable(await tagFs("input", open(path, SOURCE_FLAGS)));
}

/** Identity of a file on disk; catches case- or normalization-insensitive collisions. */
function fileId(st: Stats): string {
  return `${st.dev}:${st.ino}`;
}

/** The output directory of one run: its real path, its identity and the files this run wrote there. */
export interface OutputTree {
  root: string;
  /** fileId of the output directory when it was opened (as `<root>/.`, so mounted if automounted). */
  id: string;
  /** fileId of every file written by this run. */
  written: Set<string>;
}

/** Creates the output directory if missing (mode 0700) and opens it for one run. */
export async function openOutputTree(outputDir: string): Promise<OutputTree> {
  await tagFs("output", mkdir(outputDir, { recursive: true, mode: 0o700 }));
  const root = await tagFs("output", realpath(outputDir));
  // "<root>/." sees an automounted folder mounted, as entering it (enterRoot) does.
  const st = await stat(`${root}${sep}.`).catch(() => tagFs("output", stat(root)));
  return { root, id: fileId(st), written: new Set() };
}

/**
 * Fails the file if something is already at `output` (see writeDecrypted): "duplicate output
 * path" when this run wrote it, otherwise "output exists" unless `overwrite`.
 */
async function checkExisting(tree: OutputTree, output: string, overwrite: boolean): Promise<void> {
  const existing = await lstat(output).catch((err: unknown) => {
    if (errnoCode(err) === "ENOENT") return undefined;
    throw asFsError("output", err);
  });
  if (existing !== undefined) {
    if (tree.written.has(fileId(existing))) throw new Error("duplicate output path");
    // Whatever is there (file, symlink, directory) predates this run: never replace it
    // silently. With overwrite it is replaced atomically by the rename in decryptTo.
    if (!overwrite) throw new Error("output exists");
  }
}

/**
 * writeDecrypted on macOS and Linux: every step after the folder checks happens from inside the
 * checked folder. enterParents makes it the working directory, checking each folder on the way
 * (and that each one entered is the one checked), and the output, its temp file, the link or
 * rename and the copy fallback all use names relative to it ("./<name>", so "-" is never
 * stdout). A folder of the tree swapped for a symlink after its check does not change where
 * the file goes. Absolute paths are still probed for ENAMETOOLONG (refuseTooLong) before each
 * folder, the output and the temp file. The working directory is restored afterwards.
 */
async function writeAnchored(
  subkeys: Subkeys,
  tree: OutputTree,
  source: string,
  segments: string[],
  overwrite: boolean,
): Promise<void> {
  const name = segments[segments.length - 1] as string;
  if (isDotSegment(name)) throw new Error(OUTSIDE);
  let saved: string | undefined;
  try {
    saved = process.cwd();
  } catch {
    saved = undefined;
  }
  try {
    const parent = await tagFs("output", enterParents(tree, segments.slice(0, -1)));
    await refuseTooLong(join(parent, name));
    const output = `./${name}`;
    await checkExisting(tree, output, overwrite);
    await decryptTo(subkeys, await openSource(source), output, {
      noReplace: !overwrite,
      check: (_stage, tmp) => refuseTooLong(join(parent, basename(tmp))),
    });
    tree.written.add(fileId(await tagFs("output", lstat(output))));
  } finally {
    // Best effort: if the starting folder is gone, the write's own outcome still stands.
    try {
      if (saved !== undefined) process.chdir(saved);
    } catch {
      // Stay where we are.
    }
  }
}

/** Fails with OUTSIDE unless the real path of `folder` is `root` or inside it. */
async function checkInside(root: string, folder: string): Promise<void> {
  const real = await realpath(folder);
  if (real !== root && !isInside(real, root)) throw new Error(OUTSIDE);
}

/**
 * writeDecrypted on Windows (and in a worker thread): by absolute path. The folder is checked by
 * makeParents, then again (checkInside) right before the temp file is opened, before it is
 * published and before the copy fallback. That narrows the window in which a folder swapped for
 * a link sends the file elsewhere; it does not close it.
 */
async function writeByPath(
  subkeys: Subkeys,
  tree: OutputTree,
  source: string,
  segments: string[],
  overwrite: boolean,
): Promise<void> {
  const parent = await tagFs("output", makeParents(tree.root, segments.slice(0, -1)));
  const output = join(parent, segments[segments.length - 1] as string);
  await checkExisting(tree, output, overwrite);
  await decryptTo(subkeys, await openSource(source), output, {
    noReplace: !overwrite,
    check: () => tagFs("output", checkInside(tree.root, parent)),
  });
  tree.written.add(fileId(await tagFs("output", lstat(output))));
}

/**
 * Decrypts the stored file `source` to `<tree.root>/<segments...>` (plaintext path segments),
 * fully verified before it appears (decryptTo). Parent folders are created with mode 0700, never
 * through a symlink leading outside the tree (a symlink in the tree that leads inside it is
 * followed). On macOS and Linux the file is written from inside the folder that was checked
 * (writeAnchored), so a folder swapped for a symlink while restore runs cannot send it through a
 * link to another place; on Windows the folder is checked again before each step (writeByPath),
 * which does not rule that out. Whatever is already at the output path fails the file: "duplicate output
 * path" when this run wrote it (names differing only in case or normalization on such a file
 * system), otherwise "output exists" unless `overwrite` (then it is replaced atomically by the
 * rename). Without `overwrite` the write itself is no-replace (link(), see writeOutputAtomic), so
 * a file created at that path after the check is not replaced either: it fails "output exists".
 * A path longer than the system accepts fails with ENAMETOOLONG.
 */
export async function writeDecrypted(
  subkeys: Subkeys,
  tree: OutputTree,
  source: string,
  segments: string[],
  overwrite: boolean,
): Promise<void> {
  if (!isInside(resolve(tree.root, ...segments), tree.root)) throw new Error(OUTSIDE);
  if (ANCHORED) {
    await oneAtATime(() => writeAnchored(subkeys, tree, source, segments, overwrite));
  } else {
    await writeByPath(subkeys, tree, source, segments, overwrite);
  }
}

/**
 * A per-file error's message. System errors are reduced to a role and code: Node's message
 * would name the output path, which holds the decrypted (plaintext) name.
 */
export function fileErrorMessage(err: unknown): string {
  if (err instanceof FsError) return err.message;
  const code = systemErrorCode(err);
  if (code !== undefined) return `file system error (${code})`;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Restores a downloaded backup: every regular file under `dirs.encryptedDir` is
 * decrypted (names too, unless `plainNames`) into the same relative place under
 * `dirs.outputDir`, which is created if missing. Each file is written atomically
 * and appears only once fully verified. Per-file failures are reported as
 * `error: <stored relative path>: <message>` (system errors by code only, never with a
 * path) and do not stop the run. Files that are not encrypted backup files (see
 * restoreFile) are reported as `skipped: <stored relative path>: ...` and are not
 * failures, but are counted in a warning line. A top-level versions folder (see
 * isVersionsFolderName) is not restored (that is `storagerelay versions`, commands/versions.ts):
 * one `skipped: <name>: N entries (previous versions; ...)` line reports it, and its entries
 * count in `versions` only, never as files, failures or skips. A temporary upload an interrupted
 * run left behind (see restoreFile) is not decrypted and not a failure: it is reported as
 * `leftover: <stored relative path>: ...`, counted in `files` and `leftovers` only, and named in
 * a warning line after the skipped one. A summary line ends the output; it gains
 * `, <n> leftover` only when there is one. The note a successful restore ends with
 * (RESTORE_NOTE) is printed by main.ts, which decides the exit code.
 *
 * With encrypted names, a long name stored as nested piece folders (FORMAT.md 6.6) restores to
 * its one plain name. Only files are walked, so a piece folder that holds nothing, or only such
 * folders, carries no name and is passed over (6.6, "Not part of a name"); anything else inside
 * a piece folder is handled as anywhere else (a temporary upload is a leftover).
 */
export async function restore(
  masterRaw: Uint8Array,
  dirs: RestoreDirs,
  opts: RestoreOptions,
  io: Pick<CliIo, "stderr">,
): Promise<RestoreResult> {
  const subkeys = await deriveSubkeys(masterRaw);
  const tree = await openOutputTree(dirs.outputDir);
  const result: RestoreResult = {
    files: 0,
    ok: 0,
    failed: 0,
    skipped: 0,
    keyErrors: 0,
    versions: 0,
    leftovers: 0,
  };

  /**
   * Restores one stored file, or returns "skipped" if it is not an encrypted backup file, or
   * "leftover" if it is a temporary upload an interrupted run left behind.
   * A leftover is decided first, by name alone (its last segment is exactly a temporary
   * upload's name, isTempUploadName), in both modes and before any byte is read: an empty,
   * partial, complete or unreadable one is the same case. No backup file can have that name
   * (no encrypted name has that shape, and the app never copies a source file of that name),
   * and decrypting one would write a file under a temp name (plain names) or fail on its name
   * (encrypted names). Unlike a junk skip it is never quiet: it has its own line, warning and
   * count.
   * In both modes a well-known junk file (see isJunk) is skipped, before any name decryption,
   * unless its content starts like ECS1 (see startsLikeEcs1); then it is treated like any other
   * file. With encrypted names, a file with a stored name that cannot be decoded as an
   * encrypted name (bad base32, non-canonical, too short; see hasEncryptedPathShape, which reads
   * a long name stored as piece folders as one name) is skipped too, unless its content starts
   * like ECS1: then it is a failure ("stored name is not a valid encrypted name"). With plain
   * names nothing is grouped (a folder named like a piece is a folder) and every other file is
   * a backup file. A backup file with any content problem (truncation,
   * wrong magic, bad header, failed authentication) is a failure, never a skip, so a provider
   * damaging a file cannot make it disappear quietly.
   */
  async function restoreFile(rel: string): Promise<"restored" | "skipped" | "leftover"> {
    const segments = rel.split("/");
    if (isTempUploadName(segments[segments.length - 1] as string)) return "leftover";
    const source = join(dirs.encryptedDir, ...segments);
    let prefix: Uint8Array | undefined;
    if (isJunk(rel)) {
      prefix = await readSourcePrefix(source);
      if (!startsLikeEcs1(prefix)) return "skipped";
    }
    if (!opts.plainNames && !hasEncryptedPathShape(rel)) {
      // A real backup renamed (by a provider, or to `foo` or `.DS_Store`) must not vanish.
      prefix ??= await readSourcePrefix(source);
      if (startsLikeEcs1(prefix)) throw new Error("stored name is not a valid encrypted name");
      return "skipped";
    }
    prefix ??= await readSourcePrefix(source);
    checkKeyId(subkeys, prefix);
    const plainRel = opts.plainNames ? rel : await decryptPath(subkeys, rel);
    await writeDecrypted(subkeys, tree, source, plainRel.split("/"), opts.overwrite === true);
    return "restored";
  }

  for await (const { rel, problem, versions } of walk(dirs.encryptedDir)) {
    if (versions === true) {
      // Previous versions, not the backup itself: restored on purpose, by `storagerelay versions`.
      const n = await countEntries(dirs.encryptedDir, rel);
      result.versions += n;
      io.stderr(
        `skipped: ${printable(rel)}: ${n} ${n === 1 ? "entry" : "entries"} ` +
          "(previous versions; list or restore them with `storagerelay versions`)\n",
      );
      continue;
    }
    let err = problem;
    if (err === undefined) {
      result.files++;
      try {
        const outcome = await restoreFile(rel);
        if (outcome === "leftover") {
          result.leftovers++;
          io.stderr(`leftover: ${printable(rel)}: temporary upload from an interrupted run, not restored\n`);
        } else if (outcome === "skipped") {
          result.skipped++;
          io.stderr(`skipped: ${printable(rel)}: not an encrypted backup file\n`);
        } else {
          result.ok++;
        }
        continue;
      } catch (caught) {
        err = caught;
      }
    }
    result.failed++;
    if (err instanceof KeyError) result.keyErrors++;
    io.stderr(`error: ${printable(rel)}: ${printable(fileErrorMessage(err))}\n`);
  }
  if (result.skipped > 0) {
    io.stderr(`warning: ${result.skipped} file(s) skipped as not part of the backup\n`);
  }
  if (result.leftovers > 0) {
    io.stderr(
      `warning: ${result.leftovers} leftover temporary upload(s) not restored ` +
        '(see "Leftover temporary uploads" in docs/recovery.md)\n',
    );
  }
  const leftover = result.leftovers > 0 ? `, ${result.leftovers} leftover` : "";
  io.stderr(
    `restored ${result.ok} files, ${result.failed} failed, ${result.skipped} skipped${leftover}\n`,
  );
  return result;
}
