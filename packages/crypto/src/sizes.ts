import {
  HEADER_LENGTH,
  MAX_CHUNK_SIZE,
  MIN_CHUNK_SIZE,
  TAG_LENGTH,
} from "./constants.js";
import { FormatError } from "./errors.js";

export { DEFAULT_CHUNK_SIZE, MAX_CHUNK_SIZE, MIN_CHUNK_SIZE, TAG_LENGTH } from "./constants.js";

// All arithmetic below uses exact integer operations on safe integers
// (+, -, *, % and division of exact multiples); no bitwise ops, which
// would truncate to 32 bits.

export function assertChunkSize(chunkSize: number): void {
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new FormatError(`invalid chunk size: ${chunkSize}`);
  }
}

function assertSize(name: string, n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new FormatError(`${name} must be a safe non-negative integer: ${n}`);
  }
}

function assertSafeResult(name: string, n: number): number {
  if (!Number.isSafeInteger(n)) throw new FormatError(`${name} exceeds Number.MAX_SAFE_INTEGER`);
  return n;
}

/** Exact ceil(a / b) for safe non-negative a and positive b. */
function ceilDiv(a: number, b: number): number {
  const r = a % b;
  return (a - r) / b + (r > 0 ? 1 : 0);
}

export function chunkCount(plaintextSize: number, chunkSize: number): number {
  assertSize("plaintextSize", plaintextSize);
  assertChunkSize(chunkSize);
  return Math.max(1, ceilDiv(plaintextSize, chunkSize));
}

export function ciphertextSize(plaintextSize: number, chunkSize: number): number {
  const n = chunkCount(plaintextSize, chunkSize);
  return assertSafeResult("ciphertextSize", HEADER_LENGTH + plaintextSize + TAG_LENGTH * n);
}

export function plaintextSizeFromCiphertext(ciphertextSize: number, chunkSize: number): number {
  assertSize("ciphertextSize", ciphertextSize);
  assertChunkSize(chunkSize);
  const body = ciphertextSize - HEADER_LENGTH;
  if (body < TAG_LENGTH) {
    throw new FormatError(`ciphertext too short: ${ciphertextSize} bytes`);
  }
  const n = Math.max(1, ceilDiv(body, chunkSize + TAG_LENGTH));
  const p = body - TAG_LENGTH * n;
  if (p < 0 || chunkCount(p, chunkSize) !== n) {
    throw new FormatError(`no plaintext size yields a ${ciphertextSize}-byte ciphertext`);
  }
  return p;
}

export function chunkPlaintextRange(
  index: number,
  plaintextSize: number,
  chunkSize: number,
): { start: number; end: number; isLast: boolean } {
  const n = chunkCount(plaintextSize, chunkSize);
  if (!Number.isSafeInteger(index) || index < 0 || index >= n) {
    throw new FormatError(`chunk index ${index} out of range [0, ${n})`);
  }
  const start = index * chunkSize;
  const end = Math.min(start + chunkSize, plaintextSize);
  return { start, end, isLast: index === n - 1 };
}

/**
 * FormatError unless [firstChunk, endChunk) is a non-empty range of safe integers inside
 * [0, chunkCount). Shared by encryptRange and decryptRange (not part of the public API).
 */
export function checkChunkRange(
  range: { firstChunk: number; endChunk: number },
  chunkCount: number,
): void {
  const { firstChunk, endChunk } = range;
  if (
    !Number.isSafeInteger(firstChunk) ||
    !Number.isSafeInteger(endChunk) ||
    firstChunk < 0 ||
    firstChunk >= endChunk ||
    endChunk > chunkCount
  ) {
    throw new FormatError(
      `invalid chunk range [${firstChunk}, ${endChunk}) for a ${chunkCount}-chunk file`,
    );
  }
}

export function chunkCiphertextOffset(index: number, chunkSize: number): number {
  assertSize("index", index);
  assertChunkSize(chunkSize);
  return assertSafeResult("chunk offset", HEADER_LENGTH + index * (chunkSize + TAG_LENGTH));
}
