import { constantTimeEqual, fromBase64, hex, toBase64 } from "./bytes.js";
import {
  DEFAULT_CHUNK_SIZE,
  FILE_KEY_LENGTH,
  HEADER_LENGTH,
  NONCE_PREFIX_LENGTH,
  TAG_LENGTH,
  WRAP_IV_LENGTH,
} from "./constants.js";
import { FormatError, IntegrityError, KeyError } from "./errors.js";
import {
  generateFileKey,
  importFileKey,
  unwrapFileKey,
  wrapFileKey,
} from "./filekey.js";
import { encryptChunk } from "./chunk.js";
import { decodeHeader, encodeHeader, headerHash, type FileHeader } from "./header.js";
import type { Subkeys } from "./keys.js";
import {
  assertChunkSize,
  checkChunkRange,
  chunkCount,
  chunkPlaintextRange,
  ciphertextSize,
} from "./sizes.js";

const SERIALIZED_VERSION = 1;

/** The chunk index is a u32 nonce counter, so a file has at most 2^32 chunks (FORMAT.md section 4). */
const MAX_CHUNK_COUNT = 2 ** 32;

/**
 * Everything needed to encrypt one file: header, header hash and file key.
 *
 * NONCE-REUSE WARNING: a plan fixes the file key and nonce prefix, so chunk i's nonce depends
 * only on the plan and i. A plan MUST NOT encrypt two different plaintexts: re-encrypting a
 * chunk index with it is safe only with byte-identical plaintext. Call prepareFile once per file,
 * and again for each retry whenever the source may have changed since the plan was made.
 */
export interface FilePlan {
  readonly header: Uint8Array; // 96 bytes
  readonly headerHash: Uint8Array; // 32 bytes
  readonly parsed: FileHeader;
  readonly fileKey: CryptoKey;
  readonly fileKeyRaw: Uint8Array; // caller must store this encrypted (spec §8.1)
  readonly chunkCount: number;
  readonly ciphertextSize: number;
}

export interface PrepareOptions {
  plaintextSize: number;
  chunkSize?: number; // default DEFAULT_CHUNK_SIZE
  /**
   * Tests/vectors only: reusing a (file key, nonce prefix) pair for different plaintext breaks
   * security.
   */
  fileKeyRaw?: Uint8Array;
  /**
   * Tests/vectors only: reusing a (file key, nonce prefix) pair for different plaintext breaks
   * security.
   */
  noncePrefix?: Uint8Array;
  /** Tests/vectors only: reusing a wrap iv under the same master key breaks security. */
  wrapIv?: Uint8Array;
}

export interface SerializedFilePlan {
  v: 1;
  header: string; // base64
  fileKey: string; // base64
}

function checkOptionalLength(name: string, b: Uint8Array | undefined, length: number): void {
  if (b !== undefined && b.length !== length) {
    throw new FormatError(`${name} must be ${length} bytes, got ${b.length}`);
  }
}

/**
 * The chunk count of a file to encrypt. FormatError if its ciphertext size is not representable
 * or it needs more than 2^32 chunks (the chunk counter would wrap).
 */
function planChunkCount(plaintextSize: number, chunkSize: number): number {
  ciphertextSize(plaintextSize, chunkSize);
  const chunks = chunkCount(plaintextSize, chunkSize);
  if (chunks > MAX_CHUNK_COUNT) {
    throw new FormatError(
      `plaintextSize ${plaintextSize} with chunk size ${chunkSize} needs ${chunks} chunks; ` +
        `the maximum is 2^32`,
    );
  }
  return chunks;
}

/**
 * Assembles a plan from an encoded header and its raw file key (both owned by the plan).
 * Every plan, prepared or restored, goes through here, so none can exceed 2^32 chunks.
 */
async function buildPlan(header: Uint8Array, fileKeyRaw: Uint8Array): Promise<FilePlan> {
  const parsed = decodeHeader(header);
  planChunkCount(parsed.plaintextSize, parsed.chunkSize);
  const [hash, fileKey] = await Promise.all([headerHash(header), importFileKey(fileKeyRaw)]);
  return {
    header,
    headerHash: hash,
    parsed,
    fileKey,
    fileKeyRaw,
    chunkCount: chunkCount(parsed.plaintextSize, parsed.chunkSize),
    ciphertextSize: ciphertextSize(parsed.plaintextSize, parsed.chunkSize),
  };
}

/**
 * Creates everything needed to encrypt one file: header, header hash and file key.
 *
 * The file key, nonce prefix and wrap iv are random unless given. The explicit `fileKeyRaw`,
 * `noncePrefix` and `wrapIv` options are for tests and test vectors only: reusing a wrap iv, or
 * a (file key, nonce prefix) pair for different plaintext, breaks security.
 *
 * Throws FormatError, before any key work, for an invalid size or chunk size, a ciphertext size
 * above Number.MAX_SAFE_INTEGER, or a file that would need more than 2^32 chunks.
 */
export async function prepareFile(subkeys: Subkeys, opts: PrepareOptions): Promise<FilePlan> {
  const { plaintextSize } = opts;
  if (!Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
    throw new FormatError(`plaintextSize must be a safe non-negative integer: ${plaintextSize}`);
  }
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  assertChunkSize(chunkSize);
  checkOptionalLength("fileKeyRaw", opts.fileKeyRaw, FILE_KEY_LENGTH);
  checkOptionalLength("noncePrefix", opts.noncePrefix, NONCE_PREFIX_LENGTH);
  checkOptionalLength("wrapIv", opts.wrapIv, WRAP_IV_LENGTH);
  // Fail before any key work if the resulting ciphertext size is not representable, or if the
  // file would need more chunks than the 32-bit chunk counter can number (buildPlan checks
  // again, for restored plans too).
  planChunkCount(plaintextSize, chunkSize);

  const fileKeyRaw = opts.fileKeyRaw?.slice() ?? generateFileKey();
  const noncePrefix =
    opts.noncePrefix?.slice() ??
    globalThis.crypto.getRandomValues(new Uint8Array(NONCE_PREFIX_LENGTH));
  const wrappedFileKey = await wrapFileKey(subkeys, fileKeyRaw, opts.wrapIv);

  const header = encodeHeader({
    version: 1,
    keyId: subkeys.keyId,
    chunkSize,
    noncePrefix,
    wrappedFileKey,
    plaintextSize,
  });
  return buildPlan(header, fileKeyRaw);
}

/** JSON-safe form of a plan, for resuming in a later step. Contains the raw file key. */
export function serializeFilePlan(plan: FilePlan): SerializedFilePlan {
  return {
    v: SERIALIZED_VERSION,
    header: toBase64(plan.header),
    fileKey: toBase64(plan.fileKeyRaw),
  };
}

/**
 * Rebuilds a plan from serializeFilePlan output.
 * FormatError if malformed or the header implies more than 2^32 chunks; KeyError if the header
 * was made under a different master key;
 * IntegrityError if the file key is not the one wrapped in the header.
 *
 * NONCE-REUSE WARNING: a restored plan has the same file key and nonce prefix as the original,
 * so it may re-encrypt a chunk index only with byte-identical plaintext (AES-GCM nonce reuse
 * otherwise). If the source may have changed since the plan was made, discard the plan and call
 * prepareFile again.
 */
export async function restoreFilePlan(
  subkeys: Subkeys,
  s: SerializedFilePlan,
): Promise<FilePlan> {
  const candidate = s as unknown;
  if (typeof candidate !== "object" || candidate === null) {
    throw new FormatError("serialized file plan must be an object");
  }
  const { v, header: headerB64, fileKey: fileKeyB64 } = candidate as Record<string, unknown>;
  if (v !== SERIALIZED_VERSION) {
    throw new FormatError(`unsupported serialized file plan version: ${String(v)}`);
  }
  if (typeof headerB64 !== "string" || typeof fileKeyB64 !== "string") {
    throw new FormatError("serialized file plan header and fileKey must be base64 strings");
  }
  const header = fromBase64(headerB64);
  const fileKeyRaw = fromBase64(fileKeyB64);
  const parsed = decodeHeader(header);
  if (fileKeyRaw.length !== FILE_KEY_LENGTH) {
    throw new FormatError(`file key must be ${FILE_KEY_LENGTH} bytes, got ${fileKeyRaw.length}`);
  }
  if (!constantTimeEqual(parsed.keyId, subkeys.keyId)) {
    throw new KeyError(
      `file plan was made with key ${hex(parsed.keyId)}, not ${subkeys.fingerprint}`,
    );
  }
  const unwrapped = await unwrapFileKey(subkeys, parsed.wrappedFileKey);
  const matches = constantTimeEqual(unwrapped, fileKeyRaw);
  unwrapped.fill(0);
  if (!matches) {
    throw new IntegrityError("file plan key does not match the key wrapped in its header");
  }
  return buildPlan(header, fileKeyRaw);
}

// ---------------------------------------------------------------------------
// Streaming encryption: whole files and contiguous chunk ranges.
// ---------------------------------------------------------------------------

export interface RangeOptions {
  firstChunk: number;
  endChunk: number; // exclusive
}

function checkRange(plan: FilePlan, range: RangeOptions): void {
  checkChunkRange(range, plan.chunkCount);
}

function chunkLength(plan: FilePlan, index: number): number {
  const { plaintextSize, chunkSize } = plan.parsed;
  const { start, end } = chunkPlaintextRange(index, plaintextSize, chunkSize);
  return end - start;
}

/** Plaintext bytes covered by an already-validated range. */
function rangePlaintextBytes(plan: FilePlan, range: RangeOptions): number {
  const { plaintextSize, chunkSize } = plan.parsed;
  const first = chunkPlaintextRange(range.firstChunk, plaintextSize, chunkSize);
  const last = chunkPlaintextRange(range.endChunk - 1, plaintextSize, chunkSize);
  return last.end - first.start;
}

/** Bytes encryptRange will emit for this range, header included when firstChunk === 0. */
export function rangeCiphertextSize(plan: FilePlan, range: RangeOptions): number {
  checkRange(plan, range);
  const header = range.firstChunk === 0 ? HEADER_LENGTH : 0;
  return (
    header + rangePlaintextBytes(plan, range) + TAG_LENGTH * (range.endChunk - range.firstChunk)
  );
}

/**
 * Encrypts the plaintext of chunks [firstChunk, endChunk). Input: exactly those bytes, in any
 * piece sizes. Output: the header if firstChunk === 0, then each chunk's ciphertext in order.
 * Throws FormatError for an invalid range; the stream errors with FormatError on too few or too
 * many input bytes. Holds at most one chunk of plaintext plus the current incoming piece.
 *
 * NONCE-REUSE WARNING: chunk i's nonce depends only on the plan and i. Encrypting a chunk index
 * again with the same (or a restored) plan is safe only with byte-identical plaintext; if the
 * source may have changed, discard the plan and call prepareFile again.
 */
export function encryptRange(
  plan: FilePlan,
  range: RangeOptions,
): TransformStream<Uint8Array, Uint8Array> {
  checkRange(plan, range);
  const { firstChunk, endChunk } = range;
  const { noncePrefix } = plan.parsed;
  const expectedBytes = rangePlaintextBytes(plan, range);

  let index = firstChunk; // next chunk to emit
  let received = 0;
  let pending: Uint8Array | null = null; // owned copy of a partially filled chunk
  let filled = 0;

  const seal = async (
    controller: TransformStreamDefaultController<Uint8Array>,
    plaintext: Uint8Array,
  ): Promise<void> => {
    const isLast = index === plan.chunkCount - 1;
    const sealed = await encryptChunk(
      plan.fileKey,
      noncePrefix,
      plan.headerHash,
      index,
      isLast,
      plaintext,
    );
    controller.enqueue(sealed);
    index++;
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      if (firstChunk === 0) controller.enqueue(plan.header.slice());
    },

    async transform(piece, controller) {
      if (!(piece instanceof Uint8Array)) {
        throw new FormatError("encrypt stream input must be Uint8Array pieces");
      }
      if (received + piece.length > expectedBytes) {
        throw new FormatError(`more than the expected ${expectedBytes} plaintext bytes`);
      }
      received += piece.length;

      let offset = 0;
      while (offset < piece.length) {
        const need = chunkLength(plan, index);
        if (pending === null && piece.length - offset >= need) {
          // A whole chunk is inside this piece: encrypt it in place (encryptChunk copies).
          await seal(controller, piece.subarray(offset, offset + need));
          offset += need;
          continue;
        }
        pending ??= new Uint8Array(need);
        const take = Math.min(need - filled, piece.length - offset);
        pending.set(piece.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === need) {
          const full = pending;
          pending = null;
          filled = 0;
          await seal(controller, full);
        }
      }
    },

    async flush(controller) {
      if (received !== expectedBytes) {
        throw new FormatError(`expected ${expectedBytes} plaintext bytes, got ${received}`);
      }
      // Only a zero-length chunk (the empty file's) can remain once every byte has arrived.
      if (index < endChunk) await seal(controller, new Uint8Array(0));
    },
  });
}

/**
 * Encrypts a whole file: header, then every chunk.
 *
 * NONCE-REUSE WARNING: chunk i's nonce depends only on the plan and i. Encrypting with the same
 * (or a restored) plan again is safe only with byte-identical plaintext; a plan must not encrypt
 * two different plaintexts. Call prepareFile per file, and per retry when the source may have
 * changed.
 */
export function encryptFile(plan: FilePlan): TransformStream<Uint8Array, Uint8Array> {
  return encryptRange(plan, { firstChunk: 0, endChunk: plan.chunkCount });
}
