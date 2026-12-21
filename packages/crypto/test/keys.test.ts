import { describe, it, expect } from "vitest";
import {
  MASTER_KEY_LENGTH,
  deriveSubkeys,
  fingerprintOf,
  importMasterKey,
  keyId,
} from "../src/keys.js";
import { toBase64 } from "../src/bytes.js";
import { KeyError } from "../src/errors.js";

function keyOf(fill: number): Uint8Array {
  return new Uint8Array(MASTER_KEY_LENGTH).fill(fill);
}

describe("importMasterKey", () => {
  it("rejects a key that is not 32 bytes", () => {
    expect(() => importMasterKey("AAECAw==")).toThrow(KeyError);
  });

  it("rejects invalid base64 with KeyError", () => {
    expect(() => importMasterKey("not base64!")).toThrow(KeyError);
  });

  it("imports a 32-byte key", () => {
    const raw = keyOf(7);
    const imported = importMasterKey(toBase64(raw));
    expect(imported).toEqual(raw);
    expect(imported.length).toBe(32);
  });
});

describe("deriveSubkeys", () => {
  it("is deterministic for the same key", async () => {
    const a = await deriveSubkeys(keyOf(1));
    const b = await deriveSubkeys(keyOf(1));
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.keyId).toEqual(b.keyId);
  });

  it("gives different fingerprints for different keys", async () => {
    const a = await deriveSubkeys(keyOf(1));
    const b = await deriveSubkeys(keyOf(2));
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it("fingerprint is 16 lowercase hex chars", async () => {
    const s = await deriveSubkeys(keyOf(3));
    expect(s.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(s.keyId.length).toBe(8);
  });

  it("derived keys are non-extractable with the expected algorithms", async () => {
    const s = await deriveSubkeys(keyOf(4));
    expect(s.fileKeyWrapKey.extractable).toBe(false);
    expect(s.nameEncKey.extractable).toBe(false);
    expect(s.nameSivKey.extractable).toBe(false);
    expect(s.fileKeyWrapKey.algorithm.name).toBe("AES-GCM");
    expect(s.nameEncKey.algorithm.name).toBe("AES-GCM");
    expect(s.nameSivKey.algorithm.name).toBe("HMAC");
    expect([...s.fileKeyWrapKey.usages].sort()).toEqual(["decrypt", "encrypt"]);
    expect([...s.nameEncKey.usages].sort()).toEqual(["decrypt", "encrypt"]);
    expect(s.nameSivKey.usages).toEqual(["sign"]);
  });

  it("rejects a master key that is not 32 bytes", async () => {
    await expect(deriveSubkeys(new Uint8Array(16))).rejects.toThrow(KeyError);
  });

  it("file-key-wrap and name-enc keys are domain-separated", async () => {
    const s = await deriveSubkeys(keyOf(5));
    const iv = new Uint8Array(12);
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      s.fileKeyWrapKey,
      new Uint8Array([1, 2, 3]),
    );
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, s.fileKeyWrapKey, ct);
    expect(new Uint8Array(pt)).toEqual(new Uint8Array([1, 2, 3]));
    await expect(
      crypto.subtle.decrypt({ name: "AES-GCM", iv }, s.nameEncKey, ct),
    ).rejects.toThrow();
  });

  it("known answer: all-zero master key has fingerprint 66687aadf862bd77", async () => {
    const s = await deriveSubkeys(new Uint8Array(32));
    expect(s.fingerprint).toBe("66687aadf862bd77");
  });
});

describe("keyId and fingerprintOf", () => {
  it("keyId is the first 8 bytes of SHA-256 of the master key", async () => {
    const id = await keyId(new Uint8Array(32));
    expect(fingerprintOf(id)).toBe("66687aadf862bd77");
  });

  it("fingerprintOf is lowercase hex of the key id", () => {
    expect(fingerprintOf(new Uint8Array([0, 1, 0xab, 0xff, 0x10, 0x20, 0x30, 0x40]))).toBe(
      "0001abff10203040",
    );
  });
});
