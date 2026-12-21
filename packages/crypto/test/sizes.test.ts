import { describe, it, expect } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
  TAG_LENGTH,
  assertChunkSize,
  chunkCiphertextOffset,
  chunkCount,
  chunkPlaintextRange,
  ciphertextSize,
  plaintextSizeFromCiphertext,
} from "../src/sizes.js";
import { FormatError } from "../src/errors.js";

const CS = 32;

describe("constants", () => {
  it("match the spec", () => {
    expect(DEFAULT_CHUNK_SIZE).toBe(1_048_576);
    expect(MIN_CHUNK_SIZE).toBe(16);
    expect(MAX_CHUNK_SIZE).toBe(4 * 1_048_576);
    expect(MAX_CHUNK_SIZE).toBe(4_194_304);
    expect(TAG_LENGTH).toBe(16);
  });
});

describe("assertChunkSize", () => {
  it("rejects sizes below the minimum", () => {
    expect(() => assertChunkSize(15)).toThrow(FormatError);
    expect(() => assertChunkSize(0)).toThrow(FormatError);
  });

  it("rejects sizes above the maximum and non-integers", () => {
    expect(() => assertChunkSize(MAX_CHUNK_SIZE + 1)).toThrow(FormatError);
    expect(() => assertChunkSize(4_194_305)).toThrow(FormatError);
    // The pre-release 64 MiB maximum is too large for a 128 MB Worker isolate.
    expect(() => assertChunkSize(64 * 1_048_576)).toThrow(FormatError);
    expect(() => assertChunkSize(32.5)).toThrow(FormatError);
    expect(() => assertChunkSize(Number.NaN)).toThrow(FormatError);
  });

  it("accepts the default and both bounds", () => {
    expect(() => assertChunkSize(DEFAULT_CHUNK_SIZE)).not.toThrow();
    expect(() => assertChunkSize(MIN_CHUNK_SIZE)).not.toThrow();
    expect(() => assertChunkSize(MAX_CHUNK_SIZE)).not.toThrow();
  });
});

describe("chunkCount", () => {
  it.each([
    [0, 1],
    [1, 1],
    [32, 1],
    [33, 2],
    [64, 2],
    [65, 3],
  ])("chunkCount(%i, 32) = %i", (p, n) => {
    expect(chunkCount(p, CS)).toBe(n);
  });

  it("matches BigInt ceiling division for large sizes", () => {
    const sizes = [2 ** 40, 2 ** 40 + 5, 2 ** 52 + 1, Number.MAX_SAFE_INTEGER - 1];
    const chunkSizes = [MIN_CHUNK_SIZE, 1_000_003, DEFAULT_CHUNK_SIZE, 3 * 2 ** 20, MAX_CHUNK_SIZE];
    for (const p of sizes) {
      for (const c of chunkSizes) {
        const expected = Number((BigInt(p) + BigInt(c) - 1n) / BigInt(c));
        expect(chunkCount(p, c)).toBe(expected);
      }
    }
  });

  it("rejects negative, fractional and unsafe sizes", () => {
    expect(() => chunkCount(-1, CS)).toThrow(FormatError);
    expect(() => chunkCount(1.5, CS)).toThrow(FormatError);
    expect(() => chunkCount(2 ** 53, CS)).toThrow(FormatError);
  });
});

describe("ciphertextSize", () => {
  it("is header + one tag for an empty file", () => {
    expect(ciphertextSize(0, CS)).toBe(96 + 16);
  });

  it("adds one tag per chunk", () => {
    expect(ciphertextSize(33, CS)).toBe(96 + 33 + 32);
  });

  it("stays an exact safe integer for 2^40-byte files", () => {
    const c = ciphertextSize(2 ** 40, DEFAULT_CHUNK_SIZE);
    expect(Number.isSafeInteger(c)).toBe(true);
    expect(c).toBe(96 + 2 ** 40 + 16 * 2 ** 20);
  });
});

describe("plaintextSizeFromCiphertext", () => {
  it("inverts ciphertextSize for 0..200", () => {
    for (let n = 0; n <= 200; n++) {
      expect(plaintextSizeFromCiphertext(ciphertextSize(n, CS), CS)).toBe(n);
    }
  });

  it("inverts ciphertextSize at 2^40 + 5", () => {
    const p = 2 ** 40 + 5;
    const c = ciphertextSize(p, DEFAULT_CHUNK_SIZE);
    expect(Number.isSafeInteger(c)).toBe(true);
    expect(plaintextSizeFromCiphertext(c, DEFAULT_CHUNK_SIZE)).toBe(p);
  });

  it("rejects a ciphertext too short to hold header and one tag", () => {
    expect(() => plaintextSizeFromCiphertext(111, CS)).toThrow(FormatError);
  });

  it("accepts 128 bytes as a 16-byte plaintext", () => {
    expect(plaintextSizeFromCiphertext(128, CS)).toBe(16);
  });

  it("rejects a size no plaintext could produce", () => {
    // body 49 -> 2 chunks -> 17 bytes, but 17 bytes is only 1 chunk.
    expect(() => plaintextSizeFromCiphertext(145, CS)).toThrow(FormatError);
  });
});

describe("chunkPlaintextRange", () => {
  it("returns the short final chunk", () => {
    expect(chunkPlaintextRange(1, 33, CS)).toEqual({ start: 32, end: 33, isLast: true });
  });

  it("returns a full non-final chunk", () => {
    expect(chunkPlaintextRange(0, 33, CS)).toEqual({ start: 0, end: 32, isLast: false });
  });

  it("returns an empty single chunk for an empty file", () => {
    expect(chunkPlaintextRange(0, 0, CS)).toEqual({ start: 0, end: 0, isLast: true });
  });

  it("rejects an index past the last chunk", () => {
    expect(() => chunkPlaintextRange(2, 33, CS)).toThrow(FormatError);
    expect(() => chunkPlaintextRange(-1, 33, CS)).toThrow(FormatError);
  });
});

describe("chunkCiphertextOffset", () => {
  it("is header + index * (chunkSize + tag)", () => {
    expect(chunkCiphertextOffset(0, CS)).toBe(96);
    expect(chunkCiphertextOffset(1, CS)).toBe(96 + 48);
    expect(chunkCiphertextOffset(3, CS)).toBe(96 + 3 * 48);
  });

  it("is exact for large indices", () => {
    const off = chunkCiphertextOffset(2 ** 20, DEFAULT_CHUNK_SIZE);
    expect(Number.isSafeInteger(off)).toBe(true);
    expect(off).toBe(96 + 2 ** 20 * (DEFAULT_CHUNK_SIZE + 16));
  });
});
