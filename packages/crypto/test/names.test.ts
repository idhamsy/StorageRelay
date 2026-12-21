import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import {
  LONG_NAME_LAST,
  LONG_NAME_PIECE,
  LONG_NAME_SEGMENT,
  MIN_PIECE_SEGMENT,
  NAME_AAD,
  decryptName,
  decryptPath,
  encryptName,
  encryptPath,
  encryptedNameLength,
  hasStoredNameShape,
  isPieceSegment,
  splitStoredName,
  storedPathNames,
  wholeStoredName,
} from "../src/names.js";
import { deriveSubkeys, type Subkeys } from "../src/keys.js";
import { decodeBase32, encodeBase32 } from "../src/base32.js";
import { utf8 } from "../src/bytes.js";
import { FormatError, IntegrityError } from "../src/errors.js";

let subkeys: Subkeys;
let otherSubkeys: Subkeys;

beforeAll(async () => {
  subkeys = await deriveSubkeys(new Uint8Array(32).fill(1));
  otherSubkeys = await deriveSubkeys(new Uint8Array(32).fill(2));
});

/** Builds siv || AES-GCM(nameEncKey, iv = siv, NAME_AAD, plaintext), bypassing encryptName's checks. */
async function forge(keys: Subkeys, siv: Uint8Array, plaintext: Uint8Array): Promise<string> {
  // Copies: WebCrypto takes BufferSource (ArrayBuffer-backed views); it copies its inputs anyway.
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: new Uint8Array(siv),
      additionalData: new Uint8Array(NAME_AAD),
      tagLength: 128,
    },
    keys.nameEncKey,
    new Uint8Array(plaintext),
  );
  const out = new Uint8Array(siv.length + ct.byteLength);
  out.set(siv);
  out.set(new Uint8Array(ct), siv.length);
  return encodeBase32(out);
}

/** forge() with the correct SIV for the plaintext: what a key holder bypassing encryptName could store. */
async function forgeAuthentic(keys: Subkeys, segment: string): Promise<string> {
  const plaintext = utf8(segment);
  const mac = await crypto.subtle.sign("HMAC", keys.nameSivKey, new Uint8Array(plaintext));
  return forge(keys, new Uint8Array(mac, 0, 12), plaintext);
}

const roundTripNames = [
  "report.pdf",
  "résumé.docx",
  "日本語 ファイル.txt",
  "🚀 launch (final) [v2].md",
  " leading and trailing  ",
  "x".repeat(200),
];

describe("NAME_AAD", () => {
  it("is utf8 of ecs/name/v1", () => {
    expect(NAME_AAD).toEqual(utf8("ecs/name/v1"));
  });
});

describe("encryptName / decryptName", () => {
  it("is deterministic for the same key and name", async () => {
    const a = await encryptName(subkeys, "report.pdf");
    const b = await encryptName(subkeys, "report.pdf");
    expect(a).toBe(b);
  });

  it("differs across keys", async () => {
    const a = await encryptName(subkeys, "report.pdf");
    const b = await encryptName(otherSubkeys, "report.pdf");
    expect(a).not.toBe(b);
  });

  it("differs across names", async () => {
    const a = await encryptName(subkeys, "report.pdf");
    const b = await encryptName(subkeys, "report.pdg");
    expect(a).not.toBe(b);
  });

  it.each(roundTripNames)("round-trips %j", async (name) => {
    const stored = await encryptName(subkeys, name);
    expect(stored).toMatch(/^[a-z2-7]+$/);
    expect(await decryptName(subkeys, stored)).toBe(name);
  });

  it("does not normalize: NFC and NFD differ and each round-trips to itself", async () => {
    const nfc = "é".normalize("NFC");
    const nfd = "é".normalize("NFD");
    expect(nfc).not.toBe(nfd);
    const storedNfc = await encryptName(subkeys, nfc);
    const storedNfd = await encryptName(subkeys, nfd);
    expect(storedNfc).not.toBe(storedNfd);
    expect(await decryptName(subkeys, storedNfc)).toBe(nfc);
    expect(await decryptName(subkeys, storedNfd)).toBe(nfd);
  });

  it("stored name is base32 of siv(12) || ciphertext || tag(16)", async () => {
    const stored = await encryptName(subkeys, "report.pdf");
    expect(decodeBase32(stored).length).toBe(12 + utf8("report.pdf").length + 16);
  });

  it.each(["", ".", "..", "a/b", "/", "a\0b"])("rejects segment %j", async (segment) => {
    await expect(encryptName(subkeys, segment)).rejects.toThrow(FormatError);
  });

  it("rejects segments with lone surrogates", async () => {
    await expect(encryptName(subkeys, "a\uD800b")).rejects.toThrow(FormatError);
    await expect(encryptName(subkeys, "a\uDC00")).rejects.toThrow(FormatError);
  });

  it("accepts names that merely contain dots", async () => {
    for (const name of ["...", ".hidden", "a..b"]) {
      const stored = await encryptName(subkeys, name);
      expect(await decryptName(subkeys, stored)).toBe(name);
    }
  });

  it("decrypting with another key throws IntegrityError", async () => {
    const stored = await encryptName(subkeys, "report.pdf");
    await expect(decryptName(otherSubkeys, stored)).rejects.toThrow(IntegrityError);
  });

  it("tampered ciphertext throws IntegrityError", async () => {
    const raw = decodeBase32(await encryptName(subkeys, "report.pdf"));
    raw[14]! ^= 0x01;
    await expect(decryptName(subkeys, encodeBase32(raw))).rejects.toThrow(IntegrityError);
  });

  it("tampered siv throws IntegrityError", async () => {
    const raw = decodeBase32(await encryptName(subkeys, "report.pdf"));
    raw[0]! ^= 0x01;
    await expect(decryptName(subkeys, encodeBase32(raw))).rejects.toThrow(IntegrityError);
  });

  it("a valid GCM ciphertext under a SIV not derived from its plaintext throws IntegrityError", async () => {
    // Forge with the real key: nonce = SIV("a"), plaintext = "b". GCM verifies, SIV check must not.
    const sivA = decodeBase32(await encryptName(subkeys, "a")).slice(0, 12);
    const stored = await forge(subkeys, sivA, utf8("b"));
    await expect(decryptName(subkeys, stored)).rejects.toThrow(IntegrityError);
  });

  it.each(["a/b", "..", ".", "a\0b"])(
    "an authentic plaintext %j that is not a valid segment throws FormatError",
    async (segment) => {
      const stored = await forgeAuthentic(subkeys, segment);
      await expect(decryptName(subkeys, stored)).rejects.toThrow(FormatError);
    },
  );

  it.each(["\uFEFFx", "\uFEFF", "\uFEFF.."])(
    "round-trips %j with its leading BOM intact",
    async (name) => {
      const stored = await encryptName(subkeys, name);
      expect(await decryptName(subkeys, stored)).toBe(name);
    },
  );

  it("too-short input throws FormatError", async () => {
    await expect(decryptName(subkeys, "mzxw6")).rejects.toThrow(FormatError);
    await expect(decryptName(subkeys, encodeBase32(new Uint8Array(27)))).rejects.toThrow(
      FormatError,
    );
  });

  it("invalid base32 throws FormatError", async () => {
    const stored = await encryptName(subkeys, "report.pdf");
    await expect(decryptName(subkeys, stored.toUpperCase())).rejects.toThrow(FormatError);
    await expect(decryptName(subkeys, `${stored}1`)).rejects.toThrow(FormatError);
  });

  it("non-canonical base32 (non-zero trailing bits) throws FormatError", async () => {
    const stored = await encryptName(subkeys, "report.pdf");
    // 38 bytes = 304 bits -> 61 chars; the last char carries 4 data bits + 1 padding bit.
    const last = stored.at(-1)!;
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const flipped = alphabet[alphabet.indexOf(last) ^ 0x01]!;
    const variant = stored.slice(0, -1) + flipped;
    expect(decodeBase32(variant)).toEqual(decodeBase32(stored));
    await expect(decryptName(subkeys, variant)).rejects.toThrow(FormatError);
  });
});

describe("encryptedNameLength", () => {
  it("matches the stored length of report.pdf", async () => {
    const stored = await encryptName(subkeys, "report.pdf");
    expect(encryptedNameLength(utf8("report.pdf").length)).toBe(stored.length);
  });

  it.each([1, 5, 10, 100, 128])("matches the stored length for utf8 length %i", async (n) => {
    const stored = await encryptName(subkeys, "a".repeat(n));
    expect(encryptedNameLength(n)).toBe(stored.length);
    expect(encryptedNameLength(n)).toBe(Math.ceil(((28 + n) * 8) / 5));
  });
});

describe("encryptPath / decryptPath", () => {
  it("encrypts each segment of an absolute path and restores it", async () => {
    const path = "/photos/2024/x.jpg";
    const enc = await encryptPath(subkeys, path);
    expect(enc.startsWith("/")).toBe(true);
    const segments = enc.split("/");
    expect(segments[0]).toBe("");
    expect(segments.slice(1)).toHaveLength(3);
    for (const s of segments.slice(1)) expect(s).toMatch(/^[a-z2-7]+$/);
    expect(segments[1]).toBe(await encryptName(subkeys, "photos"));
    expect(segments[2]).toBe(await encryptName(subkeys, "2024"));
    expect(segments[3]).toBe(await encryptName(subkeys, "x.jpg"));
    expect(await decryptPath(subkeys, enc)).toBe(path);
  });

  it("preserves empty segments", async () => {
    const enc = await encryptPath(subkeys, "photos//x");
    const segments = enc.split("/");
    expect(segments).toHaveLength(3);
    expect(segments[1]).toBe("");
    expect(await decryptPath(subkeys, enc)).toBe("photos//x");
  });

  it("preserves a trailing slash", async () => {
    const enc = await encryptPath(subkeys, "a/b/");
    expect(enc.endsWith("/")).toBe(true);
    expect(await decryptPath(subkeys, enc)).toBe("a/b/");
  });

  it("decryptPath rejects an authentic \"..\" segment", async () => {
    const a = await encryptName(subkeys, "a");
    const b = await encryptName(subkeys, "b");
    const dotdot = await forgeAuthentic(subkeys, "..");
    await expect(decryptPath(subkeys, `/${a}/${dotdot}/${b}`)).rejects.toThrow(FormatError);
  });

  it("rejects dot segments", async () => {
    await expect(encryptPath(subkeys, "a/../b")).rejects.toThrow(FormatError);
    await expect(encryptPath(subkeys, "./a")).rejects.toThrow(FormatError);
  });
});

// ---------------------------------------------------------------------------------------------
// Long encrypted names: the split form (FORMAT.md 6.6; plan 2026-12-04, "The split form").
// ---------------------------------------------------------------------------------------------

interface NameVector {
  plaintext: string;
  stored: string;
}

interface NegativeNameVector {
  name: string;
  stored: string;
  error: string;
}

const nameVectors = (
  JSON.parse(
    readFileSync(new URL("../vectors/ecs1-vectors.json", import.meta.url), "utf8"),
  ) as { names: NameVector[] }
).names;

const negativeNameVectors = (
  JSON.parse(
    readFileSync(new URL("../vectors/ecs1-negative-vectors.json", import.meta.url), "utf8"),
  ) as { names: NegativeNameVector[] }
).names;

/** The vector files' master key, 0x01..0x20. */
const VECTOR_MASTER = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** `n` characters of the base32 alphabet. */
function alpha(n: number): string {
  return BASE32_ALPHABET.repeat(Math.ceil(n / BASE32_ALPHABET.length) + 1).slice(0, n);
}

/** Deterministic PRNG (mulberry32): the random names are the same on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 1, 2, 3 and 4-byte characters, and plain-name characters that start pieces ("0", "1"). */
const NAME_CHARS = ["a", "Z", "0", "1", "7", " ", "-", ".", "_", "(", "é", "ß", "日", "語", "🚀", "😀"];

/** A valid name segment of exactly minBytes..maxBytes UTF-8 bytes (uniform length). */
function randomName(rng: () => number, minBytes: number, maxBytes: number): string {
  const target = minBytes + Math.floor(rng() * (maxBytes - minBytes + 1));
  let name = "";
  let bytes = 0;
  while (bytes < target) {
    let c = NAME_CHARS[Math.floor(rng() * NAME_CHARS.length)]!;
    let n = utf8(c).length;
    if (bytes + n > target) {
      c = "x";
      n = 1;
    }
    name += c;
    bytes += n;
  }
  return name === "." || name === ".." ? "x".repeat(name.length) : name;
}

/** An ASCII name of exactly n bytes. */
function asciiName(n: number): string {
  return "long file name, ".repeat(Math.ceil(n / 16)).slice(0, n);
}

/** Each segment as [marker, characters after the marker]. */
function shapeOf(split: string): [string, number][] {
  return split.split("/").map((s) => [s[0]!, s.length - 1]);
}

/** The joined name of a split form: every segment without its marker, in order. */
function joinedOf(split: string): string {
  return split
    .split("/")
    .map((s) => s.slice(1))
    .join("");
}

describe("long-name constants", () => {
  it("are the markers 0 and 1, 143-character segments and the floor of 64", () => {
    expect(LONG_NAME_PIECE).toBe("0");
    expect(LONG_NAME_LAST).toBe("1");
    expect(LONG_NAME_SEGMENT).toBe(143);
    expect(MIN_PIECE_SEGMENT).toBe(64);
    // The floor holds for this revision of the format: no piece is shorter than 64.
    expect(LONG_NAME_SEGMENT).toBeGreaterThanOrEqual(MIN_PIECE_SEGMENT);
  });
});

describe("encryptName output never looks like a piece", () => {
  it("for 500 seeded random names of 1 to 700 bytes: no 0 or 1 first, alphabet only", async () => {
    const rng = mulberry32(0x5eed0001);
    for (let i = 0; i < 500; i++) {
      const name = randomName(rng, 1, 700);
      const stored = await encryptName(subkeys, name);
      expect(stored).toMatch(/^[a-z2-7]+$/);
      expect(stored[0] === "0" || stored[0] === "1").toBe(false);
    }
  });
});

describe("encryptPath without a limit is unchanged", () => {
  it("reproduces the four name vectors, with no options and with {}", async () => {
    const keys = await deriveSubkeys(VECTOR_MASTER);
    expect(nameVectors).toHaveLength(4);
    for (const v of nameVectors) {
      expect(await encryptPath(keys, v.plaintext)).toBe(v.stored);
      expect(await encryptPath(keys, v.plaintext, {})).toBe(v.stored);
    }
    const path = `/${nameVectors.map((v) => v.plaintext).join("/")}`;
    const expected = `/${nameVectors.map((v) => v.stored).join("/")}`;
    expect(await encryptPath(keys, path)).toBe(expected);
    expect(await encryptPath(keys, path, {})).toBe(expected);
  });

  it("gives the whole form for 200 seeded random names of 1 to 400 bytes", async () => {
    const rng = mulberry32(0x5eed0002);
    for (let i = 0; i < 200; i++) {
      const name = randomName(rng, 1, 400);
      const whole = await encryptName(subkeys, name);
      expect(await encryptPath(subkeys, name)).toBe(whole);
      expect(await encryptPath(subkeys, name, {})).toBe(whole);
      expect(await encryptPath(subkeys, `a/${name}/`, {})).toBe(
        `${await encryptName(subkeys, "a")}/${whole}/`,
      );
    }
  });
});

/** Name bytes and the expected segments at splitOver 255 ([marker, characters]); null: whole. */
const SPLIT_AT_255: [number, [string, number][] | null][] = [
  [131, null],
  [
    132,
    [
      ["0", 142],
      ["1", 114],
    ],
  ],
  [
    149,
    [
      ["0", 142],
      ["1", 142],
    ],
  ],
  [
    150,
    [
      ["0", 142],
      ["0", 142],
      ["1", 1],
    ],
  ],
  [
    255,
    [
      ["0", 142],
      ["0", 142],
      ["0", 142],
      ["1", 27],
    ],
  ],
];

describe("encryptPath with splitOver", () => {
  it.each(SPLIT_AT_255)("a %i-byte name at 255 gives %j (null: whole)", async (bytes, expected) => {
    const name = asciiName(bytes);
    expect(utf8(name).length).toBe(bytes);
    const whole = await encryptName(subkeys, name);
    const out = await encryptPath(subkeys, name, { splitOver: 255 });
    if (expected === null) {
      expect(out).toBe(whole);
      expect(out).toHaveLength(255);
      return;
    }
    expect(shapeOf(out)).toEqual(expected);
    for (const segment of out.split("/")) {
      expect(segment.length).toBeLessThanOrEqual(LONG_NAME_SEGMENT);
    }
    expect(joinedOf(out)).toBe(whole);
    expect(out).toBe(splitStoredName(whole).join("/"));
  });

  it("the split form does not depend on the limit", async () => {
    const name300 = asciiName(300);
    const at255 = await encryptPath(subkeys, name300, { splitOver: 255 });
    const at400 = await encryptPath(subkeys, name300, { splitOver: 400 });
    expect(at255).toContain("/");
    expect(at400).toBe(at255);
    expect(await encryptPath(subkeys, name300, { splitOver: 1000 })).toBe(
      await encryptName(subkeys, name300),
    );
    const at1000 = await encryptPath(subkeys, asciiName(598), { splitOver: 1000 });
    expect(at1000.split("/")).toHaveLength(8);
    // 597 bytes is exactly 1,000 characters: whole at 1,000.
    const name597 = asciiName(597);
    expect(await encryptPath(subkeys, name597, { splitOver: 1000 })).toBe(
      await encryptName(subkeys, name597),
    );
  });

  it("a path mixing whole and split names round-trips; empty segments are kept", async () => {
    const folder = asciiName(200);
    const file = `${asciiName(290)}.txt`;
    const a = await encryptName(subkeys, "a");
    const folderSplit = splitStoredName(await encryptName(subkeys, folder)).join("/");
    const fileSplit = splitStoredName(await encryptName(subkeys, file)).join("/");

    const path = `a/${folder}/${file}`;
    const enc = await encryptPath(subkeys, path, { splitOver: 255 });
    expect(enc).toBe(`${a}/${folderSplit}/${fileSplit}`);
    expect(await decryptPath(subkeys, enc)).toBe(path);

    const odd = `/${folder}//a/${file}/`;
    const encOdd = await encryptPath(subkeys, odd, { splitOver: 255 });
    expect(encOdd).toBe(`/${folderSplit}//${a}/${fileSplit}/`);
    expect(await decryptPath(subkeys, encOdd)).toBe(odd);
  });

  it("the whole form and the split form of one name both decrypt to it", async () => {
    const name = asciiName(180);
    const whole = await encryptPath(subkeys, name);
    const split = await encryptPath(subkeys, name, { splitOver: 143 });
    expect(split).not.toBe(whole);
    expect(await decryptPath(subkeys, whole)).toBe(name);
    expect(await decryptPath(subkeys, split)).toBe(name);
    expect(await decryptName(subkeys, whole)).toBe(name);
    expect(await decryptName(subkeys, split)).toBe(name);
  });

  it.each([143, 255, 1000])(
    "seeded random names of 1 to 700 bytes round-trip at limit %i",
    async (limit) => {
      const rng = mulberry32(0x5eed0003 + limit);
      for (let i = 0; i < 120; i++) {
        const name = randomName(rng, 1, 700);
        const whole = await encryptName(subkeys, name);
        const path = `d/${name}`;
        const enc = await encryptPath(subkeys, path, { splitOver: limit });
        const storedName = enc.slice(enc.indexOf("/") + 1);
        if (whole.length > limit) {
          expect(storedName).toBe(splitStoredName(whole).join("/"));
          for (const segment of storedName.split("/")) {
            expect(segment.length).toBeLessThanOrEqual(LONG_NAME_SEGMENT);
          }
        } else {
          expect(storedName).toBe(whole);
        }
        expect(await decryptPath(subkeys, enc)).toBe(path);
        expect(await decryptName(subkeys, storedName)).toBe(name);
      }
    },
  );

  it.each([142, 0, 1.5, Number.NaN])("splitOver %d is a RangeError", async (splitOver) => {
    await expect(encryptPath(subkeys, "a", { splitOver })).rejects.toThrow(RangeError);
    await expect(encryptPath(subkeys, asciiName(300), { splitOver })).rejects.toThrow(RangeError);
  });

  it("splitOver 143 is accepted", async () => {
    expect(await encryptPath(subkeys, "report.pdf", { splitOver: 143 })).toBe(
      await encryptName(subkeys, "report.pdf"),
    );
    const name = asciiName(100); // 205 characters stored
    const enc = await encryptPath(subkeys, name, { splitOver: 143 });
    expect(shapeOf(enc)).toEqual([
      ["0", 142],
      ["1", 63],
    ]);
    expect(await decryptPath(subkeys, enc)).toBe(name);
  });
});

describe("splitStoredName", () => {
  it("is a RangeError for 142 characters or fewer", () => {
    expect(() => splitStoredName("")).toThrow(RangeError);
    expect(() => splitStoredName(alpha(1))).toThrow(RangeError);
    expect(() => splitStoredName(alpha(142))).toThrow(RangeError);
  });

  it("cuts 142-character pieces and a last piece of 1 to 142", () => {
    const s143 = alpha(143);
    expect(splitStoredName(s143)).toEqual([`0${s143.slice(0, 142)}`, `1${s143.slice(142)}`]);
    expect(splitStoredName(alpha(284)).map((s) => [s[0], s.length - 1])).toEqual([
      ["0", 142],
      ["1", 142],
    ]);
    expect(splitStoredName(alpha(285)).map((s) => [s[0], s.length - 1])).toEqual([
      ["0", 142],
      ["0", 142],
      ["1", 1],
    ]);
  });
});

describe("isPieceSegment", () => {
  it("is true only for 0 followed by exactly 142 alphabet characters", () => {
    expect(isPieceSegment(`0${alpha(142)}`)).toBe(true);
    for (let n = 0; n <= 300; n++) {
      if (n === 142) continue;
      expect(isPieceSegment(`0${alpha(n)}`), `0 + ${n}`).toBe(false);
    }
    expect(isPieceSegment(`1${alpha(142)}`)).toBe(false);
    expect(isPieceSegment(`a${alpha(142)}`)).toBe(false);
    expect(isPieceSegment(`0${alpha(141)}A`)).toBe(false);
    expect(isPieceSegment(`0${alpha(141)}1`)).toBe(false);
    expect(isPieceSegment(`0${alpha(141)}/`)).toBe(false);
  });

  it("is never true below the floor of MIN_PIECE_SEGMENT characters", () => {
    for (let length = 0; length < MIN_PIECE_SEGMENT; length++) {
      const segment = `0${alpha(Math.max(0, length - 1))}`.slice(0, length);
      expect(isPieceSegment(segment), `length ${length}`).toBe(false);
    }
  });
});

describe("decryptName with a group", () => {
  it("accepts a group joined with / and a whole name", async () => {
    const name = asciiName(255);
    const whole = await encryptName(subkeys, name);
    const group = splitStoredName(whole).join("/");
    expect(await decryptName(subkeys, group)).toBe(name);
    expect(await decryptName(subkeys, whole)).toBe(name);
  });

  it("any other string holding / is a FormatError", async () => {
    const a = await encryptName(subkeys, "a");
    const group = splitStoredName(await encryptName(subkeys, asciiName(255)));
    const joined = group.join("/");
    const bad = [
      "a/b",
      `${a}/${a}`,
      `/${joined}`,
      `${joined}/`,
      `${a}/${joined}`,
      `${joined}/${a}`,
      group.slice(0, -1).join("/"),
      [group[0]!, "", ...group.slice(1)].join("/"),
      "0abc/1def",
      "/",
    ];
    for (const stored of bad) {
      await expect(decryptName(subkeys, stored), stored.slice(0, 20)).rejects.toThrow(FormatError);
    }
  });
});

describe("decryptPath errors on stored names", () => {
  let long: string;
  let medium: string;
  let group: string[];
  let pieces: string[];
  let last: string;
  let a: string;

  beforeAll(async () => {
    long = await encryptName(subkeys, asciiName(255)); // 453 characters: 3 pieces and a last
    medium = await encryptName(subkeys, asciiName(60)); // 141 characters
    group = splitStoredName(long);
    pieces = group.slice(0, -1);
    last = group.at(-1)!;
    a = await encryptName(subkeys, "a");
  });

  it("the building blocks are what the cases assume", () => {
    expect(long).toHaveLength(453);
    expect(pieces).toHaveLength(3);
    for (const p of pieces) expect(isPieceSegment(p)).toBe(true);
    expect(last[0]).toBe("1");
    expect(medium).toHaveLength(141);
  });

  it.each([
    ["pieces with no last piece at the path end", () => pieces.join("/")],
    ["pieces with no last piece, a whole name next", () => `${pieces.join("/")}/${a}`],
    ["a lone last piece", () => last],
    ["a lone last piece after a whole name", () => `${a}/${last}`],
    ['"0"', () => "0"],
    ['"1"', () => "1"],
    // A cut whose joined name is canonical: only the length of the 0 segment rules out a group.
    [
      "a 0 segment of 100 characters before a 1…",
      () => `0${medium.slice(0, 99)}/1${medium.slice(99)}`,
    ],
    [
      "a 0 segment of 143 characters holding an upper-case letter",
      () => [`0${pieces[0]!.slice(1, 6)}Q${pieces[0]!.slice(7)}`, ...group.slice(1)].join("/"),
    ],
    ["an empty segment between a piece and its last piece", () => `${pieces.join("/")}//${last}`],
    ["0abc/1def", () => "0abc/1def"],
  ])("%s is a FormatError", async (_label, build) => {
    await expect(decryptPath(subkeys, build())).rejects.toThrow(FormatError);
  });

  it("a group whose joined name is not canonical base32 is a FormatError", async () => {
    // 453 characters carry 2265 bits: the last character holds one fill bit.
    const lastChar = long.at(-1)!;
    const flipped = BASE32_ALPHABET[BASE32_ALPHABET.indexOf(lastChar) ^ 0x01]!;
    const variant = `${long.slice(0, -1)}${flipped}`;
    expect(decodeBase32(variant)).toEqual(decodeBase32(long));
    const split = splitStoredName(variant).join("/");
    await expect(decryptPath(subkeys, split)).rejects.toThrow(FormatError);
    await expect(decryptName(subkeys, split)).rejects.toThrow(FormatError);
  });

  it("the negative vector bad-alphabet stays a FormatError", async () => {
    const v = negativeNameVectors.find((n) => n.name === "bad-alphabet");
    if (v === undefined) throw new Error("no bad-alphabet negative vector");
    const keys = await deriveSubkeys(VECTOR_MASTER);
    await expect(decryptName(keys, v.stored)).rejects.toThrow(FormatError);
    await expect(decryptPath(keys, v.stored)).rejects.toThrow(FormatError);
    await expect(decryptPath(keys, `${v.stored}/${v.stored}`)).rejects.toThrow(FormatError);
  });

  it("a tampered piece is an IntegrityError", async () => {
    const p1 = pieces[1]!;
    const c = p1[10]!;
    const other = BASE32_ALPHABET[(BASE32_ALPHABET.indexOf(c) + 1) % 32]!;
    const tampered = [pieces[0]!, `${p1.slice(0, 10)}${other}${p1.slice(11)}`, pieces[2]!, last];
    await expect(decryptPath(subkeys, tampered.join("/"))).rejects.toThrow(IntegrityError);
    await expect(decryptName(subkeys, tampered.join("/"))).rejects.toThrow(IntegrityError);
  });

  it("two different pieces swapped are an IntegrityError", async () => {
    expect(pieces[0]).not.toBe(pieces[1]);
    const swapped = [pieces[1]!, pieces[0]!, pieces[2]!, last].join("/");
    await expect(decryptPath(subkeys, `${a}/${swapped}`)).rejects.toThrow(IntegrityError);
  });
});

describe("storedPathNames, wholeStoredName, hasStoredNameShape", () => {
  let long: string;
  let medium: string;
  let mid: string;
  let group: string[];
  let joined: string;
  let a: string;

  beforeAll(async () => {
    long = await encryptName(subkeys, asciiName(255));
    medium = await encryptName(subkeys, asciiName(60)); // 141 characters
    mid = await encryptName(subkeys, asciiName(100)); // 205 characters
    group = splitStoredName(long);
    joined = group.join("/");
    a = await encryptName(subkeys, "a");
  });

  it('"a/<group>/b" is ["a", "<group>", "b"]', () => {
    expect(storedPathNames(`a/${joined}/b`)).toEqual(["a", joined, "b"]);
    expect(storedPathNames(`/${joined}//${joined}/`)).toEqual(["", joined, "", joined, ""]);
    expect(storedPathNames("")).toEqual([""]);
  });

  it.each([
    ["01-archive/photos"],
    ["0x/.ecs-versions"],
    ["0-inbox/.ecs-versions"],
    ["1-docs"],
    ["0abc/1def"],
  ])("%s is one name per segment", (path) => {
    expect(storedPathNames(path)).toEqual(path.split("/"));
  });

  it.each([62, 63, 64, 99, 100])(
    "a 0 segment of %i alphabet characters before a 1… is not grouped",
    (n) => {
      // The joined name is `medium`, canonical, and the 1… segment has the last-piece shape:
      // only the length of the 0 segment rules out a group.
      expect(hasStoredNameShape(medium)).toBe(true);
      const path = `0${medium.slice(0, n)}/1${medium.slice(n)}`;
      expect(path.split("/")[1]!.length).toBeLessThanOrEqual(LONG_NAME_SEGMENT);
      expect(storedPathNames(path)).toEqual(path.split("/"));
      expect(storedPathNames(`a/${path}/b`)).toEqual(["a", ...path.split("/"), "b"]);
      expect(hasStoredNameShape(path)).toBe(false);
    },
  );

  it("the same cut at 142 characters is a group (control for the cases above)", () => {
    const path = `0${mid.slice(0, 142)}/1${mid.slice(142)}`;
    expect(path).toBe(splitStoredName(mid).join("/"));
    expect(storedPathNames(path)).toEqual([path]);
    expect(hasStoredNameShape(path)).toBe(true);
  });

  it("pieces with no last piece are one name each", () => {
    const pieces = group.slice(0, -1);
    expect(storedPathNames(pieces.join("/"))).toEqual(pieces);
    expect(storedPathNames(`${pieces.join("/")}/${a}`)).toEqual([...pieces, a]);
  });

  it("a 143-character piece and a 1… whose joined name is not canonical are one name each", () => {
    // A joined name of 142 + 1 = 143 characters: 143 mod 8 = 7, but its last character carries
    // fill bits (143 * 5 = 715 bits, 3 of them fill); "7" sets them.
    const path = `0${alpha(142)}/17`;
    expect(storedPathNames(path)).toEqual(path.split("/"));
    // And a length no base32 string can have: 142 + 3 = 145 characters (145 mod 8 = 1).
    const path2 = `0${alpha(142)}/1abc`;
    expect(storedPathNames(path2)).toEqual(path2.split("/"));
  });

  it("a piece, an empty segment and a last piece are one name each", () => {
    const path = `${group.slice(0, -1).join("/")}//${group.at(-1)!}`;
    expect(storedPathNames(path)).toEqual(path.split("/"));
  });

  it("wholeStoredName gives the joined name of a group and a whole name itself", () => {
    expect(wholeStoredName(joined)).toBe(long);
    expect(wholeStoredName(long)).toBe(long);
    expect(wholeStoredName(a)).toBe(a);
    expect(wholeStoredName("photos")).toBe("photos");
  });

  it("wholeStoredName refuses a string holding / that is not a group", () => {
    expect(() => wholeStoredName("0abc/1def")).toThrow(FormatError);
    expect(() => wholeStoredName(`${a}/${a}`)).toThrow(FormatError);
  });

  it("hasStoredNameShape is true for a whole encrypted name and a group", () => {
    expect(hasStoredNameShape(a)).toBe(true);
    expect(hasStoredNameShape(long)).toBe(true);
    expect(hasStoredNameShape(joined)).toBe(true);
  });

  it("hasStoredNameShape is false, never a throw, for anything else", () => {
    for (const name of [
      group[0]!,
      group.at(-1)!,
      group.slice(0, -1).join("/"),
      "0abc/1def",
      `${a}/${a}`,
      `/${joined}`,
      `${joined}/`,
      "report.pdf",
      "photos",
      "abcdefgh",
      a.toUpperCase(),
      "",
      "/",
      "0",
      "1",
    ]) {
      expect(hasStoredNameShape(name), name.slice(0, 20)).toBe(false);
    }
  });
});
