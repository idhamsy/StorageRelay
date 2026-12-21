import { constantTimeEqual } from "./bytes.js";
import { decryptChunk } from "./chunk.js";
import { HEADER_LENGTH, TAG_LENGTH } from "./constants.js";
import type { RangeOptions } from "./encrypt.js";
import { FormatError, IntegrityError, KeyError } from "./errors.js";
import { importFileKey, unwrapFileKey } from "./filekey.js";
import { decodeHeader, headerHash, type FileHeader } from "./header.js";
import { fingerprintOf, type Subkeys } from "./keys.js";
import { checkChunkRange, chunkCount, chunkPlaintextRange, ciphertextSize } from "./sizes.js";

export interface DecryptResult {
  header: FileHeader;
  bytesWritten: number;
}

/** Decodes the header from the first 96 bytes. FormatError if shorter or malformed. */
export function readHeader(bytes: Uint8Array): FileHeader {
  if (bytes.length < HEADER_LENGTH) {
    throw new FormatError(`header needs ${HEADER_LENGTH} bytes, got ${bytes.length}`);
  }
  return decodeHeader(bytes.subarray(0, HEADER_LENGTH));
}

/** An ECS1 file whose header has been verified: everything needed to decrypt any of its chunks. */
export interface OpenedFile {
  readonly header: FileHeader;
  /** The 96 encoded header bytes (the opened file's own copy). */
  readonly headerBytes: Uint8Array;
  readonly headerHash: Uint8Array;
  readonly fileKey: CryptoKey;
  readonly chunkCount: number;
}

/**
 * Opens a file from exactly its 96 header bytes. Checks, in order: header format (FormatError,
 * including a length other than 96), key id (KeyError naming both fingerprints), wrapped file key
 * (IntegrityError). Only then derives the header hash and chunk count. The same checks, in the
 * same order, as createDecryptStream.
 */
export async function openFile(subkeys: Subkeys, headerBytes: Uint8Array): Promise<OpenedFile> {
  const encoded = headerBytes.slice();
  const header = decodeHeader(encoded);
  if (!constantTimeEqual(header.keyId, subkeys.keyId)) {
    throw new KeyError(
      `file was encrypted with key ${fingerprintOf(header.keyId)}, ` +
        `provided key is ${subkeys.fingerprint}`,
    );
  }
  const raw = await unwrapFileKey(subkeys, header.wrappedFileKey);
  let fileKey: CryptoKey;
  try {
    fileKey = await importFileKey(raw);
  } finally {
    raw.fill(0);
  }
  return {
    header,
    headerBytes: encoded,
    headerHash: await headerHash(encoded),
    fileKey,
    chunkCount: chunkCount(header.plaintextSize, header.chunkSize),
  };
}

/** Ciphertext bytes of chunk `index`: its plaintext length plus the tag. */
function chunkCiphertextLength(file: OpenedFile, index: number): number {
  const { plaintextSize, chunkSize } = file.header;
  const { start, end } = chunkPlaintextRange(index, plaintextSize, chunkSize);
  return end - start + TAG_LENGTH;
}

/**
 * Decrypts the ciphertext of chunks [firstChunk, endChunk) of an opened file, fed in pieces of
 * any size. Chunk i uses nonce index i and is_last exactly when i is the file's last chunk, both
 * from the header. Holds at most one chunk of ciphertext.
 */
class ChunkDecryptor {
  readonly file: OpenedFile;
  private readonly firstChunk: number;
  private readonly endChunk: number;
  private nextIndex: number;
  private written = 0;
  private pending: Uint8Array | null = null; // owned copy of a partially received chunk
  private filled = 0;

  constructor(file: OpenedFile, firstChunk: number, endChunk: number) {
    this.file = file;
    this.firstChunk = firstChunk;
    this.endChunk = endChunk;
    this.nextIndex = firstChunk;
  }

  /** The next chunk to decrypt. */
  get next(): number {
    return this.nextIndex;
  }

  /** Plaintext bytes emitted so far. */
  get bytesWritten(): number {
    return this.written;
  }

  /** True once every chunk of the range has been decrypted. */
  get complete(): boolean {
    return this.next === this.endChunk;
  }

  /** Decrypts every chunk completed by piece[offset..]. IntegrityError on bytes past the range. */
  async write(
    piece: Uint8Array,
    offset: number,
    controller: TransformStreamDefaultController<Uint8Array>,
  ): Promise<void> {
    while (offset < piece.length) {
      if (this.complete) {
        throw new IntegrityError(
          this.endChunk === this.file.chunkCount
            ? "unexpected data after the last chunk"
            : `unexpected data after chunk ${this.endChunk - 1}, ` +
                `the end of range [${this.firstChunk}, ${this.endChunk})`,
        );
      }
      const need = chunkCiphertextLength(this.file, this.next);
      if (this.pending === null && piece.length - offset >= need) {
        // A whole chunk is inside this piece: decrypt it in place (decryptChunk copies).
        await this.open(controller, piece.subarray(offset, offset + need));
        offset += need;
        continue;
      }
      this.pending ??= new Uint8Array(need);
      const take = Math.min(need - this.filled, piece.length - offset);
      this.pending.set(piece.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled === need) {
        const full = this.pending;
        this.pending = null;
        this.filled = 0;
        await this.open(controller, full);
      }
    }
  }

  private async open(
    controller: TransformStreamDefaultController<Uint8Array>,
    ciphertext: Uint8Array,
  ): Promise<void> {
    const { file, next } = this;
    const plaintext = await decryptChunk(
      file.fileKey,
      file.header.noncePrefix,
      file.headerHash,
      next,
      next === file.chunkCount - 1,
      ciphertext,
    );
    controller.enqueue(plaintext);
    this.written += plaintext.length;
    this.nextIndex++;
  }
}

const CANCELLED = "decryption did not complete: cancelled";

/**
 * A decrypting TransformStream with a `done` promise: `done` resolves with finish()'s result when
 * the input ends cleanly, rejects with the same error as the stream, and rejects with
 * IntegrityError("decryption did not complete: cancelled") if the readable side is cancelled or
 * the writable side aborted first; that error carries the cancel or abort reason as `cause`
 * (the message stays fixed: callers match it). An unobserved `done` never reports an unhandled
 * rejection.
 */
function decryptingStream<T>(
  write: (
    piece: Uint8Array,
    controller: TransformStreamDefaultController<Uint8Array>,
  ) => Promise<void>,
  finish: () => T,
): TransformStream<Uint8Array, Uint8Array> & { readonly done: Promise<T> } {
  let resolveDone!: (result: T) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<T>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // Callers who await `done` still see the rejection; an unobserved `done` stays quiet.
  done.catch(() => {});

  // `cancel` is part of the WHATWG Streams Transformer (Node 22 calls it) but missing from
  // TypeScript's DOM lib, hence the widened type.
  const transformer: Transformer<Uint8Array, Uint8Array> & { cancel(reason: unknown): void } = {
    async transform(piece, controller) {
      try {
        if (!(piece instanceof Uint8Array)) {
          throw new FormatError("decrypt stream input must be Uint8Array pieces");
        }
        await write(piece, controller);
      } catch (error) {
        rejectDone(error);
        throw error;
      }
    },
    flush() {
      try {
        resolveDone(finish());
      } catch (error) {
        rejectDone(error);
        throw error;
      }
    },
    cancel(reason) {
      rejectDone(new IntegrityError(CANCELLED, { cause: reason }));
    },
  };
  return Object.assign(new TransformStream<Uint8Array, Uint8Array>(transformer), { done });
}

/**
 * Decrypts an ECS1 ciphertext. Plaintext of a chunk is emitted only after its tag verifies, and
 * nothing is emitted before the header, key id and wrapped file key have all been checked.
 *
 * Errors (the stream and `done` reject with the same error):
 * - FormatError: malformed header, or a non-Uint8Array input piece;
 * - KeyError: the file was encrypted under a different master key;
 * - IntegrityError: wrapped file key or any chunk fails authentication, the stream ends before
 *   the last chunk is complete (including inside the header), or any byte follows the last chunk.
 *
 * Holds at most one chunk of ciphertext plus the current incoming piece. A large input piece is
 * processed in one go, without internal backpressure.
 *
 * `done` settles when the stream finishes or errors. If the readable side is cancelled or the
 * writable side aborted first, `done` rejects with IntegrityError("decryption did not complete:
 * cancelled"), with the cancel or abort reason as its `cause`. Output is provisional: consumers
 * must not treat it as valid until `done` resolves (an error such as trailing data can follow
 * already-emitted plaintext).
 */
export function createDecryptStream(
  subkeys: Subkeys,
): TransformStream<Uint8Array, Uint8Array> & { readonly done: Promise<DecryptResult> } {
  const headerBuf = new Uint8Array(HEADER_LENGTH);
  let headerFilled = 0;
  let received = 0;
  let chunks: ChunkDecryptor | null = null;

  return decryptingStream(
    async (piece, controller) => {
      received += piece.length;
      let offset = 0;
      if (chunks === null) {
        const take = Math.min(HEADER_LENGTH - headerFilled, piece.length);
        headerBuf.set(piece.subarray(0, take), headerFilled);
        headerFilled += take;
        offset = take;
        if (headerFilled < HEADER_LENGTH) return;
        const file = await openFile(subkeys, headerBuf);
        chunks = new ChunkDecryptor(file, 0, file.chunkCount);
      }
      await chunks.write(piece, offset, controller);
    },
    () => {
      if (chunks === null) {
        throw new IntegrityError(
          `truncated: stream ended after ${received} bytes, ` +
            `inside the ${HEADER_LENGTH}-byte header`,
        );
      }
      const { header, chunkCount: n } = chunks.file;
      if (!chunks.complete) {
        // The expected size is only for the message: a header may claim a size whose total is
        // not representable (FormatError), and truncation must still be an IntegrityError.
        let expected = "";
        try {
          expected = ` of ${ciphertextSize(header.plaintextSize, header.chunkSize)}`;
        } catch {
          // Leave the expected size out of the message.
        }
        throw new IntegrityError(
          `truncated: stream ended after ${received}${expected} bytes, ` +
            `before chunk ${chunks.next} of ${n} was complete`,
        );
      }
      return { header, bytesWritten: chunks.bytesWritten };
    },
  );
}

/**
 * Decrypts chunks [firstChunk, endChunk) of an opened file, for resumable transfers that fetch a
 * file in parts. Input: exactly the ciphertext of those chunks (no header), in any piece sizes;
 * output: their plaintext. Each chunk is authenticated with its own index and with is_last set
 * only for the file's last chunk (from the header), so a chunk from another position fails.
 *
 * Throws FormatError synchronously for an invalid range. The stream and `done` reject with
 * IntegrityError if a chunk fails authentication, the input ends before the range is complete,
 * or any byte follows it; FormatError for a non-Uint8Array input piece. `done` resolves with the
 * plaintext bytes written, and rejects with IntegrityError("decryption did not complete:
 * cancelled"), the reason as its `cause`, if the stream is cancelled or aborted first. As with
 * createDecryptStream, output is provisional until `done` resolves.
 */
export function decryptRange(
  opened: OpenedFile,
  range: RangeOptions,
): TransformStream<Uint8Array, Uint8Array> & { readonly done: Promise<{ bytesWritten: number }> } {
  checkChunkRange(range, opened.chunkCount);
  const { firstChunk, endChunk } = range;
  const chunks = new ChunkDecryptor(opened, firstChunk, endChunk);
  let received = 0;

  return decryptingStream(
    async (piece, controller) => {
      received += piece.length;
      await chunks.write(piece, 0, controller);
    },
    () => {
      if (!chunks.complete) {
        const { plaintextSize, chunkSize } = opened.header;
        const first = chunkPlaintextRange(firstChunk, plaintextSize, chunkSize);
        const last = chunkPlaintextRange(endChunk - 1, plaintextSize, chunkSize);
        const expected = last.end - first.start + TAG_LENGTH * (endChunk - firstChunk);
        throw new IntegrityError(
          `truncated: range [${firstChunk}, ${endChunk}) ended after ${received} of ` +
            `${expected} bytes, before chunk ${chunks.next} was complete`,
        );
      }
      return { bytesWritten: chunks.bytesWritten };
    },
  );
}
