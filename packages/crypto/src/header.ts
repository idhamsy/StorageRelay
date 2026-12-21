import { concat, readU32be, readU64be, u32be, u64be, utf8 } from "./bytes.js";
import {
  HEADER_LENGTH,
  KEY_ID_LENGTH,
  NONCE_PREFIX_LENGTH,
  WRAPPED_FILE_KEY_LENGTH,
} from "./constants.js";
import { FormatError } from "./errors.js";
import { assertChunkSize } from "./sizes.js";

export { HEADER_LENGTH, WRAPPED_FILE_KEY_LENGTH } from "./constants.js";
export const MAGIC = utf8("ECS1");

// Private copy so a caller mutating the exported constant cannot change the format.
const MAGIC_BYTES = MAGIC.slice();

const VERSION = 1;
const RESERVED_LENGTH = 3;

// Byte offsets (spec section 5.2).
const OFF_VERSION = 4;
const OFF_KEY_ID = 5;
const OFF_CHUNK_SIZE = 13;
const OFF_NONCE_PREFIX = 17;
const OFF_WRAPPED_FILE_KEY = 25;
const OFF_PLAINTEXT_SIZE = 85;
const OFF_RESERVED = 93;

export interface FileHeader {
  readonly version: 1;
  readonly keyId: Uint8Array; // 8
  readonly chunkSize: number;
  readonly noncePrefix: Uint8Array; // 8
  readonly wrappedFileKey: Uint8Array; // 60
  readonly plaintextSize: number;
}

function checkLength(name: string, b: Uint8Array, length: number): void {
  if (b.length !== length) {
    throw new FormatError(`${name} must be ${length} bytes, got ${b.length}`);
  }
}

export function encodeHeader(h: FileHeader): Uint8Array {
  if (h.version !== VERSION) throw new FormatError(`unsupported version: ${h.version}`);
  checkLength("keyId", h.keyId, KEY_ID_LENGTH);
  checkLength("noncePrefix", h.noncePrefix, NONCE_PREFIX_LENGTH);
  checkLength("wrappedFileKey", h.wrappedFileKey, WRAPPED_FILE_KEY_LENGTH);
  assertChunkSize(h.chunkSize);
  // Field lengths are validated above, so this is exactly HEADER_LENGTH bytes.
  return concat(
    MAGIC_BYTES,
    Uint8Array.of(VERSION),
    h.keyId,
    u32be(h.chunkSize),
    h.noncePrefix,
    h.wrappedFileKey,
    u64be(h.plaintextSize),
    new Uint8Array(RESERVED_LENGTH),
  );
}

export function decodeHeader(b: Uint8Array): FileHeader {
  checkLength("header", b, HEADER_LENGTH);
  for (let i = 0; i < MAGIC_BYTES.length; i++) {
    if (b[i] !== MAGIC_BYTES[i]) throw new FormatError("bad magic: not an ECS1 file");
  }
  const version = b[OFF_VERSION];
  if (version !== VERSION) throw new FormatError(`unsupported version: ${version}`);
  for (let i = OFF_RESERVED; i < HEADER_LENGTH; i++) {
    if (b[i] !== 0) throw new FormatError("reserved header bytes must be zero");
  }
  const chunkSize = readU32be(b, OFF_CHUNK_SIZE);
  assertChunkSize(chunkSize);
  return {
    version: VERSION,
    keyId: b.slice(OFF_KEY_ID, OFF_KEY_ID + KEY_ID_LENGTH),
    chunkSize,
    noncePrefix: b.slice(OFF_NONCE_PREFIX, OFF_NONCE_PREFIX + NONCE_PREFIX_LENGTH),
    wrappedFileKey: b.slice(OFF_WRAPPED_FILE_KEY, OFF_WRAPPED_FILE_KEY + WRAPPED_FILE_KEY_LENGTH),
    plaintextSize: readU64be(b, OFF_PLAINTEXT_SIZE),
  };
}

export async function headerHash(encoded: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded.slice());
  return new Uint8Array(digest);
}
