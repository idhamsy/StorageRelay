import { describe, it, expect } from "vitest";
import {
  HEADER_LENGTH,
  MAGIC,
  WRAPPED_FILE_KEY_LENGTH,
  decodeHeader,
  encodeHeader,
  headerHash,
  type FileHeader,
} from "../src/header.js";
import { MAX_CHUNK_SIZE, MIN_CHUNK_SIZE } from "../src/constants.js";
import { FormatError } from "../src/errors.js";
import { fromHex, hex } from "../src/bytes.js";

const h: FileHeader = {
  version: 1,
  keyId: fromHex("0001020304050607"),
  chunkSize: 32,
  noncePrefix: fromHex("1011121314151617"),
  wrappedFileKey: new Uint8Array(60).fill(0xaa),
  plaintextSize: 2 ** 40 + 5,
};

function mutated(b: Uint8Array, at: number, value: number): Uint8Array {
  const copy = b.slice();
  copy[at] = value;
  return copy;
}

describe("header constants", () => {
  it("match the spec", () => {
    expect(HEADER_LENGTH).toBe(96);
    expect(hex(MAGIC)).toBe("45435331");
    expect(WRAPPED_FILE_KEY_LENGTH).toBe(60);
  });
});

describe("encodeHeader", () => {
  const b = encodeHeader(h);

  it("produces exactly 96 bytes starting with magic and version", () => {
    expect(b.length).toBe(96);
    expect(hex(b.subarray(0, 5))).toBe("4543533101");
  });

  it("places every field at its spec offset", () => {
    expect(hex(b.subarray(5, 13))).toBe("0001020304050607");
    expect(hex(b.subarray(13, 17))).toBe("00000020");
    expect(hex(b.subarray(17, 25))).toBe("1011121314151617");
    expect(b.subarray(25, 85)).toEqual(new Uint8Array(60).fill(0xaa));
    expect(hex(b.subarray(85, 93))).toBe("0000010000000005");
  });

  it("zeroes the reserved bytes 93-95", () => {
    expect([...b.subarray(93, 96)]).toEqual([0, 0, 0]);
  });

  it("rejects malformed fields", () => {
    expect(() => encodeHeader({ ...h, keyId: new Uint8Array(7) })).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, noncePrefix: new Uint8Array(9) })).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, wrappedFileKey: new Uint8Array(59) })).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, chunkSize: 15 })).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, plaintextSize: -1 })).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, version: 2 as 1 })).toThrow(FormatError);
  });
});

describe("decodeHeader", () => {
  const b = encodeHeader(h);

  it("round-trips", () => {
    expect(decodeHeader(encodeHeader(h))).toEqual(h);
  });

  it("returns fields that do not alias the input", () => {
    const input = b.slice();
    const d = decodeHeader(input);
    input.fill(0);
    expect(d).toEqual(h);
  });

  it("rejects bad magic", () => {
    expect(() => decodeHeader(mutated(b, 0, b[0]! ^ 0xff))).toThrow(FormatError);
  });

  it("rejects version 2", () => {
    expect(() => decodeHeader(mutated(b, 4, 2))).toThrow(FormatError);
  });

  it.each([93, 94, 95])("rejects a non-zero reserved byte at %i", (at) => {
    expect(() => decodeHeader(mutated(b, at, 1))).toThrow(FormatError);
  });

  it("rejects chunk size 0", () => {
    const bad = b.slice();
    bad.set([0, 0, 0, 0], 13);
    expect(() => decodeHeader(bad)).toThrow(FormatError);
  });

  it("accepts exactly the chunk sizes in [MIN_CHUNK_SIZE, MAX_CHUNK_SIZE]", () => {
    const withChunkSize = (n: number) => {
      const out = b.slice();
      new DataView(out.buffer).setUint32(13, n, false);
      return out;
    };
    expect(() => decodeHeader(withChunkSize(MIN_CHUNK_SIZE - 1))).toThrow(FormatError);
    expect(() => decodeHeader(withChunkSize(MAX_CHUNK_SIZE + 1))).toThrow(FormatError);
    expect(decodeHeader(withChunkSize(MIN_CHUNK_SIZE)).chunkSize).toBe(MIN_CHUNK_SIZE);
    expect(decodeHeader(withChunkSize(MAX_CHUNK_SIZE)).chunkSize).toBe(MAX_CHUNK_SIZE);
  });

  it("rejects chunk sizes above 4 MiB (4,194,304) on decode and encode", () => {
    const withChunkSize = (n: number) => {
      const out = b.slice();
      new DataView(out.buffer).setUint32(13, n, false);
      return out;
    };
    expect(decodeHeader(withChunkSize(4_194_304)).chunkSize).toBe(4_194_304);
    expect(() => decodeHeader(withChunkSize(4_194_305))).toThrow(FormatError);
    expect(() => decodeHeader(withChunkSize(67_108_864))).toThrow(FormatError);
    expect(() => encodeHeader({ ...h, chunkSize: 4_194_305 })).toThrow(FormatError);
  });

  it("rejects inputs that are not exactly 96 bytes", () => {
    expect(() => decodeHeader(b.subarray(0, 95))).toThrow(FormatError);
    expect(() => decodeHeader(new Uint8Array(97))).toThrow(FormatError);
    expect(() => decodeHeader(new Uint8Array(0))).toThrow(FormatError);
  });
});

describe("headerHash", () => {
  const b = encodeHeader(h);

  it("is 32 bytes and deterministic", async () => {
    const d = await headerHash(b);
    expect(d.length).toBe(32);
    expect(await headerHash(b.slice())).toEqual(d);
  });

  it("changes when any byte changes", async () => {
    const base = hex(await headerHash(b));
    for (let i = 0; i < b.length; i++) {
      expect(hex(await headerHash(mutated(b, i, b[i]! ^ 0x01)))).not.toBe(base);
    }
  });
});
