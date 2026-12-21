import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import {
  MAGIC,
  NAME_AAD,
  decodeHeader,
  decryptName,
  deriveSubkeys,
  encodeHeader,
  encryptName,
  fromBase64,
  fromHex,
  hex,
  type Subkeys,
} from "../src/index.js";

// The exported MAGIC and NAME_AAD arrays are informational. Mutating them must not change what
// the library writes or accepts: internals use private copies taken at module init.

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/ecs1-vectors.json", import.meta.url), "utf8"),
) as {
  master_key_b64: string;
  files: { ciphertext_hex: string; chunk_size: number }[];
  names: { plaintext: string; stored: string }[];
};

/** Runs fn with every byte of `bytes` flipped, then restores the original contents. */
async function withMutated(bytes: Uint8Array, fn: () => Promise<void> | void): Promise<void> {
  const original = bytes.slice();
  for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! ^ 0xff;
  try {
    await fn();
  } finally {
    bytes.set(original);
  }
}

describe("MAGIC export", () => {
  const header = fromHex(vectors.files[0]!.ciphertext_hex).slice(0, 96);

  it("mutating it changes neither decodeHeader nor encodeHeader", async () => {
    await withMutated(MAGIC, () => {
      expect(hex(MAGIC)).not.toBe("45435331");
      const parsed = decodeHeader(header);
      expect(parsed.chunkSize).toBe(vectors.files[0]!.chunk_size);
      expect(hex(encodeHeader(parsed))).toBe(hex(header));
    });
    expect(hex(MAGIC)).toBe("45435331");
  });
});

describe("NAME_AAD export", () => {
  let subkeys: Subkeys;
  beforeAll(async () => {
    subkeys = await deriveSubkeys(fromBase64(vectors.master_key_b64));
  });

  it("mutating it changes neither encryptName nor decryptName", async () => {
    await withMutated(NAME_AAD, async () => {
      expect(new TextDecoder().decode(NAME_AAD)).not.toBe("ecs/name/v1");
      for (const v of vectors.names) {
        expect(await encryptName(subkeys, v.plaintext)).toBe(v.stored);
        expect(await decryptName(subkeys, v.stored)).toBe(v.plaintext);
      }
    });
    expect(new TextDecoder().decode(NAME_AAD)).toBe("ecs/name/v1");
  });
});
