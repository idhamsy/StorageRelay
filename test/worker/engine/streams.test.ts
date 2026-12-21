// Stream plumbing for whole-file transfers: peeking a header, fixed-length bodies, temp names,
// counting the source and holding back the last bytes until the pipeline has proven itself.
import { describe, expect, it } from "vitest";
import { PART_STEP_BUDGET_FAIL_MIN, PART_STEP_BUDGET_MIN, WHOLE_STEP_BUDGET_MIN } from "../../../shared/whole-file-limits.js";
import {
  BUFFERED_PIECE,
  BodyLengthError,
  DESTINATION_TOO_SLOW_CODE,
  PART_SPEEDUP,
  PART_WATCH_FIRST_MS,
  PART_WATCH_TICK_MS,
  PART_WATCH_WINDOW_MS,
  SOURCE_TOO_SLOW_CODE,
  STEP_TOO_SLOW_CODE,
  SourceSizeChanged,
  StepTooSlow,
  UPLOAD_DEADLINE_SLACK_MS,
  buffered,
  countedSource,
  exactLength,
  holdBack,
  isTempName,
  partWatch,
  peekPrefix,
  slowPartError,
  tempPathFor,
  untilDeadline,
  type PartWatchTimers,
  type SlowSide,
  type VerdictClause,
} from "../../../src/engine/streams.js";
import { sideOf } from "../../../src/providers/side.js";
import { Transient, type UploadDeadline } from "../../../src/providers/types.js";

function piecesOf(...pieces: number[][]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(new Uint8Array(p));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("peekPrefix", () => {
  it("returns the first n bytes across pieces, and the rest replays them", async () => {
    const { prefix, rest } = await peekPrefix(piecesOf(range(0, 3), range(3, 8), range(8, 12)), 6);
    expect([...prefix]).toEqual(range(0, 6));
    expect([...(await collect(rest))]).toEqual(range(0, 12));
  });

  it("returns a shorter prefix only at end of stream", async () => {
    const { prefix, rest } = await peekPrefix(piecesOf(range(0, 4)), 96);
    expect([...prefix]).toEqual(range(0, 4));
    expect([...(await collect(rest))]).toEqual(range(0, 4));
  });

  it("handles an empty stream", async () => {
    const { prefix, rest } = await peekPrefix(piecesOf(), 96);
    expect(prefix.length).toBe(0);
    expect((await collect(rest)).length).toBe(0);
  });

  it("cancelling the rest cancels the source", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { prefix, rest } = await peekPrefix(source, 4);
    expect(prefix.length).toBe(4);
    await rest.cancel();
    expect(cancelled).toBe(true);
  });
});

describe("exactLength", () => {
  it("passes exactly `size` bytes through", async () => {
    expect([...(await collect(exactLength(piecesOf(range(0, 3), range(3, 5)), 5)))]).toEqual(range(0, 5));
    expect([...(await collect(exactLength(piecesOf(), 0)))]).toEqual([]);
  });

  it("errors with BodyLengthError when the stream is longer or shorter than declared", async () => {
    await expect(collect(exactLength(piecesOf(range(0, 6)), 5))).rejects.toBeInstanceOf(BodyLengthError);
    await expect(collect(exactLength(piecesOf(range(0, 4)), 5))).rejects.toBeInstanceOf(BodyLengthError);
  });

  it("never passes the bytes beyond `size`", async () => {
    const reader = exactLength(piecesOf(range(0, 5), range(5, 7)), 5).getReader();
    expect([...(await reader.read()).value!]).toEqual(range(0, 5));
    await expect(reader.read()).rejects.toBeInstanceOf(BodyLengthError);
  });
});

describe("tempPathFor", () => {
  it("is a .ecs-tmp- name in the destination's folder, from the run id and 16 hex of the path's hash", async () => {
    const runId = "0123abcd-ffff-4444-8888-000000000000";
    const h = (await sha256Hex("out/sub/file.txt")).slice(0, 16);
    expect(await tempPathFor("out/sub/file.txt", runId)).toBe(`out/sub/.ecs-tmp-0123abcd-${h}`);
    const top = (await sha256Hex("file.txt")).slice(0, 16);
    expect(await tempPathFor("file.txt", runId)).toBe(`.ecs-tmp-0123abcd-${top}`);
    expect(await tempPathFor("out/sub/file.txt", runId)).not.toMatch(/\.part$/);
  });

  it("tempPathFor puts the claim in the name, or the run-id prefix without one (undefined or null); both names pass isTempName and keep the folder", async () => {
    const runId = "0123abcd-ffff-4444-8888-000000000000";
    const h = (await sha256Hex("out/sub/file.txt")).slice(0, 16);
    const claimed = await tempPathFor("out/sub/file.txt", runId, "9f8e7d6c");
    expect(claimed).toBe(`out/sub/.ecs-tmp-9f8e7d6c-${h}`);
    const top = (await sha256Hex("file.txt")).slice(0, 16);
    expect(await tempPathFor("file.txt", runId, "00ff00ff")).toBe(`.ecs-tmp-00ff00ff-${top}`);
    // No claim (a multipart item, an item claimed before migration 0013): the run-id name.
    const legacy = `out/sub/.ecs-tmp-0123abcd-${h}`;
    expect(await tempPathFor("out/sub/file.txt", runId)).toBe(legacy);
    expect(await tempPathFor("out/sub/file.txt", runId, undefined)).toBe(legacy);
    expect(await tempPathFor("out/sub/file.txt", runId, null)).toBe(legacy);
    // Two attempts of one item (two claims) never share a name; the hash part is the path's.
    const other = await tempPathFor("out/sub/file.txt", runId, "9f8e7d6d");
    expect(other).not.toBe(claimed);
    expect(other.slice(-16)).toBe(claimed.slice(-16));
    for (const temp of [claimed, legacy, other]) {
      expect(temp.slice(0, temp.lastIndexOf("/"))).toBe("out/sub");
      expect(isTempName(temp.slice(temp.lastIndexOf("/") + 1)), temp).toBe(true);
    }
  });

  it("a claim that is not 8 lower-case hex is refused", async () => {
    const runId = "0123abcd-ffff-4444-8888-000000000000";
    for (const claim of ["", "9f8e7d6", "9f8e7d6c0", "9F8E7D6C", "9f8e7d6g", "9f8e-d6c", "../../x1", " 9f8e7d6"]) {
      await expect(tempPathFor("out/a.bin", runId, claim), JSON.stringify(claim)).rejects.toBeInstanceOf(RangeError);
    }
  });
});

describe("isTempName", () => {
  it("is true for every name tempPathFor makes (run ids are UUIDs: lower-case hex; claims are 8 lower-case hex)", async () => {
    for (let i = 0; i < 20; i++) {
      const runId = crypto.randomUUID();
      expect(runId.slice(0, 8)).toMatch(/^[0-9a-f]{8}$/);
      const claim = [...crypto.getRandomValues(new Uint8Array(4))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const path = `out/dir ${i}/file ${i}.bin`;
      for (const temp of [await tempPathFor(path, runId), await tempPathFor(path, runId, claim)]) {
        expect(isTempName(temp.slice(temp.lastIndexOf("/") + 1))).toBe(true);
      }
    }
  });

  it("is false for names that merely start like one", () => {
    for (const name of [
      ".ecs-tmp-notes.txt",
      ".ecs-tmp-",
      ".ecs-tmp-0123abcd-0123456789abcde", // 15 hex
      ".ecs-tmp-0123abcd-0123456789abcdef0", // 17 hex
      ".ecs-tmp-0123abcd-0123456789ABCDEF",
      ".ecs-tmp-0123abcd-0123456789abcdef.bak",
      "x.ecs-tmp-0123abcd-0123456789abcdef",
      "dir/.ecs-tmp-0123abcd-0123456789abcdef", // a name, not a path
    ]) {
      expect(isTempName(name), name).toBe(false);
    }
  });
});

describe("countedSource", () => {
  it("passes a source of the declared size", async () => {
    const counted = countedSource(piecesOf(range(0, 3), range(3, 5)), 5);
    expect([...(await collect(counted.stream))]).toEqual(range(0, 5));
    expect(counted.sizeChanged()).toBe(false);
  });

  it("errors with SourceSizeChanged on a longer source, before passing the extra bytes", async () => {
    const counted = countedSource(piecesOf(range(0, 5), range(5, 6)), 5);
    await expect(collect(counted.stream)).rejects.toBeInstanceOf(SourceSizeChanged);
    expect(counted.sizeChanged()).toBe(true);
  });

  it("errors with SourceSizeChanged on a shorter source", async () => {
    const counted = countedSource(piecesOf(range(0, 4)), 5);
    await expect(collect(counted.stream)).rejects.toBeInstanceOf(SourceSizeChanged);
    expect(counted.sizeChanged()).toBe(true);
  });

  it("cancel() cancels the underlying source", async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const counted = countedSource(source, 100);
    await counted.cancel();
    expect(cancelled).toBe(true);
    expect(counted.sizeChanged()).toBe(false);
  });

  it("cancel() while a read is waiting on the source is not a size change", async () => {
    // A source that never answers until cancelled (a stalled connection whose upload failed).
    const source = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }, { highWaterMark: 0 });
    const counted = countedSource(source, 100);
    const reading = counted.stream.getReader().read().catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    await counted.cancel();
    await reading;
    await new Promise((r) => setTimeout(r, 0));
    expect(counted.sizeChanged()).toBe(false);
  });
});

describe("holdBack", () => {
  it("releases the last piece only once `until` resolves", async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => (release = r));
    const reader = holdBack(piecesOf([1, 2], [3], [4, 5]), () => until).getReader();
    expect([...(await reader.read()).value!]).toEqual([1, 2]);
    expect([...(await reader.read()).value!]).toEqual([3]);
    let last: ReadableStreamReadResult<Uint8Array> | null = null;
    const pending = reader.read().then((r) => (last = r));
    await new Promise((r) => setTimeout(r, 10));
    expect(last).toBeNull();
    release();
    await pending;
    expect([...last!.value!]).toEqual([4, 5]);
    expect((await reader.read()).done).toBe(true);
  });

  it("never releases the last piece when `until` rejects", async () => {
    const seen: number[] = [];
    const out = holdBack(piecesOf([1, 2], [3]), () => Promise.reject(new Error("not verified")));
    const reader = out.getReader();
    await expect(
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          seen.push(...value);
        }
      })(),
    ).rejects.toThrow("not verified");
    expect(seen).toEqual([1, 2]);
  });
});

describe("untilDeadline (plan sftp-big, Q8: a file alone in its step, on a clock the test owns)", () => {
  /** A source that hands out `pieces` one per pull (highWaterMark 0), counting pulls and cancels. */
  function counting(pieces: number[][]) {
    const seen = { pulls: 0, cancels: 0, reason: undefined as unknown };
    let i = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          seen.pulls++;
          const next = pieces[i++];
          if (next === undefined) controller.close();
          else controller.enqueue(new Uint8Array(next));
        },
        cancel(reason) {
          seen.cancels++;
          seen.reason = reason;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, seen };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));
  /** An `onLate` that counts its calls. */
  function counter() {
    const c = {
      n: 0,
      fn: () => {
        c.n++;
      },
    };
    return c;
  }

  it("passes every byte through before the deadline", async () => {
    const late = counter();
    const out = untilDeadline(piecesOf(range(0, 3), range(3, 7)), 2_000, late.fn, () => 1_000);
    expect([...(await collect(out))]).toEqual(range(0, 7));
    expect(late.n).toBe(0);
  });

  it("a chunk that comes back at or after the deadline: StepTooSlow, onLate once, the source cancelled, that chunk not passed on", async () => {
    for (const after of [0, 1]) {
      let t = 1_000;
      const late = counter();
      const { stream, seen } = counting([[1, 2], [3, 4], [5]]);
      const reader = untilDeadline(stream, 2_000, late.fn, () => t).getReader();
      expect([...(await reader.read()).value!]).toEqual([1, 2]);
      t = 2_000 + after; // at the deadline, then past it
      const failed = await reader.read().then(
        () => null,
        (e: unknown) => e,
      );
      expect(failed).toBeInstanceOf(StepTooSlow);
      expect((failed as Error).name).toBe(STEP_TOO_SLOW_CODE);
      expect(STEP_TOO_SLOW_CODE).toBe("StepTooSlow");
      expect(late.n).toBe(1);
      await tick();
      expect(seen.cancels).toBe(1);
      // [3, 4] was read from the source and dropped: the stream stays errored, nothing more comes.
      expect(seen.pulls).toBe(2);
      await expect(reader.read()).rejects.toBeInstanceOf(StepTooSlow);
      expect(late.n).toBe(1);
    }
  });

  it("the deadline passes after the last chunk was handed on: the next pull closes the stream and onLate is not called; the same through exactLength", async () => {
    let t = 1_000;
    const late = counter();
    const reader = untilDeadline(piecesOf([1, 2], [3]), 2_000, late.fn, () => t).getReader();
    expect([...(await reader.read()).value!]).toEqual([1, 2]);
    expect([...(await reader.read()).value!]).toEqual([3]);
    t = 3_000;
    expect((await reader.read()).done).toBe(true);
    expect(late.n).toBe(0);

    // exactLength pulls once more after the last chunk: that pull finds the end, not StepTooSlow.
    let u = 1_000;
    const checked = exactLength(untilDeadline(piecesOf([1, 2], [3]), 2_000, late.fn, () => u), 3).getReader();
    expect([...(await checked.read()).value!]).toEqual([1, 2]);
    expect([...(await checked.read()).value!]).toEqual([3]);
    u = 3_000;
    expect((await checked.read()).done).toBe(true);
    expect(late.n).toBe(0);
  });

  it("an empty stream with a deadline in the past closes", async () => {
    const late = counter();
    expect([...(await collect(untilDeadline(piecesOf(), 0, late.fn, () => 1_000)))]).toEqual([]);
    expect(late.n).toBe(0);
  });

  it("a cancel from the reader cancels the source with its reason; one chunk is read per pull", async () => {
    const late = counter();
    const { stream, seen } = counting([[1], [2], [3], [4]]);
    const reader = untilDeadline(stream, 2_000, late.fn, () => 1_000).getReader();
    await tick();
    expect(seen.pulls).toBe(0); // nothing is read before the reader asks
    expect([...(await reader.read()).value!]).toEqual([1]);
    await tick();
    expect(seen.pulls).toBe(1);
    expect([...(await reader.read()).value!]).toEqual([2]);
    await tick();
    expect(seen.pulls).toBe(2);
    await reader.cancel("refused");
    expect(seen.cancels).toBe(1);
    expect(seen.reason).toBe("refused");
    expect(late.n).toBe(0);
  });

  it("cancel while a read is pending (M-3): the source is cancelled once, onLate is not called, nothing throws", async () => {
    const late = counter();
    let cancels = 0;
    // A source whose pull does not answer until it is cancelled (a stalled connection).
    const source = new ReadableStream<Uint8Array>(
      {
        pull: () => new Promise(() => {}),
        cancel() {
          cancels++;
        },
      },
      { highWaterMark: 0 },
    );
    const reader = untilDeadline(source, 0, late.fn, () => 1_000).getReader();
    const reading = reader.read();
    await tick();
    await reader.cancel();
    expect((await reading).done).toBe(true);
    await tick();
    await tick();
    expect(cancels).toBe(1);
    expect(late.n).toBe(0);
  });

  it("the source's own error passes through as it is, and onLate is not called (even past the deadline)", async () => {
    let t = 1_000;
    const late = counter();
    const boom = new Transient("source read failed: network error");
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulls++ === 0) controller.enqueue(new Uint8Array([1]));
          else controller.error(boom);
        },
      },
      { highWaterMark: 0 },
    );
    const reader = untilDeadline(source, 2_000, late.fn, () => t).getReader();
    expect([...(await reader.read()).value!]).toEqual([1]);
    t = 5_000;
    await expect(reader.read()).rejects.toBe(boom);
    expect(late.n).toBe(0);
  });
});

describe("buffered (transfer speed Task 2: a small file is read into memory, then written)", () => {
  const KiB = 1024;
  const MiB = 1024 * KiB;

  /** Deterministic pseudo-random bytes (xorshift32). */
  function bytesOf(n: number, seed: number): Uint8Array {
    const out = new Uint8Array(n);
    let x = seed >>> 0 || 1;
    for (let i = 0; i < n; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      out[i] = x & 0xff;
    }
    return out;
  }

  function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  /**
   * A source answering one of `pieces` per pull, then the end (or `err` instead of the end when
   * given); `state` tells whether it ended (its last pull answered done) and whether it was cancelled.
   */
  function pulled(pieces: Uint8Array[], err?: unknown) {
    const state = { ended: false, cancelled: false, pulls: 0 };
    const queue = pieces.map((p) => p.slice());
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          state.pulls++;
          const next = queue.shift();
          if (next !== undefined) return controller.enqueue(next);
          if (err !== undefined) return controller.error(err);
          state.ended = true;
          controller.close();
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, state };
  }

  /** `bytes` cut at `cuts` (offsets). */
  function cut(bytes: Uint8Array, cuts: number[]): Uint8Array[] {
    const ends = [...cuts, bytes.length];
    return ends.map((end, i) => bytes.subarray(i === 0 ? 0 : ends[i - 1]!, end));
  }

  async function pieces(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
    const reader = stream.getReader();
    const out: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out;
      out.push(value);
    }
  }

  it("3 MiB + 5 bytes in odd pieces: the source has ended when it resolves; the stream yields the same bytes in pieces of at most 256 KiB, all views of one allocation of exactly the size", async () => {
    expect(BUFFERED_PIECE).toBe(256 * KiB);
    const size = 3 * MiB + 5;
    const input = bytesOf(size, 801);
    const src = pulled(cut(input, [1, 8, 65_545, 365_546, 1_414_125, 2 * MiB + 7, 3 * MiB + 4]));
    const counted = countedSource(src.stream, size);

    const held = await buffered(counted, size);
    // Read whole before anyone asked for a byte: the source connection is already released.
    expect(src.state.ended).toBe(true);
    expect(src.state.cancelled).toBe(false);

    const out = await pieces(held.stream);
    expect(out.length).toBe(Math.ceil(size / BUFFERED_PIECE));
    for (const p of out) expect(p.length).toBeLessThanOrEqual(BUFFERED_PIECE);
    // One allocation: every piece is a view of the same buffer, which is exactly the file's size.
    expect(new Set(out.map((p) => p.buffer)).size).toBe(1);
    expect(out[0]!.buffer.byteLength).toBe(size);
    const joined = new Uint8Array(size);
    let o = 0;
    for (const p of out) {
      joined.set(p, o);
      o += p.length;
    }
    expect(o).toBe(size);
    expect(sameBytes(joined, input)).toBe(true);
    expect(held.sizeChanged()).toBe(false);
    expect(counted.sizeChanged()).toBe(false);
  });

  it("a 0-byte source: the source ended, and the stream closes with no piece", async () => {
    const src = pulled([]);
    const held = await buffered(countedSource(src.stream, 0), 0);
    expect(src.state.ended).toBe(true);
    expect(await pieces(held.stream)).toEqual([]);
    expect(held.sizeChanged()).toBe(false);
  });

  it("a source one byte short rejects SourceSizeChanged, and sizeChanged() of the original is true", async () => {
    const input = bytesOf(300 * KiB, 802);
    const src = pulled(cut(input.subarray(0, input.length - 1), [100_000, 200_000]));
    const counted = countedSource(src.stream, input.length);
    await expect(buffered(counted, input.length)).rejects.toBeInstanceOf(SourceSizeChanged);
    expect(counted.sizeChanged()).toBe(true);
    expect(src.state.ended).toBe(true);
  });

  it("a source one byte long rejects SourceSizeChanged, sizeChanged() of the original is true, and the source was cancelled", async () => {
    const input = bytesOf(300 * KiB, 803);
    const src = pulled([...cut(input, [100_000, 200_000]), new Uint8Array([7])]);
    const counted = countedSource(src.stream, 300 * KiB);
    await expect(buffered(counted, 300 * KiB)).rejects.toBeInstanceOf(SourceSizeChanged);
    expect(counted.sizeChanged()).toBe(true);
    expect(src.state.cancelled).toBe(true);
  });

  it("a source erroring with a Transient mid-way rejects with that same error, marked as the source's", async () => {
    const failure = new Transient("source read failed: 503", { status: 503 });
    const src = pulled([bytesOf(1000, 804)], failure);
    const counted = countedSource(src.stream, 5000);
    let caught: unknown = null;
    await buffered(counted, 5000).catch((e: unknown) => (caught = e));
    expect(caught).toBe(failure);
    expect(sideOf(failure)).toBe("source");
    expect(counted.sizeChanged()).toBe(false);
  });

  it("a source failing mid-way with a network error rejects Transient, marked as the source's", async () => {
    const src = pulled([bytesOf(1000, 805)], new TypeError("Network connection lost."));
    const counted = countedSource(src.stream, 5000);
    let caught: unknown = null;
    await buffered(counted, 5000).catch((e: unknown) => (caught = e));
    expect(caught).toBeInstanceOf(Transient);
    expect(sideOf(caught)).toBe("source");
    expect(counted.sizeChanged()).toBe(false);
  });

  it("a size that is not a non-negative integer is a RangeError, and the source is cancelled", async () => {
    for (const size of [-1, 1.5, Number.NaN]) {
      const src = pulled([bytesOf(10, 806)]);
      await expect(buffered(countedSource(src.stream, 10), size), String(size)).rejects.toBeInstanceOf(RangeError);
      expect(src.state.cancelled, String(size)).toBe(true);
    }
  });

  it("cancel() only ends the stream: a later read rejects, it never throws, twice is harmless, and sizeChanged() stays false", async () => {
    const input = bytesOf(600 * KiB, 807);
    const src = pulled(cut(input, [123_456]));
    const held = await buffered(countedSource(src.stream, input.length), input.length);
    const reader = held.stream.getReader();
    expect((await reader.read()).value?.length).toBe(BUFFERED_PIECE);
    await held.cancel();
    await held.cancel();
    await expect(reader.read()).rejects.toThrow();
    expect(held.sizeChanged()).toBe(false);
    expect(src.state.cancelled).toBe(false); // the source had already ended; nothing more is asked of it
  });

  it("the consumer cancelling the stream (a body refused before it was sent) is harmless, and cancel() after it never throws", async () => {
    const input = bytesOf(10 * KiB, 808);
    const held = await buffered(countedSource(pulled([input]).stream, input.length), input.length);
    await held.stream.cancel(new Error("refused"));
    await held.cancel();
    expect(held.sizeChanged()).toBe(false);
  });

  it("a consumer that detaches the allocation (transfers a piece's buffer): the next read rejects TypeError, never a short end", async () => {
    const input = bytesOf(600 * KiB, 809);
    const held = await buffered(countedSource(pulled(cut(input, [100_000])).stream, input.length), input.length);
    const reader = held.stream.getReader();
    const first = (await reader.read()).value!;
    expect(first.length).toBe(BUFFERED_PIECE);
    // Detaches the one allocation every piece is a view of (ArrayBuffer.prototype.transfer, ES2024).
    (first.buffer as ArrayBuffer).transfer();
    expect(first.buffer.byteLength).toBe(0);
    let caught: unknown = null;
    await reader.read().catch((e: unknown) => (caught = e));
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as Error).message).toBe("buffered: buffer detached");
    // Errored, not ended: a further read rejects too, and cancel() stays harmless.
    await expect(reader.read()).rejects.toThrow();
    await held.cancel();
    expect(held.sizeChanged()).toBe(false);
  });
});

// ------------------------------------------------------------------------------ the part watch
// Plan 2026-11-29-pcloud-api, 10.7 (R26): a clock and timers the test moves, never real time.
// Sizes in bytes; a pace is constant within its span; one piece a second of the test's clock.

/**
 * A clock and two timer lists that it moves: the watch's (`watchTimers`, counted by
 * `watchPending`) and the test's own (`sleep`, for the sources' and readers' pace). `advance`
 * runs every timer that falls due, in order of time and then of setting, and lets the stream work
 * each one starts settle before the next.
 */
function fakeTime(start = 1_000_000) {
  let now = start;
  let next = 0;
  const pending = new Map<number, { at: number; fn: () => void; watch: boolean }>();
  const setOn = (watch: boolean) => (fn: () => void, ms: number) => {
    const id = ++next;
    pending.set(id, { at: now + ms, fn, watch });
    return id;
  };
  const watchTimers: PartWatchTimers = {
    set: setOn(true),
    clear: (handle) => {
      pending.delete(handle as number);
    },
  };
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    now: () => now,
    watchTimers,
    watchPending: () => [...pending.values()].filter((t) => t.watch).length,
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        setOn(false)(() => resolve(), ms);
      }),
    async advance(ms: number): Promise<void> {
      const end = now + ms;
      await settle();
      for (;;) {
        let id = -1;
        let at = Number.POSITIVE_INFINITY;
        for (const [k, t] of pending) if (t.at <= end && t.at < at) [id, at] = [k, t.at];
        if (id < 0) break;
        const t = pending.get(id)!;
        pending.delete(id);
        now = Math.max(now, t.at);
        t.fn();
        await settle();
      }
      now = end;
      await settle();
    },
    /** The clock moves without running a timer (one that then fires late). */
    jump(ms: number): void {
      now += ms;
    },
  };
}
type Time = ReturnType<typeof fakeTime>;

const ZERO = new Uint8Array(2_000_000);
const MiB16 = 16_777_216;
const MiB96 = 100_663_296;
const ONE_MBIT: UploadDeadline = { bytesPerSecond: 125_000, floorMs: 300_000 };
const STEP_MS = PART_STEP_BUDGET_MIN * 60_000;

interface Src {
  stream: ReadableStream<Uint8Array>;
  cancelled(): boolean;
}

/** A source that sends `rate(second)` bytes during each second of the clock from its first read, `size` in all. */
function paced(time: Time, size: number, rate: (second: number) => number): Src {
  let sent = 0;
  let first: number | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (sent >= size) return controller.close();
        first ??= time.now();
        await time.sleep(1000);
        if (cancelled) return;
        const second = Math.round((time.now() - first) / 1000) - 1;
        const n = Math.min(rate(second), size - sent);
        sent += n;
        controller.enqueue(ZERO.subarray(0, n));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled };
}

/** A source that sends nothing at all. */
function stalled(): Src {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull: () => new Promise<void>(() => {}),
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled };
}

/** A source that sends at once, `piece` bytes a read, `size` in all. */
function fast(size: number, piece: number): Src {
  let sent = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent >= size) return controller.close();
        const n = Math.min(piece, size - sent);
        sent += n;
        controller.enqueue(ZERO.subarray(0, n));
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, cancelled: () => cancelled };
}

interface Read {
  bytes: number;
  /** When the reader saw the end, on the test's clock, from the watch's start. */
  endedAt: number | null;
  error: unknown;
}

/**
 * The destination: reads `body` to its end; with `pace`, it takes that many bytes a second (it
 * sleeps after each read); with `waitAtEnd`, it asks for the end that long after the last byte.
 */
function destination(time: Time, start: number, body: ReadableStream<Uint8Array>, o: { pace?: number; size?: number; waitAtEnd?: number } = {}): Read {
  const read: Read = { bytes: 0, endedAt: null, error: undefined };
  const reader = body.getReader();
  void (async () => {
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done) {
          read.endedAt = time.now() - start;
          return;
        }
        read.bytes += r.value.length;
        if (o.pace !== undefined) await time.sleep((r.value.length / o.pace) * 1000);
        if (o.waitAtEnd !== undefined && read.bytes === o.size) await time.sleep(o.waitAtEnd);
      }
    } catch (e) {
      read.error = e;
    }
  })();
  return read;
}

interface Verdict {
  side: SlowSide;
  clause: VerdictClause;
  /** Milliseconds from the watch's start (T0: the destination's first read is at the start). */
  at: number;
}

/**
 * One row: a watch over `source`, its body read by the destination from the clock's start
 * (so T0 is the start), the clock moved `run` ms, then `stop()` as `sendPart`'s finally does.
 */
async function watchRow(o: {
  size: number;
  deadline?: UploadDeadline;
  /** The step deadline, from T0 (default PART_STEP_BUDGET_MIN). */
  stepMs?: number;
  source: (time: Time) => Src;
  pace?: number;
  waitAtEnd?: number;
  run: number;
}) {
  const time = fakeTime();
  const start = time.now();
  const verdicts: Verdict[] = [];
  const w = partWatch({
    size: o.size,
    uploadDeadline: o.deadline,
    stepDeadlineAt: start + (o.stepMs ?? STEP_MS),
    now: time.now,
    timers: time.watchTimers,
    onVerdict: (side, clause) => {
      verdicts.push({ side, clause, at: time.now() - start });
    },
  });
  const src = o.source(time);
  const read = destination(time, start, w.body(w.source(src.stream)), { size: o.size, ...(o.pace === undefined ? {} : { pace: o.pace }), ...(o.waitAtEnd === undefined ? {} : { waitAtEnd: o.waitAtEnd }) });
  await time.advance(o.run);
  const pendingBeforeStop = time.watchPending();
  w.stop();
  return { time, verdicts, read, src, pendingBeforeStop };
}

/** The reader's error is the watch's: a Transient with the side's code, marked with that side. */
function expectStopped(r: Awaited<ReturnType<typeof watchRow>>, side: SlowSide, clause: VerdictClause, at: number): void {
  expect(r.verdicts).toEqual([{ side, clause, at }]);
  expect(r.read.error).toBeInstanceOf(Transient);
  expect((r.read.error as Transient).code).toBe(side === "source" ? SOURCE_TOO_SLOW_CODE : DESTINATION_TOO_SLOW_CODE);
  expect(sideOf(r.read.error)).toBe(side);
  expect(r.read.endedAt).toBeNull();
  expect(r.src.cancelled()).toBe(true);
  expect(r.time.watchPending()).toBe(0);
}

function expectNeverStopped(r: Awaited<ReturnType<typeof watchRow>>, size: number, endedFrom: number, endedTo: number): void {
  expect(r.verdicts).toEqual([]);
  expect(r.read.error).toBeUndefined();
  expect(r.read.bytes).toBe(size);
  expect(r.read.endedAt).not.toBeNull();
  expect(r.read.endedAt!).toBeGreaterThanOrEqual(endedFrom);
  expect(r.read.endedAt!).toBeLessThanOrEqual(endedTo);
  expect(r.src.cancelled()).toBe(false);
  // The body closed: no timer is left, before `stop()` too.
  expect(r.pendingBeforeStop).toBe(0);
}

const LONG_ROW = { timeout: 120_000 };

describe("partWatch (plan 2026-11-29-pcloud-api, 10.7, R26): a part that crawls ends in minutes", () => {
  it("the constants, each named, and the step budgets beside WHOLE_STEP_BUDGET_MIN", () => {
    expect(PART_WATCH_FIRST_MS).toBe(180_000);
    expect(PART_WATCH_TICK_MS).toBe(30_000);
    expect(PART_WATCH_WINDOW_MS).toBe(120_000);
    expect(PART_SPEEDUP).toBe(4);
    expect(UPLOAD_DEADLINE_SLACK_MS).toBe(30_000);
    expect(PART_STEP_BUDGET_MIN).toBe(58);
    expect(PART_STEP_BUDGET_FAIL_MIN).toBe(50);
    expect(PART_STEP_BUDGET_FAIL_MIN).toBeLessThan(PART_STEP_BUDGET_MIN);
    expect(WHOLE_STEP_BUDGET_MIN).toBe(50);
    expect(SOURCE_TOO_SLOW_CODE).toBe("SourceTooSlow");
    expect(DESTINATION_TOO_SLOW_CODE).toBe("DestinationTooSlow");
  });

  it("slowPartError: a Transient whose code names the side, marked with that side", () => {
    for (const side of ["source", "destination"] as const) {
      const e = slowPartError(side);
      expect(e).toBeInstanceOf(Transient);
      expect(e.retryable).toBe(true);
      expect(e.code).toBe(side === "source" ? "SourceTooSlow" : "DestinationTooSlow");
      expect(sideOf(e)).toBe(side);
    }
  });

  it("row 1: 16 MiB at 80,000 B/s with {125,000; 300,000} (D = T0 + 330 s) is never stopped and ends at about 210 s", async () => {
    const r = await watchRow({ size: MiB16, deadline: ONE_MBIT, source: (t) => paced(t, MiB16, () => 80_000), run: 400_000 });
    expectNeverStopped(r, MiB16, 209_000, 212_000);
  });

  it("row 2: the same at 57,000 B/s is never stopped and ends at about 294 s, inside the adapter's own 300 s", async () => {
    const r = await watchRow({ size: MiB16, deadline: ONE_MBIT, source: (t) => paced(t, MiB16, () => 57_000), run: 400_000 });
    expectNeverStopped(r, MiB16, 294_000, 300_000);
  });

  it("row 3: the same at 20,000 B/s is stopped at 180 s (need about 87,900 B/s against 4 × 20,000)", async () => {
    const r = await watchRow({ size: MiB16, deadline: ONE_MBIT, source: (t) => paced(t, MiB16, () => 20_000), run: 400_000 });
    expectStopped(r, "source", "pace", 180_000);
  });

  it("row 4: 96 MiB with the same capability (D = T0 + 835.3 s) at 20,000 B/s: stopped at 180 s, SourceTooSlow, the source cancelled", async () => {
    const r = await watchRow({ size: MiB96, deadline: ONE_MBIT, source: (t) => paced(t, MiB96, () => 20_000), run: 300_000 });
    expectStopped(r, "source", "pace", 180_000);
  });

  it("row 5: 96 MiB at 50,000 B/s for 180 s, then 2,000,000 B/s: never stopped (need about 139,900 against 200,000 at 180 s), ends at about 226 s", async () => {
    const r = await watchRow({
      size: MiB96,
      deadline: ONE_MBIT,
      source: (t) => paced(t, MiB96, (second) => (second < 180 ? 50_000 : 2_000_000)),
      run: 400_000,
    });
    expectNeverStopped(r, MiB96, 225_000, 228_000);
  });

  it("row 6: 16 MiB at 20,000 B/s for 180 s, then 200,000 B/s: stopped at 180 s (named case 1: it would have ended at about 246 s)", async () => {
    const r = await watchRow({
      size: MiB16,
      deadline: ONE_MBIT,
      source: (t) => paced(t, MiB16, (second) => (second < 180 ? 20_000 : 200_000)),
      run: 400_000,
    });
    expectStopped(r, "source", "pace", 180_000);
  });

  it("row 7: 96 MiB at 60,000 B/s: not stopped at 540 s, stopped at 570 s", LONG_ROW, async () => {
    const r = await watchRow({ size: MiB96, deadline: ONE_MBIT, source: (t) => paced(t, MiB96, () => 60_000), run: 700_000 });
    expectStopped(r, "source", "pace", 570_000);
  });

  it("row 8: 96 MiB with no capability, the step began at T0 (D = T0 + 3,480 s), at 30,000 B/s: never stopped, ends at about 3,355 s", LONG_ROW, async () => {
    const r = await watchRow({ size: MiB96, stepMs: 3_480_000, source: (t) => paced(t, MiB96, () => 30_000), run: 3_500_000 });
    expectNeverStopped(r, MiB96, 3_355_000, 3_358_000);
  });

  it("row 9: the same at 28,435 B/s (it would end at 3,540 s): at 3,450 s it goes on, at 3,480 s now equals D and it is stopped by the deadline clause", LONG_ROW, async () => {
    const r = await watchRow({ size: MiB96, stepMs: 3_480_000, source: (t) => paced(t, MiB96, () => 28_435), run: 3_600_000 });
    expectStopped(r, "source", "deadline", 3_480_000);
  });

  it("row 10: 96 MiB as row 4, nothing at all arrives: stopped at 180 s by the timer, no chunk arriving", async () => {
    const r = await watchRow({ size: MiB96, deadline: ONE_MBIT, source: () => stalled(), run: 300_000 });
    expectStopped(r, "source", "pace", 180_000);
    expect(r.read.bytes).toBe(0);
  });

  it("row 11: 96 MiB as row 4, a fast source and a reader that takes 20,000 B/s: stopped at 180 s, DestinationTooSlow", async () => {
    const r = await watchRow({ size: MiB96, deadline: ONE_MBIT, source: () => fast(MiB96, 20_000), pace: 20_000, run: 300_000 });
    expectStopped(r, "destination", "pace", 180_000);
  });

  it("row 12: 96 MiB as row 4, every byte passed by 100 s and the end asked for 10 minutes later: never stopped (no bytes are left to come)", async () => {
    const r = await watchRow({
      size: MiB96,
      deadline: ONE_MBIT,
      source: (t) => paced(t, MiB96, () => 1_006_633),
      waitAtEnd: 600_000,
      run: 800_000,
    });
    expectNeverStopped(r, MiB96, 700_000, 702_000);
  });

  it("row 13: the destination never asks for the body: the watch does nothing (no T0) and no timer is left", async () => {
    const time = fakeTime();
    const verdicts: unknown[] = [];
    const w = partWatch({
      size: MiB96,
      uploadDeadline: ONE_MBIT,
      stepDeadlineAt: time.now() + STEP_MS,
      now: time.now,
      timers: time.watchTimers,
      onVerdict: (side) => verdicts.push(side),
    });
    const src = stalled();
    w.body(w.source(src.stream));
    await time.advance(3_600_000);
    expect(time.watchPending()).toBe(0);
    w.stop();
    expect(verdicts).toEqual([]);
    expect(src.cancelled()).toBe(false);
  });

  it("row 14: 96 MiB with no capability on the failing try's budget (D = T0 + 3,000 s), at 30,000 B/s: not stopped at 2,880 s, stopped at 2,910 s (named case 4)", LONG_ROW, async () => {
    const r = await watchRow({ size: MiB96, stepMs: 3_000_000, source: (t) => paced(t, MiB96, () => 30_000), run: 3_100_000 });
    expectStopped(r, "source", "pace", 2_910_000);
  });

  it("a check that runs after D (the timer fired late, now = D + 5 s) stops the part by the deadline clause: a negative need is never compared", async () => {
    const time = fakeTime();
    const start = time.now();
    const verdicts: Verdict[] = [];
    const w = partWatch({
      size: MiB16,
      uploadDeadline: ONE_MBIT,
      stepDeadlineAt: start + STEP_MS,
      now: time.now,
      timers: time.watchTimers,
      onVerdict: (side, clause) => verdicts.push({ side, clause, at: time.now() - start }),
    });
    const src = stalled();
    const read = destination(time, start, w.body(w.source(src.stream)));
    await time.advance(0); // T0: the first check is set for T0 + 180 s
    expect(time.watchPending()).toBe(1);
    time.jump(335_000); // D is T0 + 330 s
    await time.advance(0);
    expect(verdicts).toEqual([{ side: "source", clause: "deadline", at: 335_000 }]);
    expect((read.error as Transient).code).toBe(SOURCE_TOO_SLOW_CODE);
    expect(src.cancelled()).toBe(true);
    expect(time.watchPending()).toBe(0);
    w.stop();
  });

  describe("the timer never outlives the body", () => {
    it("after the body closed: the timer list is empty and moving the clock an hour calls nothing", async () => {
      const time = fakeTime();
      const verdicts: unknown[] = [];
      const w = partWatch({
        size: 1000,
        stepDeadlineAt: time.now() + STEP_MS,
        now: time.now,
        timers: time.watchTimers,
        onVerdict: (side) => verdicts.push(side),
      });
      const read = destination(time, time.now(), w.body(w.source(fast(1000, 100).stream)));
      await time.advance(0);
      expect(read.bytes).toBe(1000);
      expect(read.endedAt).toBe(0);
      expect(time.watchPending()).toBe(0);
      await time.advance(3_600_000);
      expect(verdicts).toEqual([]);
    });

    it("after the reader cancelled it: the timer list is empty, the source is cancelled, and moving the clock an hour calls nothing", async () => {
      const time = fakeTime();
      const verdicts: unknown[] = [];
      const w = partWatch({
        size: MiB96,
        uploadDeadline: ONE_MBIT,
        stepDeadlineAt: time.now() + STEP_MS,
        now: time.now,
        timers: time.watchTimers,
        onVerdict: (side) => verdicts.push(side),
      });
      const src = stalled();
      const reader = w.body(w.source(src.stream)).getReader();
      const pending = reader.read().catch(() => null);
      await time.advance(10_000);
      expect(time.watchPending()).toBe(1);
      await reader.cancel(new Error("the destination gave up"));
      await pending;
      expect(time.watchPending()).toBe(0);
      expect(src.cancelled()).toBe(true);
      await time.advance(3_600_000);
      expect(verdicts).toEqual([]);
    });

    it("after the source errored: the body errors with the source's own error, the timer list is empty, and moving the clock an hour calls nothing", async () => {
      const time = fakeTime();
      const verdicts: unknown[] = [];
      const w = partWatch({
        size: MiB96,
        uploadDeadline: ONE_MBIT,
        stepDeadlineAt: time.now() + STEP_MS,
        now: time.now,
        timers: time.watchTimers,
        onVerdict: (side) => verdicts.push(side),
      });
      const own = new Transient("source read failed: network error");
      let pulls = 0;
      const failing = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            pulls++;
            if (pulls === 1) return controller.enqueue(ZERO.subarray(0, 10));
            await time.sleep(5_000);
            controller.error(own);
          },
        },
        { highWaterMark: 0 },
      );
      const read = destination(time, time.now(), w.body(w.source(failing)));
      await time.advance(10_000);
      expect(read.error).toBe(own);
      expect(read.bytes).toBe(10);
      expect(time.watchPending()).toBe(0);
      await time.advance(3_600_000);
      expect(verdicts).toEqual([]);
    });

    it("stop() before anything was read and after a verdict is harmless, and stop() twice too", async () => {
      const time = fakeTime();
      const w = partWatch({ size: 10, stepDeadlineAt: time.now() + STEP_MS, now: time.now, timers: time.watchTimers, onVerdict: () => {} });
      w.stop();
      w.stop();
      // The body still passes its bytes after stop(), unwatched (a destination that reads on).
      expect([...(await collect(w.body(w.source(piecesOf([1, 2], [3])))))]).toEqual([1, 2, 3]);
      expect(time.watchPending()).toBe(0);
    });
  });
});
