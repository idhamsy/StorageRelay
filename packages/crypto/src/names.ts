import { decodeBase32, encodeBase32 } from "./base32.js";
import { concat, constantTimeEqual, fromUtf8, utf8 } from "./bytes.js";
import { TAG_LENGTH } from "./constants.js";
import { FormatError, IntegrityError } from "./errors.js";
import type { Subkeys } from "./keys.js";

export const NAME_AAD = utf8("ecs/name/v1");

// Private copy so a caller mutating the exported constant cannot change the AAD.
const AAD = NAME_AAD.slice();

const SIV_LENGTH = 12;
const PATH_SEPARATOR = "/";

/** Lone (unpaired) UTF-16 surrogates; paired ones form a single non-Cs code point under /u. */
const LONE_SURROGATE = /\p{Cs}/u;

function assertSegment(segment: string): void {
  if (segment === "" || segment === "." || segment === "..") {
    throw new FormatError(`invalid name segment: ${JSON.stringify(segment)}`);
  }
  if (segment.includes(PATH_SEPARATOR) || segment.includes("\0")) {
    throw new FormatError("name segment must not contain '/' or NUL");
  }
  if (LONE_SURROGATE.test(segment)) {
    throw new FormatError("name segment is not well-formed UTF-16");
  }
}

async function computeSiv(subkeys: Subkeys, plaintext: Uint8Array): Promise<Uint8Array> {
  const mac = await crypto.subtle.sign("HMAC", subkeys.nameSivKey, new Uint8Array(plaintext));
  return new Uint8Array(mac, 0, SIV_LENGTH).slice();
}

function gcmParams(siv: Uint8Array): AesGcmParams {
  return {
    name: "AES-GCM",
    iv: new Uint8Array(siv),
    additionalData: AAD,
    tagLength: TAG_LENGTH * 8,
  };
}

export async function encryptName(subkeys: Subkeys, segment: string): Promise<string> {
  assertSegment(segment);
  const plaintext = utf8(segment);
  const siv = await computeSiv(subkeys, plaintext);
  const ct = await crypto.subtle.encrypt(
    gcmParams(siv),
    subkeys.nameEncKey,
    new Uint8Array(plaintext),
  );
  return encodeBase32(concat(siv, new Uint8Array(ct)));
}

/**
 * Opens a stored name: a whole name (FORMAT.md 6.3), or a group of the split form joined with
 * "/" (6.6), which is opened as its joined name. Any other string holding "/" is a FormatError.
 * The returned segment is always a valid name: never "", ".", "..", nor containing "/" or NUL.
 */
export async function decryptName(subkeys: Subkeys, stored: string): Promise<string> {
  const whole = wholeStoredName(stored);
  const raw = decodeBase32(whole);
  if (encodeBase32(raw) !== whole) {
    throw new FormatError("non-canonical base32 name");
  }
  if (raw.length < SIV_LENGTH + TAG_LENGTH) {
    throw new FormatError(`encrypted name too short: ${raw.length} bytes`);
  }
  const siv = raw.subarray(0, SIV_LENGTH);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        gcmParams(siv),
        subkeys.nameEncKey,
        new Uint8Array(raw.subarray(SIV_LENGTH)),
      ),
    );
  } catch (cause) {
    throw new IntegrityError("encrypted name failed authentication", { cause });
  }
  const expectedSiv = await computeSiv(subkeys, plaintext);
  if (!constantTimeEqual(siv, expectedSiv)) {
    throw new IntegrityError("encrypted name SIV does not match its plaintext");
  }
  const segment = fromUtf8(plaintext);
  assertSegment(segment);
  return segment;
}

/** Base32 (no padding) length of a stored name whose plaintext is utf8Length bytes. */
export function encryptedNameLength(utf8Length: number): number {
  return Math.ceil(((SIV_LENGTH + utf8Length + TAG_LENGTH) * 8) / 5);
}

async function mapSegments(
  path: string,
  fn: (segment: string) => Promise<string>,
): Promise<string> {
  const segments = path.split(PATH_SEPARATOR);
  const mapped = await Promise.all(segments.map((s) => (s === "" ? s : fn(s))));
  return mapped.join(PATH_SEPARATOR);
}

// --- Long names: the split form (FORMAT.md 6.6) ---------------------------------------------
//
// A stored name longer than a storage's name limit is written as nested segments: pieces of
// exactly 142 characters of the name, each behind the marker "0", then the rest (1 to 142
// characters) behind the marker "1". Neither marker is in the base32 alphabet, so no whole
// stored name starts with one. The piece length is a constant of the format, never derived from
// a limit: only the choice of which names to split depends on the storage.

/** Marker of a piece: a segment of the split form that a further segment of the name follows. */
export const LONG_NAME_PIECE = "0";

/** Marker of the last piece: the segment of the split form that ends the name. */
export const LONG_NAME_LAST = "1";

/** Characters in a piece (marker included), and the most in a last piece. Never changed. */
export const LONG_NAME_SEGMENT = 143;

/**
 * The floor every revision of the format keeps: a decoder never treats a segment shorter than
 * this as a piece. isPieceSegment tests the exact shape (LONG_NAME_SEGMENT characters), which is
 * above the floor; a test pins LONG_NAME_SEGMENT >= MIN_PIECE_SEGMENT.
 */
export const MIN_PIECE_SEGMENT = 64;

/** Characters of the stored name in one piece. */
const PIECE_CHARS = LONG_NAME_SEGMENT - LONG_NAME_PIECE.length;

/** `[a-z2-7]` is exactly the base32 alphabet of section 6.2 (base32.ts). */
const PIECE_SHAPE = new RegExp(`^${LONG_NAME_PIECE}[a-z2-7]{${PIECE_CHARS}}$`);
const LAST_SHAPE = new RegExp(`^${LONG_NAME_LAST}[a-z2-7]{1,${PIECE_CHARS}}$`);
const BASE32_ONLY = /^[a-z2-7]+$/;

/** A piece: "0" followed by exactly 142 characters of the base32 alphabet. */
export function isPieceSegment(segment: string): boolean {
  return PIECE_SHAPE.test(segment);
}

/** The shape decryptName checks before authenticating: canonical base32 of at least 28 bytes. */
function isCanonicalStoredName(name: string): boolean {
  if (!BASE32_ONLY.test(name)) return false;
  let raw: Uint8Array;
  try {
    raw = decodeBase32(name);
  } catch {
    return false;
  }
  return raw.length >= SIV_LENGTH + TAG_LENGTH && encodeBase32(raw) === name;
}

/** The joined name of a group's segments: each without its marker, in order. */
function joinGroup(segments: readonly string[]): string {
  return segments.map((segment) => segment.slice(1)).join("");
}

/**
 * The number of segments of the group starting at `segments[start]`, or 0 when no group starts
 * there. A group is one or more pieces directly followed by a last piece, whose joined name has
 * the encrypted shape; the pieces of a group are the whole run of pieces from `start`.
 */
function groupLength(segments: readonly string[], start: number): number {
  let end = start;
  while (end < segments.length && isPieceSegment(segments[end]!)) end++;
  if (end === start || end === segments.length || !LAST_SHAPE.test(segments[end]!)) return 0;
  return isCanonicalStoredName(joinGroup(segments.slice(start, end + 1))) ? end - start + 1 : 0;
}

/** True when `name` is one group joined with "/" and nothing else. */
function isGroup(name: string): boolean {
  const segments = name.split(PATH_SEPARATOR);
  return segments.length >= 2 && groupLength(segments, 0) === segments.length;
}

/**
 * The split form of a stored name of more than 142 characters: k pieces ("0" + 142 characters)
 * and a last piece ("1" + 1 to 142 characters), k = ceil(S / 142) - 1. RangeError for a stored
 * name of 142 characters or fewer, which has no split form.
 */
export function splitStoredName(stored: string): string[] {
  if (stored.length <= PIECE_CHARS) {
    throw new RangeError(`only a stored name of more than ${PIECE_CHARS} characters has a split form`);
  }
  const pieces = Math.ceil(stored.length / PIECE_CHARS) - 1;
  const segments: string[] = [];
  for (let i = 0; i < pieces; i++) {
    segments.push(`${LONG_NAME_PIECE}${stored.slice(i * PIECE_CHARS, (i + 1) * PIECE_CHARS)}`);
  }
  segments.push(`${LONG_NAME_LAST}${stored.slice(pieces * PIECE_CHARS)}`);
  return segments;
}

/**
 * The stored names of a stored path, left to right: the segments of each group joined with "/"
 * as one name, every other segment (empty ones included) a name on its own. A "0…" or "1…"
 * segment outside a group is an ordinary segment (a plain folder "01-archive" stays one).
 * Pure: no key, no WebCrypto; the shape alone decides.
 */
export function storedPathNames(path: string): string[] {
  const segments = path.split(PATH_SEPARATOR);
  const names: string[] = [];
  let i = 0;
  while (i < segments.length) {
    const length = groupLength(segments, i);
    if (length > 0) {
      names.push(segments.slice(i, i + length).join(PATH_SEPARATOR));
      i += length;
    } else {
      names.push(segments[i]!);
      i++;
    }
  }
  return names;
}

/**
 * The whole stored name of a name from storedPathNames: a group's joined name, any name without
 * "/" itself. FormatError for a string holding "/" that is not one group.
 */
export function wholeStoredName(name: string): string {
  if (!name.includes(PATH_SEPARATOR)) return name;
  if (!isGroup(name)) throw new FormatError("not a long-name group");
  return joinGroup(name.split(PATH_SEPARATOR));
}

/**
 * True when `name` has the shape of an encrypted name: a whole name or a group whose whole
 * stored name is canonical base32 of at least 28 bytes. Says nothing about authenticity; never
 * throws.
 */
export function hasStoredNameShape(name: string): boolean {
  return name.includes(PATH_SEPARATOR) ? isGroup(name) : isCanonicalStoredName(name);
}

function assertSplitOver(splitOver: number): void {
  if (!Number.isInteger(splitOver) || splitOver < LONG_NAME_SEGMENT) {
    throw new RangeError(`splitOver must be an integer of at least ${LONG_NAME_SEGMENT}`);
  }
}

/**
 * Encrypts every non-empty segment of `path` (FORMAT.md 6.4). With `splitOver` (a storage's
 * name limit, an integer of at least 143), a stored name longer than it is written in the split
 * form; without it every name is whole, exactly as encryptName gives it.
 */
export async function encryptPath(
  subkeys: Subkeys,
  path: string,
  opts: { splitOver?: number | undefined } = {},
): Promise<string> {
  const { splitOver } = opts;
  if (splitOver !== undefined) assertSplitOver(splitOver);
  return mapSegments(path, async (segment) => {
    const stored = await encryptName(subkeys, segment);
    return splitOver !== undefined && stored.length > splitOver
      ? splitStoredName(stored).join(PATH_SEPARATOR)
      : stored;
  });
}

/**
 * Groups the stored path (storedPathNames), then opens each name; empty segments are kept.
 * Every returned non-empty segment is a valid name: never ".", "..", nor containing "/" or NUL.
 */
export async function decryptPath(subkeys: Subkeys, path: string): Promise<string> {
  const names = storedPathNames(path);
  const plain = await Promise.all(names.map((n) => (n === "" ? n : decryptName(subkeys, n))));
  return plain.join(PATH_SEPARATOR);
}
