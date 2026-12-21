import { fromBase64, hex, utf8 } from "./bytes.js";
import { KEY_ID_LENGTH, MASTER_KEY_LENGTH } from "./constants.js";
import { FormatError, KeyError } from "./errors.js";

export { MASTER_KEY_LENGTH } from "./constants.js";

const HKDF_SALT = "edgecrypt-sync/v1";
const INFO_FILE_KEY_WRAP = "ecs/v1/file-key-wrap";
const INFO_NAME_ENC = "ecs/v1/name-enc";
const INFO_NAME_SIV = "ecs/v1/name-siv";

export interface Subkeys {
  /** 8 bytes = SHA-256(raw master key)[0..8] */
  readonly keyId: Uint8Array;
  /** hex(keyId), 16 lowercase hex chars */
  readonly fingerprint: string;
  /** AES-GCM 256, encrypt+decrypt, non-extractable */
  readonly fileKeyWrapKey: CryptoKey;
  /** AES-GCM 256, encrypt+decrypt, non-extractable */
  readonly nameEncKey: CryptoKey;
  /** HMAC SHA-256, sign, non-extractable */
  readonly nameSivKey: CryptoKey;
}

/** Decodes a base64 master key; throws KeyError unless it is exactly 32 bytes. */
export function importMasterKey(base64: string): Uint8Array {
  let raw: Uint8Array;
  try {
    raw = fromBase64(base64);
  } catch (cause) {
    if (cause instanceof FormatError) {
      throw new KeyError("master key is not valid base64", { cause });
    }
    throw cause;
  }
  assertMasterLength(raw);
  return raw;
}

function assertMasterLength(masterRaw: Uint8Array): void {
  if (masterRaw.length !== MASTER_KEY_LENGTH) {
    throw new KeyError(
      `master key must be ${MASTER_KEY_LENGTH} bytes, got ${masterRaw.length}`,
    );
  }
}

export async function keyId(masterRaw: Uint8Array): Promise<Uint8Array> {
  assertMasterLength(masterRaw);
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(masterRaw));
  return new Uint8Array(digest, 0, KEY_ID_LENGTH).slice();
}

export function fingerprintOf(keyId: Uint8Array): string {
  return hex(keyId);
}

function hkdfParams(info: string): HkdfParams {
  return {
    name: "HKDF",
    hash: "SHA-256",
    salt: new Uint8Array(utf8(HKDF_SALT)),
    info: new Uint8Array(utf8(info)),
  };
}

export async function deriveSubkeys(masterRaw: Uint8Array): Promise<Subkeys> {
  assertMasterLength(masterRaw);
  const ikm = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(masterRaw),
    "HKDF",
    false,
    ["deriveKey", "deriveBits"],
  );
  const aesGcm256: AesKeyGenParams = { name: "AES-GCM", length: 256 };
  const hmacSha256: HmacImportParams = { name: "HMAC", hash: "SHA-256", length: 256 };

  const [id, fileKeyWrapKey, nameEncKey, nameSivKey] = await Promise.all([
    keyId(masterRaw),
    crypto.subtle.deriveKey(hkdfParams(INFO_FILE_KEY_WRAP), ikm, aesGcm256, false, [
      "encrypt",
      "decrypt",
    ]),
    crypto.subtle.deriveKey(hkdfParams(INFO_NAME_ENC), ikm, aesGcm256, false, [
      "encrypt",
      "decrypt",
    ]),
    crypto.subtle.deriveKey(hkdfParams(INFO_NAME_SIV), ikm, hmacSha256, false, ["sign"]),
  ]);

  return {
    keyId: id,
    fingerprint: fingerprintOf(id),
    fileKeyWrapKey,
    nameEncKey,
    nameSivKey,
  };
}
