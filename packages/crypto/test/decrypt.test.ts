import { describe, it, expect } from "vitest";
import { createDecryptStream, readHeader } from "../src/decrypt.js";
import { encryptFile, prepareFile } from "../src/encrypt.js";
import { concat } from "../src/bytes.js";
import { decodeHeader, encodeHeader } from "../src/header.js";
import { generateFileKey, wrapFileKey } from "../src/filekey.js";
import { FormatError, IntegrityError, KeyError } from "../src/errors.js";
import type { Subkeys } from "../src/keys.js";
import { collect, fromPieces, testSubkeys } from "./helpers.js";

const CHUNK = 32;
const HEADER = 96;
const CT_CHUNK = CHUNK + 16; // ciphertext bytes of a full chunk

function plaintextOf(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff);
}

async function encrypted(subkeys: Subkeys, plaintext: Uint8Array): Promise<Uint8Array> {
  const plan = await prepareFile(subkeys, { plaintextSize: plaintext.length, chunkSize: CHUNK });
  return collect(fromPieces(plaintext, [plaintext.length]).pipeThrough(encryptFile(plan)));
}

/** Offset of ciphertext chunk i in a CHUNK-sized file. */
function chunkOff(i: number): number {
  return HEADER + i * CT_CHUNK;
}

/** Piece sizes that split `total` bytes at the given offsets (offsets outside (0,total) dropped). */
function splitAt(total: number, offsets: number[]): number[] {
  const cuts = offsets.filter((o) => o > 0 && o < total);
  const sizes: number[] = [];
  let prev = 0;
  for (const c of [...cuts, total]) {
    sizes.push(c - prev);
    prev = c;
  }
  return sizes;
}

/**
 * Feeds `bytes` through the stream and reads its output until it ends or errors.
 * Returns everything the reader received and the error, if any.
 */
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

async function decryptAll(
  subkeys: Subkeys,
  ciphertext: Uint8Array,
  pieces: number[] | "bytewise" = [ciphertext.length],
): Promise<Uint8Array> {
  return collect(fromPieces(ciphertext, pieces).pipeThrough(createDecryptStream(subkeys)));
}

async function expectIntegrityError(subkeys: Subkeys, ciphertext: Uint8Array): Promise<void> {
  await expect(decryptAll(subkeys, ciphertext)).rejects.toBeInstanceOf(IntegrityError);
  await expect(decryptAll(subkeys, ciphertext, "bytewise")).rejects.toBeInstanceOf(
    IntegrityError,
  );
}

describe("createDecryptStream: round trip", () => {
  for (const size of [100, 0, 32, 64]) {
    it(`recovers a ${size}-byte plaintext and resolves done with bytesWritten`, async () => {
      const subkeys = await testSubkeys(1);
      const pt = plaintextOf(size);
      const ct = await encrypted(subkeys, pt);
      const stream = createDecryptStream(subkeys);
      const out = await collect(fromPieces(ct, [ct.length]).pipeThrough(stream));
      expect(out).toEqual(pt);
      const result = await stream.done;
      expect(result.bytesWritten).toBe(size);
      expect(result.header.plaintextSize).toBe(size);
      expect(result.header.chunkSize).toBe(CHUNK);
      expect(result.header.keyId).toEqual(subkeys.keyId);
    });

    it(`gives identical output for any delivery of a ${size}-byte file`, async () => {
      const subkeys = await testSubkeys(1);
      const pt = plaintextOf(size);
      const ct = await encrypted(subkeys, pt);
      expect(await decryptAll(subkeys, ct, "bytewise")).toEqual(pt);
      expect(await decryptAll(subkeys, ct, [ct.length])).toEqual(pt);
      const oddSplit = splitAt(ct.length, [95, HEADER + CT_CHUNK + 1]);
      expect(await decryptAll(subkeys, ct, oddSplit)).toEqual(pt);
      expect(await decryptAll(subkeys, ct, [0, ...splitAt(ct.length, [1, 97, 98]), 0])).toEqual(pt);
    });
  }
});

describe("createDecryptStream: key and header checks", () => {
  it("rejects the wrong key with KeyError naming both fingerprints, emitting nothing", async () => {
    const right = await testSubkeys(1);
    const wrong = await testSubkeys(2);
    const ct = await encrypted(right, plaintextOf(100));
    const deliveries: (number[] | "bytewise")[] = [[ct.length], "bytewise"];
    for (const pieces of deliveries) {
      const stream = createDecryptStream(wrong);
      const { out, error } = await drain(stream, ct, pieces);
      expect(error).toBeInstanceOf(KeyError);
      const message = (error as Error).message;
      expect(message).toContain(right.fingerprint);
      expect(message).toContain(wrong.fingerprint);
      expect(message).toBe(
        `file was encrypted with key ${right.fingerprint}, provided key is ${wrong.fingerprint}`,
      );
      expect(out.length).toBe(0);
      await expect(stream.done).rejects.toBe(error);
    }
  });

  it("rejects a bad header with FormatError", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    ct[0] = 0x58; // break the magic
    await expect(decryptAll(subkeys, ct)).rejects.toBeInstanceOf(FormatError);
  });

  it("rejects a tampered wrapped file key with IntegrityError, emitting nothing", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    ct[40]! ^= 0x01; // inside wrappedFileKey (25..84)
    const { out, error } = await drain(createDecryptStream(subkeys), ct);
    expect(error).toBeInstanceOf(IntegrityError);
    expect(out.length).toBe(0);
  });

  it("rejects a header whose plaintextSize was patched to 99 at chunk 0", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    const patched = encodeHeader({ ...decodeHeader(ct.subarray(0, HEADER)), plaintextSize: 99 });
    const tampered = concat(patched, ct.subarray(HEADER));
    const { out, error } = await drain(createDecryptStream(subkeys), tampered, "bytewise");
    expect(error).toBeInstanceOf(IntegrityError);
    expect((error as Error).message).toContain("chunk 0");
    expect(out.length).toBe(0);
  });
});

describe("createDecryptStream: truncation, reordering, trailing data", () => {
  it("detects truncation by one byte", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    await expectIntegrityError(subkeys, ct.subarray(0, ct.length - 1));
  });

  it("detects removal of the entire last chunk (ends on a chunk boundary)", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    await expectIntegrityError(subkeys, ct.subarray(0, chunkOff(3)));
  });

  it("detects removal of the last whole chunk of an exact-multiple file", async () => {
    const subkeys = await testSubkeys(1);
    const pt = plaintextOf(64);
    const ct = await encrypted(subkeys, pt);
    expect(ct.length).toBe(chunkOff(2));
    expect(await decryptAll(subkeys, ct)).toEqual(pt);
    await expectIntegrityError(subkeys, ct.subarray(0, chunkOff(1)));
  });

  it("detects a stream that ends inside or right after the header", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    await expectIntegrityError(subkeys, ct.subarray(0, 0));
    await expectIntegrityError(subkeys, ct.subarray(0, 50));
    await expectIntegrityError(subkeys, ct.subarray(0, HEADER));
  });

  it("reports truncation as IntegrityError even when the expected size is not representable", async () => {
    // A correctly keyed header (wrapped file key authenticates) whose plaintext size is so
    // large that header + plaintext + tags exceeds Number.MAX_SAFE_INTEGER. The stream ends
    // just after the header: that is truncation, never a FormatError from the size arithmetic.
    const subkeys = await testSubkeys(1);
    for (const chunkSize of [16, CHUNK, 4 * 1_048_576]) {
      const header = encodeHeader({
        version: 1,
        keyId: subkeys.keyId,
        chunkSize,
        noncePrefix: new Uint8Array(8),
        wrappedFileKey: await wrapFileKey(subkeys, generateFileKey()),
        plaintextSize: 2 ** 53 - 1,
      });
      for (const tail of [0, 10]) {
        const truncated = concat(header, new Uint8Array(tail));
        const stream = createDecryptStream(subkeys);
        const { out, error } = await drain(stream, truncated);
        expect(error).toBeInstanceOf(IntegrityError);
        expect((error as Error).message).toMatch(/^truncated: /);
        expect(out.length).toBe(0);
        await expect(stream.done).rejects.toBe(error);
      }
    }
  });

  it("detects swapped chunks 1 and 2", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    const swapped = concat(
      ct.subarray(0, chunkOff(1)),
      ct.subarray(chunkOff(2), chunkOff(3)),
      ct.subarray(chunkOff(1), chunkOff(2)),
      ct.subarray(chunkOff(3)),
    );
    expect(swapped.length).toBe(ct.length);
    await expectIntegrityError(subkeys, swapped);
  });

  it("detects a duplicated chunk 1", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    const duplicated = concat(
      ct.subarray(0, chunkOff(2)),
      ct.subarray(chunkOff(1), chunkOff(2)),
      ct.subarray(chunkOff(2)),
    );
    await expectIntegrityError(subkeys, duplicated);
  });

  it("detects one extra trailing byte after a valid file", async () => {
    const subkeys = await testSubkeys(1);
    for (const size of [100, 0, 64]) {
      const ct = await encrypted(subkeys, plaintextOf(size));
      await expectIntegrityError(subkeys, concat(ct, Uint8Array.of(0)));
    }
  });

  it("emits exactly chunks 0-1 before failing on a flipped byte in chunk 2", async () => {
    const subkeys = await testSubkeys(1);
    const pt = plaintextOf(100);
    const ct = await encrypted(subkeys, pt);
    ct[chunkOff(2) + 5]! ^= 0x80;
    const chunkAligned = [HEADER, CT_CHUNK, CT_CHUNK, CT_CHUNK, ct.length - chunkOff(3)];
    const deliveries: (number[] | "bytewise")[] = ["bytewise", chunkAligned];
    for (const pieces of deliveries) {
      const stream = createDecryptStream(subkeys);
      const { out, error } = await drain(stream, ct, pieces);
      expect(error).toBeInstanceOf(IntegrityError);
      expect((error as Error).message).toContain("chunk 2");
      expect(out).toEqual(pt.subarray(0, 2 * CHUNK));
      await expect(stream.done).rejects.toBe(error);
    }
    // Whatever the delivery, nothing past chunk 1 is ever received.
    const { out, error } = await drain(createDecryptStream(subkeys), ct);
    expect(error).toBeInstanceOf(IntegrityError);
    expect(out.length).toBeLessThanOrEqual(2 * CHUNK);
    expect(out).toEqual(pt.subarray(0, out.length));
  });
});

describe("createDecryptStream: done promise", () => {
  it("does not leave an unobserved done rejection unhandled", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    // `done` is never touched here; vitest fails the run on an unhandled rejection.
    await expect(decryptAll(subkeys, ct.subarray(0, ct.length - 1))).rejects.toBeInstanceOf(
      IntegrityError,
    );
  });
});

describe("readHeader", () => {
  it("decodes the first 96 bytes of a ciphertext", async () => {
    const subkeys = await testSubkeys(1);
    const ct = await encrypted(subkeys, plaintextOf(100));
    const header = readHeader(ct);
    expect(header).toEqual(decodeHeader(ct.subarray(0, HEADER)));
    expect(header.plaintextSize).toBe(100);
  });

  it("throws FormatError on 50 bytes", () => {
    expect(() => readHeader(new Uint8Array(50))).toThrow(FormatError);
  });
});
