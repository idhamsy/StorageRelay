import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import {
  FormatError,
  IntegrityError,
  KeyError,
  concat,
  createDecryptStream,
  decryptName,
  decryptPath,
  deriveSubkeys,
  encryptFile,
  encryptName,
  encryptPath,
  encryptedNameLength,
  fromBase64,
  fromHex,
  hex,
  prepareFile,
  readHeader,
  storedPathNames,
  utf8,
  wholeStoredName,
  wrapFileKey,
  type Subkeys,
} from "../src/index.js";
import { collect, fromPieces } from "./helpers.js";

interface FileVector {
  name: string;
  chunk_size: number;
  plaintext_hex: string;
  file_key_hex: string;
  nonce_prefix_hex: string;
  wrap_iv_hex: string;
  ciphertext_hex: string;
}

interface NameVector {
  plaintext: string;
  stored: string;
}

interface Vectors {
  format: string;
  generated_by: string;
  master_key_b64: string;
  fingerprint: string;
  subkeys: {
    fingerprint: string;
    name_siv_hmac_of_test: string;
    file_key_wrap_of_zero: string;
  };
  files: FileVector[];
  names: NameVector[];
}

type ErrorName = "format" | "integrity" | "key";

interface NegativeFileVector {
  name: string;
  base: string;
  mutation: string;
  /** Only on a case opened with another master key than the file's top-level one. */
  master_key_b64?: string;
  ciphertext_hex: string;
  error: ErrorName;
}

interface NegativeNameVector {
  name: string;
  stored: string;
  error: ErrorName;
}

interface NegativeVectors {
  format: string;
  generated_by: string;
  master_key_b64: string;
  files: NegativeFileVector[];
  names: NegativeNameVector[];
}

interface LongNameVector {
  plaintext: string;
  /** The writer's name limit T (FORMAT.md 6.6), or null for none. */
  split_over: number | null;
  stored_whole: string;
  stored: string;
}

interface LongPathVector {
  plaintext: string;
  split_over: number | null;
  stored: string;
}

interface GroupingVector {
  name: string;
  path: string;
  names: string[];
}

interface RejectedVector {
  name: string;
  stored: string;
  error: "format" | "integrity";
}

interface LongNameVectors {
  format: string;
  generated_by: string;
  master_key_b64: string;
  names: LongNameVector[];
  paths: LongPathVector[];
  grouping: GroupingVector[];
  rejected: RejectedVector[];
}

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/ecs1-vectors.json", import.meta.url), "utf8"),
) as Vectors;

const negative = JSON.parse(
  readFileSync(new URL("../vectors/ecs1-negative-vectors.json", import.meta.url), "utf8"),
) as NegativeVectors;

const longNames = JSON.parse(
  readFileSync(new URL("../vectors/ecs1-long-name-vectors.json", import.meta.url), "utf8"),
) as LongNameVectors;

const MASTER = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

/** Expected (plaintext size, chunk size) of each file entry, in order. */
const FILE_SHAPES: [number, number][] = [
  [0, 32],
  [1, 32],
  [31, 32],
  [32, 32],
  [33, 32],
  [100, 32],
  [5000, 1024],
];
const NAME_PLAINTEXTS = ["report.pdf", "résumé.docx", "日本語 ファイル.txt", "🚀"];

let subkeys: Subkeys;
beforeAll(async () => {
  subkeys = await deriveSubkeys(MASTER);
});

function patterned(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => i & 0xff);
}

describe("vector file metadata", () => {
  it("describes ECS1 under master key 0x01..0x20", () => {
    expect(vectors.format).toBe("ECS1");
    expect(vectors.generated_by).toBe("@edgecrypt/crypto 0.1.0");
    expect(fromBase64(vectors.master_key_b64)).toEqual(MASTER);
  });

  it("fingerprint matches the derived key id", () => {
    expect(vectors.fingerprint).toBe(subkeys.fingerprint);
    expect(vectors.subkeys.fingerprint).toBe(subkeys.fingerprint);
    expect(vectors.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("has the pinned file and name entries with index-derived key material", () => {
    expect(vectors.files.map((f) => [f.plaintext_hex.length / 2, f.chunk_size])).toEqual(
      FILE_SHAPES,
    );
    vectors.files.forEach((f, i) => {
      const size = f.plaintext_hex.length / 2;
      expect(f.plaintext_hex).toBe(hex(patterned(size)));
      expect(f.file_key_hex).toBe(hex(new Uint8Array(32).fill(0x40 + i)));
      expect(f.nonce_prefix_hex).toBe(hex(new Uint8Array(8).fill(0x80 + i)));
      expect(f.wrap_iv_hex).toBe(hex(new Uint8Array(12).fill(0xc0 + i)));
    });
    expect(vectors.names.map((n) => n.plaintext)).toEqual(NAME_PLAINTEXTS);
  });

  it("the empty file's ciphertext is 112 bytes", () => {
    expect(vectors.files[0]!.ciphertext_hex).toHaveLength(224);
  });
});

describe("subkey derivation vectors (library)", () => {
  it("name-siv HMAC of utf8('test')", async () => {
    const mac = await crypto.subtle.sign("HMAC", subkeys.nameSivKey, utf8("test").slice());
    expect(hex(new Uint8Array(mac))).toBe(vectors.subkeys.name_siv_hmac_of_test);
  });

  it("wrap of a zero file key under a zero iv", async () => {
    const wrapped = await wrapFileKey(subkeys, new Uint8Array(32), new Uint8Array(12));
    expect(hex(wrapped)).toBe(vectors.subkeys.file_key_wrap_of_zero);
  });
});

describe("file vectors (library)", () => {
  for (const [i, v] of vectors.files.entries()) {
    it(`${v.name}: prepareFile + encryptFile reproduces the ciphertext`, async () => {
      const plaintext = fromHex(v.plaintext_hex);
      const plan = await prepareFile(subkeys, {
        plaintextSize: plaintext.length,
        chunkSize: v.chunk_size,
        fileKeyRaw: fromHex(v.file_key_hex),
        noncePrefix: fromHex(v.nonce_prefix_hex),
        wrapIv: fromHex(v.wrap_iv_hex),
      });
      const pieces = plaintext.length === 0 ? [] : [plaintext.length];
      const ciphertext = await collect(fromPieces(plaintext, pieces).pipeThrough(encryptFile(plan)));
      expect(hex(ciphertext), `entry ${i}`).toBe(v.ciphertext_hex);
      expect(ciphertext.length).toBe(plan.ciphertextSize);
    });

    it(`${v.name}: createDecryptStream recovers the plaintext`, async () => {
      const ciphertext = fromHex(v.ciphertext_hex);
      const header = readHeader(ciphertext);
      expect(header.chunkSize).toBe(v.chunk_size);
      expect(header.plaintextSize).toBe(v.plaintext_hex.length / 2);
      expect(hex(header.keyId)).toBe(vectors.fingerprint);
      expect(hex(header.noncePrefix)).toBe(v.nonce_prefix_hex);
      expect(hex(header.wrappedFileKey.subarray(0, 12))).toBe(v.wrap_iv_hex);

      const decrypt = createDecryptStream(subkeys);
      const plaintext = await collect(
        fromPieces(ciphertext, [ciphertext.length]).pipeThrough(decrypt),
      );
      expect(hex(plaintext)).toBe(v.plaintext_hex);
      expect((await decrypt.done).bytesWritten).toBe(plaintext.length);
    });
  }
});

describe("name vectors (library)", () => {
  for (const v of vectors.names) {
    it(`${JSON.stringify(v.plaintext)}: encryptName and decryptName`, async () => {
      expect(await encryptName(subkeys, v.plaintext)).toBe(v.stored);
      expect(await decryptName(subkeys, v.stored)).toBe(v.plaintext);
      expect(v.stored).toHaveLength(encryptedNameLength(utf8(v.plaintext).length));
    });
  }
});

// ---------------------------------------------------------------------------
// Negative vectors (ecs1-negative-vectors.json): one mutation of a positive entry each, with the
// error class docs/FORMAT.md section 7 (files) and 6.3 (names) requires.
// ---------------------------------------------------------------------------

const ERROR_CLASSES: Record<ErrorName, new (message: string) => Error> = {
  format: FormatError,
  integrity: IntegrityError,
  key: KeyError,
};

const HEADER_BYTES = 96;
const TAG_BYTES = 16;
const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
/** The master key of the "wrong-master-key" case: bytes 0x02..0x21. */
const OTHER_MASTER = Uint8Array.from({ length: 32 }, (_, i) => i + 2);

function baseVector(name: string): FileVector {
  const base = vectors.files.find((f) => f.name === name);
  if (base === undefined) throw new Error(`no positive file vector named ${name}`);
  return base;
}

/** Plaintext length of each chunk of a positive vector, from its size and chunk size. */
function chunkLengths(base: FileVector): number[] {
  const size = base.plaintext_hex.length / 2;
  const n = Math.max(1, Math.ceil(size / base.chunk_size));
  return Array.from({ length: n }, (_, i) => Math.min(base.chunk_size, size - i * base.chunk_size));
}

function flipLowBit(b: Uint8Array, offset: number): Uint8Array {
  const c = b.slice();
  c[offset] = (c[offset] as number) ^ 1;
  return c;
}

function mapU32(b: Uint8Array, offset: number, f: (n: number) => number): Uint8Array {
  const c = b.slice();
  const view = new DataView(c.buffer, c.byteOffset, c.length);
  view.setUint32(offset, f(view.getUint32(offset)));
  return c;
}

/**
 * Each negative file case, in file order: its base, the error class FORMAT.md section 7 requires,
 * and the mutation re-applied here by its FORMAT.md offsets (sections 3 and 4), independently of
 * the generator.
 */
const FILE_CASES: Record<
  string,
  { base: string; error: ErrorName; apply: (b: Uint8Array, base: FileVector) => Uint8Array }
> = {
  "bad-magic": { base: "100-bytes-chunk-32", error: "format", apply: (b) => flipLowBit(b, 0) },
  "unsupported-version": {
    base: "100-bytes-chunk-32",
    error: "format",
    apply: (b) => {
      const c = b.slice();
      c[4] = (c[4] as number) + 1;
      return c;
    },
  },
  "empty-input": { base: "100-bytes-chunk-32", error: "integrity", apply: () => new Uint8Array(0) },
  "truncated-header": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => b.slice(0, HEADER_BYTES - 1),
  },
  "header-chunk-size-changed": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => mapU32(b, 13, (n) => n * 2),
  },
  "header-plaintext-size-changed": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    // plaintext_size is a u64be at 85; for 100 bytes the high word is 0, so +1 is the low word's.
    apply: (b) => mapU32(b, 89, (n) => n + 1),
  },
  "wrapped-key-bit-flip": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => flipLowBit(b, 25),
  },
  "wrong-master-key": { base: "100-bytes-chunk-32", error: "key", apply: (b) => b.slice() },
  "nonce-prefix-bit-flip": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => flipLowBit(b, 17),
  },
  "chunk-0-bit-flip": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => flipLowBit(b, HEADER_BYTES),
  },
  "last-tag-bit-flip": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => flipLowBit(b, b.length - 1),
  },
  "chunks-0-and-1-swapped": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b, base) => {
      const len = base.chunk_size + TAG_BYTES;
      const c = b.slice();
      c.set(b.subarray(HEADER_BYTES + len, HEADER_BYTES + 2 * len), HEADER_BYTES);
      c.set(b.subarray(HEADER_BYTES, HEADER_BYTES + len), HEADER_BYTES + len);
      return c;
    },
  },
  "last-chunk-dropped": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b, base) => {
      const lengths = chunkLengths(base);
      return b.slice(0, HEADER_BYTES + (lengths.length - 1) * (base.chunk_size + TAG_BYTES));
    },
  },
  "last-byte-dropped": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => b.slice(0, b.length - 1),
  },
  "trailing-byte": {
    base: "100-bytes-chunk-32",
    error: "integrity",
    apply: (b) => concat(b, Uint8Array.of(0)),
  },
  "empty-file-tag-bit-flip": {
    base: "0-bytes-chunk-32",
    error: "integrity",
    apply: (b) => flipLowBit(b, b.length - 1),
  },
  "empty-file-chunk-dropped": {
    base: "0-bytes-chunk-32",
    error: "integrity",
    apply: (b) => b.slice(0, HEADER_BYTES),
  },
};

/** Each negative name case, in file order, with the error class FORMAT.md section 6.3 requires. */
const NAME_ERRORS: Record<string, ErrorName> = {
  tampered: "integrity",
  "bad-alphabet": "format",
  "too-short": "format",
};

/**
 * Plaintext bytes a decryptor may release before it fails: those of the base's chunks that the
 * vector keeps byte for byte, from chunk 0 up to the first changed byte. None if a header byte
 * changed or the case is opened with another master key.
 */
function releasable(v: NegativeFileVector, base: FileVector): number {
  if (v.master_key_b64 !== undefined) return 0;
  const a = fromHex(v.ciphertext_hex);
  const b = fromHex(base.ciphertext_hex);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  let end = HEADER_BYTES;
  let allowed = 0;
  for (const length of chunkLengths(base)) {
    end += length + TAG_BYTES;
    if (end > same) break;
    allowed += length;
  }
  return allowed;
}

describe("negative vector file metadata", () => {
  it("describes ECS1 under master key 0x01..0x20", () => {
    expect(negative.format).toBe("ECS1");
    expect(negative.generated_by).toBe("@edgecrypt/crypto 0.1.0");
    expect(fromBase64(negative.master_key_b64)).toEqual(MASTER);
  });
});

describe("every negative file vector is rejected with its error class, and no plaintext of the failing chunk is released", () => {
  for (const v of negative.files) {
    it(`${v.name}: ${v.error} error`, async () => {
      const base = baseVector(v.base);
      const keys =
        v.master_key_b64 === undefined ? subkeys : await deriveSubkeys(fromBase64(v.master_key_b64));
      const ciphertext = fromHex(v.ciphertext_hex);
      const decrypt = createDecryptStream(keys);
      // One byte at a time, so every plaintext the decryptor emits reaches the reader.
      const reader = fromPieces(ciphertext, "bytewise").pipeThrough(decrypt).getReader();
      const parts: Uint8Array[] = [];
      let error: unknown = null;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value);
        }
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ERROR_CLASSES[v.error]);
      await expect(decrypt.done).rejects.toBe(error);

      // Released bytes are whole verified chunks of the base plaintext, none from the failing one.
      const released = concat(...parts);
      const plaintext = fromHex(base.plaintext_hex);
      expect(hex(released)).toBe(hex(plaintext.subarray(0, released.length)));
      expect(
        released.length % base.chunk_size === 0 || released.length === plaintext.length,
      ).toBe(true);
      expect(released.length).toBeLessThanOrEqual(releasable(v, base));
    });
  }
});

describe("negative name vectors", () => {
  it("every negative name vector is rejected with its error class", async () => {
    expect(negative.names.map((n) => n.name)).toEqual(Object.keys(NAME_ERRORS));
    const report = vectors.names.find((n) => n.plaintext === "report.pdf")?.stored;
    if (report === undefined) throw new Error("no positive name vector for report.pdf");
    const lastIndex = report.length - 1;
    for (const v of negative.names) {
      expect(v.error, v.name).toBe(NAME_ERRORS[v.name]);
      if (v.name === "too-short") {
        // A prefix of report.pdf's stored form that decodes to fewer bytes than the 12-byte SIV.
        // The decryptor refuses anything below 28 decoded bytes (SIV + tag; FORMAT.md section
        // 6.3 step 1, names.ts decryptName); this shape check pins the stricter "below the SIV
        // length" the case is defined by.
        expect(report.startsWith(v.stored), v.name).toBe(true);
        expect(Math.floor((v.stored.length * 5) / 8), v.name).toBeLessThan(12);
      } else {
        // report.pdf's stored form with only its last character replaced.
        expect(v.stored.slice(0, lastIndex), v.name).toBe(report.slice(0, lastIndex));
        const last = v.stored.slice(lastIndex);
        expect(last, v.name).toHaveLength(1);
        expect(last, v.name).not.toBe(report.slice(lastIndex));
        expect(BASE32_ALPHABET.includes(last), v.name).toBe(v.name === "tampered");
      }
      await expect(decryptName(subkeys, v.stored), v.name).rejects.toBeInstanceOf(
        ERROR_CLASSES[v.error],
      );
    }
  });
});

describe("negative vectors against their bases", () => {
  it("each negative file vector differs from its base by exactly the mutation named", () => {
    expect(negative.files.map((f) => f.name)).toEqual(Object.keys(FILE_CASES));
    for (const v of negative.files) {
      const spec = FILE_CASES[v.name];
      if (spec === undefined) throw new Error(`unknown negative case ${v.name}`);
      expect(v.base, v.name).toBe(spec.base);
      expect(v.error, v.name).toBe(spec.error);
      expect(v.mutation, v.name).not.toBe("");
      const base = baseVector(v.base);
      expect(v.ciphertext_hex, v.name).toBe(hex(spec.apply(fromHex(base.ciphertext_hex), base)));
      if (v.name === "wrong-master-key") {
        expect(fromBase64(v.master_key_b64 ?? ""), v.name).toEqual(OTHER_MASTER);
      } else {
        expect(v.master_key_b64, v.name).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Independent check: re-derive every vector from raw WebCrypto following docs/FORMAT.md,
// without the library, so the document and the committed vectors cannot drift apart.
// ---------------------------------------------------------------------------

const te = new TextEncoder();
const subtle = crypto.subtle;

async function hkdf32(info: string): Promise<Uint8Array<ArrayBuffer>> {
  const ikm = await subtle.importKey("raw", MASTER, "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: te.encode("edgecrypt-sync/v1"), info: te.encode(info) },
    ikm,
    256,
  );
  return new Uint8Array(bits);
}

async function aesGcm(raw: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function hmacSha256(
  keyRaw: Uint8Array<ArrayBuffer>,
  data: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await subtle.importKey("raw", keyRaw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await subtle.sign("HMAC", key, data));
}

function base32LowerNoPad(b: Uint8Array): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = "";
  for (const byte of b) bits += byte.toString(2).padStart(8, "0");
  bits = bits.padEnd(Math.ceil(bits.length / 5) * 5, "0");
  let out = "";
  for (let i = 0; i < bits.length; i += 5) out += alphabet[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

function be32(n: number): Uint8Array {
  return Uint8Array.of(n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

function cat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe("vectors match docs/FORMAT.md (independent WebCrypto implementation)", () => {
  it("key id = SHA-256(master)[0..8]", async () => {
    const digest = new Uint8Array(await subtle.digest("SHA-256", MASTER));
    expect(hex(digest.subarray(0, 8))).toBe(vectors.fingerprint);
  });

  it("name-siv key is 32 bytes of HKDF output", async () => {
    const mac = await hmacSha256(await hkdf32("ecs/v1/name-siv"), te.encode("test"));
    expect(hex(mac)).toBe(vectors.subkeys.name_siv_hmac_of_test);
  });

  it("file-key wrap = iv || AES-256-GCM(wrap key, iv, aad 'ecs/v1/file-key', file key)", async () => {
    const wrapKey = await aesGcm(await hkdf32("ecs/v1/file-key-wrap"));
    const iv = new Uint8Array(12);
    const sealed = await subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: te.encode("ecs/v1/file-key"), tagLength: 128 },
      wrapKey,
      new Uint8Array(32),
    );
    expect(hex(cat(iv, new Uint8Array(sealed)))).toBe(vectors.subkeys.file_key_wrap_of_zero);
  });

  it("every file vector decrypts by the documented layout", async () => {
    const wrapKey = await aesGcm(await hkdf32("ecs/v1/file-key-wrap"));
    for (const v of vectors.files) {
      const c = fromHex(v.ciphertext_hex);
      const h = c.subarray(0, 96);
      const view = new DataView(h.buffer, h.byteOffset, 96);
      expect(te.encode("ECS1")).toEqual(h.subarray(0, 4));
      expect(h[4]).toBe(1);
      expect(hex(h.subarray(5, 13))).toBe(vectors.fingerprint);
      const chunkSize = view.getUint32(13);
      expect(chunkSize).toBe(v.chunk_size);
      const prefix = h.subarray(17, 25);
      const wrapped = h.subarray(25, 85);
      const size = view.getUint32(85) * 2 ** 32 + view.getUint32(89);
      expect(Array.from(h.subarray(93, 96))).toEqual([0, 0, 0]);

      const fileKeyRaw = new Uint8Array(
        await subtle.decrypt(
          {
            name: "AES-GCM",
            iv: wrapped.slice(0, 12),
            additionalData: te.encode("ecs/v1/file-key"),
            tagLength: 128,
          },
          wrapKey,
          wrapped.slice(12),
        ),
      );
      expect(hex(fileKeyRaw)).toBe(v.file_key_hex);
      const fileKey = await aesGcm(fileKeyRaw);
      const headerHash = new Uint8Array(await subtle.digest("SHA-256", h.slice()));

      const n = Math.max(1, Math.ceil(size / chunkSize));
      expect(c.length).toBe(96 + size + 16 * n);
      const parts: Uint8Array[] = [];
      let off = 96;
      for (let i = 0; i < n; i++) {
        const len = Math.min(chunkSize, size - i * chunkSize) + 16;
        const opened = await subtle.decrypt(
          {
            name: "AES-GCM",
            iv: cat(prefix, be32(i)),
            additionalData: cat(headerHash, be32(i), Uint8Array.of(i === n - 1 ? 1 : 0)),
            tagLength: 128,
          },
          fileKey,
          c.slice(off, off + len),
        );
        parts.push(new Uint8Array(opened));
        off += len;
      }
      expect(off).toBe(c.length);
      expect(hex(cat(...parts))).toBe(v.plaintext_hex);
    }
  });

  it("every name vector re-encrypts by the documented SIV construction", async () => {
    const sivKey = await hkdf32("ecs/v1/name-siv");
    const encKey = await aesGcm(await hkdf32("ecs/v1/name-enc"));
    for (const v of vectors.names) {
      const pt = te.encode(v.plaintext);
      const siv = (await hmacSha256(sivKey, pt)).slice(0, 12);
      const sealed = await subtle.encrypt(
        { name: "AES-GCM", iv: siv, additionalData: te.encode("ecs/name/v1"), tagLength: 128 },
        encKey,
        pt,
      );
      expect(base32LowerNoPad(cat(siv, new Uint8Array(sealed)))).toBe(v.stored);
      expect(v.stored).toHaveLength(Math.ceil(((12 + pt.length + 16) * 8) / 5));
    }
  });
});

// ---------------------------------------------------------------------------
// Long-name vectors (ecs1-long-name-vectors.json): the split form of docs/FORMAT.md section 6.6.
// The library must reproduce every entry; every entry is also re-derived below from raw
// WebCrypto and the text of 6.6, without the library's name functions.
// ---------------------------------------------------------------------------

/** FORMAT.md section 8: an ASCII segment of n bytes, byte j = 0x61 + j mod 26. */
function asciiRule(n: number): string {
  return String.fromCharCode(...Array.from({ length: n }, (_, j) => 0x61 + (j % 26)));
}

/** FORMAT.md section 8: a segment of n CJK characters, character j = U+4E00 + j. */
function cjkRule(n: number): string {
  return String.fromCodePoint(...Array.from({ length: n }, (_, j) => 0x4e00 + j));
}

/** [plaintext rule, UTF-8 bytes, split_over, segments of `stored`] of each names entry. */
const LONG_NAME_SHAPES: [rule: "ascii" | "cjk", bytes: number, splitOver: number | null, segments: number][] = [
  ["ascii", 131, 255, 1],
  ["ascii", 132, 255, 2],
  ["ascii", 149, 255, 2],
  ["ascii", 150, 255, 3],
  ["ascii", 255, 255, 4],
  ["cjk", 255, 255, 4],
  ["ascii", 300, 255, 4],
  ["ascii", 300, 400, 4],
  ["ascii", 300, 1000, 1],
  ["ascii", 300, null, 1],
  ["ascii", 598, 1000, 8],
];

/** Which rule of FORMAT.md section 8 made a plaintext ("other" if none). */
function ruleOf(plaintext: string): string {
  if (plaintext === asciiRule(plaintext.length)) return "ascii";
  return plaintext === cjkRule(plaintext.length) ? "cjk" : "other";
}

function splitOption(splitOver: number | null): { splitOver?: number } {
  return splitOver === null ? {} : { splitOver };
}

function longEntry(plaintext: string, splitOver: number | null): LongNameVector {
  const found = longNames.names.find((n) => n.plaintext === plaintext && n.split_over === splitOver);
  if (found === undefined) throw new Error(`no long-name entry of ${utf8(plaintext).length} bytes at ${splitOver}`);
  return found;
}

describe("long-name vector file metadata", () => {
  it("describes ECS1 under master key 0x01..0x20, generated by @storagerelay/crypto 0.1.0", () => {
    expect(longNames.format).toBe("ECS1");
    expect(longNames.generated_by).toBe("@storagerelay/crypto 0.1.0");
    expect(fromBase64(longNames.master_key_b64)).toEqual(MASTER);
  });

  it("has the pinned names entries, their plaintexts made by the stated rules", () => {
    expect(longNames.names.map((n) => [ruleOf(n.plaintext), utf8(n.plaintext).length, n.split_over, n.stored.split("/").length])).toEqual(
      LONG_NAME_SHAPES,
    );
  });

  it("has one path entry: a short folder, a long folder and a long file", () => {
    expect(longNames.paths.map((p) => [p.plaintext, p.split_over])).toEqual([
      [`/photos/${asciiRule(150)}/${asciiRule(255)}`, 255],
    ]);
  });

  it("has the grouping cases FORMAT.md section 8 lists", () => {
    expect(longNames.grouping.map((g) => g.name)).toEqual([
      "group",
      "stray-piece-then-group",
      "plain-zero-folder",
      "plain-zero-folder-versions",
      "plain-one-folder",
      "short-zero-folder",
      "below-floor",
      "at-floor-not-piece",
      "zero-segment-of-100",
      "pieces-without-last",
      "lone-last-piece",
      "not-canonical",
      "empty-between",
    ]);
    // Every case but the first two gives one name per segment.
    for (const g of longNames.grouping.slice(2)) expect(g.names, g.name).toEqual(g.path.split("/"));
  });
});

describe("long-name vectors (library)", () => {
  for (const v of longNames.names) {
    it(`${utf8(v.plaintext).length} bytes ${ruleOf(v.plaintext)} at ${v.split_over}: encryptPath, decryptPath, decryptName`, async () => {
      expect(await encryptName(subkeys, v.plaintext)).toBe(v.stored_whole);
      expect(await encryptPath(subkeys, v.plaintext, splitOption(v.split_over))).toBe(v.stored);
      expect(wholeStoredName(v.stored)).toBe(v.stored_whole);
      expect(storedPathNames(v.stored)).toEqual([v.stored]);
      expect(await decryptPath(subkeys, v.stored)).toBe(v.plaintext);
      expect(await decryptName(subkeys, v.stored)).toBe(v.plaintext);
    });
  }

  it("every path entry: encryptPath and decryptPath", async () => {
    for (const v of longNames.paths) {
      expect(await encryptPath(subkeys, v.plaintext, splitOption(v.split_over))).toBe(v.stored);
      expect(await decryptPath(subkeys, v.stored)).toBe(v.plaintext);
    }
  });

  it("every grouping entry: storedPathNames gives its names", () => {
    for (const v of longNames.grouping) expect(storedPathNames(v.path), v.name).toEqual(v.names);
  });

  for (const v of longNames.rejected) {
    it(`rejected ${v.name}: decryptPath and decryptName give a ${v.error} error`, async () => {
      await expect(decryptPath(subkeys, v.stored)).rejects.toBeInstanceOf(ERROR_CLASSES[v.error]);
      await expect(decryptName(subkeys, v.stored)).rejects.toBeInstanceOf(ERROR_CLASSES[v.error]);
    });
  }
});

// --- FORMAT.md 6.6 written out here, independently of names.ts ------------------------------

/** Characters of the stored name per piece (P). */
const P = 142;
const ALPHABET_ONLY = /^[a-z2-7]*$/;
/** A piece: "0" and exactly 142 alphabet characters. A last piece: "1" and 1 to 142. */
const PIECE = /^0[a-z2-7]{142}$/;
const LAST_PIECE = /^1[a-z2-7]{1,142}$/;

/** The split form of a stored name of S > P characters: k = ceil(S / P) - 1 pieces, then the last. */
function specSplit(stored: string): string[] {
  const k = Math.ceil(stored.length / P) - 1;
  const segments: string[] = [];
  for (let i = 0; i < k; i++) segments.push(`0${stored.slice(i * P, (i + 1) * P)}`);
  segments.push(`1${stored.slice(k * P)}`);
  return segments;
}

/** FORMAT.md 6.2 and 6.3 step 1: canonical base32 (alphabet, length, zero fill bits) of at least 28 bytes. */
function specShape(name: string): boolean {
  if (name === "" || !ALPHABET_ONLY.test(name) || [1, 3, 6].includes(name.length % 8)) return false;
  const fillBits = (name.length * 5) % 8;
  const lastValue = BASE32_ALPHABET.indexOf(name.at(-1) ?? "");
  if ((lastValue & ((1 << fillBits) - 1)) !== 0) return false;
  return Math.floor((name.length * 5) / 8) >= 28;
}

/** The joined name of a group: each segment without its first character, in order. */
function joinedName(segments: string[]): string {
  return segments.map((s) => s.slice(1)).join("");
}

/**
 * Grouping by FORMAT.md 6.6: left to right; at a piece, take the whole run of pieces from there;
 * if a last piece follows directly and the joined name has the shape, that is a group; otherwise
 * the segment started at is a name on its own and grouping goes on from the next segment.
 */
function specGroup(path: string): string[] {
  const segments = path.split("/");
  const names: string[] = [];
  let i = 0;
  while (i < segments.length) {
    let end = i;
    while (end < segments.length && PIECE.test(segments[end]!)) end++;
    if (
      end > i &&
      end < segments.length &&
      LAST_PIECE.test(segments[end]!) &&
      specShape(joinedName(segments.slice(i, end + 1)))
    ) {
      names.push(segments.slice(i, end + 1).join("/"));
      i = end + 1;
    } else {
      names.push(segments[i]!);
      i++;
    }
  }
  return names;
}

function base32Decode(name: string): Uint8Array<ArrayBuffer> {
  let bits = "";
  for (const ch of name) bits += BASE32_ALPHABET.indexOf(ch).toString(2).padStart(5, "0");
  const out = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  return out;
}

describe("long-name vectors match docs/FORMAT.md 6.6 (independent WebCrypto implementation)", () => {
  let sivKey: Uint8Array<ArrayBuffer>;
  let encKey: CryptoKey;
  beforeAll(async () => {
    sivKey = await hkdf32("ecs/v1/name-siv");
    encKey = await aesGcm(await hkdf32("ecs/v1/name-enc"));
  });

  async function specWhole(plaintext: string): Promise<string> {
    const pt = te.encode(plaintext);
    const siv = (await hmacSha256(sivKey, pt)).slice(0, 12);
    const sealed = await subtle.encrypt(
      { name: "AES-GCM", iv: siv, additionalData: te.encode("ecs/name/v1"), tagLength: 128 },
      encKey,
      pt,
    );
    return base32LowerNoPad(cat(siv, new Uint8Array(sealed)));
  }

  /** 6.6 "Which form a writer uses": split exactly when S > T. */
  async function specStored(plaintext: string, splitOver: number | null): Promise<string> {
    const whole = await specWhole(plaintext);
    return splitOver !== null && whole.length > splitOver ? specSplit(whole).join("/") : whole;
  }

  it("every names entry: the stored name by 6.2, its form by 6.6", async () => {
    for (const v of longNames.names) {
      const label = `${utf8(v.plaintext).length} bytes at ${v.split_over}`;
      expect(await specWhole(v.plaintext), label).toBe(v.stored_whole);
      expect(await specStored(v.plaintext, v.split_over), label).toBe(v.stored);
      if (v.stored.includes("/")) {
        // The split form: every segment has at most 143 characters, whatever T is.
        for (const segment of v.stored.split("/")) {
          expect(segment.length, label).toBeLessThanOrEqual(143);
        }
      } else if (v.split_over !== null) {
        // The whole form: bounded by the writer's limit T only.
        expect(v.stored.length, label).toBeLessThanOrEqual(v.split_over);
      }
      // Decoding: the stored form is one name, whose joined name is the stored name.
      const grouped = specGroup(v.stored);
      expect(grouped, label).toEqual([v.stored]);
      const whole = v.stored.includes("/") ? joinedName(v.stored.split("/")) : v.stored;
      expect(whole, label).toBe(v.stored_whole);
    }
  });

  it("every path entry: each non-empty segment by 6.6, empty segments kept (6.4)", async () => {
    for (const v of longNames.paths) {
      const stored = await Promise.all(
        v.plaintext.split("/").map((s) => (s === "" ? s : specStored(s, v.split_over))),
      );
      expect(stored.join("/")).toBe(v.stored);
      expect(specGroup(v.stored)).toEqual(stored);
    }
  });

  it("every grouping entry holds for the grouping of 6.6", () => {
    for (const v of longNames.grouping) {
      expect(specGroup(v.path), v.name).toEqual(v.names);
      // The joined segments of the answer give the path back.
      expect(v.names.join("/"), v.name).toBe(v.path);
    }
  });

  it("no grouping answer joins a 0 segment of fewer than 64 characters (the floor of 6.6)", () => {
    for (const v of longNames.grouping) {
      for (const name of v.names.filter((n) => n.includes("/"))) {
        for (const segment of name.split("/").slice(0, -1)) {
          expect(segment.length, v.name).toBeGreaterThanOrEqual(64);
        }
      }
    }
  });

  it("the floor and stray-piece cases are what they claim", () => {
    const byName = (name: string): GroupingVector => {
      const found = longNames.grouping.find((g) => g.name === name);
      if (found === undefined) throw new Error(`no grouping case ${name}`);
      return found;
    };
    // A 0 segment of 63, 64 or 100 characters (the marker included) and a last piece whose
    // joined name has the encrypted shape: only the length of the 0 segment keeps them apart.
    // below-floor's 63 characters are under the floor of 64, so no revision may group it.
    for (const [name, length] of [
      ["below-floor", 63],
      ["at-floor-not-piece", 64],
      ["zero-segment-of-100", 100],
    ] as const) {
      const segments = byName(name).path.split("/");
      expect(segments, name).toHaveLength(2);
      expect(segments[0]!, name).toHaveLength(length);
      expect(segments[0]!, name).toMatch(/^0[a-z2-7]+$/);
      expect(segments[1]!, name).toMatch(LAST_PIECE);
      expect(specShape(joinedName(segments)), name).toBe(true);
      expect(byName(name).names, name).toEqual(segments);
    }
    // stray-piece-then-group: a piece, then a group; the whole run does not form a group.
    const stray = byName("stray-piece-then-group");
    const segments = stray.path.split("/");
    expect(segments.slice(0, -1).every((s) => PIECE.test(s))).toBe(true);
    expect(specShape(joinedName(segments))).toBe(false);
    expect(stray.names).toEqual([segments[0], segments.slice(1).join("/")]);
  });

  it("every rejected entry is rejected by 6.3 after grouping, with its class", async () => {
    for (const v of longNames.rejected) {
      const names = specGroup(v.stored);
      if (v.error === "format") {
        // Some name of the path fails the shape test of 6.3 step 1.
        expect(names.some((n) => !specShape(n.includes("/") ? joinedName(n.split("/")) : n)), v.name).toBe(true);
      } else {
        // One group of the encrypted shape whose tag fails (6.3 step 3).
        expect(names, v.name).toHaveLength(1);
        const raw = base32Decode(joinedName(names[0]!.split("/")));
        let failed = false;
        try {
          await subtle.decrypt(
            { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: te.encode("ecs/name/v1"), tagLength: 128 },
            encKey,
            raw.slice(12),
          );
        } catch {
          failed = true;
        }
        expect(failed, v.name).toBe(true);
      }
    }
  });

  it("each rejected entry is the mutation its name says, of the 132- or 255-byte entry", () => {
    const long = longEntry(asciiRule(255), 255);
    const short = longEntry(asciiRule(132), 255);
    const [p0, p1, p2, last] = specSplit(long.stored_whole) as [string, string, string, string];
    const [shortPiece, shortLast] = specSplit(short.stored_whole) as [string, string];
    const s = short.stored_whole;
    const lastValue = BASE32_ALPHABET.indexOf(long.stored_whole.at(-1)!);
    const nonCanonical = `${long.stored_whole.slice(0, -1)}${BASE32_ALPHABET[lastValue ^ 1]}`;
    const next = BASE32_ALPHABET[(BASE32_ALPHABET.indexOf(p1[10]!) + 1) % 32];
    const expected: Record<string, [stored: string, error: RejectedVector["error"]]> = {
      "open-group": [`${p0}/${p1}/${p2}`, "format"],
      "lone-last": [shortLast, "format"],
      "short-piece": [`0${s.slice(0, 141)}/1${s.slice(141)}`, "format"],
      "piece-not-alphabet": [`0Q${shortPiece.slice(2)}/${shortLast}`, "format"],
      "not-canonical": [specSplit(nonCanonical).join("/"), "format"],
      "tampered-piece": [`${p0}/${p1.slice(0, 10)}${next}${p1.slice(11)}/${p2}/${last}`, "integrity"],
      "swapped-pieces": [`${p1}/${p0}/${p2}/${last}`, "integrity"],
    };
    expect(longNames.rejected.map((r) => r.name)).toEqual(Object.keys(expected));
    for (const v of longNames.rejected) expect([v.stored, v.error], v.name).toEqual(expected[v.name]);
    // The base32 of the non-canonical variant decodes to the same bytes as the stored name.
    expect(hex(base32Decode(nonCanonical))).toBe(hex(base32Decode(long.stored_whole)));
  });
});
