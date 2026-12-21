import { concat, u32be } from "./bytes.js";
import { HEADER_HASH_LENGTH, NONCE_PREFIX_LENGTH, TAG_LENGTH } from "./constants.js";
import { FormatError, IntegrityError } from "./errors.js";

const TAG_BITS = TAG_LENGTH * 8;

function checkLength(name: string, b: Uint8Array, length: number): void {
  if (b.length !== length) {
    throw new FormatError(`${name} must be ${length} bytes, got ${b.length}`);
  }
}

/** 12-byte nonce = noncePrefix(8) || u32be(index). */
export function chunkNonce(noncePrefix: Uint8Array, index: number): Uint8Array {
  checkLength("noncePrefix", noncePrefix, NONCE_PREFIX_LENGTH);
  return concat(noncePrefix, u32be(index));
}

/** 37-byte AAD = headerHash(32) || u32be(index) || u8(isLast ? 1 : 0). */
export function chunkAad(headerHash: Uint8Array, index: number, isLast: boolean): Uint8Array {
  checkLength("headerHash", headerHash, HEADER_HASH_LENGTH);
  return concat(headerHash, u32be(index), Uint8Array.of(isLast ? 1 : 0));
}

/**
 * WebCrypto copies (and honours the byteOffset/length of) any ArrayBufferView it is given. The
 * cast only narrows TypeScript's Uint8Array<ArrayBufferLike> to the BufferSource it accepts.
 */
function asBufferSource(b: Uint8Array): Uint8Array<ArrayBuffer> {
  return b as Uint8Array<ArrayBuffer>;
}

function gcmParams(
  noncePrefix: Uint8Array,
  headerHash: Uint8Array,
  index: number,
  isLast: boolean,
): AesGcmParams {
  return {
    name: "AES-GCM",
    iv: new Uint8Array(chunkNonce(noncePrefix, index)),
    additionalData: new Uint8Array(chunkAad(headerHash, index, isLast)),
    tagLength: TAG_BITS,
  };
}

/** Encrypts one chunk; returns plaintext.length + 16 bytes (ciphertext || tag). */
export async function encryptChunk(
  fileKey: CryptoKey,
  noncePrefix: Uint8Array,
  headerHash: Uint8Array,
  index: number,
  isLast: boolean,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const params = gcmParams(noncePrefix, headerHash, index, isLast);
  // WebCrypto copies its input, so a view (e.g. a subarray of a larger piece) is passed as is.
  const sealed = await globalThis.crypto.subtle.encrypt(params, fileKey, asBufferSource(plaintext));
  return new Uint8Array(sealed);
}

/** Decrypts one chunk. IntegrityError on any authentication failure or a too-short input. */
export async function decryptChunk(
  fileKey: CryptoKey,
  noncePrefix: Uint8Array,
  headerHash: Uint8Array,
  index: number,
  isLast: boolean,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  const params = gcmParams(noncePrefix, headerHash, index, isLast);
  if (ciphertext.length < TAG_LENGTH) {
    throw new IntegrityError(`chunk ${index} failed authentication (too short)`);
  }
  let opened: ArrayBuffer;
  try {
    opened = await globalThis.crypto.subtle.decrypt(params, fileKey, asBufferSource(ciphertext));
  } catch (cause) {
    // WebCrypto's OperationError carries no key material; keep it for diagnostics.
    throw new IntegrityError(`chunk ${index} failed authentication`, { cause });
  }
  return new Uint8Array(opened);
}
