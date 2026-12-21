/**
 * Where a source file goes and how big its copy will be. Paths are relative ("/"-separated, no
 * leading or trailing "/"); item paths are relative to the job's source folder and destination
 * paths to the destination remote's root.
 *
 * Encrypted names get no extension: `restore --plain-names` must reproduce names exactly.
 */
import {
  DEFAULT_CHUNK_SIZE,
  FormatError,
  IntegrityError,
  ciphertextSize,
  decryptPath,
  encryptPath,
  plaintextSizeFromCiphertext,
  storedPathNames,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  BACKSLASH_IN_NAME,
  NAME_NOT_ALLOWED,
  NOT_ENCRYPTED_BY_APP,
  UNSUPPORTED_NAME,
  longNameOverPath,
  nameTooLong,
  pathTooLong,
  pathTooLongAsSent,
  pathTooLongForTemp,
} from "../../shared/item-messages.js";
import type { Job } from "../db/jobs.js";
import { pathFormBytes } from "../providers/form-length.js";
import type { Capabilities, ProviderNames } from "../providers/types.js";

// The item errors of this module live in the shared catalogue (one text for the Worker and the UI).
export { BACKSLASH_IN_NAME, NAME_NOT_ALLOWED, UNSUPPORTED_NAME };

export type PathMapper = {
  /** The destination path relative to the job's destination folder. Throws UnmappableName. */
  toDst(srcRel: string): Promise<string>;
  /**
   * The size the destination copy of a `srcSize`-byte file has. For `decrypt` it assumes the
   * default chunk size (the Worker writes no other); the transfer re-checks the real header.
   * Throws FormatError when no file of that size can be an ECS1 file.
   */
  expectedDstSize(srcSize: number): number;
};

/**
 * A source name the job cannot map: an `encrypt` job's name that cannot be encrypted, or (the
 * subclass NotEncryptedName) a `decrypt` job's name that is not an encrypted name of this key.
 * The message is fixed and never names the file.
 */
export class UnmappableName extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnmappableName";
  }
}

/**
 * A `decrypt` job's source path with a segment (file or folder) that is not an encrypted name of
 * this key: a stray file (.DS_Store, Thumbs.db, a README dropped into the backup), a name
 * encrypted under another MASTER_KEY, or a forged one. The plan skips such a file with
 * NOT_ENCRYPTED_BY_APP (goal 5, §5.3.14); it is never a failure.
 */
export class NotEncryptedName extends UnmappableName {
  constructor() {
    super(NOT_ENCRYPTED_BY_APP);
    this.name = "NotEncryptedName";
  }
}

const identity = async (p: string) => p;

function guarded(map: (p: string) => Promise<string>, refuse: () => UnmappableName): (p: string) => Promise<string> {
  return async (p) => {
    try {
      return await map(p);
    } catch (err) {
      if (err instanceof FormatError || err instanceof IntegrityError) throw refuse();
      throw err;
    }
  };
}

/**
 * The name limits the adapters declare (`Capabilities.maxNameBytes` below `maxPathBytes`): the
 * limits at which an encrypt job's names may have been split (docs/FORMAT.md 6.6). A test fails
 * when an adapter declares a value not listed here. Its rule: values are never removed; a
 * changed adapter limit adds one (a tree written at the old limit must still be found).
 */
export const KNOWN_NAME_LIMITS: readonly number[] = Object.freeze([255, 1000]);

/**
 * The name limit over which an encrypted name is written in the split form on a destination
 * with these capabilities (plan 2026-12-04 Ruling 1): its `maxNameBytes` when that is below its
 * `maxPathBytes`; none (undefined) when both are one limit (S3: a key, whose whole room is the
 * name's too), so such a destination never splits.
 */
export function splitLimit(caps: Pick<Capabilities, "maxNameBytes" | "maxPathBytes">): number | undefined {
  return caps.maxNameBytes < caps.maxPathBytes ? caps.maxNameBytes : undefined;
}

/**
 * The name mapping of `job`. `caps`: the destination's capabilities; on an encrypt job with
 * encrypted names, a name whose encrypted form is longer than `splitLimit(caps)` is written in
 * the split form (FORMAT.md 6.6). Without `caps` (a caller with no destination at hand) no name is
 * split. A decrypt job reads both forms (`decryptPath` groups the pieces), whatever `caps` says;
 * nothing of `job.srcPath` is read, so the job's source folder never joins a name (Ruling 20:
 * the API refuses a decrypt job's source folder that ends in a piece). Plain names and plain
 * jobs are untouched.
 */
export async function pathMapper(
  job: Job,
  subkeys: Subkeys,
  caps?: Pick<Capabilities, "maxNameBytes" | "maxPathBytes">,
): Promise<PathMapper> {
  switch (job.transform) {
    case "encrypt": {
      // undefined, never Infinity, for "no limit": encryptPath refuses a limit below 143 or not an integer.
      const splitOver = caps === undefined ? undefined : splitLimit(caps);
      return {
        toDst: job.encryptNames
          ? guarded((p) => encryptPath(subkeys, p, { splitOver }), () => new UnmappableName("file name cannot be encrypted"))
          : identity,
        expectedDstSize: (size) => ciphertextSize(size, DEFAULT_CHUNK_SIZE),
      };
    }
    case "decrypt":
      return {
        toDst: job.encryptNames ? guarded((p) => decryptPath(subkeys, p), () => new NotEncryptedName()) : identity,
        expectedDstSize: (size) => plaintextSizeFromCiphertext(size, DEFAULT_CHUNK_SIZE),
      };
    case "plain":
      return { toDst: identity, expectedDstSize: (size) => size };
  }
}

/**
 * The key under which two paths a case- or normalization-insensitive server may merge are equal
 * (goal 8a): NFC, lower case, NFC again (lower-casing can leave a string that is not NFC). Two
 * different paths with one key would land on one name at such a destination.
 */
export function clashKey(path: string): string {
  return path.normalize("NFC").toLowerCase().normalize("NFC");
}

/**
 * `path` with the dots and spaces at the end of each segment dropped, as Windows drops them from a
 * name ("x." and "x " name the file "x"). One pass, each character read at most twice (a regex
 * such as `/[. ]+$/` rescans a long run of spaces from every position in it).
 */
export function trimSegmentEnds(path: string): string {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i <= path.length; i++) {
    if (i < path.length && path.charCodeAt(i) !== 0x2f) continue; // "/"
    let end = i;
    while (end > start && (path.charCodeAt(end - 1) === 0x2e || path.charCodeAt(end - 1) === 0x20)) end--; // "." or " "
    out.push(path.slice(start, end));
    start = i + 1;
  }
  return out.join("/");
}

/**
 * `clashKey` with the dots and spaces at the end of each segment dropped (`trimSegmentEnds`): the
 * key on a destination that may run on Windows (`Capabilities.trailingDotsSpacesMayFold`, F2), where
 * "contract.pdf." and "Contract.pdf" are one file. Dropping trailing ASCII from an NFC string leaves
 * it NFC, so this equals `trimSegmentEnds` of the stored `clashKey` (migration 0020 rewrites stored
 * keys so).
 */
export function clashKeyEnds(path: string): string {
  return trimSegmentEnds(clashKey(path));
}

/**
 * Whether two source files of the job can land on one destination path: then the scan records
 * each file's key (`clashKeyFor`) and the plan fails every file of a group but the first. That
 * holds when the job's destination names are plain and its destination may merge names that
 * differ only in case or Unicode form, and on every decrypt job with encrypted names, on any
 * destination: a long name has two stored forms (FORMAT.md 6.6, whole and split), and a source
 * may hold both, which decrypt to one path (plan 2026-12-04 Ruling 17). Encrypted destination
 * names never clash (they are lower-case base32 of distinct plaintexts, one form per
 * destination); a destination declaring `caseSensitiveNames` keeps every other name apart.
 */
export function clashCheckApplies(
  job: Pick<Job, "transform" | "encryptNames">,
  dst: Pick<Capabilities, "caseSensitiveNames">,
): boolean {
  if (job.transform === "decrypt" && job.encryptNames) return true;
  return !(job.transform === "encrypt" && job.encryptNames) && dst.caseSensitiveNames !== true;
}

const exactPath = (rel: string): string => rel;

/** `path` relative to the folder `root` ("" for the remote's top), or null when it is not below it. */
export function relBelow(root: string, path: string): string | null {
  if (root === "") return path === "" ? null : path;
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
}

/**
 * The key under which the job's files, by their destination-relative paths, land on one name at
 * the destination (`clashCheckApplies`): `clashKey` on a destination that may merge names that
 * differ only in case or Unicode form; the exact path on one that declares `caseSensitiveNames`
 * (Ruling 17: there only a decrypt job with encrypted names is checked, and only two stored forms
 * of one name meet). The scan stores it as `fold` (src/workflows/transfer-run.ts `foldsFor`), and
 * mirror computes it from a delete item's destination path (src/engine/mirror.ts `copyKeyOf`).
 * On a destination that may also drop dots and spaces at the end of a name
 * (`trailingDotsSpacesMayFold`: WebDAV, SFTP, whose servers may run on Windows; F2) the key is
 * `clashKeyEnds`. `_job` is taken for symmetry with `clashCheckApplies`; the destination alone
 * decides.
 */
export function clashKeyFor(
  _job: Pick<Job, "transform" | "encryptNames">,
  dst: Pick<Capabilities, "caseSensitiveNames" | "trailingDotsSpacesMayFold">,
): (rel: string) => string {
  if (dst.caseSensitiveNames === true) return exactPath;
  return dst.trailingDotsSpacesMayFold === true ? clashKeyEnds : clashKey;
}

/**
 * U+0000, a high surrogate not followed by a low one, or a low surrogate not preceded by a high
 * one (a lone surrogate). Without the `u` flag the pattern works on UTF-16 code units, so the
 * lookarounds see the neighbouring unit. Other C0 controls are not in it: FORMAT.md §6.1 allows
 * them in names and a decrypt job must restore them (audit C L-3, ruling R10).
 */
const INVALID_CHAR_SOURCE = "\\u0000|[\\uD800-\\uDBFF](?![\\uDC00-\\uDFFF])|(?<![\\uD800-\\uDBFF])[\\uDC00-\\uDFFF]";
const INVALID_CHAR = new RegExp(INVALID_CHAR_SOURCE);
const INVALID_CHARS = new RegExp(INVALID_CHAR_SOURCE, "g");

/**
 * `path` has an empty, "." or ".." segment ("a//b", "./a", "a/.."), or a segment holding U+0000
 * or an unpaired surrogate. Such names come from S3 keys, a WebDAV href with `%00`, an XML
 * listing with `&#0;` or `&#xD800;`, or a cloud drive's own names.
 */
export function hasUnsupportedSegment(path: string): boolean {
  return INVALID_CHAR.test(path) || path.split("/").some((s) => s === "" || s === "." || s === "..");
}

/**
 * `path` with every U+0000 and every unpaired surrogate replaced by U+FFFD: how the scan records
 * a refused name, so no row ever holds U+0000. Paired surrogates and every other character are
 * kept.
 */
export function recordablePath(path: string): string {
  return path.replace(INVALID_CHARS, "\uFFFD");
}

/** `base` and `rel` joined with "/"; an empty side is dropped. */
export function joinRel(base: string, rel: string): string {
  if (base === "") return rel;
  if (rel === "") return base;
  return `${base}/${rel}`;
}

const utf8 = new TextEncoder();

/** Characters Windows-style names may not hold: `" * : < > ? \ |` and the controls U+0000–U+001F. */
const RESTRICTED_CHARS = /["*:<>?\\|\u0000-\u001f]/;
/** Device names, alone or before an extension ("CON", "con.txt", "LPT1.tar.gz"), in any case. */
const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/**
 * NAME_NOT_ALLOWED when a segment of `dstPath` breaks Windows-style name rules (plan 3C D10):
 * it holds one of `" * : < > ? \ |` or a control character, ends in a dot or a space, starts
 * with a space, or is (case-insensitively, before any extension) a device name. Else null.
 * Encrypted names (lower-case base32) never break them. Called by checkLimits when
 * `caps.restrictedNames`. The message never names the file.
 */
export function restrictedNameError(dstPath: string): string | null {
  for (const segment of dstPath.split("/")) {
    if (RESTRICTED_CHARS.test(segment)) return NAME_NOT_ALLOWED;
    if (segment.endsWith(".") || segment.endsWith(" ") || segment.startsWith(" ")) return NAME_NOT_ALLOWED;
    const dot = segment.indexOf(".");
    if (RESERVED_DEVICE.test(dot < 0 ? segment : segment.slice(0, dot))) return NAME_NOT_ALLOWED;
  }
  return null;
}

/**
 * Why `dstPath` cannot be stored at the destination, or null when it fits. The message gives
 * byte counts only, never the name.
 *
 * The lengths are those of the native form: each segment as `opts.names.native(segment)` stores
 * it (the destination's `Provider.names`; absent: the segment itself), the path as the native
 * segments joined with "/". `opts.encryptedNames` selects the message text (the encrypted
 * names variant, which offers plain names as a remedy) and, for a path over the limit, whether a
 * name in the split form (FORMAT.md 6.6) is measured on its own: when one name of the path
 * (`storedPathNames`: a group of pieces counts as one name, its segments and the "/" between
 * them) is by itself longer than `maxPathBytes`, a shorter destination folder or fewer levels
 * cannot help, and the answer is `longNameOverPath` (plan 2026-12-04 Ruling 5). Each piece is at
 * most 143 ASCII characters and passes every name codec unchanged (Ruling 3), so the name check
 * above always passes a split name.
 *
 * Not measured here (Ruling 19): the temp upload `.ecs-tmp-<8 hex>-<16 hex>` (34 characters) sits
 * in the file's parent, so its path can be up to 32 bytes longer than the final one when the last
 * piece of a split name is short. Within 32 bytes of `maxPathBytes` the adapter refuses the temp
 * path and the file fails as an item with the adapter's text. Accepted; no rule added.
 *
 * Except where the destination declares `maxPathFormBytes` (pCloud; the pCloud plan of 2026-11-29,
 * 10.1, R21): a path within `maxPathBytes` is then also measured as it is sent (`pathFormBytes`),
 * and so is the temp name's path beside it (the engine uploads under it and renames, so that path
 * is sent too); the larger over the limit answers `pathTooLongAsSent`. And the temp's path is held
 * to `maxPathBytes` there (the adapter refuses any longer path, the temp's included):
 * `pathTooLongForTemp`. Ruling 19 stands for every type that does not declare the field.
 * `opts.noTemp` (`versionLimitError`): a version path is moved into place, never uploaded, so no
 * temp stands beside it; the path's own form is still measured.
 */
export function checkLimits(
  dstPath: string,
  caps: Capabilities,
  opts: { names?: ProviderNames; encryptedNames?: boolean; noTemp?: boolean } = {},
): string | null {
  if (!caps.backslashInNames && dstPath.includes("\\")) return BACKSLASH_IN_NAME;
  if (caps.restrictedNames) {
    const restricted = restrictedNameError(dstPath);
    if (restricted !== null) return restricted;
  }
  const names = opts.names;
  const encryptedNames = opts.encryptedNames === true;
  const segments = names === undefined ? dstPath.split("/") : dstPath.split("/").map((s) => names.native(s));
  for (const segment of segments) {
    const n = utf8.encode(segment).length;
    if (n > caps.maxNameBytes) return nameTooLong(n, caps.maxNameBytes, encryptedNames);
  }
  const native = names === undefined ? dstPath : segments.join("/");
  const n = utf8.encode(native).length;
  if (n <= caps.maxPathBytes) return caps.maxPathFormBytes === undefined ? null : asSentError(native, caps, encryptedNames, opts.noTemp === true);
  if (encryptedNames) {
    for (const name of storedPathNames(dstPath)) {
      const native = names === undefined ? name : name.split("/").map((s) => names.native(s)).join("/");
      const bytes = utf8.encode(native).length;
      if (bytes > caps.maxPathBytes) return longNameOverPath(bytes, caps.maxPathBytes);
    }
  }
  return pathTooLong(n, caps.maxPathBytes, encryptedNames);
}

/**
 * The bytes of the engine's temp name, `.ecs-tmp-<8 hex>-<16 hex>` (`TEMP_PREFIX` and `isTempName`,
 * src/engine/streams.ts; a test pins the two together). ASCII only, so its form is as long.
 */
export const TEMP_NAME_BYTES = 34;

/**
 * `checkLimits`'s rule where `caps.maxPathFormBytes` is declared, for a native path within
 * `maxPathBytes`: the path's form and its temp's (unless `noTemp`), the larger over the limit →
 * `pathTooLongAsSent`; the temp's path over `maxPathBytes` → `pathTooLongForTemp`; else null.
 */
function asSentError(native: string, caps: Capabilities, encryptedNames: boolean, noTemp: boolean): string | null {
  const limit = caps.maxPathFormBytes!;
  const slash = native.lastIndexOf("/");
  // The temp sits in the file's folder; its 34 bytes (letters, digits, "." and "-") are 34 in a form too.
  const temp = `${slash < 0 ? "" : `${native.slice(0, slash)}/`}${"x".repeat(TEMP_NAME_BYTES)}`;
  const form = Math.max(pathFormBytes(native), noTemp ? 0 : pathFormBytes(temp));
  if (form > limit) return pathTooLongAsSent(form, limit, encryptedNames);
  if (!noTemp) {
    const tempBytes = utf8.encode(temp).length;
    if (tempBytes > caps.maxPathBytes) return pathTooLongForTemp(tempBytes, caps.maxPathBytes, encryptedNames);
  }
  return null;
}
