/**
 * Stream plumbing for whole-file transfers.
 *
 * - `peekPrefix` reads a file's first bytes (the ECS1 header) without losing them.
 * - `exactLength` checks a body comes to exactly its declared length (adapters send it through
 *   their own FixedLengthStream for Content-Length).
 * - `countedSource` makes a source that yields more or fewer bytes than scanned fail as
 *   SourceSizeChanged, and can be cancelled to release its connection.
 * - `buffered` reads a counted source whole into one allocation (a small file, before the
 *   destination is called), so the source's connection is released before the upload starts.
 * - `holdBack` withholds a body's last piece until the pipeline has proven itself (the decrypt
 *   stream's `done`, the source's exact length): a destination that commits once it has
 *   Content-Length bytes (S3 writes in place) then never stores a body that later failed.
 * - `tempPathFor` names the temporary file a whole-file upload goes to before its MOVE.
 * - `partWatch` stops a part whose bytes come too slowly for it to arrive before its deadline
 *   (plan 2026-11-29-pcloud-api, 10.7, R26), beside `untilDeadline`, the whole-file lane's rule.
 */
import { uploadDeadlineMs } from "../providers/http.js";
import { markSide } from "../providers/side.js";
import { ProviderError, Transient, type UploadDeadline } from "../providers/types.js";

/** The source yielded more or fewer bytes than the scan recorded. */
export class SourceSizeChanged extends Error {
  constructor() {
    super("source size changed during transfer");
    this.name = "SourceSizeChanged";
  }
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * The first `n` bytes of `stream` (fewer only at end of stream), and a stream of all of its
 * bytes, the prefix included. Cancelling `rest` cancels `stream`.
 */
export async function peekPrefix(
  stream: ReadableStream<Uint8Array>,
  n: number,
): Promise<{ prefix: Uint8Array; rest: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const buffered: Uint8Array[] = [];
  let total = 0;
  let ended = false;
  try {
    while (total < n) {
      const { done, value } = await reader.read();
      if (done) {
        ended = true;
        break;
      }
      if (value.length === 0) continue;
      buffered.push(value);
      total += value.length;
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }
  const prefix = concatBytes(buffered, total).slice(0, Math.min(n, total));
  const rest = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = buffered.shift();
      if (next !== undefined) return controller.enqueue(next);
      if (ended) return controller.close();
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      buffered.length = 0;
      await reader.cancel(reason);
    },
  });
  return { prefix, rest };
}

/** A body did not come to its declared length. */
export class BodyLengthError extends Error {
  constructor() {
    super("body length differs from its declared size");
    this.name = "BodyLengthError";
  }
}

/**
 * `stream`, passing exactly `size` bytes: errors with BodyLengthError on more (before passing
 * them) or fewer. Plain JS on purpose, not a FixedLengthStream: in workerd, a native stream fed
 * by a JS TransformStream reports an unhandled rejection when the pipeline is abandoned after the
 * destination already answered (an early 503/429 on a large body). The adapters' `sendSized`
 * still gives the request its Content-Length.
 */
export function exactLength(stream: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.length;
        if (seen > size) throw new BodyLengthError();
        controller.enqueue(chunk);
      },
      flush() {
        if (seen !== size) throw new BodyLengthError();
      },
    }),
  );
}

export interface CountedSource {
  /** The source's bytes; errors with SourceSizeChanged on more or fewer than `size`. */
  stream: ReadableStream<Uint8Array>;
  /** The source turned out longer or shorter than `size`. */
  sizeChanged(): boolean;
  /** Cancels the source (releasing its connection) and errors `stream`. Never throws. */
  cancel(): Promise<void>;
}

/**
 * Wraps a source expected to be exactly `size` bytes. A failed read of the source becomes
 * Transient (provider errors pass through as they are). Either is marked as the source's
 * (`markSide`, src/providers/side.ts) before it errors the stream: it reaches the engine through
 * the destination's write or part upload, and must not read as a destination error.
 */
export function countedSource(source: ReadableStream<Uint8Array>, size: number): CountedSource {
  const reader = source.getReader();
  let seen = 0;
  let changed = false;
  let finished = false;
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctl = controller;
    },
    async pull(controller) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (err) {
        if (finished) return; // cancelled while reading
        // A broken connection mid-body: worth retrying, unlike a size change.
        finished = true;
        const e = err instanceof ProviderError ? err : new Transient("source read failed: network error");
        markSide(e, "source");
        controller.error(e);
        return;
      }
      // Cancelled while reading: the early end is ours, not a size change.
      if (finished) return;
      const { done, value } = next;
      if (done) {
        finished = true;
        if (seen !== size) {
          changed = true;
          controller.error(new SourceSizeChanged());
        } else controller.close();
        return;
      }
      seen += value.length;
      if (seen > size) {
        changed = true;
        finished = true;
        controller.error(new SourceSizeChanged());
        reader.cancel().catch(() => {});
        return;
      }
      controller.enqueue(value);
    },
    async cancel(reason) {
      finished = true;
      await reader.cancel(reason).catch(() => {});
    },
  });
  return {
    stream,
    sizeChanged: () => changed,
    cancel: async () => {
      if (!finished) {
        finished = true;
        try {
          ctl.error(new Error("transfer abandoned"));
        } catch {
          // Already closed or errored.
        }
      }
      await reader.cancel().catch(() => {});
    },
  };
}

/** The largest piece `buffered`'s stream hands on: a view into its one allocation, never a copy. */
export const BUFFERED_PIECE = 256 * 1024;

/**
 * Reads all of `source` into one allocation of `size` bytes and answers a CountedSource over them:
 * its stream yields views of at most 256 KiB (BUFFERED_PIECE), `sizeChanged()` is the source's,
 * `cancel()` does nothing more than end it. Rejects with what the source's stream errors with
 * (SourceSizeChanged, a provider error marked as the source's); the source is then already
 * cancelled. A `size` that is not a non-negative safe integer is a RangeError (the source is
 * cancelled as well).
 *
 * Memory: the allocation is made once, at exactly `size` (no growing buffer, no concatenation),
 * and filled in place as the source's pieces arrive; each piece is dropped once copied. The
 * caller bounds `size` (`TransferCtx.bufferUpTo`). The pieces handed on are views of that one
 * allocation, which the pipeline releases as it consumes them.
 *
 * `source` counts bytes itself (more or fewer than its size errors its stream with
 * SourceSizeChanged), so the bytes read here never exceed `size`; the checks below only make
 * sure of it for a source counted against another size.
 */
export async function buffered(source: CountedSource, size: number): Promise<CountedSource> {
  let bytes: Uint8Array;
  try {
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("buffered: size must be a non-negative integer");
    bytes = new Uint8Array(size);
    const reader = source.stream.getReader();
    let filled = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > size - filled) throw new SourceSizeChanged();
      bytes.set(value, filled);
      filled += value.length;
    }
    if (filled !== size) throw new SourceSizeChanged();
  } catch (err) {
    await source.cancel(); // never throws; releases the connection if anything is still open
    throw err;
  }

  // The pieces handed on are views of `held` at an integer offset. A consumer that transfers a
  // piece's buffer detaches the whole allocation (byteLength 0): the next pull then errors the
  // stream instead of ending it early, so a detached buffer can never pass for a short body.
  let held: Uint8Array | null = bytes;
  let offset = 0;
  let finished = false;
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const end = () => {
    finished = true;
    held = null;
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        ctl = controller;
      },
      pull(controller) {
        const all = held;
        if (all === null) return;
        if (all.byteLength !== size) {
          end();
          throw new TypeError("buffered: buffer detached");
        }
        if (offset < size) {
          const next = Math.min(offset + BUFFERED_PIECE, size);
          controller.enqueue(all.subarray(offset, next));
          offset = next;
          if (offset < size) return;
        }
        end();
        controller.close();
      },
      cancel() {
        end();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    sizeChanged: () => source.sizeChanged(),
    cancel: async () => {
      if (finished) return;
      end();
      try {
        ctl.error(new Error("transfer abandoned"));
      } catch {
        // Already closed or errored.
      }
    },
  };
}

/**
 * `stream` with its last piece withheld until the stream has ended and `until()` resolved; if
 * `until()` rejects, the output errors with that reason and the last piece is never emitted.
 */
export function holdBack(
  stream: ReadableStream<Uint8Array>,
  until: () => Promise<unknown>,
): ReadableStream<Uint8Array> {
  let pending: Uint8Array | null = null;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (chunk.length === 0) return;
        if (pending !== null) controller.enqueue(pending);
        pending = chunk;
      },
      async flush(controller) {
        await until();
        if (pending !== null) controller.enqueue(pending);
        pending = null;
      },
    }),
  );
}

/** The code a slow try's retry carries in its step result (never shown by itself; plan sftp-big, Q8). */
export const STEP_TOO_SLOW_CODE = "StepTooSlow";

/** The step's own deadline stopped the body (never a provider's error; plan sftp-big, Q8). */
export class StepTooSlow extends Error {
  constructor() {
    super("the step's time for this file ran out");
    this.name = STEP_TOO_SLOW_CODE;
  }
}

/**
 * `stream`, chunk for chunk, until `deadlineAt` (ms on `now`'s clock). The clock is read
 * only when a chunk came back: the end of `stream` always closes, whatever the time, so
 * a body whose last byte was passed on is never failed here (`exactLength` pulls once
 * more after the last chunk). A chunk that comes back at or after the deadline is
 * dropped: `onLate` is called, the stream errors with StepTooSlow, then `stream` is
 * cancelled. One chunk is read per pull, so the destination's backpressure reaches the
 * source as before. A cancel from the reader while a read is pending ends that read as
 * "done": `cancelled` keeps `close()` from being called on a stream that is cancelled
 * already (it would throw), as `countedSource`'s `finished` does.
 */
export function untilDeadline(
  stream: ReadableStream<Uint8Array>,
  deadlineAt: number,
  onLate: () => void,
  now: () => number = Date.now,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let cancelled = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        // Cancelled while reading: the stream is closed already, nothing is left to say.
        if (cancelled) return;
        if (done) {
          controller.close();
          return;
        }
        if (now() >= deadlineAt) {
          onLate();
          controller.error(new StepTooSlow());
          void reader.cancel().catch(() => {});
          return;
        }
        controller.enqueue(value);
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

// ---------------------------------------------------------------------------- the part watch

/** The first check of a part's pace: this long after the destination first asked for a byte of its body. */
export const PART_WATCH_FIRST_MS = 180_000;
/** The checks after the first, this far apart, while bytes of the part are still to come. */
export const PART_WATCH_TICK_MS = 30_000;
/** A part's recent pace is its bytes over (about) this much of its last time. */
export const PART_WATCH_WINDOW_MS = 120_000;
/** A part is stopped only when the rest would have to come more than this many times faster than its best pace. */
export const PART_SPEEDUP = 4;
/**
 * Added to a destination's own upload deadline: the adapter starts its timer a little after it
 * takes the body (Dropbox fetches its token in between), and the watch's deadline must never be
 * the earlier of the two.
 */
export const UPLOAD_DEADLINE_SLACK_MS = 30_000;
/** The body's bytes are sampled at most this often: the window keeps about 120 samples. */
const PART_WATCH_SAMPLE_MS = 1_000;

/** The code of a part the watch stopped while it waited for the source's reads (a step result's `retry`). */
export const SOURCE_TOO_SLOW_CODE = "SourceTooSlow";
/** The code of a part the watch stopped while the destination took its bytes too slowly. */
export const DESTINATION_TOO_SLOW_CODE = "DestinationTooSlow";

/** Where a stopped part's waiting was. */
export type SlowSide = "source" | "destination";
/** Which clause stopped a part: its deadline had passed, or the rest needed more than PART_SPEEDUP × its pace. */
export type VerdictClause = "deadline" | "pace";

/** The watch's timers: the runtime's, or a test's that its own clock moves. */
export interface PartWatchTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const RUNTIME_TIMERS: PartWatchTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The Transient a part the watch stopped answers with: its code names the side, and it is marked with that side. */
export function slowPartError(side: SlowSide): Transient {
  const e = new Transient(`the ${side} was too slow for a part to arrive in time`, {
    code: side === "source" ? SOURCE_TOO_SLOW_CODE : DESTINATION_TOO_SLOW_CODE,
  });
  markSide(e, side);
  return e;
}

export interface PartWatchOptions {
  /** The bytes of the part's body (what the destination is handed). */
  size: number;
  /** The destination's own upload deadline (`Capabilities.uploadDeadline`), when it declares one. */
  uploadDeadline?: UploadDeadline | undefined;
  /** The step's deadline for this part, on `now`'s clock: its start + PART_STEP_BUDGET_MIN (or _FAIL_MIN). */
  stepDeadlineAt: number;
  now: () => number;
  /** Absent: the runtime's. */
  timers?: PartWatchTimers | undefined;
  /** Called first when the watch stops the part, before the body errors. */
  onVerdict: (side: SlowSide, clause: VerdictClause) => void;
}

export interface PartWatch {
  /** Wraps the counted source: measures how long each of its reads took. */
  source(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
  /** Wraps the body handed to `uploadPart`: its first pull is T0; counts what passes; errors on a verdict. */
  body(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
  /** Clears the timer; no check runs after it. Safe to call more than once. */
  stop(): void;
}

interface Sample {
  t: number;
  /** Body bytes passed at `t`. */
  passed: number;
  /** Milliseconds spent waiting for the source's reads up to `t`, a read still pending included. */
  waited: number;
}

/**
 * The part watch (plan 2026-11-29-pcloud-api, 10.7, R26): stops a part whose bytes come too
 * slowly to arrive before the deadline the part already has, in minutes and with a code that says
 * which side was slow. Two pass-throughs with no buffer of their own (`source`, `body`) and one
 * timer; on the part's own clock (`now`):
 * - T0: the moment the destination first asks for a byte of the body (its first pull).
 * - D: the earlier of the destination's own deadline (T0 + `uploadDeadlineMs` of the size +
 *   UPLOAD_DEADLINE_SLACK_MS, when it declares one) and `stepDeadlineAt`.
 * - A check every PART_WATCH_TICK_MS, the first at T0 + PART_WATCH_FIRST_MS, only while bytes of
 *   the part are still to come. At a check, first: D has passed when now ≥ D, and the part is
 *   stopped ("deadline"; nothing is divided). Otherwise need = the bytes left / (D − now), pace =
 *   the faster of the average since T0 and the last PART_WATCH_WINDOW_MS, and the part is stopped
 *   when need > PART_SPEEDUP × pace ("pace"). Nothing else stops it: a part arriving at a steady
 *   pace that ends by D always has need ≤ pace.
 * - The side is the source's when more than half of that window went to waiting for the source's
 *   reads, else the destination's.
 * On a verdict: `onVerdict(side, clause)` first, then the body errors with `slowPartError(side)`
 * (and what it reads from is cancelled), the source is cancelled, the timer is cleared. The timer
 * is also cleared when the body closes, errors or is cancelled, and by `stop()`; a check reads the
 * clock, the bytes and the deadline and nothing else.
 */
export function partWatch(o: PartWatchOptions): PartWatch {
  const timers = o.timers ?? RUNTIME_TIMERS;
  let t0: number | null = null;
  let deadlineAt = Number.POSITIVE_INFINITY;
  let passed = 0;
  /** No check runs any more: the body ended, the part was stopped, or `stop()`. */
  let over = false;
  /** The verdict's error, once the part was stopped. */
  let stopped: Transient | null = null;
  let timer: { handle: unknown } | null = null;
  /** Waiting for the source's finished reads, and the start of the one pending. */
  let waitedDone = 0;
  let readingSince: number | null = null;
  const samples: Sample[] = [];
  let sourceReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let bodyReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let bodyCtl: ReadableStreamDefaultController<Uint8Array> | null = null;

  const waitedAt = (t: number) => waitedDone + (readingSince === null ? 0 : Math.max(0, t - readingSince));
  const clearTimer = () => {
    if (timer === null) return;
    const { handle } = timer;
    timer = null;
    timers.clear(handle);
  };
  const finish = () => {
    over = true;
    clearTimer();
  };
  const note = (t: number) => {
    const last = samples[samples.length - 1];
    if (last === undefined || t - last.t >= PART_WATCH_SAMPLE_MS) samples.push({ t, passed, waited: waitedAt(t) });
  };
  /** The sample the window starts at: the last one at or before `t` − the window, else the first (T0's). Older ones are dropped. */
  const windowStart = (t: number): Sample => {
    let i = 0;
    while (i + 1 < samples.length && samples[i + 1]!.t <= t - PART_WATCH_WINDOW_MS) i++;
    if (i > 0) samples.splice(0, i);
    return samples[0]!;
  };

  const verdict = (clause: VerdictClause, t: number): void => {
    const w = windowStart(t);
    const span = t - w.t;
    const side: SlowSide = span > 0 && 2 * (waitedAt(t) - w.waited) > span ? "source" : "destination";
    over = true;
    const err = slowPartError(side);
    stopped = err;
    o.onVerdict(side, clause);
    try {
      bodyCtl?.error(err);
    } catch {
      // Already closed or errored.
    }
    bodyReader?.cancel(err).catch(() => {});
    sourceReader?.cancel(err).catch(() => {});
    clearTimer();
  };

  const check = (): void => {
    timer = null;
    if (over || t0 === null || passed >= o.size) return;
    const t = o.now();
    // First, before anything is divided: the deadline has passed (a timer that fired late too).
    if (t >= deadlineAt) {
      verdict("deadline", t);
      return;
    }
    const need = (o.size - passed) / (deadlineAt - t);
    const average = t > t0 ? passed / (t - t0) : 0;
    const w = windowStart(t);
    const recent = t > w.t ? (passed - w.passed) / (t - w.t) : 0;
    if (need > PART_SPEEDUP * Math.max(average, recent)) {
      verdict("pace", t);
      return;
    }
    note(t);
    timer = { handle: timers.set(check, PART_WATCH_TICK_MS) };
  };

  const begin = () => {
    const t = o.now();
    t0 = t;
    const own =
      o.uploadDeadline === undefined
        ? Number.POSITIVE_INFINITY
        : t + uploadDeadlineMs(o.uploadDeadline, o.size) + UPLOAD_DEADLINE_SLACK_MS;
    deadlineAt = Math.min(own, o.stepDeadlineAt);
    samples.push({ t, passed, waited: waitedAt(t) });
    timer = { handle: timers.set(check, PART_WATCH_FIRST_MS) };
  };

  return {
    source(stream) {
      const reader = stream.getReader();
      sourceReader = reader;
      /** Cancelled by its reader (a read still pending then ends as "done"; nothing is left to say). */
      let cancelled = false;
      return new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            if (stopped !== null) return controller.error(stopped);
            const started = o.now();
            readingSince = started;
            let next: ReadableStreamReadResult<Uint8Array>;
            try {
              next = await reader.read();
            } catch (err) {
              waitedDone += Math.max(0, o.now() - started);
              readingSince = null;
              if (cancelled) return;
              // The source's own failure passes as it is (SourceSizeChanged, a marked provider error).
              controller.error(stopped ?? err);
              return;
            }
            waitedDone += Math.max(0, o.now() - started);
            readingSince = null;
            if (cancelled) return;
            // Stopped while reading: the cancel ended the read; the stream errors, it never ends early.
            if (stopped !== null) return controller.error(stopped);
            if (next.done) return controller.close();
            controller.enqueue(next.value);
          },
          cancel(reason) {
            cancelled = true;
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
    },
    body(stream) {
      const reader = stream.getReader();
      bodyReader = reader;
      /** Cancelled by the destination (a read still pending then ends as "done"). */
      let cancelled = false;
      return new ReadableStream<Uint8Array>(
        {
          start(controller) {
            bodyCtl = controller;
          },
          async pull(controller) {
            if (stopped !== null) return;
            if (t0 === null && !over) begin();
            let next: ReadableStreamReadResult<Uint8Array>;
            try {
              next = await reader.read();
            } catch (err) {
              if (stopped !== null || cancelled) return;
              finish();
              controller.error(err);
              return;
            }
            // Stopped while reading: the body has errored already. Cancelled: it is closed.
            if (stopped !== null || cancelled) return;
            if (next.done) {
              finish();
              controller.close();
              return;
            }
            passed += next.value.length;
            if (t0 !== null) note(o.now());
            // Nothing is left to come: no check runs any more.
            if (passed >= o.size) clearTimer();
            controller.enqueue(next.value);
          },
          cancel(reason) {
            cancelled = true;
            finish();
            return reader.cancel(reason);
          },
        },
        { highWaterMark: 0 },
      );
    },
    stop: finish,
  };
}

/** Prefix of temporary upload names (never "*.part": Nextcloud reserves that suffix). */
export const TEMP_PREFIX = ".ecs-tmp-";

const TEMP_NAME = /^\.ecs-tmp-[0-9a-f]{8}-[0-9a-f]{16}$/;

/** A batch attempt's claim (src/workflows/transfer-run.ts batch()): 8 lower-case hex. */
const CLAIM = /^[0-9a-f]{8}$/;

/**
 * Whether `name` (one path segment) is exactly a name `tempPathFor` makes. Run ids are UUIDs, so
 * their first 8 characters are lower-case hex, and so is a claim. A user's ".ecs-tmp-notes.txt" is
 * not one.
 */
export function isTempName(name: string): boolean {
  return TEMP_NAME.test(name);
}

/**
 * The temporary name a whole-file upload of `dstPath` uses: in the same folder,
 * `.ecs-tmp-<claim, or the first 8 of the run id when there is none>-<first 16 hex of
 * SHA-256(dstPath)>`. A batch attempt passes its claim (audit C2 M-1), so two attempts of one item
 * never write the same temp; without one (a caller outside a batch, an item claimed before
 * migration 0013) the run-id name. A claim must be 8 lower-case hex (RangeError otherwise): a
 * name of another shape would not pass `isTempName`, and the scan would copy it. The scan never
 * makes items of such names.
 */
export async function tempPathFor(dstPath: string, runId: string, claim?: string | null): Promise<string> {
  if (claim !== undefined && claim !== null && !CLAIM.test(claim)) {
    throw new RangeError("tempPathFor: a claim is 8 lower-case hex digits");
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dstPath)));
  let hash = "";
  for (const b of digest.subarray(0, 8)) hash += b.toString(16).padStart(2, "0");
  const name = `${TEMP_PREFIX}${claim ?? runId.slice(0, 8)}-${hash}`;
  const slash = dstPath.lastIndexOf("/");
  return slash < 0 ? name : `${dstPath.slice(0, slash)}/${name}`;
}
