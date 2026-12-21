import { describe, it, expect } from "vitest";
import {
  encryptFile,
  encryptRange,
  prepareFile,
  rangeCiphertextSize,
  type FilePlan,
} from "../src/encrypt.js";
import { decryptChunk } from "../src/chunk.js";
import { chunkCiphertextOffset, chunkPlaintextRange } from "../src/sizes.js";
import { FormatError } from "../src/errors.js";
import { collect, fromPieces, testSubkeys } from "./helpers.js";

const CHUNK = 32;

function plaintextOf(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => i & 0xff);
}

async function plan100(): Promise<FilePlan> {
  return prepareFile(await testSubkeys(1), { plaintextSize: 100, chunkSize: CHUNK });
}

function run(
  stream: TransformStream<Uint8Array, Uint8Array>,
  bytes: Uint8Array,
  pieces: number[] | "bytewise" = [bytes.length],
): Promise<Uint8Array> {
  return collect(fromPieces(bytes, pieces).pipeThrough(stream));
}

describe("encryptFile", () => {
  it("emits the header then ciphertextSize bytes in total", async () => {
    const plan = await plan100();
    const out = await run(encryptFile(plan), plaintextOf(100));
    expect(out.length).toBe(plan.ciphertextSize);
    expect(out.subarray(0, 96)).toEqual(plan.header);
  });

  it("produces identical output for any input piece sizes", async () => {
    const plan = await plan100();
    const pt = plaintextOf(100);
    const whole = await run(encryptFile(plan), pt);
    expect(await run(encryptFile(plan), pt, "bytewise")).toEqual(whole);
    expect(await run(encryptFile(plan), pt, [10, 50, 40])).toEqual(whole);
    expect(await run(encryptFile(plan), pt, [0, 32, 0, 33, 35, 0])).toEqual(whole);
  });

  it("output chunks decrypt back to the plaintext with decryptChunk", async () => {
    const plan = await plan100();
    const pt = plaintextOf(100);
    const out = await run(encryptFile(plan), pt, [7, 93]);
    const { noncePrefix, plaintextSize } = plan.parsed;
    const recovered: number[] = [];
    for (let i = 0; i < plan.chunkCount; i++) {
      const { start, end, isLast } = chunkPlaintextRange(i, plaintextSize, CHUNK);
      const off = chunkCiphertextOffset(i, CHUNK);
      const ct = out.subarray(off, off + (end - start) + 16);
      const opened = await decryptChunk(plan.fileKey, noncePrefix, plan.headerHash, i, isLast, ct);
      recovered.push(...opened);
    }
    expect(Uint8Array.from(recovered)).toEqual(pt);
  });

  it("errors with FormatError on too few input bytes", async () => {
    const plan = await plan100();
    await expect(run(encryptFile(plan), plaintextOf(99))).rejects.toBeInstanceOf(FormatError);
    await expect(run(encryptFile(plan), plaintextOf(64))).rejects.toBeInstanceOf(FormatError);
  });

  it("errors with FormatError on too many input bytes", async () => {
    const plan = await plan100();
    await expect(run(encryptFile(plan), plaintextOf(101))).rejects.toBeInstanceOf(FormatError);
    await expect(run(encryptFile(plan), plaintextOf(101), "bytewise")).rejects.toBeInstanceOf(
      FormatError,
    );
  });

  it("errors as soon as the excess byte is written, before close", async () => {
    const plan = await plan100();
    const ts = encryptFile(plan);
    const outcome = collect(ts.readable).then(
      () => null,
      (e: unknown) => e,
    );
    const writer = ts.writable.getWriter();
    await writer.write(plaintextOf(100));
    await expect(writer.write(new Uint8Array(1))).rejects.toBeInstanceOf(FormatError);
    expect(await outcome).toBeInstanceOf(FormatError);
  });

  it("does not retain caller buffers between writes", async () => {
    const plan = await plan100();
    const pt = plaintextOf(100);
    const expected = await run(encryptFile(plan), pt);
    const ts = encryptFile(plan);
    const out = collect(ts.readable);
    const writer = ts.writable.getWriter();
    for (const [a, b] of [
      [0, 10],
      [10, 45],
      [45, 100],
    ] as const) {
      const piece = pt.slice(a, b);
      await writer.write(piece);
      piece.fill(0xee); // must not affect output
    }
    await writer.close();
    expect(await out).toEqual(expected);
  });

  it("encrypts the empty file as header plus one tag-only chunk", async () => {
    const plan = await prepareFile(await testSubkeys(1), { plaintextSize: 0, chunkSize: CHUNK });
    const ts = encryptFile(plan);
    const out = collect(ts.readable);
    await ts.writable.getWriter().close();
    const bytes = await out;
    expect(bytes.length).toBe(112);
    expect(bytes.subarray(0, 96)).toEqual(plan.header);
    const opened = await decryptChunk(
      plan.fileKey,
      plan.parsed.noncePrefix,
      plan.headerHash,
      0,
      true,
      bytes.subarray(96),
    );
    expect(opened.length).toBe(0);
  });

  it("rejects any input for the empty file", async () => {
    const plan = await prepareFile(await testSubkeys(1), { plaintextSize: 0, chunkSize: CHUNK });
    await expect(run(encryptFile(plan), plaintextOf(1))).rejects.toBeInstanceOf(FormatError);
  });
});

describe("encryptRange", () => {
  it("ranges concatenate to the whole-file output", async () => {
    const plan = await plan100();
    const pt = plaintextOf(100);
    const whole = await run(encryptFile(plan), pt);
    const first = await run(encryptRange(plan, { firstChunk: 0, endChunk: 2 }), pt.slice(0, 64));
    const second = await run(
      encryptRange(plan, { firstChunk: 2, endChunk: 4 }),
      pt.slice(64),
      "bytewise",
    );
    expect(first.subarray(0, 96)).toEqual(plan.header);
    expect(second.length).toBe(36 + 32);
    const joined = new Uint8Array(first.length + second.length);
    joined.set(first);
    joined.set(second, first.length);
    expect(joined).toEqual(whole);
  });

  it("a middle range has no header and uses isLast only for the file's last chunk", async () => {
    const plan = await plan100();
    const pt = plaintextOf(100);
    const whole = await run(encryptFile(plan), pt);
    const mid = await run(encryptRange(plan, { firstChunk: 1, endChunk: 3 }), pt.slice(32, 96));
    const from = chunkCiphertextOffset(1, CHUNK);
    expect(mid).toEqual(whole.subarray(from, from + 2 * (CHUNK + 16)));
    const last = await run(encryptRange(plan, { firstChunk: 3, endChunk: 4 }), pt.slice(96));
    expect(last).toEqual(whole.subarray(chunkCiphertextOffset(3, CHUNK)));
  });

  it("errors with FormatError on the wrong number of input bytes for the range", async () => {
    const plan = await plan100();
    const range = { firstChunk: 1, endChunk: 3 };
    await expect(run(encryptRange(plan, range), plaintextOf(63))).rejects.toBeInstanceOf(
      FormatError,
    );
    await expect(run(encryptRange(plan, range), plaintextOf(65))).rejects.toBeInstanceOf(
      FormatError,
    );
  });

  it("throws FormatError synchronously for an invalid range", async () => {
    const plan = await plan100();
    expect(() => encryptRange(plan, { firstChunk: 3, endChunk: 5 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: 2, endChunk: 2 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: 3, endChunk: 2 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: -1, endChunk: 2 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: 0.5, endChunk: 2 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: 0, endChunk: NaN })).toThrow(FormatError);
  });

  it("the empty file accepts only the range {0, 1}", async () => {
    const plan = await prepareFile(await testSubkeys(1), { plaintextSize: 0, chunkSize: CHUNK });
    expect(() => encryptRange(plan, { firstChunk: 0, endChunk: 2 })).toThrow(FormatError);
    expect(() => encryptRange(plan, { firstChunk: 1, endChunk: 1 })).toThrow(FormatError);
    const range = { firstChunk: 0, endChunk: 1 };
    const out = await run(encryptRange(plan, range), new Uint8Array(0), []);
    expect(out.length).toBe(112);
  });
});

describe("rangeCiphertextSize", () => {
  it("matches the bytes emitted and sums to ciphertextSize", async () => {
    const plan = await plan100();
    const a = { firstChunk: 0, endChunk: 2 };
    const b = { firstChunk: 2, endChunk: 4 };
    expect(rangeCiphertextSize(plan, a)).toBe(96 + 64 + 32);
    expect(rangeCiphertextSize(plan, b)).toBe(36 + 32);
    expect(rangeCiphertextSize(plan, a) + rangeCiphertextSize(plan, b)).toBe(plan.ciphertextSize);
    expect(rangeCiphertextSize(plan, { firstChunk: 0, endChunk: 4 })).toBe(plan.ciphertextSize);
  });

  it("is 112 for the empty file", async () => {
    const plan = await prepareFile(await testSubkeys(1), { plaintextSize: 0, chunkSize: CHUNK });
    expect(rangeCiphertextSize(plan, { firstChunk: 0, endChunk: 1 })).toBe(112);
  });

  it("throws FormatError for an invalid range", async () => {
    const plan = await plan100();
    expect(() => rangeCiphertextSize(plan, { firstChunk: 3, endChunk: 5 })).toThrow(FormatError);
    expect(() => rangeCiphertextSize(plan, { firstChunk: 1, endChunk: 1 })).toThrow(FormatError);
  });
});
