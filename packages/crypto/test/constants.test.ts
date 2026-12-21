import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import * as constants from "../src/constants.js";
import * as api from "../src/index.js";
import * as filekey from "../src/filekey.js";
import * as header from "../src/header.js";
import * as keys from "../src/keys.js";
import * as sizes from "../src/sizes.js";

describe("format constants", () => {
  it("match the spec", () => {
    expect({ ...constants }).toEqual({
      MASTER_KEY_LENGTH: 32,
      KEY_ID_LENGTH: 8,
      HEADER_LENGTH: 96,
      HEADER_HASH_LENGTH: 32,
      TAG_LENGTH: 16,
      FILE_KEY_LENGTH: 32,
      WRAP_IV_LENGTH: 12,
      WRAPPED_FILE_KEY_LENGTH: 60,
      NONCE_PREFIX_LENGTH: 8,
      CHUNK_NONCE_LENGTH: 12,
      DEFAULT_CHUNK_SIZE: 1_048_576,
      MIN_CHUNK_SIZE: 16,
      MAX_CHUNK_SIZE: 4_194_304,
    });
  });

  it("are re-exported unchanged from their public modules", () => {
    expect(sizes.DEFAULT_CHUNK_SIZE).toBe(constants.DEFAULT_CHUNK_SIZE);
    expect(sizes.MIN_CHUNK_SIZE).toBe(constants.MIN_CHUNK_SIZE);
    expect(sizes.MAX_CHUNK_SIZE).toBe(constants.MAX_CHUNK_SIZE);
    expect(sizes.TAG_LENGTH).toBe(constants.TAG_LENGTH);
    expect(header.HEADER_LENGTH).toBe(constants.HEADER_LENGTH);
    expect(header.WRAPPED_FILE_KEY_LENGTH).toBe(constants.WRAPPED_FILE_KEY_LENGTH);
    expect(filekey.FILE_KEY_LENGTH).toBe(constants.FILE_KEY_LENGTH);
    expect(keys.MASTER_KEY_LENGTH).toBe(constants.MASTER_KEY_LENGTH);
    // Plain copies of the two namespaces, read by name below.
    const fromApi: Record<string, unknown> = { ...api };
    const fromConstants: Record<string, unknown> = { ...constants };
    for (const name of [
      "DEFAULT_CHUNK_SIZE",
      "MIN_CHUNK_SIZE",
      "MAX_CHUNK_SIZE",
      "TAG_LENGTH",
      "HEADER_LENGTH",
      "WRAPPED_FILE_KEY_LENGTH",
      "FILE_KEY_LENGTH",
      "MASTER_KEY_LENGTH",
    ] as const) {
      expect(fromApi[name]).toBe(fromConstants[name]);
    }
  });

  it("live in a leaf module that imports nothing", () => {
    const source = readFileSync(new URL("../src/constants.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bimport\s*\(/);
    expect(source).not.toMatch(/\bfrom\s+["']/);
  });
});
