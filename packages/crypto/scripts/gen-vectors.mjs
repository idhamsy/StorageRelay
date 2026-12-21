/**
 * Generates and checks the ECS1 test vectors:
 * - packages/crypto/vectors/ecs1-vectors.json, the known-answer (positive) vectors;
 * - packages/crypto/vectors/ecs1-negative-vectors.json, inputs a decryptor must reject;
 * - packages/crypto/vectors/ecs1-long-name-vectors.json, the split form of long names
 *   (docs/FORMAT.md section 6.6): names, paths, grouping alone and rejected stored paths.
 *
 * Uses only the library's public API with fixed key material, so the output is a pure function
 * of the format: running it twice gives byte-identical JSON. The committed positive and
 * long-name files are normative for ECS1 version 1 — if this script ever produces different
 * vectors for either, the format has changed and needs a new version (see docs/FORMAT.md,
 * "Test vectors").
 *
 * Fixed inputs: master key = bytes 0x01..0x20. For file entry i: file key = 32 bytes of 0x40 + i,
 * nonce prefix = 8 bytes of 0x80 + i, wrap iv = 12 bytes of 0xC0 + i; plaintext byte j = j & 0xff.
 * Each negative entry is one mutation of a positive entry (docs/FORMAT.md section 8). Long-name
 * plaintexts: ASCII byte j = 0x61 + j mod 26; CJK character j = U+4E00 + j.
 *
 * Run from the repository root (the script runs on the built library, packages/crypto/dist):
 *   npm run gen-vectors              check: all three committed files match byte for byte (exit
 *                                    1 and the name of the file that differs, is missing or
 *                                    cannot be read otherwise)
 *   npm run gen-vectors -- --write   rewrite the negative file, and write the long-name file
 *                                    only when it is absent; refuses (exit 1, writes nothing) if
 *                                    the positive vectors, or a committed long-name file, would
 *                                    differ
 *   npm run gen-vectors -- --write-positive
 *                                    a format change: needs a new format version. Rewrites all
 *                                    three files. Never use it for ECS1 version 1.
 *
 * It prints only file names and verdicts, never key material.
 *
 * The exported builders take the library as an argument, so the tests can run them on the
 * library source (packages/crypto/test/gen-vectors.test.ts); types in gen-vectors.d.mts.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MASTER_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
/** The master key of the "wrong-master-key" negative case: bytes 0x02..0x21. */
const OTHER_MASTER_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 2);

/** [plaintext size, chunk size] of each file entry, in order. */
const FILES = [
  [0, 32],
  [1, 32],
  [31, 32],
  [32, 32],
  [33, 32],
  [100, 32],
  [5000, 1024],
];

const NAMES = ["report.pdf", "résumé.docx", "日本語 ファイル.txt", "🚀"];

// Not renamed with the package: the positive vector file is normative and frozen byte for byte (docs/FORMAT.md section 8), and this field says which library first produced it.
const GENERATED_BY = "@edgecrypt/crypto 0.1.0";

// The library that generated the long-name file; fixed once the file is committed, like the line above.
const GENERATED_BY_LONG_NAMES = "@storagerelay/crypto 0.1.0";

// Header layout (docs/FORMAT.md section 3) and chunk tag length (section 4).
const HEADER_LENGTH = 96;
const OFF_VERSION = 4;
const OFF_CHUNK_SIZE = 13;
const OFF_NONCE_PREFIX = 17;
const OFF_WRAPPED_FILE_KEY = 25;
const OFF_PLAINTEXT_SIZE = 85;
const TAG_LENGTH = 16;

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

const POSITIVE_FILE = "ecs1-vectors.json";
const NEGATIVE_FILE = "ecs1-negative-vectors.json";
const LONG_NAME_FILE = "ecs1-long-name-vectors.json";

/** mismatch()'s answer for a file that does not exist. */
const MISSING = "is missing";

async function readAll(stream) {
  const parts = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function single(bytes) {
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

async function fileEntry(lib, subkeys, index, size, chunkSize) {
  const plaintext = Uint8Array.from({ length: size }, (_, j) => j & 0xff);
  const fileKeyRaw = new Uint8Array(32).fill(0x40 + index);
  const noncePrefix = new Uint8Array(8).fill(0x80 + index);
  const wrapIv = new Uint8Array(12).fill(0xc0 + index);
  const plan = await lib.prepareFile(subkeys, {
    plaintextSize: size,
    chunkSize,
    fileKeyRaw,
    noncePrefix,
    wrapIv,
  });
  const ciphertext = await readAll(single(plaintext).pipeThrough(lib.encryptFile(plan)));

  // Self-check before emitting anything: the vector must round-trip.
  const decrypt = lib.createDecryptStream(subkeys);
  const roundTrip = await readAll(single(ciphertext).pipeThrough(decrypt));
  await decrypt.done;
  if (lib.hex(roundTrip) !== lib.hex(plaintext)) throw new Error(`entry ${index} does not round-trip`);

  return {
    name: `${size}-bytes-chunk-${chunkSize}`,
    chunk_size: chunkSize,
    plaintext_hex: lib.hex(plaintext),
    file_key_hex: lib.hex(fileKeyRaw),
    nonce_prefix_hex: lib.hex(noncePrefix),
    wrap_iv_hex: lib.hex(wrapIv),
    ciphertext_hex: lib.hex(ciphertext),
  };
}

async function nameEntry(lib, subkeys, plaintext) {
  const stored = await lib.encryptName(subkeys, plaintext);
  if ((await lib.decryptName(subkeys, stored)) !== plaintext) {
    throw new Error(`name ${JSON.stringify(plaintext)} does not round-trip`);
  }
  return { plaintext, stored };
}

/** The positive vectors, as the object the committed file holds. `lib` is the library's public API. */
export async function buildVectors(lib) {
  const subkeys = await lib.deriveSubkeys(MASTER_KEY);
  const sivOfTest = await globalThis.crypto.subtle.sign(
    "HMAC",
    subkeys.nameSivKey,
    lib.utf8("test").slice(),
  );
  const wrapOfZero = await lib.wrapFileKey(subkeys, new Uint8Array(32), new Uint8Array(12));

  const files = [];
  for (const [i, [size, chunkSize]] of FILES.entries()) {
    files.push(await fileEntry(lib, subkeys, i, size, chunkSize));
  }
  const names = [];
  for (const name of NAMES) names.push(await nameEntry(lib, subkeys, name));

  return {
    format: "ECS1",
    generated_by: GENERATED_BY,
    master_key_b64: lib.toBase64(MASTER_KEY),
    fingerprint: subkeys.fingerprint,
    subkeys: {
      fingerprint: subkeys.fingerprint,
      name_siv_hmac_of_test: lib.hex(new Uint8Array(sivOfTest)),
      file_key_wrap_of_zero: lib.hex(wrapOfZero),
    },
    files,
    names,
  };
}

function flipLowBit(bytes, offset) {
  const out = bytes.slice();
  out[offset] ^= 1;
  return out;
}

/** The negative vectors: one mutation of a positive entry each (docs/FORMAT.md section 8). */
export async function buildNegativeVectors(lib) {
  const positive = await buildVectors(lib);
  const byName = (name) => {
    const entry = positive.files.find((f) => f.name === name);
    if (entry === undefined) throw new Error(`no positive file vector named ${name}`);
    return entry;
  };
  const base = byName("100-bytes-chunk-32");
  const empty = byName("0-bytes-chunk-32");
  const ct = lib.fromHex(base.ciphertext_hex);
  const emptyCt = lib.fromHex(empty.ciphertext_hex);
  const chunkSize = base.chunk_size;
  const plaintextSize = base.plaintext_hex.length / 2;
  const chunks = lib.chunkCount(plaintextSize, chunkSize);
  const sealedChunk = chunkSize + TAG_LENGTH; // a full chunk's sealed length

  const swapped = ct.slice();
  swapped.set(ct.subarray(HEADER_LENGTH + sealedChunk, HEADER_LENGTH + 2 * sealedChunk), HEADER_LENGTH);
  swapped.set(ct.subarray(HEADER_LENGTH, HEADER_LENGTH + sealedChunk), HEADER_LENGTH + sealedChunk);

  const withChunkSize = ct.slice();
  withChunkSize.set(lib.u32be(lib.readU32be(ct, OFF_CHUNK_SIZE) * 2), OFF_CHUNK_SIZE);
  const withPlaintextSize = ct.slice();
  withPlaintextSize.set(lib.u64be(lib.readU64be(ct, OFF_PLAINTEXT_SIZE) + 1), OFF_PLAINTEXT_SIZE);
  const withVersion = ct.slice();
  withVersion[OFF_VERSION] += 1;

  /** [name, base entry, mutation, ciphertext, error, master key if not the file's]. */
  const cases = [
    ["bad-magic", base, "first byte (magic) XOR 01", flipLowBit(ct, 0), "format"],
    ["unsupported-version", base, "version field plus 1", withVersion, "format"],
    ["empty-input", base, "zero bytes", new Uint8Array(0), "integrity"],
    [
      "truncated-header",
      base,
      "the 96-byte header without its last byte",
      ct.slice(0, HEADER_LENGTH - 1),
      "integrity",
    ],
    ["header-chunk-size-changed", base, "chunk_size field doubled", withChunkSize, "integrity"],
    [
      "header-plaintext-size-changed",
      base,
      "plaintext_size field plus 1",
      withPlaintextSize,
      "integrity",
    ],
    [
      "wrapped-key-bit-flip",
      base,
      "lowest bit of the first byte of wrapped_file_key flipped",
      flipLowBit(ct, OFF_WRAPPED_FILE_KEY),
      "integrity",
    ],
    [
      "wrong-master-key",
      base,
      "unchanged bytes, opened with the master key in this entry (bytes 02..21)",
      ct.slice(),
      "key",
      OTHER_MASTER_KEY,
    ],
    [
      "nonce-prefix-bit-flip",
      base,
      "lowest bit of the first nonce_prefix byte flipped",
      flipLowBit(ct, OFF_NONCE_PREFIX),
      "integrity",
    ],
    [
      "chunk-0-bit-flip",
      base,
      "lowest bit of the first ciphertext byte of chunk 0 flipped",
      flipLowBit(ct, HEADER_LENGTH),
      "integrity",
    ],
    [
      "last-tag-bit-flip",
      base,
      "lowest bit of the file's last byte (the last chunk's tag) flipped",
      flipLowBit(ct, ct.length - 1),
      "integrity",
    ],
    ["chunks-0-and-1-swapped", base, "sealed chunks 0 and 1 exchanged", swapped, "integrity"],
    [
      "last-chunk-dropped",
      base,
      "cut at the start of the last chunk",
      ct.slice(0, HEADER_LENGTH + (chunks - 1) * sealedChunk),
      "integrity",
    ],
    [
      "last-byte-dropped",
      base,
      "the file without its last byte",
      ct.slice(0, ct.length - 1),
      "integrity",
    ],
    ["trailing-byte", base, "one 00 byte appended", lib.concat(ct, Uint8Array.of(0)), "integrity"],
    [
      "empty-file-tag-bit-flip",
      empty,
      "lowest bit of the file's last byte (the empty chunk's tag) flipped",
      flipLowBit(emptyCt, emptyCt.length - 1),
      "integrity",
    ],
    [
      "empty-file-chunk-dropped",
      empty,
      "cut after the header",
      emptyCt.slice(0, HEADER_LENGTH),
      "integrity",
    ],
  ];

  const files = cases.map(([name, entry, mutation, bytes, error, masterKey]) => ({
    name,
    base: entry.name,
    mutation,
    ...(masterKey !== undefined && { master_key_b64: lib.toBase64(masterKey) }),
    ciphertext_hex: lib.hex(bytes),
    error,
  }));

  // Names: report.pdf's stored form. Its last base32 character carries data bits and then zero
  // fill bits; flipping that character's top bit (always a data bit) keeps the encoding canonical,
  // so the change reaches the GCM tag (an integrity error, not a format error).
  const report = positive.names.find((n) => n.plaintext === "report.pdf");
  if (report === undefined) throw new Error("no positive name vector for report.pdf");
  const stored = report.stored;
  const head = stored.slice(0, -1);
  const last = BASE32_ALPHABET.indexOf(stored.slice(-1));
  const names = [
    { name: "tampered", stored: head + BASE32_ALPHABET[last ^ 0b10000], error: "integrity" },
    { name: "bad-alphabet", stored: `${head}1`, error: "format" },
    // 16 characters decode to 10 bytes, fewer than the 12-byte SIV (and canonical: no fill bits).
    { name: "too-short", stored: stored.slice(0, 16), error: "format" },
  ];

  return {
    format: "ECS1",
    generated_by: GENERATED_BY,
    master_key_b64: lib.toBase64(MASTER_KEY),
    files,
    names,
  };
}

// --- Long names: the split form (docs/FORMAT.md section 6.6) ---------------------------------

/** An ASCII segment of n bytes: byte j is 0x61 + j mod 26 ("abc…zabc…"). */
function asciiPlaintext(n) {
  return String.fromCharCode(...Array.from({ length: n }, (_, j) => 0x61 + (j % 26)));
}

/** A segment of n CJK characters: character j is U+4E00 + j (3 UTF-8 bytes each). */
function cjkPlaintext(n) {
  return String.fromCodePoint(...Array.from({ length: n }, (_, j) => 0x4e00 + j));
}

/** [plaintext, split_over] of each long-name entry, in order (split_over null: no limit). */
const LONG_NAMES = [
  [asciiPlaintext(131), 255],
  [asciiPlaintext(132), 255],
  [asciiPlaintext(149), 255],
  [asciiPlaintext(150), 255],
  [asciiPlaintext(255), 255],
  [cjkPlaintext(85), 255],
  [asciiPlaintext(300), 255],
  [asciiPlaintext(300), 400],
  [asciiPlaintext(300), 1000],
  [asciiPlaintext(300), null],
  [asciiPlaintext(598), 1000],
];

/** [plaintext, split_over] of each path entry: a short folder, a long folder and a long file. */
const LONG_PATHS = [[`/photos/${asciiPlaintext(150)}/${asciiPlaintext(255)}`, 255]];

/** encryptPath's options for a split_over value. */
function splitOption(splitOver) {
  return splitOver === null ? {} : { splitOver };
}

async function longNameEntry(lib, subkeys, plaintext, splitOver) {
  const storedWhole = await lib.encryptName(subkeys, plaintext);
  const stored = await lib.encryptPath(subkeys, plaintext, splitOption(splitOver));
  const label = `${lib.utf8(plaintext).length}-byte name at ${splitOver}`;
  if (lib.wholeStoredName(stored) !== storedWhole) throw new Error(`${label}: forms disagree`);
  if (
    (await lib.decryptPath(subkeys, stored)) !== plaintext ||
    (await lib.decryptName(subkeys, stored)) !== plaintext
  ) {
    throw new Error(`${label} does not round-trip`);
  }
  return { plaintext, split_over: splitOver, stored_whole: storedWhole, stored };
}

/** The error class a rejected entry must raise, by its `error` value. */
function errorClass(lib, error) {
  return error === "format" ? lib.FormatError : lib.IntegrityError;
}

/** Self-check: decryptPath and decryptName both reject `stored` with the class of `error`. */
async function assertRejected(lib, subkeys, name, stored, error) {
  for (const decrypt of [lib.decryptPath, lib.decryptName]) {
    let caught = null;
    try {
      await decrypt(subkeys, stored);
    } catch (e) {
      caught = e;
    }
    if (!(caught instanceof errorClass(lib, error))) {
      throw new Error(`rejected case ${name}: ${decrypt.name} does not give a ${error} error`);
    }
  }
}

/**
 * The long-name vectors (docs/FORMAT.md sections 6.6 and 8), as the object the committed file
 * holds. Every entry is made by, and checked against, the library's public API.
 */
export async function buildLongNameVectors(lib) {
  const subkeys = await lib.deriveSubkeys(MASTER_KEY);

  const names = [];
  for (const [plaintext, splitOver] of LONG_NAMES) {
    names.push(await longNameEntry(lib, subkeys, plaintext, splitOver));
  }
  const paths = [];
  for (const [plaintext, splitOver] of LONG_PATHS) {
    const stored = await lib.encryptPath(subkeys, plaintext, splitOption(splitOver));
    if ((await lib.decryptPath(subkeys, stored)) !== plaintext) {
      throw new Error("a long-name path does not round-trip");
    }
    paths.push({ plaintext, split_over: splitOver, stored });
  }

  const entry = (plaintext, splitOver) => {
    const found = names.find((n) => n.plaintext === plaintext && n.split_over === splitOver);
    if (found === undefined) throw new Error("no long-name entry for a building block");
    return found;
  };
  // Building blocks: the 255-byte name (3 pieces and a last piece of 27), the 132-byte name
  // (1 piece and a last piece of 114), the first piece of the 300-byte name, and a 141-character
  // whole stored name (a 60-byte segment) to cut below the piece length.
  const long = entry(asciiPlaintext(255), 255);
  const [p0, p1, p2, last] = long.stored.split("/");
  const short = entry(asciiPlaintext(132), 255);
  const [shortPiece, shortLast] = short.stored.split("/");
  const stray = entry(asciiPlaintext(300), 255).stored.split("/")[0];
  const medium = await lib.encryptName(subkeys, asciiPlaintext(60));
  if (
    [p0, p1, p2].some((p) => !lib.isPieceSegment(p)) ||
    last.length !== 28 ||
    shortLast.length !== 115 ||
    !lib.isPieceSegment(stray) ||
    stray === p0 ||
    p0 === p1 ||
    medium.length !== 141
  ) {
    throw new Error("a long-name building block has an unexpected shape");
  }
  const group = long.stored;

  /** [name, path, the names grouping gives]. */
  const groupingCases = [
    ["group", `a/${group}/b`, ["a", group, "b"]],
    // The run stray/p0/p1/p2 and the last piece join to 595 characters, a length no base32
    // string has (595 mod 8 = 3): the stray piece is a name on its own, and the group starts at
    // the next segment.
    ["stray-piece-then-group", `${stray}/${group}`, [stray, group]],
    ["plain-zero-folder", "01-archive/photos", ["01-archive", "photos"]],
    ["plain-zero-folder-versions", "0-inbox/.ecs-versions", ["0-inbox", ".ecs-versions"]],
    ["plain-one-folder", "1-docs", ["1-docs"]],
    ["short-zero-folder", "0abc/1def", ["0abc", "1def"]],
    // A 0 segment of 63, 64 and 100 characters (the marker included), then a last piece. The
    // joined name is always `medium`, canonical base32 of 88 bytes: only the length of the 0
    // segment rules out a group. 63 is below the floor of 64 (FORMAT.md 6.6).
    ...[
      ["below-floor", 62],
      ["at-floor-not-piece", 63],
      ["zero-segment-of-100", 99],
    ].map(([name, cut]) => [
      name,
      `0${medium.slice(0, cut)}/1${medium.slice(cut)}`,
      [`0${medium.slice(0, cut)}`, `1${medium.slice(cut)}`],
    ]),
    ["pieces-without-last", `${p0}/${p1}/${p2}`, [p0, p1, p2]],
    ["lone-last-piece", `a/${last}`, ["a", last]],
    // 143 characters joined, whose last character "7" sets fill bits: not canonical.
    ["not-canonical", `0${"a".repeat(142)}/17`, [`0${"a".repeat(142)}`, "17"]],
    ["empty-between", `${p0}/${p1}/${p2}//${last}`, [p0, p1, p2, "", last]],
  ];
  const grouping = groupingCases.map(([name, path, expected]) => {
    const found = lib.storedPathNames(path);
    if (JSON.stringify(found) !== JSON.stringify(expected)) {
      throw new Error(`grouping case ${name}: the library groups it otherwise`);
    }
    return { name, path, names: expected };
  });

  // The 255-byte stored name has 453 characters, 2265 bits: its last bit is a fill bit. Setting
  // it keeps the bytes but makes the encoding non-canonical (FORMAT.md 6.2). The joined name of
  // every run in its split form then fails the shape test, so no segment of it is grouped.
  const lastValue = BASE32_ALPHABET.indexOf(long.stored_whole.slice(-1));
  const nonCanonical = `${long.stored_whole.slice(0, -1)}${BASE32_ALPHABET[lastValue ^ 1]}`;
  // p1 with its character 10 replaced by the next alphabet character: still canonical.
  const next = BASE32_ALPHABET[(BASE32_ALPHABET.indexOf(p1[10]) + 1) % 32];
  const tamperedP1 = `${p1.slice(0, 10)}${next}${p1.slice(11)}`;
  const s = short.stored_whole;

  /** [name, stored path, error]. */
  const rejectedCases = [
    ["open-group", `${p0}/${p1}/${p2}`, "format"],
    ["lone-last", shortLast, "format"],
    ["short-piece", `0${s.slice(0, 141)}/1${s.slice(141)}`, "format"],
    ["piece-not-alphabet", `0Q${shortPiece.slice(2)}/${shortLast}`, "format"],
    ["not-canonical", lib.splitStoredName(nonCanonical).join("/"), "format"],
    ["tampered-piece", `${p0}/${tamperedP1}/${p2}/${last}`, "integrity"],
    ["swapped-pieces", `${p1}/${p0}/${p2}/${last}`, "integrity"],
  ];
  const rejected = [];
  for (const [name, stored, error] of rejectedCases) {
    await assertRejected(lib, subkeys, name, stored, error);
    rejected.push({ name, stored, error });
  }

  return {
    format: "ECS1",
    generated_by: GENERATED_BY_LONG_NAMES,
    master_key_b64: lib.toBase64(MASTER_KEY),
    names,
    paths,
    grouping,
    rejected,
  };
}

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function vectorPath(file) {
  return fileURLToPath(new URL(`../vectors/${file}`, import.meta.url));
}

/**
 * Compares a committed vector file with the generated text. Returns null when they are equal
 * byte for byte, otherwise why not: the file is missing, cannot be read, or differs.
 */
function mismatch(file, text) {
  let found;
  try {
    found = readFileSync(vectorPath(file), "utf8");
  } catch (error) {
    const code = error?.code;
    if (code === "ENOENT") return MISSING;
    return `could not be read (${typeof code === "string" ? code : "unknown error"})`;
  }
  return found === text ? null : "differs from the generated vectors";
}

async function main(args) {
  const known = new Set(["--write", "--write-positive"]);
  const unknown = args.filter((a) => !known.has(a));
  if (unknown.length > 0 || args.length > 1) {
    console.error("usage: gen-vectors.mjs [--write | --write-positive]");
    return 2;
  }
  const mode = args[0] ?? "--check";
  const lib = await import(new URL("../dist/index.js", import.meta.url).href);
  const outputs = [
    [POSITIVE_FILE, serialize(await buildVectors(lib))],
    [NEGATIVE_FILE, serialize(await buildNegativeVectors(lib))],
    [LONG_NAME_FILE, serialize(await buildLongNameVectors(lib))],
  ];

  if (mode === "--write-positive") {
    for (const [file, text] of outputs) {
      writeFileSync(vectorPath(file), text);
      console.log(`wrote ${file}`);
    }
    return 0;
  }
  const [[positiveFile, positiveText], [negativeFile, negativeText], [longFile, longText]] = outputs;
  if (mode === "--write") {
    const problem = mismatch(positiveFile, positiveText);
    if (problem !== null) {
      console.error(
        `${positiveFile} ${problem}: nothing written ` +
          "(the positive vectors are frozen; a change to them is a format change)",
      );
      return 1;
    }
    // The long-name file is written once, when it is absent; after that it is frozen too.
    const longProblem = mismatch(longFile, longText);
    if (longProblem !== null && longProblem !== MISSING) {
      console.error(
        `${longFile} ${longProblem}: nothing written ` +
          "(the long-name vectors are frozen; a change to them is a format change)",
      );
      return 1;
    }
    writeFileSync(vectorPath(negativeFile), negativeText);
    if (longProblem === MISSING) {
      writeFileSync(vectorPath(longFile), longText);
      console.log(`${positiveFile} matches; wrote ${negativeFile} and ${longFile}`);
    } else {
      console.log(`${positiveFile} and ${longFile} match; wrote ${negativeFile}`);
    }
    return 0;
  }
  let status = 0;
  for (const [file, text] of outputs) {
    const problem = mismatch(file, text);
    if (problem === null) {
      console.log(`${file} matches`);
    } else {
      console.error(`${file} ${problem}`);
      status = 1;
    }
  }
  return status;
}

/** True when Node was started on this file (not when a test imports it). */
function isEntry() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  process.exitCode = await main(process.argv.slice(2));
}
