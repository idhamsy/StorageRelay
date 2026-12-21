import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  IntegrityError,
  KeyError,
  decryptPath,
  deriveSubkeys,
  type Subkeys,
} from "@storagerelay/crypto";
import type { CliIo } from "../main.js";
import { asFsError, printable, tagFs } from "../io.js";
import {
  checkKeyId,
  fileErrorMessage,
  hasEncryptedPathShape,
  isVersionsFolderName,
  openOutputTree,
  readSourcePrefix,
  walk,
  writeDecrypted,
  type RestoreDirs,
} from "./restore.js";

/*
 * Previous versions in a downloaded backup. Before a job with versions on overwrites (or its
 * mirror deletes) a destination file, the app keeps that file at
 *
 *   <job destination>/.ecs-versions/<stored path of the file>/<stamp>
 *
 * where <stamp> is the run's start time in UTC ("20261111T093000123Z", src/engine/versions.ts).
 * A version holds the content that was live until that run replaced it. These commands find
 * those files in a downloaded copy of the destination, list them and decrypt them, without the
 * app. Like the rest of this package, nothing here imports Worker code: the rules below are
 * private copies, and `versionedName` is pinned to the Worker's by
 * test/vectors/versioned-name.json.
 */

/** A version's file name: the run's start time in UTC, to the millisecond. */
export const STAMP = /^\d{8}T\d{9}Z$/;

/** `iso` ("YYYY-MM-DDTHH:mm:ss.sssZ") as ms, or null unless it names a real UTC time. */
function isoMs(iso: string): number | null {
  const ms = Date.parse(iso);
  // The round trip refuses what Date.parse would roll over (February 30, hour 24, ...).
  return Number.isNaN(ms) || new Date(ms).toISOString() !== iso ? null : ms;
}

/** "20261111T093000123Z" → its time in ms; null unless `name` is a stamp of a real UTC time. */
export function parseStamp(name: string): number | null {
  if (!STAMP.test(name)) return null;
  const d = (from: number, to: number) => name.slice(from, to);
  const date = `${d(0, 4)}-${d(4, 6)}-${d(6, 8)}`;
  return isoMs(`${date}T${d(9, 11)}:${d(11, 13)}:${d(13, 15)}.${d(15, 18)}Z`);
}

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?Z)?$/;

/**
 * The value of `--at`: a stamp, or an ISO 8601 time in UTC (`2026-11-11T09:30:00Z`, with or
 * without seconds and milliseconds, or a date alone for its midnight UTC). Null for anything else,
 * including a time with another offset: the stamps are UTC and so is the option.
 */
export function parseTime(value: string): number | null {
  const stamp = parseStamp(value);
  if (stamp !== null) return stamp;
  const m = ISO_UTC.exec(value);
  if (m === null) return null;
  const [, y, mo, d, h = "00", mi = "00", s = "00", frac = ""] = m;
  return isoMs(`${y}-${mo}-${d}T${h}:${mi}:${s}.${frac.padEnd(3, "0")}Z`);
}

/**
 * The value of `--path`: a plain (decrypted) path relative to the backup's root, "/"-separated.
 * Leading and trailing slashes are dropped; null for an empty path or one with an empty, "." or
 * ".." segment. Matched exactly, segment by segment: no case or Unicode folding.
 */
export function parseVersionPath(value: string): string | null {
  const p = value.replace(/^\/+|\/+$/g, "");
  if (p === "") return null;
  const bad = (s: string) => s === "" || s === "." || s === ".." || s.includes("\0");
  return p.split("/").some(bad) ? null : p;
}

/** The longest file name, in UTF-8 bytes, that common file systems accept. */
const MAX_NAME_BYTES = 255;

const encoder = new TextEncoder();
const utf8Length = (s: string): number => encoder.encode(s).length;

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

const hasNonDot = (s: string): boolean => /[^.]/.test(s);

/**
 * The file name a previous version is restored or downloaded under: the stamp goes before the
 * extension, `<stem>.<stamp><ext>`, so the file still opens with the right program and sorts
 * next to its siblings. The rule (the Worker has a copy; both are tested against
 * test/vectors/versioned-name.json):
 *
 * 1. The extension is the last "." and what follows it, when at least one character follows it
 *    and the text before it has a character other than ".". Otherwise there is none and the
 *    stamp is appended: ".env" → ".env.<stamp>", "notes." → "notes..<stamp>",
 *    "..." → "....<stamp>"; "archive.tar.gz" → "archive.tar.<stamp>.gz".
 * 2. The result is at most 255 UTF-8 bytes (a longer name cannot be created on common file
 *    systems). If `<stem>.<stamp><ext>` is longer, the stem is cut, by whole code points, to fit;
 *    if what is left of it would be empty or only dots (the extension is too long), the whole
 *    name is cut instead and the stamp appended with no extension. The stamp is never cut.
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

/** One previous version found in the encrypted directory. */
export interface VersionEntry {
  /** Stored path from the encrypted directory's root, the versions folder included. */
  storedRel: string;
  /** Plaintext path of the file it is a version of (relative to the backup's root). */
  plainRel: string;
  stamp: string;
  /** The stamp's time in ms: when the run that replaced this content started. */
  at: number;
  /** Stored (encrypted) size in bytes. */
  size: number;
}

/** Something under a versions folder that is not a usable version. */
export interface VersionProblem {
  /** Stored path from the encrypted directory's root. */
  rel: string;
  /** Printed after the path (already reduced like restore's per-file errors). */
  problem: string;
  /** Not a previous version at all ("skipped:"); otherwise a failure ("error:"). */
  skipped: boolean;
  /** The failure is a KeyError: the version was encrypted under another key. */
  keyError: boolean;
  /**
   * A stored name failed authentication (IntegrityError: findVersions reads no content that
   * could fail so, only the names). When every name fails, the key is usually wrong.
   */
  nameAuth: boolean;
}

const NOT_A_VERSION = "not a previous version";

const byName = (a: { name: string }, b: { name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * Every file under the top-level folders whose names fold to `.ecs-versions`
 * (isVersionsFolderName: `.ECS-Versions` and `.ecs-versions.` too; never one deeper in the
 * tree), walked like restore walks (sorted, symlinks never followed). A file is a version when
 * its name is a stamp of a real UTC time and it sits in at least one folder: that folder path is
 * the stored path of the file it is a version of, decrypted name by name unless `plainNames` (a
 * long name stored as piece folders and a last piece is one name, FORMAT.md 6.6; with plain names
 * nothing is grouped). Any other file is a skipped problem; a symlink or other non-regular entry, a
 * stored name that is not a valid encrypted name or does not decrypt, are failures. Empty
 * folders yield nothing. With `checkKey` (restoring) the 96-byte header of each version is read
 * first and a version under another key fails as a KeyError, as restore does; without it (list)
 * no file content is read. Entries are yielded in walk order, not sorted.
 */
export async function* findVersions(
  subkeys: Subkeys,
  encryptedDir: string,
  opts: { plainNames: boolean; checkKey?: boolean },
): AsyncGenerator<VersionEntry | VersionProblem> {
  const fail = (rel: string, err: unknown): VersionProblem => ({
    rel,
    problem: fileErrorMessage(err),
    skipped: false,
    keyError: err instanceof KeyError,
    nameAuth: err instanceof IntegrityError,
  });

  async function inspect(rel: string): Promise<VersionEntry | VersionProblem> {
    const segments = rel.split("/");
    const stamp = segments[segments.length - 1] as string;
    const folder = segments.slice(1, -1);
    const at = parseStamp(stamp);
    if (at === null || folder.length === 0) {
      return { rel, problem: NOT_A_VERSION, skipped: true, keyError: false, nameAuth: false };
    }
    const source = join(encryptedDir, ...segments);
    const stored = folder.join("/");
    try {
      if (!opts.plainNames && !hasEncryptedPathShape(stored)) {
        // A stamp-named file is meant as a version: a bad folder name is a failure, never a skip
        // (a backup made without encrypted names needs --plain-names).
        throw new Error("stored name is not a valid encrypted name");
      }
      if (opts.checkKey === true) checkKeyId(subkeys, await readSourcePrefix(source));
      const plainRel = opts.plainNames ? stored : await decryptPath(subkeys, stored);
      const { size } = await tagFs("input", lstat(source));
      return { storedRel: rel, plainRel, stamp, at, size };
    } catch (err) {
      return fail(rel, err);
    }
  }

  const top = await readdir(encryptedDir, { withFileTypes: true }).catch((err: unknown) => {
    throw asFsError("input", err);
  });
  for (const folder of top.filter((e) => isVersionsFolderName(e.name)).sort(byName)) {
    if (folder.isSymbolicLink()) {
      yield fail(folder.name, "skipped symlink");
      continue;
    }
    // A file of that name is not a versions folder (restore treats it like any other file).
    if (!folder.isDirectory()) continue;
    for await (const { rel, problem } of walk(encryptedDir, folder.name)) {
      yield problem === undefined ? await inspect(rel) : fail(rel, problem);
    }
  }
}

/** By plain path (code units), then time, then stored path: a stable, total order. */
function byPathThenTime(a: VersionEntry, b: VersionEntry): number {
  if (a.plainRel !== b.plainRel) return a.plainRel < b.plainRel ? -1 : 1;
  if (a.at !== b.at) return a.at - b.at;
  return a.storedRel < b.storedRel ? -1 : a.storedRel > b.storedRel ? 1 : 0;
}

interface Counts {
  failed: number;
  skipped: number;
  keyErrors: number;
  nameAuth: number;
}

function report(io: Pick<CliIo, "stderr">, p: VersionProblem, counts: Counts): void {
  if (p.skipped) {
    counts.skipped++;
    io.stderr(`skipped: ${printable(p.rel)}: ${printable(p.problem)}\n`);
    return;
  }
  counts.failed++;
  if (p.keyError) counts.keyErrors++;
  if (p.nameAuth) counts.nameAuth++;
  io.stderr(`error: ${printable(p.rel)}: ${printable(p.problem)}\n`);
}

/** Every version found, sorted; problems are reported on stderr as they are found. */
async function collect(
  subkeys: Subkeys,
  encryptedDir: string,
  opts: { plainNames: boolean; checkKey: boolean },
  io: Pick<CliIo, "stderr">,
  counts: Counts,
): Promise<VersionEntry[]> {
  const found: VersionEntry[] = [];
  for await (const v of findVersions(subkeys, encryptedDir, opts)) {
    if ("problem" in v) report(io, v, counts);
    else found.push(v);
  }
  return found.sort(byPathThenTime);
}

/**
 * `storagerelay versions list`: one line per version on stdout, sorted by path then time,
 * `<ISO time>\t<stored size>\t<plain path>`, problems on stderr, then a summary on stderr.
 * Reads no file content (the size is the stored, encrypted size); the key is still required,
 * with plain names too, so both commands take the same arguments.
 */
export async function listVersions(
  masterRaw: Uint8Array,
  encryptedDir: string,
  opts: { plainNames: boolean },
  io: Pick<CliIo, "stdout" | "stderr">,
): Promise<{ versions: number; failed: number; skipped: number }> {
  const subkeys = await deriveSubkeys(masterRaw);
  const counts: Counts = { failed: 0, skipped: 0, keyErrors: 0, nameAuth: 0 };
  const found = await collect(subkeys, encryptedDir, { ...opts, checkKey: false }, io, counts);
  for (const v of found) {
    io.stdout(`${new Date(v.at).toISOString()}\t${v.size}\t${printable(v.plainRel)}\n`);
  }
  io.stderr(
    `listed ${found.length} versions, ${counts.failed} failed, ${counts.skipped} skipped\n`,
  );
  if (found.length === 0 && counts.failed > 0 && counts.nameAuth === counts.failed) {
    // Names are authenticated under the key: when not one decrypts, the key is the likely cause.
    io.stderr("hint: no stored name could be decrypted: this usually means the wrong key\n");
  }
  return { versions: found.length, failed: counts.failed, skipped: counts.skipped };
}

export interface VersionsRestoreResult {
  ok: number;
  failed: number;
  skipped: number;
  /** How many of the failures were KeyError (a version encrypted under another key). */
  keyErrors: number;
  /** With `at`: files not written because no version is later than `at`. */
  current: number;
}

/**
 * `storagerelay versions restore`. Without `at`, every version is decrypted to
 * `<output-dir>/<plain folder>/<versionedName(name, stamp)>`. With `at` (ms), for each file the
 * earliest version whose stamp is later than `at` (the content that was live at that time) is
 * decrypted under the file's own name; a file with no such version is not written (its live copy
 * was already current then) and counted in `current`. `path` (a plain path) limits both to that
 * file or the files under that folder. Output rules are restore's (writeDecrypted: every file
 * verified before it appears, nothing written outside the output directory, mode 0700/0600), but
 * an existing output is never replaced: it fails "output exists" ("duplicate output path" when
 * this run wrote it), even if created while the version was being decrypted. Problems and
 * failures are reported per stored path; a summary line ends the output.
 */
export async function restoreVersions(
  masterRaw: Uint8Array,
  dirs: RestoreDirs,
  opts: { plainNames: boolean; path?: string; at?: number },
  io: Pick<CliIo, "stderr">,
): Promise<VersionsRestoreResult> {
  const subkeys = await deriveSubkeys(masterRaw);
  const tree = await openOutputTree(dirs.outputDir);
  const { path } = opts;
  const wanted = (v: VersionEntry) =>
    path === undefined || v.plainRel === path || v.plainRel.startsWith(`${path}/`);
  const counts: Counts = { failed: 0, skipped: 0, keyErrors: 0, nameAuth: 0 };
  const scan = { plainNames: opts.plainNames, checkKey: true };
  const found = (await collect(subkeys, dirs.encryptedDir, scan, io, counts)).filter(wanted);
  const { failed, skipped, keyErrors } = counts;
  const result: VersionsRestoreResult = { ok: 0, failed, skipped, keyErrors, current: 0 };

  async function write(v: VersionEntry, name: string): Promise<void> {
    const segments = v.plainRel.split("/");
    segments[segments.length - 1] = name;
    try {
      const source = join(dirs.encryptedDir, ...v.storedRel.split("/"));
      await writeDecrypted(subkeys, tree, source, segments, false);
      result.ok++;
    } catch (err) {
      result.failed++;
      if (err instanceof KeyError) result.keyErrors++;
      io.stderr(`error: ${printable(v.storedRel)}: ${printable(fileErrorMessage(err))}\n`);
    }
  }

  const fileName = (v: VersionEntry) => v.plainRel.slice(v.plainRel.lastIndexOf("/") + 1);
  if (opts.at === undefined) {
    for (const v of found) await write(v, versionedName(fileName(v), v.stamp));
  } else {
    const at = opts.at;
    for (let i = 0; i < found.length; ) {
      const first = found[i] as VersionEntry;
      let end = i;
      while (end < found.length && (found[end] as VersionEntry).plainRel === first.plainRel) end++;
      // Sorted by time within the file: the first one later than `at` is the earliest.
      const pick = found.slice(i, end).find((v) => v.at > at);
      if (pick === undefined) result.current++;
      else await write(pick, fileName(pick));
      i = end;
    }
    if (result.current > 0) {
      io.stderr(
        `not written: ${result.current} file(s) with no version later than ` +
          `${new Date(at).toISOString()} (the live copy was already current then)\n`,
      );
    }
  }
  io.stderr(
    `restored ${result.ok} versions, ${result.failed} failed, ${result.skipped} skipped\n`,
  );
  return result;
}
