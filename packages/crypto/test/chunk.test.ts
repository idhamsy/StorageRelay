import { describe, it, expect } from "vitest";
import { chunkAad, chunkNonce, decryptChunk, encryptChunk } from "../src/chunk.js";
import { importFileKey } from "../src/filekey.js";
import { hex } from "../src/bytes.js";
import { FormatError, IntegrityError } from "../src/errors.js";

const prefix = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
const hash = new Uint8Array(32).fill(0xab);
const fileKey = () => importFileKey(new Uint8Array(32).fill(5));

function plaintextOf(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 7) & 0xff);
}

describe("chunkNonce", () => {
  it("is prefix || u32be(index)", () => {
    const n = chunkNonce(prefix, 258);
    expect(n.length).toBe(12);
    expect(hex(n)).toBe("0102030405060708" + "00000102");
  });

  it("rejects a prefix that is not 8 bytes", () => {
    expect(() => chunkNonce(new Uint8Array(7), 0)).toThrow(FormatError);
  });

  it("rejects an out-of-range or non-integer index", () => {
    expect(() => chunkNonce(prefix, -1)).toThrow(FormatError);
    expect(() => chunkNonce(prefix, 2 ** 32)).toThrow(FormatError);
    expect(() => chunkNonce(prefix, 1.5)).toThrow(FormatError);
  });
});

describe("chunkAad", () => {
  it("is 37 bytes with the last byte 1 iff isLast", () => {
    const last = chunkAad(hash, 3, true);
    const notLast = chunkAad(hash, 3, false);
    expect(last.length).toBe(37);
    expect(notLast.length).toBe(37);
    expect(last[36]).toBe(1);
    expect(notLast[36]).toBe(0);
    expect(hex(last)).toBe(`${"ab".repeat(32)}0000000301`);
  });

  it("rejects a header hash that is not 32 bytes", () => {
    expect(() => chunkAad(new Uint8Array(31), 0, false)).toThrow(FormatError);
  });

  it("rejects an out-of-range index", () => {
    expect(() => chunkAad(hash, 2 ** 32, false)).toThrow(FormatError);
  });
});

describe("encryptChunk / decryptChunk", () => {
  for (const length of [0, 1, 31, 32]) {
    it(`round-trips a ${length}-byte plaintext`, async () => {
      const key = await fileKey();
      const pt = plaintextOf(length);
      const ct = await encryptChunk(key, prefix, hash, 0, true, pt);
      expect(ct.length).toBe(length + 16);
      expect(await decryptChunk(key, prefix, hash, 0, true, ct)).toEqual(pt);
    });
  }

  it("encrypts and decrypts exactly the bytes of a subarray view", async () => {
    const key = await fileKey();
    const backing = plaintextOf(64);
    const view = backing.subarray(8, 40);
    const fromCopy = await encryptChunk(key, prefix, hash, 0, true, view.slice());
    const fromView = await encryptChunk(key, prefix, hash, 0, true, view);
    expect(fromView).toEqual(fromCopy);
    expect(backing).toEqual(plaintextOf(64));

    const sealedBacking = new Uint8Array(fromCopy.length + 10).fill(0xee);
    sealedBacking.set(fromCopy, 5);
    const sealedView = sealedBacking.subarray(5, 5 + fromCopy.length);
    expect(await decryptChunk(key, prefix, hash, 0, true, sealedView)).toEqual(view.slice());
  });

  it("throws IntegrityError when decrypted with index+1", async () => {
    const key = await fileKey();
    const ct = await encryptChunk(key, prefix, hash, 4, false, plaintextOf(32));
    await expect(decryptChunk(key, prefix, hash, 5, false, ct)).rejects.toThrow(IntegrityError);
  });

  it("throws IntegrityError when isLast is flipped", async () => {
    const key = await fileKey();
    const ct = await encryptChunk(key, prefix, hash, 4, false, plaintextOf(32));
    await expect(decryptChunk(key, prefix, hash, 4, true, ct)).rejects.toThrow(IntegrityError);
  });

  it("throws IntegrityError with a different headerHash", async () => {
    const key = await fileKey();
    const ct = await encryptChunk(key, prefix, hash, 4, false, plaintextOf(32));
    const other = new Uint8Array(32).fill(0xcd);
    await expect(decryptChunk(key, prefix, other, 4, false, ct)).rejects.toThrow(IntegrityError);
  });

  it("throws IntegrityError when a ciphertext byte is flipped", async () => {
    const key = await fileKey();
    const ct = await encryptChunk(key, prefix, hash, 4, false, plaintextOf(32));
    ct[0]! ^= 0x01;
    await expect(decryptChunk(key, prefix, hash, 4, false, ct)).rejects.toThrow(IntegrityError);
  });

  it("throws IntegrityError on a 15-byte ciphertext", async () => {
    const key = await fileKey();
    await expect(
      decryptChunk(key, prefix, hash, 0, true, new Uint8Array(15)),
    ).rejects.toThrow(IntegrityError);
  });

  it("rejects malformed nonce prefix or header hash with FormatError", async () => {
    const key = await fileKey();
    const pt = plaintextOf(4);
    await expect(
      encryptChunk(key, new Uint8Array(9), hash, 0, true, pt),
    ).rejects.toThrow(FormatError);
    await expect(
      decryptChunk(key, prefix, new Uint8Array(16), 0, true, new Uint8Array(20)),
    ).rejects.toThrow(FormatError);
  });
});
