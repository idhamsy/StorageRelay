/**
 * The aligned, buffered fragment sender behind the resumable-session adapters (Google Drive,
 * OneDrive): it maps the engine's multipart interface (parts of any size, sent in order) onto one
 * resumable upload session per file (Plan 3C D12, D13).
 *
 * - A session takes bytes in order from offset 0, in requests whose length is a multiple of the
 *   provider's alignment unit (Drive 256 KiB, Graph 320 KiB), except the request that ends the
 *   object, which completes the session. An encrypted part is `m × (1 MiB + 16)` bytes, so a part
 *   rarely ends on a unit: what does not fill one is returned as `unsent`, and the engine hands it
 *   back (sealed in between) in front of the next part, or to `sendFinal`.
 * - The part that ends the object also holds back the final fragment
 *   [alignDown(total − 1), total); only `sendFinal` (the adapter's finishUpload) sends it. The
 *   destination file therefore changes only in finishUpload, so the previous version can still be
 *   kept right before the replace.
 * - Retries: every call first asks the session how far it got and skips exactly that much (a
 *   retried part, or an answer that was lost). A session behind the part, or beyond what the part
 *   may send, is Fatal: bytes would be lost or mixed. After a failed request the session is asked
 *   again and only the missing bytes go again (a provider may keep part of a request).
 * - The body is always read to its end, also when everything was skipped, so the engine's length
 *   and authenticity checks run. The request that ends what a call may send waits for that end: a
 *   body of the wrong size, or one that fails its checks, never completes a session.
 * - Memory: one fragment buffer (reused across requests) plus the carry and the unsent bytes.
 * - Errors name the upload session and what went wrong only: never a URL, a path or file bytes.
 *   With `op` ("Google Drive upload"), every error the sender itself raises starts with "<op>: ",
 *   as the target's own errors name their provider; the target's errors pass through unchanged.
 *   The one exception is Fatal(SIZE_CHANGED): the engine matches that message exactly
 *   (transfer-whole.ts), so it is never prefixed.
 */
import { withRetry, type RetryOptions } from "./http.js";
import { Fatal, Transient } from "./types.js";
import { SIZE_CHANGED } from "./upload.js";

/** One provider's resumable session, as the sender sees it. */
export interface ResumableTarget {
  /** Bytes the session holds from offset 0, or "done" once it has completed. NotFound when the session is gone. */
  committed(): Promise<number | "done">;
  /**
   * Sends exactly bytes [start, start + bytes.length) of `total`. Returns what `committed()` would now. May throw Transient / RateLimited.
   * `bytes` is a view of a buffer the sender reuses: it must not be kept once the returned promise settles.
   */
  send(start: number, bytes: Uint8Array, total: number): Promise<number | "done">;
}

export interface SendOptions {
  /** 262,144 (Drive) or 327,680 (Graph). */
  align: number;
  /** Bytes per request: a multiple of `align` (32 × align by default: 8 MiB / 10 MiB). */
  fragment?: number;
  total: number;
  /** Offset of the first byte of `body` in the object. */
  start: number;
  /** Unsent bytes that precede `body` (they end at `start`). */
  carry?: Uint8Array;
  body: ReadableStream<Uint8Array>;
  /** Bytes in `body`. */
  size: number;
  /**
   * false (a part): sends whole aligned fragments and returns the rest as `unsent`; when the body
   * ends the object, the final fragment [alignDown(total − 1), total) is held back too.
   * true (a whole file): sends everything; the last request completes the session.
   */
  commit: boolean;
  retry?: RetryOptions;
  /** Provider and operation ("Google Drive upload"): prefixes every error the sender raises (not SIZE_CHANGED). */
  op?: string;
}

export const alignDown = (n: number, align: number) => n - (n % align);

/** Alignment units per request when `SendOptions.fragment` is absent: 8 MiB on Drive, 10 MiB on Graph. */
export const DEFAULT_FRAGMENT_UNITS = 32;

const NO_BYTES = new Uint8Array(0);

/** The errors the sender itself raises, each message prefixed with "<op>: " when `op` is given. */
interface SenderErrors {
  fatal(message: string): Fatal;
  transient(message: string): Transient;
  /** A caller that broke the sender's rules (an adapter bug, never a provider answer). */
  misuse(what: string): Fatal;
}

function senderErrors(op: string | undefined): SenderErrors {
  const text = (message: string) => (op === undefined ? message : `${op}: ${message}`);
  return {
    fatal: (message) => new Fatal(text(message)),
    transient: (message) => new Transient(text(message)),
    misuse: (what) => new Fatal(text(`resumable upload: ${what}`)),
  };
}

function requireCount(e: SenderErrors, n: number, what: string, min = 0): void {
  if (!Number.isSafeInteger(n) || n < min) throw e.misuse(`${what} is invalid`);
}

/** A session's answer, checked: "done", or a whole number of bytes. */
function answer(e: SenderErrors, c: number | "done"): number | "done" {
  if (c === "done" || (Number.isSafeInteger(c) && c >= 0)) return c;
  throw e.fatal("upload session answered an invalid offset");
}

/** `c`, when it lies in [from, to]; Fatal when the session is behind `from` or beyond `to`. */
function within(e: SenderErrors, c: number, from: number, to: number): number {
  if (c < from) throw e.fatal("upload session is behind the part");
  if (c > to) throw e.fatal("upload session is beyond the part");
  return c;
}

/**
 * Sends `bytes`, the object's bytes [base, base + bytes.length), to a session that holds exactly
 * [0, base). With `completes` the range ends the object and the session must answer "done";
 * otherwise it must end up holding exactly up to the range's end. A failed request is retried
 * (withRetry) after asking the session again how much it holds; it resumes from exactly that
 * offset, aligned or not (the request then ends on the next fragment boundary, so its end stays
 * aligned).
 */
async function sendRange(
  t: ResumableTarget,
  bytes: Uint8Array,
  base: number,
  total: number,
  completes: boolean,
  retry: RetryOptions | undefined,
  e: SenderErrors,
): Promise<void> {
  const to = base + bytes.length;
  let at = base;
  let ask = false;
  await withRetry(async () => {
    if (ask) {
      const c = answer(e, await t.committed());
      if (c === "done") {
        if (completes) return; // the request landed; its answer was lost
        throw e.fatal("upload session already completed");
      }
      at = within(e, c, base, to);
    }
    ask = true;
    for (;;) {
      if (at === to && !completes) return;
      const r = answer(e, await t.send(at, bytes.subarray(at - base), total));
      if (r === "done") {
        if (completes) return;
        throw e.fatal("upload session completed before the final fragment");
      }
      within(e, r, base, to);
      if (completes && r === to) throw e.fatal("upload session did not complete");
      if (r <= at) throw e.transient("upload session made no progress");
      at = r; // the provider kept part of the request: send the rest
    }
  }, retry);
}

/** What one `sendAligned` call does, fixed before the body is read. */
interface Plan {
  align: number;
  fragment: number;
  total: number;
  /** Object offset of the first carry byte (or of the body when there is no carry); aligned. */
  first: number;
  /** End of what this call may send (exclusive); [sendEnd, end) comes back as `unsent`. */
  sendEnd: number;
  commit: boolean;
  retry: RetryOptions | undefined;
  errors: SenderErrors;
}

/** The bytes of carry ++ body, in order: skips what the session holds, buffers and sends the rest. */
class FragmentWriter {
  readonly unsent: Uint8Array;
  /** The session holds [0, pos). */
  pos: number;
  done: boolean;
  private readonly t: ResumableTarget;
  private readonly p: Plan;
  /** Object offset of the next byte `take` receives. */
  private at: number;
  private store: Uint8Array | null = null;
  private frag: Uint8Array | null = null;
  private fragStart = 0;

  constructor(t: ResumableTarget, p: Plan, end: number, pos: number, done: boolean) {
    this.t = t;
    this.p = p;
    this.at = p.first;
    this.unsent = new Uint8Array(end - p.sendEnd);
    this.pos = pos;
    this.done = done;
  }

  /** The next bytes of carry ++ body (the caller has checked they do not run past the part). */
  async take(chunk: Uint8Array): Promise<void> {
    const { sendEnd } = this.p;
    let off = 0;
    while (off < chunk.length) {
      const here = this.at + off;
      if (here < this.pos) {
        off += Math.min(chunk.length - off, this.pos - here); // the session already holds these
        continue;
      }
      if (here >= sendEnd) {
        this.unsent.set(chunk.subarray(off), here - sendEnd);
        off = chunk.length;
        continue;
      }
      const frag = this.frag ?? this.open();
      const fragEnd = this.fragStart + frag.length;
      const n = Math.min(chunk.length - off, fragEnd - here);
      frag.set(chunk.subarray(off, off + n), here - this.fragStart);
      off += n;
      // A full fragment goes at once, except the one that ends what this call may send: it waits
      // until the body has ended and passed its checks.
      if (here + n === fragEnd && fragEnd < sendEnd) await this.flush();
    }
    this.at += chunk.length;
  }

  /** Sends the fragment being filled, if any (at the end, it is full and ends at `sendEnd`). */
  async flush(): Promise<void> {
    const frag = this.frag;
    if (frag === null) return;
    this.frag = null;
    const end = this.fragStart + frag.length;
    const completes = this.p.commit && end === this.p.total;
    await sendRange(this.t, frag, this.fragStart, this.p.total, completes, this.p.retry, this.p.errors);
    this.pos = end;
    if (completes) this.done = true;
  }

  /** Starts the fragment at `pos`: up to the next fragment boundary, or `sendEnd`. */
  private open(): Uint8Array {
    const { align, fragment, sendEnd } = this.p;
    const length = Math.min(alignDown(this.pos, align) + fragment, sendEnd) - this.pos;
    // Every later fragment is no longer than the first one's bound.
    this.store ??= new Uint8Array(Math.min(fragment, sendEnd - this.pos));
    const frag = this.store.subarray(0, length);
    this.frag = frag;
    this.fragStart = this.pos;
    return frag;
  }
}

export async function sendAligned(t: ResumableTarget, o: SendOptions): Promise<{ unsent: Uint8Array; done: boolean }> {
  const reader = o.body.getReader();
  let drained = false;
  try {
    const e = senderErrors(o.op);
    const carry = o.carry ?? NO_BYTES;
    const { align, total, start, size, commit } = o;
    const fragment = o.fragment ?? align * DEFAULT_FRAGMENT_UNITS;
    requireCount(e, align, "the alignment", 1);
    requireCount(e, fragment, "the fragment size", 1);
    if (fragment % align !== 0) throw e.misuse("the fragment size is not a multiple of the alignment");
    requireCount(e, total, "the total size");
    requireCount(e, start, "the part offset");
    requireCount(e, size, "the part size");
    const first = start - carry.length;
    const end = start + size;
    if (first < 0 || first % align !== 0) throw e.misuse("the part does not start at an aligned offset");
    if (end > total) throw e.misuse("the part ends beyond the object");
    if (commit && end !== total) throw e.misuse("a committing send must end the object");
    const sendEnd = commit ? total : Math.max(first, end === total ? alignDown(total - 1, align) : alignDown(end, align));
    const plan: Plan = { align, fragment, total, first, sendEnd, commit, retry: o.retry, errors: e };

    const c = answer(e, await withRetry(() => t.committed(), o.retry));
    let writer: FragmentWriter;
    if (c === "done") {
      if (!commit) throw e.fatal("upload session already completed");
      writer = new FragmentWriter(t, plan, end, total, true); // a retried whole file: nothing to send
    } else {
      writer = new FragmentWriter(t, plan, end, within(e, c, first, sendEnd), false);
    }

    await writer.take(carry);
    let read = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      read += value.length;
      if (read > size) throw new Fatal(SIZE_CHANGED);
      await writer.take(value);
    }
    drained = true;
    if (read !== size) throw new Fatal(SIZE_CHANGED);
    await writer.flush();
    if (commit && !writer.done) {
      // Nothing was left to send, yet the session is open: an empty object.
      await sendRange(t, NO_BYTES, total, total, true, o.retry, e);
    }
    return { unsent: writer.unsent, done: commit };
  } finally {
    if (!drained) reader.cancel().catch(() => {});
  }
}

/** finishUpload: "done" already → returns; committed === total − carry.length → sends the carry and expects "done"; anything else → Fatal. */
export async function sendFinal(
  t: ResumableTarget,
  o: { total: number; carry: Uint8Array; retry?: RetryOptions; op?: string },
): Promise<void> {
  const e = senderErrors(o.op);
  requireCount(e, o.total, "the total size");
  const base = o.total - o.carry.length;
  if (base < 0) throw e.misuse("the held-back bytes are longer than the object");
  const c = answer(e, await withRetry(() => t.committed(), o.retry));
  if (c === "done") return;
  // Exact, unlike sendRange, which resumes after a partial keep. The carry is the final fragment:
  // at most one alignment unit, ending the object. A provider keeps whole units of a request, so
  // a request carrying the final fragment is kept entirely (and completes the session) or not at
  // all; a session holding [0, c) with base < c < total cannot come from our requests (a retried
  // finishUpload after a lost answer sees "done", not a number). That state is unreachable with a
  // correct provider, and resuming from it would trust bytes we did not send: Fatal.
  if (c < base) throw e.fatal("upload session is behind the final fragment");
  if (c > base) throw e.fatal("upload session is beyond the final fragment");
  await sendRange(t, o.carry, base, o.total, true, o.retry, e);
}
