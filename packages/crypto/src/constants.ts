// ECS1 format constants (docs/FORMAT.md). This is a leaf module: it imports nothing, so every
// other module can depend on it without creating an import cycle. Each value is defined here
// only; the public API re-exports some of them from their historical modules.

/** Raw master key length in bytes. */
export const MASTER_KEY_LENGTH = 32;
/** key_id = SHA-256(master key)[0..8]. */
export const KEY_ID_LENGTH = 8;

/** Fixed ECS1 header length in bytes. */
export const HEADER_LENGTH = 96;
/** SHA-256 of the encoded header, bound into every chunk's AAD. */
export const HEADER_HASH_LENGTH = 32;

/** AES-GCM tag length in bytes (chunks, wrapped file keys and names). */
export const TAG_LENGTH = 16;

/** Raw per-file key length in bytes (AES-256). */
export const FILE_KEY_LENGTH = 32;
/** AES-GCM iv length used to wrap a file key. */
export const WRAP_IV_LENGTH = 12;
/** wrap iv (12) || encrypted file key (32) || tag (16). */
export const WRAPPED_FILE_KEY_LENGTH = WRAP_IV_LENGTH + FILE_KEY_LENGTH + TAG_LENGTH;

/** Random per-file prefix of every chunk nonce. */
export const NONCE_PREFIX_LENGTH = 8;
/** Chunk nonce = nonce prefix (8) || u32be(index). */
export const CHUNK_NONCE_LENGTH = NONCE_PREFIX_LENGTH + 4;

export const DEFAULT_CHUNK_SIZE = 1_048_576;
export const MIN_CHUNK_SIZE = 16;
/**
 * 4 MiB. Chosen so a 128 MB Cloudflare Worker isolate can decrypt any valid file: larger chunks
 * were measured at 431-562 MB peak memory. Decoders reject larger values (FormatError).
 */
export const MAX_CHUNK_SIZE = 4 * 1_048_576;
