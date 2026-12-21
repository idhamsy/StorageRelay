import { describe, it, expect } from "vitest";
import {
  FILE_KEY_AAD,
  FILE_KEY_LENGTH,
  generateFileKey,
  importFileKey,
  unwrapFileKey,
  wrapFileKey,
} from "../src/filekey.js";
import { deriveSubkeys } from "../src/keys.js";
import { fromUtf8 } from "../src/bytes.js";
import { FormatError, IntegrityError } from "../src/errors.js";

const subkeysA = () => deriveSubkeys(new Uint8Array(32).fill(1));
const subkeysB = () => deriveSubkeys(new Uint8Array(32).fill(2));

function rawKey(): Uint8Array {
  return Uint8Array.from({ length: FILE_KEY_LENGTH }, (_, i) => i);
}

describe("constants", () => {
  it("pins the file key length and AAD", () => {
    expect(FILE_KEY_LENGTH).toBe(32);
    expect(fromUtf8(FILE_KEY_AAD)).toBe("ecs/v1/file-key");
  });
});

describe("generateFileKey", () => {
  it("returns 32 random bytes", () => {
    const a = generateFileKey();
    const b = generateFileKey();
    expect(a.length).toBe(32);
    expect(a).not.toEqual(b);
  });
});

describe("importFileKey", () => {
  it("imports a non-extractable AES-GCM key usable for encrypt and decrypt", async () => {
    const key = await importFileKey(rawKey());
    expect(key.algorithm.name).toBe("AES-GCM");
    expect(key.extractable).toBe(false);
    expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
  });

  it("rejects a raw key that is not 32 bytes", async () => {
    await expect(importFileKey(new Uint8Array(31))).rejects.toThrow(FormatError);
  });
});

describe("wrapFileKey / unwrapFileKey", () => {
  it("produces 60 bytes", async () => {
    const wrapped = await wrapFileKey(await subkeysA(), rawKey());
    expect(wrapped.length).toBe(60);
  });

  it("round-trips", async () => {
    const sk = await subkeysA();
    const raw = rawKey();
    expect(await unwrapFileKey(sk, await wrapFileKey(sk, raw))).toEqual(raw);
  });

  it("throws IntegrityError when unwrapped with a different master key", async () => {
    const wrapped = await wrapFileKey(await subkeysA(), rawKey());
    await expect(unwrapFileKey(await subkeysB(), wrapped)).rejects.toThrow(IntegrityError);
  });

  it("throws IntegrityError when any one of bytes 12-59 is flipped", async () => {
    const sk = await subkeysA();
    const wrapped = await wrapFileKey(sk, rawKey());
    for (let i = 12; i < 60; i++) {
      const tampered = wrapped.slice();
      tampered[i]! ^= 0x01;
      await expect(unwrapFileKey(sk, tampered), `byte ${i}`).rejects.toThrow(IntegrityError);
    }
  });

  it("throws FormatError on a 59-byte input", async () => {
    const sk = await subkeysA();
    const wrapped = await wrapFileKey(sk, rawKey());
    await expect(unwrapFileKey(sk, wrapped.subarray(0, 59))).rejects.toThrow(FormatError);
  });

  it("uses a random iv: two wraps of the same key differ", async () => {
    const sk = await subkeysA();
    const a = await wrapFileKey(sk, rawKey());
    const b = await wrapFileKey(sk, rawKey());
    expect(a).not.toEqual(b);
  });

  it("is deterministic with an explicit iv", async () => {
    const sk = await subkeysA();
    const iv = new Uint8Array(12).fill(9);
    const a = await wrapFileKey(sk, rawKey(), iv);
    const b = await wrapFileKey(sk, rawKey(), iv);
    expect(a).toEqual(b);
    expect(a.subarray(0, 12)).toEqual(iv);
  });

  it("rejects an explicit iv that is not 12 bytes", async () => {
    const sk = await subkeysA();
    await expect(wrapFileKey(sk, rawKey(), new Uint8Array(11))).rejects.toThrow(FormatError);
  });

  it("rejects a raw key that is not 32 bytes", async () => {
    const sk = await subkeysA();
    await expect(wrapFileKey(sk, new Uint8Array(16))).rejects.toThrow(FormatError);
  });
});
