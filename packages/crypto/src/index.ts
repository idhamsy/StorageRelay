export const VERSION = 1 as const;

export { FormatError, IntegrityError, KeyError } from "./errors.js";
export {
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
} from "./bytes.js";
export { decodeBase32, encodeBase32 } from "./base32.js";
export { MASTER_KEY_LENGTH, deriveSubkeys, fingerprintOf, importMasterKey, keyId } from "./keys.js";
export type { Subkeys } from "./keys.js";
export {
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
} from "./sizes.js";
export {
  HEADER_LENGTH,
  MAGIC,
  WRAPPED_FILE_KEY_LENGTH,
  decodeHeader,
  encodeHeader,
  headerHash,
} from "./header.js";
export type { FileHeader } from "./header.js";
export {
  FILE_KEY_AAD,
  FILE_KEY_LENGTH,
  generateFileKey,
  importFileKey,
  unwrapFileKey,
  wrapFileKey,
} from "./filekey.js";
export { chunkAad, chunkNonce, decryptChunk, encryptChunk } from "./chunk.js";
export {
  encryptFile,
  encryptRange,
  prepareFile,
  rangeCiphertextSize,
  restoreFilePlan,
  serializeFilePlan,
} from "./encrypt.js";
export type { FilePlan, PrepareOptions, RangeOptions, SerializedFilePlan } from "./encrypt.js";
export { createDecryptStream, decryptRange, openFile, readHeader } from "./decrypt.js";
export type { DecryptResult, OpenedFile } from "./decrypt.js";
export {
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
} from "./names.js";
