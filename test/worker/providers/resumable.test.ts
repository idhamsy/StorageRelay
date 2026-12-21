// The aligned fragment sender (src/providers/resumable.ts) against an in-test resumable session
// that enforces the providers' rules: bytes in order from offset 0, every request but the one that
// ends the object a multiple of the alignment unit, and the session completes only when the last
// byte arrives. Encrypted parts are m × (1 MiB + 16) bytes, never a multiple of 256 or 320 KiB.
import { describe, expect, it } from "vitest";
import {
  alignDown,
  sendAligned,
  sendFinal,
  type ResumableTarget,
  type SendOptions,
} from "../../../src/providers/resumable.js";
import { Fatal, NotFound, Transient } from "../../../src/providers/types.js";
import { SIZE_CHANGED } from "../../../src/providers/upload.js";
import { streamOf, testBytes } from "./contract.js";

const DRIVE = 262_144;
const GRAPH = 327_680;
/** One encrypted chunk: 1 MiB of plaintext plus its 16-byte tag. */
const PART = 1024 * 1024 + 16;
const noSleep = { sleep: async (_ms: number) => {} };
const NO_BYTES = new Uint8Array(0);

interface Req {
  start: number;
  length: number;
}

/** An in-memory resumable session with the providers' rules; protocol violations throw plain Errors. */
class Session implements ResumableTarget {
  readonly total: number;
  readonly align: number;
  readonly data: Uint8Array;
  held = 0;
  done = false;
  gone = false;
  committedCalls = 0;
  readonly requests: Req[] = [];
  /** Faults by send index (0-based): the session keeps this many bytes of the request, then answers 503. */
  readonly faults = new Map<number, number>();

  constructor(total: number, align: number) {
    this.total = total;
    this.align = align;
    this.data = new Uint8Array(total);
  }

  async committed(): Promise<number | "done"> {
    this.committedCalls++;
    if (this.gone) throw new NotFound("test upload session expired");
    return this.done ? "done" : this.held;
  }

  async send(start: number, bytes: Uint8Array, total: number): Promise<number | "done"> {
    const index = this.requests.length;
    this.requests.push({ start, length: bytes.length });
    if (this.gone) throw new NotFound("test upload session expired");
    if (total !== this.total) throw new Error(`send with total ${total}, session total ${this.total}`);
    if (this.done) throw new Error("send after the session completed");
    if (start !== this.held) throw new Error(`send at ${start}, the session holds ${this.held}`);
    const end = start + bytes.length;
    if (end > total) throw new Error("send past the end of the object");
    // Offsets, as the providers check them: every request but the one that ends the object ends on
    // a unit (a request resumed at an unaligned offset is then shorter than a multiple of it).
    if (end !== total && end % this.align !== 0) throw new Error(`request ending at unaligned ${end}`);
    const keep = this.faults.get(index);
    if (keep !== undefined) {
      this.data.set(bytes.subarray(0, keep), start);
      this.held = start + keep;
      throw new Transient("test send failed: HTTP 503", { status: 503 });
    }
    this.data.set(bytes, start); // copies: the sender reuses its buffer
    this.held = end;
    if (end === total) {
      this.done = true;
      return "done";
    }
    return end;
  }
}

/** Compare without handing vitest megabytes to diff. */
function expectSame(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  let first = -1;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  }
  expect(first, "index of the first differing byte").toBe(-1);
}

/** Part `n` (1-based) of `object` cut into `partSize` parts, with its carry, as the engine sends it. */
function part(
  object: Uint8Array,
  partSize: number,
  n: number,
  carry: Uint8Array,
  extra: Partial<SendOptions> = {},
): SendOptions {
  const start = (n - 1) * partSize;
  const size = Math.min(partSize, object.length - start);
  return {
    align: DRIVE,
    total: object.length,
    start,
    carry,
    body: streamOf(object.subarray(start, start + size), 10_000),
    size,
    commit: false,
    retry: noSleep,
    ...extra,
  };
}

/** Every part in order, then sendFinal; returns each part's unsent bytes. */
async function uploadAll(
  s: Session,
  object: Uint8Array,
  partSize: number,
  extra: Partial<SendOptions> = {},
): Promise<Uint8Array[]> {
  const unsents: Uint8Array[] = [];
  let carry: Uint8Array = NO_BYTES;
  const parts = Math.ceil(object.length / partSize);
  for (let n = 1; n <= parts; n++) {
    const r = await sendAligned(s, part(object, partSize, n, carry, extra));
    expect(r.done).toBe(false);
    unsents.push(r.unsent);
    carry = r.unsent;
  }
  await sendFinal(s, { total: object.length, carry, retry: noSleep });
  return unsents;
}

/** A body stream that records whether it was read to its end. */
function tracked(bytes: Uint8Array): { stream: ReadableStream<Uint8Array>; ended: () => boolean } {
  let offset = 0;
  let ended = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        ended = true;
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + 10_000));
      offset += 10_000;
    },
  });
  return { stream, ended: () => ended };
}

describe("sendAligned / sendFinal", () => {
  it("three parts of 1 MiB + 16 bytes against align 262144: every request but the last is a multiple of align, the object reads back identical", async () => {
    const object = testBytes(3 * PART, 7);
    const s = new Session(object.length, DRIVE);
    await uploadAll(s, object, PART);
    expect(s.done).toBe(true);
    expect(s.requests.length).toBeGreaterThan(1);
    const last = s.requests[s.requests.length - 1]!;
    expect(last.start + last.length).toBe(object.length);
    for (const r of s.requests.slice(0, -1)) expect(r.length % DRIVE, JSON.stringify(r)).toBe(0);
    expectSame(s.data, object);
  });

  it("the same with align 327680", async () => {
    const object = testBytes(3 * PART, 8);
    const s = new Session(object.length, GRAPH);
    // Two units per request, so a part takes several requests.
    await uploadAll(s, object, PART, { align: GRAPH, fragment: 2 * GRAPH });
    expect(s.done).toBe(true);
    expect(s.requests.length).toBeGreaterThan(4);
    for (const r of s.requests.slice(0, -1)) {
      expect(r.length % GRAPH, JSON.stringify(r)).toBe(0);
      expect(r.length).toBeLessThanOrEqual(2 * GRAPH);
    }
    expectSame(s.data, object);
  });

  it("a part returns less than `align` unsent bytes; the part that ends the object also holds back the final fragment", async () => {
    const object = testBytes(3 * PART, 9);
    const total = object.length;
    const s = new Session(total, DRIVE);
    let carry: Uint8Array = NO_BYTES;
    for (let n = 1; n <= 3; n++) {
      const r = await sendAligned(s, part(object, PART, n, carry));
      const end = n * PART;
      const keepFrom = n < 3 ? alignDown(end, DRIVE) : alignDown(total - 1, DRIVE);
      expect(r.unsent.length, `part ${n}`).toBeLessThanOrEqual(DRIVE);
      if (n < 3) expect(r.unsent.length, `part ${n}`).toBeLessThan(DRIVE);
      expectSame(r.unsent, object.subarray(keepFrom, end));
      expect(s.held, `part ${n}`).toBe(keepFrom);
      carry = r.unsent;
    }
    // Nothing completed yet: the destination file changes only in finishUpload.
    expect(s.done).toBe(false);
    await sendFinal(s, { total, carry, retry: noSleep });
    expect(s.done).toBe(true);
    expectSame(s.data, object);
  });

  it("an object whose size is a multiple of align holds back exactly one alignment unit", async () => {
    const object = testBytes(4 * DRIVE, 10);
    const s = new Session(object.length, DRIVE);
    const unsents = await uploadAll(s, object, 2 * DRIVE);
    expect(unsents[0]!.length).toBe(0);
    expect(unsents[1]!.length).toBe(DRIVE);
    expectSame(unsents[1]!, object.subarray(3 * DRIVE));
    const last = s.requests[s.requests.length - 1]!;
    expect(last).toEqual({ start: 3 * DRIVE, length: DRIVE });
    expect(s.done).toBe(true);
    expectSame(s.data, object);
  });

  it("sendFinal sends the carry and completes; called again after completion it returns without sending", async () => {
    const object = testBytes(PART, 11);
    const s = new Session(object.length, DRIVE);
    const r = await sendAligned(s, part(object, PART, 1, NO_BYTES));
    expect(r.unsent.length).toBe(object.length - alignDown(object.length - 1, DRIVE));
    const before = s.requests.length;
    await sendFinal(s, { total: object.length, carry: r.unsent, retry: noSleep });
    expect(s.requests.length).toBe(before + 1);
    expect(s.requests[before]).toEqual({ start: alignDown(object.length - 1, DRIVE), length: r.unsent.length });
    expect(s.done).toBe(true);

    // A retried finishUpload whose first answer was lost.
    const calls = s.committedCalls;
    await sendFinal(s, { total: object.length, carry: r.unsent, retry: noSleep });
    expect(s.requests.length).toBe(before + 1);
    expect(s.committedCalls).toBe(calls + 1);
    expectSame(s.data, object);
  });

  it("a retried part skips what the session already holds and sends the rest", async () => {
    const object = testBytes(3 * PART, 12);
    const s = new Session(object.length, DRIVE);
    const one = { fragment: DRIVE };
    const r1 = await sendAligned(s, part(object, PART, 1, NO_BYTES, one));

    // Part 2's second request fails and the step gives up (no retries left).
    s.faults.set(s.requests.length + 1, 0);
    await expect(sendAligned(s, part(object, PART, 2, r1.unsent, { ...one, retry: { ...noSleep, attempts: 1 } }))).rejects.toBeInstanceOf(
      Transient,
    );
    const held = s.held;
    expect(held).toBe(alignDown(PART, DRIVE) + DRIVE);

    // The engine retries part 2 with the carry that preceded it and a fresh body.
    const before = s.requests.length;
    const r2 = await sendAligned(s, part(object, PART, 2, r1.unsent, one));
    expect(s.requests[before]!.start).toBe(held);
    expect(s.requests.slice(before).reduce((n, r) => n + r.length, 0)).toBe(alignDown(2 * PART, DRIVE) - held);
    expectSame(r2.unsent, object.subarray(alignDown(2 * PART, DRIVE), 2 * PART));

    const r3 = await sendAligned(s, part(object, PART, 3, r2.unsent, one));
    await sendFinal(s, { total: object.length, carry: r3.unsent, retry: noSleep });
    expect(s.done).toBe(true);
    expectSame(s.data, object);
  });

  it("a retried part that was sent completely sends nothing, still drains the body, and returns the same unsent bytes", async () => {
    const object = testBytes(2 * PART, 13);
    const s = new Session(object.length, DRIVE);
    const first = await sendAligned(s, part(object, PART, 1, NO_BYTES));
    const before = s.requests.length;

    const body = tracked(object.subarray(0, PART));
    const again = await sendAligned(s, { ...part(object, PART, 1, NO_BYTES), body: body.stream });
    expect(s.requests.length).toBe(before);
    expect(body.ended()).toBe(true);
    expect(again.done).toBe(false);
    expectSame(again.unsent, first.unsent);

    const r2 = await sendAligned(s, part(object, PART, 2, again.unsent));
    await sendFinal(s, { total: object.length, carry: r2.unsent, retry: noSleep });
    expectSame(s.data, object);
  });

  it("a session behind the part, or already completed, is Fatal", async () => {
    const object = testBytes(3 * PART, 14);
    const carry2 = object.subarray(alignDown(PART, DRIVE), PART);

    // Behind: part 2 against a session that holds nothing (part 1's bytes would be lost).
    const behind = new Session(object.length, DRIVE);
    const e1 = await sendAligned(behind, part(object, PART, 2, carry2)).catch((e: unknown) => e);
    expect(e1).toBeInstanceOf(Fatal);
    expect((e1 as Fatal).message).toBe("upload session is behind the part");
    expect(behind.requests).toEqual([]);

    // Beyond: part 1 again after part 2 was sent (the session holds bytes part 1 cannot account for).
    const beyond = new Session(object.length, DRIVE);
    const r1 = await sendAligned(beyond, part(object, PART, 1, NO_BYTES));
    await sendAligned(beyond, part(object, PART, 2, r1.unsent));
    const sent = beyond.requests.length;
    const e2 = await sendAligned(beyond, part(object, PART, 1, NO_BYTES)).catch((e: unknown) => e);
    expect(e2).toBeInstanceOf(Fatal);
    expect((e2 as Fatal).message).toBe("upload session is beyond the part");
    expect(beyond.requests.length).toBe(sent);

    // Completed: a part against a session that has already completed.
    const small = testBytes(5, 15);
    const completed = new Session(small.length, DRIVE);
    await sendAligned(completed, { align: DRIVE, total: 5, start: 0, body: streamOf(small), size: 5, commit: true, retry: noSleep });
    const e3 = await sendAligned(completed, {
      align: DRIVE,
      total: 5,
      start: 0,
      body: streamOf(small),
      size: 5,
      commit: false,
      retry: noSleep,
    }).catch((e: unknown) => e);
    expect(e3).toBeInstanceOf(Fatal);
    expect((e3 as Fatal).message).toBe("upload session already completed");

    // sendFinal against a session that does not hold exactly the bytes before the carry.
    const short = new Session(object.length, DRIVE);
    const e4 = await sendFinal(short, { total: object.length, carry: carry2, retry: noSleep }).catch((e: unknown) => e);
    expect(e4).toBeInstanceOf(Fatal);
    expect(short.requests).toEqual([]);
  });

  it("a part that does not start on an aligned offset is Fatal before any request; a session that is gone is NotFound", async () => {
    const object = testBytes(2 * PART, 16);
    const s = new Session(object.length, DRIVE);
    const misaligned = await sendAligned(s, part(object, PART, 2, NO_BYTES)).catch((e: unknown) => e);
    expect(misaligned).toBeInstanceOf(Fatal);
    expect(s.committedCalls).toBe(0);
    expect(s.requests).toEqual([]);

    const gone = new Session(object.length, DRIVE);
    gone.gone = true;
    await expect(sendAligned(gone, part(object, PART, 1, NO_BYTES))).rejects.toBeInstanceOf(NotFound);
    await expect(sendFinal(gone, { total: object.length, carry: NO_BYTES, retry: noSleep })).rejects.toBeInstanceOf(NotFound);
    expect(gone.requests).toEqual([]);
  });

  it("a send that fails once with 503 is retried from the committed offset; with a partial commit only the missing bytes go again", async () => {
    const object = testBytes(4 * DRIVE + 100, 17);
    const whole = (s: Session) =>
      sendAligned(s, {
        align: DRIVE,
        fragment: 2 * DRIVE,
        total: object.length,
        start: 0,
        body: streamOf(object, 10_000),
        size: object.length,
        commit: true,
        retry: noSleep,
      });

    // The session kept nothing of the failed request: the whole fragment goes again.
    const none = new Session(object.length, DRIVE);
    none.faults.set(0, 0);
    expect(await whole(none)).toEqual({ unsent: NO_BYTES, done: true });
    expect(none.requests.slice(0, 2)).toEqual([
      { start: 0, length: 2 * DRIVE },
      { start: 0, length: 2 * DRIVE },
    ]);
    expect(none.committedCalls).toBe(2); // before the first request, and after the failure
    expectSame(none.data, object);

    // The session kept the first unit of the failed request: only the second unit goes again.
    const partial = new Session(object.length, DRIVE);
    partial.faults.set(0, DRIVE);
    expect((await whole(partial)).done).toBe(true);
    expect(partial.requests.slice(0, 3)).toEqual([
      { start: 0, length: 2 * DRIVE },
      { start: DRIVE, length: DRIVE },
      { start: 2 * DRIVE, length: 2 * DRIVE },
    ]);
    expectSame(partial.data, object);
  });

  /** A whole file of 4 units + 100 bytes, two units per request. */
  const wholeFile = (s: Session, object: Uint8Array, extra: Partial<SendOptions> = {}) =>
    sendAligned(s, {
      align: DRIVE,
      fragment: 2 * DRIVE,
      total: object.length,
      start: 0,
      body: streamOf(object, 10_000),
      size: object.length,
      commit: true,
      retry: noSleep,
      ...extra,
    });

  it("a failed send whose bytes all landed is not sent again", async () => {
    const object = testBytes(4 * DRIVE + 100, 22);
    const s = new Session(object.length, DRIVE);
    s.faults.set(0, 2 * DRIVE); // the session kept the whole request, then the answer was a 503
    expect((await wholeFile(s, object)).done).toBe(true);
    expect(s.requests).toEqual([
      { start: 0, length: 2 * DRIVE },
      { start: 2 * DRIVE, length: 2 * DRIVE },
      { start: 4 * DRIVE, length: 100 },
    ]);
    expect(s.committedCalls).toBe(2);
    expectSame(s.data, object);
  });

  it("an unaligned committed offset is resumed from exactly that offset, and the next request ends on an aligned boundary", async () => {
    const object = testBytes(4 * DRIVE + 100, 23);
    const s = new Session(object.length, DRIVE);
    s.faults.set(0, 1000); // the session kept 1000 bytes of the first request
    expect((await wholeFile(s, object)).done).toBe(true);
    expect(s.requests).toEqual([
      { start: 0, length: 2 * DRIVE },
      { start: 1000, length: 2 * DRIVE - 1000 },
      { start: 2 * DRIVE, length: 2 * DRIVE },
      { start: 4 * DRIVE, length: 100 },
    ]);
    const resumed = s.requests[1]!;
    expect((resumed.start + resumed.length) % DRIVE).toBe(0);
    expectSame(s.data, object);
  });

  it("sendFinal against a session beyond the bytes before the carry is Fatal and sends nothing", async () => {
    const object = testBytes(PART, 24);
    const s = new Session(object.length, DRIVE);
    const r = await sendAligned(s, part(object, PART, 1, NO_BYTES));
    const held = s.held;
    // A carry one unit longer than the real one: the session already holds bytes it claims are unsent.
    const tooLong = object.subarray(held - DRIVE);
    const before = s.requests.length;
    const e = await sendFinal(s, { total: object.length, carry: tooLong, retry: noSleep }).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).message).toBe("upload session is beyond the final fragment");
    expect(s.requests.length).toBe(before);
    expect(s.done).toBe(false);
    // The real carry still completes the upload.
    await sendFinal(s, { total: object.length, carry: r.unsent, retry: noSleep });
    expectSame(s.data, object);
  });

  it("with `op`, every error the sender raises starts with it; the target's errors and SIZE_CHANGED are unchanged", async () => {
    const op = "Google Drive upload";
    const object = testBytes(2 * PART, 25);
    const message = async (p: Promise<unknown>) => {
      const e = await p.then(
        () => null,
        (err: unknown) => err,
      );
      expect(e).toBeInstanceOf(Error);
      return (e as Error).message;
    };

    const misaligned = new Session(object.length, DRIVE);
    expect(await message(sendAligned(misaligned, part(object, PART, 2, NO_BYTES, { op })))).toBe(
      `${op}: resumable upload: the part does not start at an aligned offset`,
    );
    const behind = new Session(object.length, DRIVE);
    const carry2 = object.subarray(alignDown(PART, DRIVE), PART);
    expect(await message(sendAligned(behind, part(object, PART, 2, carry2, { op })))).toBe(
      `${op}: upload session is behind the part`,
    );
    expect(await message(sendFinal(behind, { total: object.length, carry: carry2, retry: noSleep, op }))).toBe(
      `${op}: upload session is behind the final fragment`,
    );
    // Without `op`, the same message is unprefixed.
    expect(await message(sendAligned(behind, part(object, PART, 2, carry2)))).toBe("upload session is behind the part");

    const gone = new Session(object.length, DRIVE);
    gone.gone = true;
    expect(await message(sendAligned(gone, part(object, PART, 1, NO_BYTES, { op })))).toBe("test upload session expired");

    const sized = new Session(5, DRIVE);
    expect(
      await message(
        sendAligned(sized, { align: DRIVE, total: 5, start: 0, body: streamOf(testBytes(4, 26)), size: 5, commit: true, retry: noSleep, op }),
      ),
    ).toBe(SIZE_CHANGED);
  });

  it("commit: true sends a 0-byte and a 5-byte object in one request", async () => {
    for (const size of [0, 5]) {
      const object = testBytes(size, 18);
      const s = new Session(size, DRIVE);
      const r = await sendAligned(s, { align: DRIVE, total: size, start: 0, body: streamOf(object), size, commit: true, retry: noSleep });
      expect(r.done, String(size)).toBe(true);
      expect(r.unsent.length).toBe(0);
      expect(s.requests).toEqual([{ start: 0, length: size }]);
      expect(s.done).toBe(true);
      expectSame(s.data, object);
    }
  });

  it("a body shorter or longer than `size` is Fatal(SIZE_CHANGED)", async () => {
    // A whole file: the session is never completed with the wrong bytes.
    for (const actual of [4, 6]) {
      const s = new Session(5, DRIVE);
      const e = await sendAligned(s, {
        align: DRIVE,
        total: 5,
        start: 0,
        body: streamOf(testBytes(actual, 19)),
        size: 5,
        commit: true,
        retry: noSleep,
      }).catch((err: unknown) => err);
      expect(e, String(actual)).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe(SIZE_CHANGED);
      expect(s.requests).toEqual([]);
      expect(s.done).toBe(false);
    }
    // A part, over several fragments.
    for (const delta of [-1, 1]) {
      const object = testBytes(3 * DRIVE, 20);
      const s = new Session(object.length, DRIVE);
      const e = await sendAligned(s, {
        align: DRIVE,
        fragment: DRIVE,
        total: object.length,
        start: 0,
        body: streamOf(testBytes(2 * DRIVE + delta, 21), 10_000),
        size: 2 * DRIVE,
        commit: false,
        retry: noSleep,
      }).catch((err: unknown) => err);
      expect(e, String(delta)).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe(SIZE_CHANGED);
      expect(s.done).toBe(false);
      expect(s.held).toBeLessThan(2 * DRIVE); // the fragment that ends the part waits for the body's end
    }
  });
});
