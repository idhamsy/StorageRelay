import { readFileSync } from "node:fs";
import { describe, it, expect, beforeAll } from "vitest";
import { concat, fromHex } from "../src/bytes.js";
import { HEADER_LENGTH } from "../src/constants.js";
import { createDecryptStream, decryptRange, openFile } from "../src/decrypt.js";
import { FormatError, IntegrityError, KeyError } from "../src/errors.js";
import { decodeHeader, headerHash } from "../src/header.js";
import { deriveSubkeys, type Subkeys } from "../src/keys.js";
import { chunkCiphertextOffset } from "../src/sizes.js";
import { collect, fromPieces, testSubkeys } from "./helpers.js";

interface FileVector {
  name: string;
  chunk_size: number;
  plaintext_hex: string;
  ciphertext_hex: string;
}

const vectors = JSON.parse(
  readFileSync(new URL("../vectors/ecs1-vectors.json", import.meta.url), "utf8"),
) as { files: FileVector[] };

const MASTER = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const CHUNK = 32;
const vector = vectors.files.find((f) => f.name === "100-bytes-chunk-32")!;
const plaintext = fromHex(vector.plaintext_hex);
const ciphertext = fromHex(vector.ciphertext_hex);
const header = ciphertext.subarray(0, HEADER_LENGTH);

let subkeys: Subkeys;
beforeAll(async () => {
  subkeys = await deriveSubkeys(MASTER);
});

/** Ciphertext of chunks [a, b) of the vector file (no header), clamped to the file end. */
function ctSlice(a: number, b: number): Uint8Array {
  const end = Math.min(chunkCiphertextOffset(b, CHUNK), ciphertext.length);
  return ciphertext.slice(chunkCiphertextOffset(a, CHUNK), end);
}

/** Plaintext of chunks [a, b) of the vector file. */
function ptSlice(a: number, b: number): Uint8Array {
  return plaintext.slice(CHUNK * a, Math.min(CHUNK * b, plaintext.length));
}

/** Feeds `bytes` through `stream`; returns its output and the error it ended with, if any. */
async function drain(
  stream: TransformStream<Uint8Array, Uint8Array>,
  bytes: Uint8Array,
  pieces: number[] | "bytewise" = [bytes.length],
): Promise<{ out: Uint8Array; error: unknown }> {
  const reader = fromPieces(bytes, pieces).pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
    }
  } catch (error) {
    return { out: concat(...parts), error };
  }
  return { out: concat(...parts), error: undefined };
}

describe("vector precondition", () => {
  it("the 100-byte vector has 4 chunks of 32", () => {
    expect(plaintext.length).toBe(100);
    expect(ciphertext.length).toBe(96 + 100 + 4 * 16);
    expect(vector.chunk_size).toBe(CHUNK);
  });
});

describe("openFile", () => {
  it("opens the vector header: header, own header bytes, hash and chunk count", async () => {
    const input = header.slice();
    const opened = await openFile(subkeys, input);
    expect(opened.header).toEqual(decodeHeader(header));
    expect(opened.headerBytes).toEqual(header);
    expect(opened.headerHash).toEqual(await headerHash(header));
    expect(opened.chunkCount).toBe(4);
    expect(opened.fileKey.algorithm.name).toBe("AES-GCM");
    expect(opened.fileKey.extractable).toBe(false);
    // The opened file keeps its own copy of the header.
    input.fill(0);
    expect(opened.headerBytes).toEqual(header);
  });

  it("rejects another master key with KeyError naming both fingerprints", async () => {
    const other = await testSubkeys(9);
    const error = await openFile(other, header).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeyError);
    expect((error as Error).message).toBe(
      `file was encrypted with key ${subkeys.fingerprint}, provided key is ${other.fingerprint}`,
    );
  });

  it("rejects a header that is not exactly 96 bytes with FormatError", async () => {
    await expect(openFile(subkeys, header.subarray(0, 95))).rejects.toBeInstanceOf(FormatError);
    await expect(openFile(subkeys, ciphertext.subarray(0, 97))).rejects.toBeInstanceOf(
      FormatError,
    );
  });

  it("checks format before key id, and key id before the wrapped key", async () => {
    const other = await testSubkeys(9);
    const badMagic = header.slice();
    badMagic[0] = (badMagic[0] as number) ^ 1;
    await expect(openFile(other, badMagic)).rejects.toBeInstanceOf(FormatError);
    const badWrap = header.slice();
    // inside the wrapped file key, before plaintext_size
    badWrap[HEADER_LENGTH - 20] = (badWrap[HEADER_LENGTH - 20] as number) ^ 1;
    const wrapError = await openFile(subkeys, badWrap).catch((e: unknown) => e);
    // Ordering: the key id check comes first, so the wrong key still gets a KeyError.
    await expect(openFile(other, badWrap)).rejects.toBeInstanceOf(KeyError);
    expect(wrapError).toBeInstanceOf(IntegrityError);
  });
});

describe("decryptRange: every range of the 100-byte vector", () => {
  for (let a = 0; a < 4; a++) {
    for (let b = a + 1; b <= 4; b++) {
      const title = `[${a}, ${b}) decrypts to plaintext[${CHUNK * a}, ${Math.min(CHUNK * b, 100)})`;
      it(title, async () => {
        const opened = await openFile(subkeys, header);
        const input = ctSlice(a, b);
        for (const pieces of [[input.length], "bytewise"] as const) {
          const stream = decryptRange(opened, { firstChunk: a, endChunk: b });
          const { out, error } = await drain(stream, input, pieces as number[] | "bytewise");
          expect(error).toBeUndefined();
          expect(out).toEqual(ptSlice(a, b));
          await expect(stream.done).resolves.toEqual({ bytesWritten: ptSlice(a, b).length });
        }
      });
    }
  }

  it("[0, 2) + [2, 4) concatenate to the whole plaintext", async () => {
    const opened = await openFile(subkeys, header);
    const first = await collect(
      fromPieces(ctSlice(0, 2), [ctSlice(0, 2).length]).pipeThrough(
        decryptRange(opened, { firstChunk: 0, endChunk: 2 }),
      ),
    );
    const second = await collect(
      fromPieces(ctSlice(2, 4), [ctSlice(2, 4).length]).pipeThrough(
        decryptRange(opened, { firstChunk: 2, endChunk: 4 }),
      ),
    );
    expect(concat(first, second)).toEqual(plaintext);
  });
});

describe("decryptRange: integrity", () => {
  async function expectIntegrityError(
    range: { firstChunk: number; endChunk: number },
    input: Uint8Array,
  ): Promise<void> {
    const opened = await openFile(subkeys, header);
    for (const pieces of [[input.length], "bytewise"] as const) {
      const stream = decryptRange(opened, range);
      const { error } = await drain(stream, input, pieces as number[] | "bytewise");
      expect(error).toBeInstanceOf(IntegrityError);
      await expect(stream.done).rejects.toBe(error);
    }
  }

  it("a flipped byte fails with IntegrityError, releasing no plaintext of that chunk", async () => {
    const input = ctSlice(1, 3);
    for (const at of [0, 47, 48, input.length - 1]) {
      const bad = input.slice();
      bad[at]! ^= 1;
      await expectIntegrityError({ firstChunk: 1, endChunk: 3 }, bad);
    }
    // A flip in the second chunk still releases the first, verified, chunk only.
    const opened = await openFile(subkeys, header);
    const bad = input.slice();
    bad[60]! ^= 1;
    const { out, error } = await drain(decryptRange(opened, { firstChunk: 1, endChunk: 3 }), bad);
    expect(error).toBeInstanceOf(IntegrityError);
    expect(out).toEqual(ptSlice(1, 2));
  });

  it("one byte short fails with IntegrityError", async () => {
    await expectIntegrityError({ firstChunk: 1, endChunk: 3 }, ctSlice(1, 3).subarray(0, -1));
    await expectIntegrityError({ firstChunk: 3, endChunk: 4 }, ctSlice(3, 4).subarray(0, -1));
  });

  it("no input at all fails with IntegrityError", async () => {
    await expectIntegrityError({ firstChunk: 0, endChunk: 1 }, new Uint8Array(0));
  });

  it("one extra byte fails with IntegrityError", async () => {
    await expectIntegrityError(
      { firstChunk: 1, endChunk: 3 },
      concat(ctSlice(1, 3), Uint8Array.of(0)),
    );
    await expectIntegrityError(
      { firstChunk: 2, endChunk: 4 },
      concat(ctSlice(2, 4), Uint8Array.of(0)),
    );
  });

  it("chunk 2's ciphertext fed to range [1, 2) fails with IntegrityError", async () => {
    await expectIntegrityError({ firstChunk: 1, endChunk: 2 }, ctSlice(2, 3));
  });

  it("the last chunk fed to a non-final range fails (is_last comes from the header)", async () => {
    // Chunk 3 is 4 plaintext bytes (20 ciphertext bytes); range [2, 3) expects 48 bytes.
    await expectIntegrityError({ firstChunk: 2, endChunk: 3 }, ctSlice(3, 4));
  });

  it("the header itself is not accepted as range input", async () => {
    await expectIntegrityError({ firstChunk: 0, endChunk: 4 }, ciphertext.slice());
  });
});

describe("decryptRange: range validation", () => {
  it("throws FormatError synchronously for a bad range", async () => {
    const opened = await openFile(subkeys, header);
    const bad = [
      { firstChunk: 3, endChunk: 5 },
      { firstChunk: 0, endChunk: 0 },
      { firstChunk: 2, endChunk: 1 },
      { firstChunk: -1, endChunk: 1 },
      { firstChunk: 0.5, endChunk: 1 },
      { firstChunk: 4, endChunk: 5 },
    ];
    for (const range of bad) {
      expect(() => decryptRange(opened, range)).toThrow(FormatError);
    }
  });
});

describe("done on cancel", () => {
  it("createDecryptStream: readable.cancel() rejects done with IntegrityError", async () => {
    const stream = createDecryptStream(subkeys);
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    // Cancel mid-file: after the header and chunk 0 have been processed.
    void writer.write(concat(header, ctSlice(0, 1))).catch(() => {});
    expect((await reader.read()).value).toEqual(ptSlice(0, 1));
    await reader.cancel();
    const error = await stream.done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntegrityError);
    expect((error as Error).message).toMatch(/cancelled/);
    expect((error as Error).message).toBe("decryption did not complete: cancelled");
  });

  it("createDecryptStream: writable.abort() rejects done with IntegrityError", async () => {
    const stream = createDecryptStream(subkeys);
    const writer = stream.writable.getWriter();
    // A pending read lifts the readable's backpressure so the header write is processed.
    const read = stream.readable.getReader().read();
    await writer.write(header.slice());
    await writer.abort(new Error("source failed"));
    await expect(read).rejects.toThrow("source failed");
    const error = await stream.done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(IntegrityError);
    expect((error as Error).message).toMatch(/cancelled/);
  });

  it("decryptRange: readable.cancel() and writable.abort() reject done too", async () => {
    const opened = await openFile(subkeys, header);
    const a = decryptRange(opened, { firstChunk: 0, endChunk: 4 });
    await a.readable.cancel();
    await expect(a.done).rejects.toThrow(/^decryption did not complete: cancelled$/);
    await expect(a.done).rejects.toBeInstanceOf(IntegrityError);

    const b = decryptRange(opened, { firstChunk: 0, endChunk: 4 });
    await b.writable.abort();
    await expect(b.done).rejects.toThrow(/cancelled/);
    await expect(b.done).rejects.toBeInstanceOf(IntegrityError);
  });

  it("done rejects with 'cancelled' and keeps the cancel reason as cause", async () => {
    const opened = await openFile(subkeys, header);
    const s = decryptRange(opened, { firstChunk: 0, endChunk: 4 });
    const reason = new Error("stop");
    await s.readable.cancel(reason);
    await expect(s.done).rejects.toMatchObject({
      name: "IntegrityError",
      message: "decryption did not complete: cancelled",
      cause: reason,
    });
  });

  it("done keeps the abort reason as cause too (createDecryptStream)", async () => {
    const stream = createDecryptStream(subkeys);
    const reason = new Error("source failed");
    await stream.writable.abort(reason);
    await expect(stream.done).rejects.toMatchObject({
      name: "IntegrityError",
      message: "decryption did not complete: cancelled",
      cause: reason,
    });
  });
});
