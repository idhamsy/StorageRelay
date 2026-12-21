import { describe, it, expect } from "vitest";
import {
  concat,
  constantTimeEqual,
  fromBase64,
  fromHex,
  fromUtf8,
  hex,
  readU32be,
  readU64be,
  toBase64,
  u32be,
  u64be,
  utf8,
} from "../src/bytes.js";
import { FormatError, IntegrityError, KeyError } from "../src/errors.js";

describe("errors", () => {
  it("each error class sets name to its class name", () => {
    expect(new FormatError("x").name).toBe("FormatError");
    expect(new IntegrityError("x").name).toBe("IntegrityError");
    expect(new KeyError("x").name).toBe("KeyError");
    expect(new FormatError("x")).toBeInstanceOf(Error);
  });
});

describe("integers", () => {
  it("u32be encodes big-endian", () => {
    expect(Array.from(u32be(0x01020304))).toEqual([1, 2, 3, 4]);
  });

  it("u32be rejects values outside [0, 2^32)", () => {
    expect(() => u32be(2 ** 32)).toThrow(FormatError);
    expect(() => u32be(-1)).toThrow(FormatError);
    expect(() => u32be(1.5)).toThrow(FormatError);
  });

  it("readU32be reads at an offset", () => {
    const b = concat(new Uint8Array([9]), u32be(0xfffffffe));
    expect(readU32be(b, 1)).toBe(0xfffffffe);
  });

  it("u64be round-trips the largest safe integer through readU64be", () => {
    const b = u64be(2 ** 53 - 1);
    expect(b.length).toBe(8);
    expect(readU64be(b, 0)).toBe(2 ** 53 - 1);
  });

  it("u64be rejects unsafe or negative values", () => {
    expect(() => u64be(2 ** 53)).toThrow(FormatError);
    expect(() => u64be(-1)).toThrow(FormatError);
  });

  it("readU64be rejects values above MAX_SAFE_INTEGER", () => {
    const b = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(() => readU64be(b, 0)).toThrow(FormatError);
  });
});

describe("utf8", () => {
  it("round-trips text", () => {
    expect(fromUtf8(utf8("héllo ✓"))).toBe("héllo ✓");
  });

  it("fromUtf8 keeps a leading BOM (exact decoding)", () => {
    const bytes = utf8("\uFEFFx");
    expect(Array.from(bytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(fromUtf8(bytes)).toBe("\uFEFFx");
  });

  it("fromUtf8 throws FormatError on invalid UTF-8", () => {
    expect(() => fromUtf8(new Uint8Array([0xff]))).toThrow(FormatError);
  });
});

describe("hex", () => {
  it("round-trips bytes", () => {
    expect(hex(new Uint8Array([0x00, 0x0f, 0xab]))).toBe("000fab");
    expect(Array.from(fromHex("000fab"))).toEqual([0x00, 0x0f, 0xab]);
  });
});

describe("constantTimeEqual", () => {
  it("compares contents", () => {
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
  });

  it("is false for different lengths", () => {
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false);
  });
});

describe("base64", () => {
  it("round-trips standard padded base64", () => {
    expect(toBase64(fromBase64("AAECAw=="))).toBe("AAECAw==");
    expect(Array.from(fromBase64("AAECAw=="))).toEqual([0, 1, 2, 3]);
  });

  it("fromBase64 throws FormatError on invalid input", () => {
    expect(() => fromBase64("AA-_")).toThrow(FormatError);
    expect(() => fromBase64("A")).toThrow(FormatError);
  });
});
