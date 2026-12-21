import { describe, it, expect } from "vitest";
// Type-only exports: erased at runtime, listed here so a rename shows up in review.
import type {
  DecryptResult,
  FileHeader,
  FilePlan,
  OpenedFile,
  PrepareOptions,
  RangeOptions,
  SerializedFilePlan,
  Subkeys,
} from "../src/index.js";

/** The complete runtime public surface of @storagerelay/crypto, in default sort order. */
const EXPECTED_EXPORTS = [
  "DEFAULT_CHUNK_SIZE",
  "FILE_KEY_AAD",
  "FILE_KEY_LENGTH",
  "FormatError",
  "HEADER_LENGTH",
  "IntegrityError",
  "KeyError",
  "LONG_NAME_LAST",
  "LONG_NAME_PIECE",
  "LONG_NAME_SEGMENT",
  "MAGIC",
  "MASTER_KEY_LENGTH",
  "MAX_CHUNK_SIZE",
  "MIN_CHUNK_SIZE",
  "MIN_PIECE_SEGMENT",
  "NAME_AAD",
  "TAG_LENGTH",
  "VERSION",
  "WRAPPED_FILE_KEY_LENGTH",
  "assertChunkSize",
  "chunkAad",
  "chunkCiphertextOffset",
  "chunkCount",
  "chunkNonce",
  "chunkPlaintextRange",
  "ciphertextSize",
  "concat",
  "constantTimeEqual",
  "createDecryptStream",
  "decodeBase32",
  "decodeHeader",
  "decryptChunk",
  "decryptName",
  "decryptPath",
  "decryptRange",
  "deriveSubkeys",
  "encodeBase32",
  "encodeHeader",
  "encryptChunk",
  "encryptFile",
  "encryptName",
  "encryptPath",
  "encryptRange",
  "encryptedNameLength",
  "fingerprintOf",
  "fromBase64",
  "fromHex",
  "fromUtf8",
  "generateFileKey",
  "hasStoredNameShape",
  "headerHash",
  "hex",
  "importFileKey",
  "importMasterKey",
  "isPieceSegment",
  "keyId",
  "openFile",
  "plaintextSizeFromCiphertext",
  "prepareFile",
  "rangeCiphertextSize",
  "readHeader",
  "readU32be",
  "readU64be",
  "restoreFilePlan",
  "serializeFilePlan",
  "splitStoredName",
  "storedPathNames",
  "toBase64",
  "u32be",
  "u64be",
  "unwrapFileKey",
  "utf8",
  "wholeStoredName",
  "wrapFileKey",
];

type PublicTypes =
  | DecryptResult
  | FileHeader
  | FilePlan
  | OpenedFile
  | PrepareOptions
  | RangeOptions
  | SerializedFilePlan
  | Subkeys;

describe("public API", () => {
  it("the expected list is itself sorted (so the comparison below is order-exact)", () => {
    expect([...EXPECTED_EXPORTS].sort()).toEqual(EXPECTED_EXPORTS);
  });

  it("exports exactly the pinned runtime names", async () => {
    const api = await import("../src/index.js");
    expect(Object.keys(api).sort()).toEqual(EXPECTED_EXPORTS);
  });

  it("exports the format version", async () => {
    const { VERSION } = await import("../src/index.js");
    expect(VERSION).toBe(1);
  });

  it("type-only exports are importable", () => {
    const unused: PublicTypes[] = [];
    expect(unused).toEqual([]);
  });
});
