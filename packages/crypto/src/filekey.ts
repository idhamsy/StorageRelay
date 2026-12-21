import { concat, utf8 } from "./bytes.js";
import {
  FILE_KEY_LENGTH,
  TAG_LENGTH,
  WRAP_IV_LENGTH as IV_LENGTH,
  WRAPPED_FILE_KEY_LENGTH,
} from "./constants.js";
import { FormatError, IntegrityError } from "./errors.js";
import type { Subkeys } from "./keys.js";

export { FILE_KEY_LENGTH } from "./constants.js";
export const FILE_KEY_AAD = utf8("ecs/v1/file-key");

const TAG_BITS = TAG_LENGTH * 8;
// Private copy so a caller mutating the exported constant cannot change the AAD.
const AAD = new Uint8Array(utf8("ecs/v1/file-key"));

function checkRawLength(raw: Uint8Array): void {
  if (raw.length !== FILE_KEY_LENGTH) {
    throw new FormatError(`file key must be ${FILE_KEY_LENGTH} bytes, got ${raw.length}`);
  }
}

/** 32 fresh random bytes from the platform CSPRNG. */
export function generateFileKey(): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(FILE_KEY_LENGTH));
}

/** Imports a raw 32-byte file key as a non-extractable AES-GCM-256 encrypt+decrypt key. */
export async function importFileKey(raw: Uint8Array): Promise<CryptoKey> {
  checkRawLength(raw);
  const copy = raw.slice();
  try {
    return await globalThis.crypto.subtle.importKey("raw", copy, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
  } finally {
    copy.fill(0);
  }
}

/**
 * Returns iv(12) || AES-GCM(fileKeyWrapKey, iv, aad = "ecs/v1/file-key", raw) = 60 bytes.
 * The iv is random unless given. Pass `iv` only in tests and test vectors: reusing an iv under
 * the same master key breaks the security of every file key wrapped with it.
 */
export async function wrapFileKey(
  subkeys: Subkeys,
  raw: Uint8Array,
  iv?: Uint8Array,
): Promise<Uint8Array> {
  checkRawLength(raw);
  if (iv !== undefined && iv.length !== IV_LENGTH) {
    throw new FormatError(`iv must be ${IV_LENGTH} bytes, got ${iv.length}`);
  }
  const nonce =
    iv === undefined ? globalThis.crypto.getRandomValues(new Uint8Array(IV_LENGTH)) : iv.slice();
  const plaintext = raw.slice();
  try {
    const sealed = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: AAD, tagLength: TAG_BITS },
      subkeys.fileKeyWrapKey,
      plaintext,
    );
    return concat(nonce, new Uint8Array(sealed));
  } finally {
    plaintext.fill(0);
  }
}

/** Inverse of wrapFileKey. FormatError unless 60 bytes; IntegrityError if authentication fails. */
export async function unwrapFileKey(subkeys: Subkeys, wrapped: Uint8Array): Promise<Uint8Array> {
  if (wrapped.length !== WRAPPED_FILE_KEY_LENGTH) {
    throw new FormatError(
      `wrapped file key must be ${WRAPPED_FILE_KEY_LENGTH} bytes, got ${wrapped.length}`,
    );
  }
  const nonce = wrapped.slice(0, IV_LENGTH);
  const sealed = wrapped.slice(IV_LENGTH);
  let opened: ArrayBuffer;
  try {
    opened = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, additionalData: AAD, tagLength: TAG_BITS },
      subkeys.fileKeyWrapKey,
      sealed,
    );
  } catch (cause) {
    // WebCrypto's OperationError carries no key material; keep it for diagnostics.
    throw new IntegrityError("file key could not be unwrapped (wrong key or corrupted data)", {
      cause,
    });
  }
  return new Uint8Array(opened);
}
