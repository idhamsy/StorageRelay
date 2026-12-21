import { KeyError, deriveSubkeys, fromBase64, hex, importMasterKey, toBase64, type Subkeys } from "@storagerelay/crypto";
import type { Env } from "./env.js";
import { ApiError } from "./http/errors.js";

/**
 * Keys the Worker derives from its two secrets. `subkeys` come from MASTER_KEY (the ECS1 data
 * key); `credentialKey` and `sessionKey` come from APP_SECRET and seal data at rest in D1.
 *
 * AAD conventions for `seal`/`open` (distinct prefixes, each bound to its row's key): remote
 * configs use `remote:<id>`, persisted item sessions (file plans) use `item:<runId>:<path>`, an
 * item's unsent upload bytes `item-unsent:<runId>:<path>` (session key), an OAuth connect draft
 * `oauth-state:<state hash>`, a kept failed sign-in `oauth-retry:<token hash>` and an OAuth token
 * set `oauth-token:<remoteId>` (credential key), and a Browse download ticket
 * `browse-download:v1` (session key; bound to its actor and expiry inside).
 */
export interface AppKeys {
  subkeys: Subkeys;
  /** AES-GCM-256, non-extractable: seals provider credentials (`remotes.config_sealed`). */
  credentialKey: CryptoKey;
  /** AES-GCM-256, non-extractable: seals in-progress file plans (`run_items.session_sealed`). */
  sessionKey: CryptoKey;
}

const APP_SECRET_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const APP_HKDF_SALT = "edgecrypt-sync/app/v1";
const INFO_CREDENTIALS = "ecs/app/v1/credentials";
const INFO_RUN_ITEM_SESSIONS = "ecs/app/v1/run-item-sessions";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

// Messages are fixed strings: they never include the secret, its length or a library message.
const masterKeyInvalid = () => new ApiError(503, "setup_required", "MASTER_KEY must be base64 of 32 bytes");
const appSecretInvalid = () => new ApiError(503, "setup_required", "APP_SECRET must be base64 of 32 bytes");
const sealedDataInvalid = () =>
  new ApiError(500, "sealed_data_invalid", "stored data could not be decrypted (was APP_SECRET changed?)");
// Refusals of a well-formed but unsafe value (R8): fixed texts that never carry the value, its
// length, base64, hex or fingerprint, nor which rule matched. Shown behind Access only, never on
// the public setup page (which would hand anyone the key).
const masterKeyNotRandom = () =>
  new ApiError(
    503,
    "setup_required",
    "MASTER_KEY must be a randomly generated key (openssl rand -base64 32), not an example or placeholder value",
  );
const secretsEqual = () => new ApiError(503, "setup_required", "APP_SECRET must be a different value from MASTER_KEY");

/** The vector key of docs/FORMAT.md §8 (bytes 01 02 … 20): published, never a real key. */
const PUBLISHED_VECTOR_KEY: Uint8Array = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

/** Same length and bytes; every byte is read (no early exit on the first difference). */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Every byte equals the first (all-zero, 44 `A`s, …); every byte is read. */
function allBytesEqual(a: Uint8Array): boolean {
  let diff = 0;
  for (let i = 1; i < a.length; i++) diff |= a[i]! ^ a[0]!;
  return diff === 0;
}

async function sha256Hex(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));
}

function decodeAppSecret(appSecret: string): Uint8Array<ArrayBuffer> {
  let raw: Uint8Array;
  try {
    raw = fromBase64(appSecret);
  } catch {
    throw appSecretInvalid();
  }
  if (raw.length !== APP_SECRET_LENGTH) {
    raw.fill(0);
    throw appSecretInvalid();
  }
  const copy = new Uint8Array(raw);
  raw.fill(0);
  return copy;
}

async function deriveAppKey(ikm: CryptoKey, info: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(APP_HKDF_SALT), info: encoder.encode(info) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * The ECS1 subkeys of MASTER_KEY. A malformed value is `masterKeyInvalid`; a well-formed value
 * that is the published vector key, has all bytes equal, or has the same bytes as the decoded
 * APP_SECRET is refused before anything is derived from it. The decoded bytes are wiped once
 * `deriveSubkeys` has returned or thrown (or a refusal was thrown): `deriveSubkeys` keeps no
 * reference to the array (it copies it into an HKDF `CryptoKey` and into the SHA-256 of its key id).
 */
async function deriveMasterSubkeys(masterKey: string, appSecret: Uint8Array): Promise<Subkeys> {
  let raw: Uint8Array;
  try {
    raw = importMasterKey(masterKey);
  } catch (err) {
    if (err instanceof KeyError) throw masterKeyInvalid();
    throw err;
  }
  try {
    if (sameBytes(raw, PUBLISHED_VECTOR_KEY) || allBytesEqual(raw)) throw masterKeyNotRandom();
    if (sameBytes(raw, appSecret)) throw secretsEqual();
    return await deriveSubkeys(raw);
  } catch (err) {
    if (err instanceof KeyError) throw masterKeyInvalid();
    throw err;
  } finally {
    raw.fill(0);
  }
}

async function deriveAppKeys(env: Env): Promise<AppKeys> {
  // APP_SECRET first, then MASTER_KEY: each failure is a fixed setup_required message.
  const appSecret = decodeAppSecret(env.APP_SECRET ?? "");
  let subkeys: Subkeys;
  let ikm: CryptoKey;
  try {
    subkeys = await deriveMasterSubkeys(env.MASTER_KEY ?? "", appSecret);
    ikm = await crypto.subtle.importKey("raw", appSecret, "HKDF", false, ["deriveKey"]);
  } finally {
    // The decoded copy is wiped on every path, including an invalid MASTER_KEY.
    appSecret.fill(0);
  }
  const [credentialKey, sessionKey] = await Promise.all([
    deriveAppKey(ikm, INFO_CREDENTIALS),
    deriveAppKey(ikm, INFO_RUN_ITEM_SESSIONS),
  ]);
  return { subkeys, credentialKey, sessionKey };
}

/**
 * Derivations cached per isolate, keyed by the SHA-256 of both secrets (never the secrets
 * themselves). An isolate normally sees one pair; a few are kept so a rotation does not thrash,
 * and the oldest is dropped beyond that. A failed derivation is not kept, so fixing a secret
 * takes effect on the next request.
 */
const MAX_CACHED = 4;
const cache = new Map<string, Promise<AppKeys>>();

/**
 * The Worker's keys for this env. Throws `ApiError(503, "setup_required")` with a fixed text for
 * a malformed secret (not base64 of 32 bytes), and refuses three unsafe values (R8):
 * - MASTER_KEY is the published vector key of docs/FORMAT.md §8 (bytes 01 02 … 20);
 * - MASTER_KEY has all 32 bytes equal (the all-zero key FORMAT.md §2.2 prints, 44 `A`s, …);
 * - APP_SECRET has the same decoded bytes as MASTER_KEY.
 * A refusal, like any failed derivation, is not cached.
 */
export async function getAppKeys(env: Env): Promise<AppKeys> {
  const id = `${await sha256Hex(env.MASTER_KEY ?? "")}:${await sha256Hex(env.APP_SECRET ?? "")}`;
  let pending = cache.get(id);
  if (pending === undefined) {
    const derived = deriveAppKeys(env);
    cache.set(id, derived);
    if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
    derived.catch(() => {
      if (cache.get(id) === derived) cache.delete(id);
    });
    pending = derived;
  }
  return pending;
}

/** base64(iv(12) || AES-GCM(JSON.stringify(value))) with `aad` as additional data. */
export async function seal(key: CryptoKey, value: unknown, aad: string): Promise<string> {
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("seal: value is not JSON-serialisable");
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    key,
    encoder.encode(json),
  );
  const out = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ciphertext), IV_LENGTH);
  return toBase64(out);
}

/**
 * Opens a value sealed by `seal` under the same key and `aad`. Anything else, including a
 * changed APP_SECRET, tampering or a value moved to another row, is `sealed_data_invalid`.
 */
export async function open<T>(key: CryptoKey, sealed: string, aad: string): Promise<T> {
  try {
    const raw = fromBase64(sealed);
    if (raw.length < IV_LENGTH + TAG_LENGTH) throw sealedDataInvalid();
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(raw.subarray(0, IV_LENGTH)), additionalData: encoder.encode(aad) },
      key,
      new Uint8Array(raw.subarray(IV_LENGTH)),
    );
    return JSON.parse(decoder.decode(plaintext)) as T;
  } catch {
    throw sealedDataInvalid();
  }
}
