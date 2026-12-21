/**
 * Read-only verification of a job's destination (Plan 3D, decisions 11, 12, 14, 15).
 *
 * A verify run pages the job's index (then, with `versions`, its previous versions) by row id and
 * checks each stored object through the destination's `ReadOnlyProvider`: `stat`, the 96-byte
 * ECS1 header (encrypt jobs) and, in full mode, every byte. Its position lives in
 * `runs.verify_state`; each step advances it by compare-and-set together with its counters and
 * its findings (`advanceVerify`), so a replayed step writes nothing. Only problems are stored.
 *
 * Nothing here writes to storage, seals anything or logs: the destination is read-only and
 * every ranged read ends inside the size the stat gave. The module builds no provider; its caller
 * hands it `dst`. In D1, a step's batch also flags the index entries of the live copies it found
 * missing or damaged (REPAIR_CODES, shared/verify-findings.ts; `advanceVerify`), so the next
 * backup copies those files again.
 *
 * Errors (decision 15): a D1 failure is a DbError (the step retries). A run-level error (one made
 * by `connectFatal()`, or any AuthExpired: refused or revoked credentials) is rethrown at once,
 * whatever the attempt: objects of the page not yet started are never started and nothing is
 * recorded. Otherwise each object's provider error is a result: NotFound → `missing`,
 * PreconditionFailed → `changed`, a code of OBJECT_ERROR_CODES → that finding (the remote
 * answered about the object), any other → not verified (`unreadable`). A page whose every object
 * failed with the same error class (two or more), or a page of one that failed with a retryable
 * error, is rethrown instead, with nothing recorded, unless this is the step's last attempt.
 */
import {
  FormatError,
  HEADER_LENGTH,
  IntegrityError,
  KeyError,
  TAG_LENGTH,
  chunkCiphertextOffset,
  ciphertextSize,
  decryptRange,
  hex,
  openFile,
  type OpenedFile,
  type Subkeys,
} from "@storagerelay/crypto";
import { entriesAfter, sumEntries } from "../db/index-entries.js";
import type { Job } from "../db/jobs.js";
import { getRun, isTerminal, type Run, type VerifyMode } from "../db/runs.js";
import {
  NOT_VERIFIED_CODES,
  advanceVerify,
  formatVerifyState,
  parseVerifyState,
  setVerifyTotals,
  type Finding,
  type VerifyState,
} from "../db/verify.js";
import { sumVersions, versionsAfter } from "../db/versions.js";
import type { ReadOnlyProvider } from "../providers/read-only.js";
import {
  AuthExpired,
  NotFound,
  PreconditionFailed,
  ProviderError,
  Transient,
  isConnectFatal,
  type Entry,
} from "../providers/types.js";
import { d1 } from "./errors.js";
import { ACCOUNT_WIDE_403_CODES } from "./provider-errors.js";
import { FINDING_TEXT, type FindingCode } from "../../shared/verify-findings.js";
import { VERIFY_FULL_BYTES, VERIFY_FULL_FILES, VERIFY_QUICK_PAGE } from "../../shared/verify-limits.js";

/** The page sizes: one source, shared/verify-limits.ts, which the web UI reads too. */
export { VERIFY_QUICK_PAGE, VERIFY_FULL_FILES, VERIFY_FULL_BYTES };
export const VERIFY_PART_BYTES = 1024 ** 3;
/**
 * Consecutive pages that read nothing, at which the run fails (decision 15). A page of two or
 * more objects counts at once; a page of one counts only on its last attempt, so a run of large
 * objects that each answer a permanent error of their own never ends the run.
 */
export const VERIFY_MAX_EXHAUSTED = 2;
export { VERIFY_KEPT_FAILING } from "../../shared/run-errors.js";

/**
 * The finding codes and their fixed sentences (never a path): one source, in
 * shared/verify-findings.ts, which the web UI reads too.
 */
export { FINDING_TEXT, type FindingCode };

const isFindingCode = (c: string): c is FindingCode => Object.hasOwn(FINDING_TEXT, c);

/**
 * Codes that mean "not verified" (files_skipped), not "damaged" (files_failed): the database
 * layer's NOT_VERIFIED_CODES (which the run-items view filters on), declared once there.
 */
export const NOT_VERIFIED: readonly FindingCode[] = Object.freeze(
  NOT_VERIFIED_CODES.map((c) => {
    if (!isFindingCode(c)) throw new Error(`NOT_VERIFIED_CODES holds an unknown finding code: ${c}`);
    return c;
  }),
);

/** Provider error codes that describe the object, not the remote (decision 15 b): never rethrown, never an outage. */
export const OBJECT_ERROR_CODES: Readonly<Record<string, FindingCode>> = Object.freeze({
  duplicate_name: "duplicate",
  native: "not_a_copy",
  export_too_large: "not_a_copy",
});

/**
 * Subrequests one checked object is counted as, and one ranged read (decision 12). An S3 stat
 * refused with a code-less 403 or 400 makes two requests (HEAD, then the 1-byte GET of
 * `refusalOf`), inside the 10.
 */
export const VERIFY_OBJECT_COST = 10,
  VERIFY_RANGE_COST = 3;

/** The run warning when more findings (damaged or not verified) were counted than stored. */
export const TOO_MANY_FINDINGS = "more than 1,000 findings: only the first are listed";

export interface VerifyCtx {
  db: D1Database;
  run: Run;
  job: Job;
  dst: ReadOnlyProvider;
  subkeys: Subkeys;
}

export interface Target {
  path: string;
  versionAt: number;
  dstPath: string;
  storedSize: number;
  /** The source size the header must state (live copies of encrypt jobs); null when unknown (versions, plain copies). */
  plainSize: number | null;
  encrypted: boolean;
}

/**
 * The step budgets (decision 12). Production uses the constants; tests pass smaller values.
 * `quickPage` and `fullFiles` may not exceed their constants: they bound the findings, and so the
 * D1 statements, of one step (see `advanceVerify`'s chunks).
 */
export interface VerifyLimits {
  quickPage: number;
  fullFiles: number;
  fullBytes: number;
  partBytes: number;
}

const DEFAULT_LIMITS: VerifyLimits = {
  quickPage: VERIFY_QUICK_PAGE,
  fullFiles: VERIFY_FULL_FILES,
  fullBytes: VERIFY_FULL_BYTES,
  partBytes: VERIFY_PART_BYTES,
};

function limitsOf(over: Partial<VerifyLimits>): VerifyLimits {
  const l = { ...DEFAULT_LIMITS, ...over };
  for (const [k, v] of Object.entries(l)) {
    if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`verify limits: ${k} must be a positive integer`);
  }
  if (l.quickPage > VERIFY_QUICK_PAGE || l.fullFiles > VERIFY_FULL_FILES) {
    throw new RangeError("verify limits: a page may not be larger than its constant");
  }
  return l;
}

type Part = NonNullable<VerifyState["part"]>;

/** Requests made by one step, for the `subrequests` estimate. */
interface Meter {
  objects: number;
  ranges: number;
}

/**
 * What checking one object (or one range of a large one) came to.
 * - `checked`: the remote answered; `code` is the finding, null when the object is fine.
 * - `partial`: a range of a large object passed; `part` is where the next step goes on.
 * - `error`: a provider error that is not about the object: not verified, unless the page rule rethrows it.
 */
type Outcome =
  | { kind: "checked"; code: FindingCode | null }
  | { kind: "partial"; part: Part }
  | { kind: "error"; error: ProviderError };

const checked = (code: FindingCode | null): Outcome => ({ kind: "checked", code });

/**
 * A read that ended before the bytes the stat promised for its first bytes: nothing about the
 * content was learned (the object may have changed in between), so it is not verified, never damage.
 */
const endedEarly = () => new Transient("verify: the read ended before the size the stat gave");

/**
 * An error about the remote, not the object (controller rulings, fix rounds 2 and 3). It ends the
 * run with the reconnect message instead of marking every remaining object unreadable, one
 * single-object page after another:
 * - an error made by `connectFatal()` (a changed host key, a refused login, a revoked OAuth
 *   authorization: AuthFailed);
 * - an AuthExpired that is not an HTTP 403 (a 401, a refused token refresh);
 * - a 403 AuthExpired whose code refuses the account's credentials (ACCOUNT_WIDE_403_CODES,
 *   provider-errors.ts; the token endpoint's OAuth codes are listed there so that one answered
 *   with a 403 still ends the run instead of marking objects unreadable).
 * Any other 403 (an object ACL, a KMS or bucket-policy denial on a prefix, a per-folder rule, a
 * HEAD that carries no code) is about the object: the page rule applies, and alone it is unreadable.
 */
export const isRunLevel = (e: ProviderError): boolean =>
  isConnectFatal(e) ||
  (e instanceof AuthExpired && (e.status !== 403 || (e.code !== null && ACCOUNT_WIDE_403_CODES.has(e.code))));

/** A provider error thrown while checking one object, as its outcome. Anything else is rethrown. */
function outcomeOf(e: unknown): Outcome {
  if (!(e instanceof ProviderError)) throw e;
  if (isRunLevel(e)) return { kind: "error", error: e };
  if (e instanceof NotFound) return checked("missing");
  if (e instanceof PreconditionFailed) return checked("changed");
  if (e.code !== null && Object.hasOwn(OBJECT_ERROR_CODES, e.code)) return checked(OBJECT_ERROR_CODES[e.code]!);
  return { kind: "error", error: e };
}

/** The finding for a failure to open a header. Anything but the three crypto errors is rethrown. */
function headerCode(e: unknown): FindingCode {
  if (e instanceof FormatError) return "bad_header";
  if (e instanceof KeyError) return "wrong_key";
  if (e instanceof IntegrityError) return "corrupt";
  throw e;
}

/**
 * A provider's body read piece by piece. A read failure that is not a ProviderError (a dropped
 * connection) becomes Transient, so the page rule sees it as an outage, never as damage.
 */
class Body {
  private held: Uint8Array | null = null;
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** The next non-empty piece, or null at the end. */
  async next(): Promise<Uint8Array | null> {
    if (this.held !== null) {
      const piece = this.held;
      this.held = null;
      return piece;
    }
    for (;;) {
      const r = await this.reader.read().catch((e: unknown) => {
        // The runtime's own error is not kept as the cause: its text may quote a URL.
        throw e instanceof ProviderError ? e : new Transient("verify: reading the object failed");
      });
      if (r.done) return null;
      if (r.value.length > 0) return r.value;
    }
  }

  /** Up to `n` bytes (fewer only at the end); what follows them stays for `next`. */
  async take(n: number): Promise<Uint8Array> {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const piece = await this.next();
      if (piece === null) break;
      const k = Math.min(n - filled, piece.length);
      out.set(piece.subarray(0, k), filled);
      filled += k;
      if (k < piece.length) this.held = piece.subarray(k);
    }
    return out.subarray(0, filled);
  }

  /** Releases the read; safe after the end and twice. */
  async close(): Promise<void> {
    this.held = null;
    await this.reader.cancel().catch(() => {});
  }
}

/**
 * Feeds the rest of `body` to `decryptRange(opened, [first, end))` and discards the plaintext as
 * it comes (a counting sink: at most one chunk is held). null when every tag verified and the
 * body ended exactly with the range, `corrupt` otherwise. Provider errors pass through.
 */
async function decryptRest(body: Body, opened: OpenedFile, first: number, end: number): Promise<FindingCode | null> {
  const dec = decryptRange(opened, { firstChunk: first, endChunk: end });
  const writer = dec.writable.getWriter();
  const out = dec.readable.getReader();
  const drained = (async () => {
    for (;;) {
      const r = await out.read();
      if (r.done) return;
    }
  })();
  drained.catch(() => {});
  let failed = false;
  try {
    for (;;) {
      const piece = await body.next(); // a provider error leaves through the finally
      if (piece === null) break;
      try {
        await writer.write(piece);
      } catch {
        failed = true; // the decryptor errored: a tag, a truncation or bytes past the range
        break;
      }
    }
    if (!failed) {
      try {
        await writer.close();
        await drained;
        await dec.done;
      } catch {
        failed = true;
      }
    }
  } finally {
    await writer.abort().catch(() => {});
    await out.cancel().catch(() => {});
  }
  return failed ? "corrupt" : null;
}

/** Bytes of `body` until its end (stops counting past `limit`). */
async function countRest(body: Body, limit: number): Promise<number> {
  let n = 0;
  for (;;) {
    const piece = await body.next();
    if (piece === null) return n;
    n += piece.length;
    if (n > limit) return n;
  }
}

const ifMatchOf = (st: Entry) => (st.validator === null ? {} : { ifMatch: st.validator });

/**
 * One check of `t`: the whole object, or the next range of a large one (full mode) from `part`.
 * Every read is computed from the stat's size, so none ends past it.
 */
async function inspect(
  ctx: VerifyCtx,
  t: Target,
  mode: VerifyMode,
  lim: VerifyLimits,
  meter: Meter,
  part: Part | undefined,
): Promise<Outcome> {
  meter.objects++;
  try {
    return await inspectOrThrow(ctx, t, mode, lim, meter, part);
  } catch (e) {
    return outcomeOf(e);
  }
}

async function inspectOrThrow(
  ctx: VerifyCtx,
  t: Target,
  mode: VerifyMode,
  lim: VerifyLimits,
  meter: Meter,
  part: Part | undefined,
): Promise<Outcome> {
  const st = await ctx.dst.stat(t.dstPath);
  if (st === null) return checked("missing");
  if (st.isDir) return checked("is_folder");
  if (st.sizeMayDiffer === true) return checked("not_a_copy"); // an export: never read, whatever its size
  if (st.size !== t.storedSize) return checked("size_mismatch");
  if (part !== undefined && st.validator !== part.validator) return checked("changed");
  const large = mode === "full" && st.size > lim.partBytes;
  const canRange = ctx.dst.capabilities.rangeRead;

  if (!t.encrypted) {
    if (mode === "quick") return checked(null);
    if (large) return canRange ? plainRange(ctx, t, st, lim, meter, part) : checked("too_large");
    const body = new Body(await ctx.dst.read(t.dstPath, undefined, ifMatchOf(st)));
    try {
      return checked((await countRest(body, st.size)) === st.size ? null : "corrupt");
    } finally {
      await body.close();
    }
  }

  if (st.size < HEADER_LENGTH) return checked("bad_header"); // no read: it cannot hold a header
  // The header alone (a ranged read) in quick mode and for a large object; else the whole object,
  // whose bytes after the header are then decrypted. Without rangeRead, a whole read cut short.
  const headerOnly = canRange && (mode === "quick" || large);
  const body = new Body(
    await ctx.dst.read(t.dstPath, headerOnly ? { start: 0, end: HEADER_LENGTH } : undefined, ifMatchOf(st)),
  );
  try {
    const head = await body.take(HEADER_LENGTH);
    if (head.length < HEADER_LENGTH) throw endedEarly(); // the stat showed at least 96 bytes
    let opened: OpenedFile;
    try {
      opened = await openFile(ctx.subkeys, head);
    } catch (e) {
      return checked(headerCode(e));
    }
    if (part !== undefined && hex(opened.headerHash) !== part.headerHash) return checked("changed");
    if (t.plainSize !== null && opened.header.plaintextSize !== t.plainSize) return checked("plain_size_mismatch");
    let expected: number;
    try {
      expected = ciphertextSize(opened.header.plaintextSize, opened.header.chunkSize);
    } catch (e) {
      return checked(headerCode(e));
    }
    if (expected !== st.size) return checked("size_mismatch");
    if (mode === "quick") return checked(null);
    if (large) {
      await body.close();
      return canRange ? encryptedRange(ctx, t, st, opened, meter, lim, part) : checked("too_large");
    }
    return checked(await decryptRest(body, opened, 0, opened.chunkCount));
  } finally {
    await body.close();
  }
}

/** The next range of chunks of a large encrypted object, at most `partBytes` of ciphertext. */
async function encryptedRange(
  ctx: VerifyCtx,
  t: Target,
  st: Entry,
  opened: OpenedFile,
  meter: Meter,
  lim: VerifyLimits,
  part: Part | undefined,
): Promise<Outcome> {
  const { chunkSize } = opened.header;
  const first = part?.chunk ?? 0;
  if (first >= opened.chunkCount) return checked("changed"); // the same header cannot have fewer chunks
  const per = Math.max(1, Math.floor(lim.partBytes / (chunkSize + TAG_LENGTH)));
  const end = Math.min(first + per, opened.chunkCount);
  const start = chunkCiphertextOffset(first, chunkSize);
  const stop = end === opened.chunkCount ? st.size : chunkCiphertextOffset(end, chunkSize);
  meter.ranges++;
  const body = new Body(await ctx.dst.read(t.dstPath, { start, end: stop }, ifMatchOf(st)));
  try {
    const code = await decryptRest(body, opened, first, end);
    if (code !== null || end === opened.chunkCount) return checked(code);
    return {
      kind: "partial",
      part: { chunk: end, validator: st.validator, headerHash: hex(opened.headerHash), bytes: stop },
    };
  } finally {
    await body.close();
  }
}

/**
 * The next range of a large plain object. Its `part.chunk` counts ranges of `partBytes`, and its
 * "header hash" is the SHA-256 of its first (up to) 96 bytes, read again at every step: a
 * replaced object on a provider without validators is seen when those bytes differ. That is best
 * effort only: a plain copy has no file key or nonce, so a replacement that keeps the first 96
 * bytes and the size goes unseen (decision 13: a plain copy's content cannot be authenticated).
 */
async function plainRange(
  ctx: VerifyCtx,
  t: Target,
  st: Entry,
  lim: VerifyLimits,
  meter: Meter,
  part: Part | undefined,
): Promise<Outcome> {
  const ifMatch = ifMatchOf(st);
  const headLength = Math.min(HEADER_LENGTH, st.size);
  const headBody = new Body(await ctx.dst.read(t.dstPath, { start: 0, end: headLength }, ifMatch));
  let headerHash: string;
  try {
    const head = await headBody.take(headLength);
    if (head.length < headLength) throw endedEarly();
    headerHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", head)));
  } finally {
    await headBody.close();
  }
  if (part !== undefined && headerHash !== part.headerHash) return checked("changed");
  const index = part?.chunk ?? 0;
  const start = index * lim.partBytes;
  if (start >= st.size) return checked("changed");
  const stop = Math.min(start + lim.partBytes, st.size);
  meter.ranges++;
  const body = new Body(await ctx.dst.read(t.dstPath, { start, end: stop }, ifMatch));
  try {
    if ((await countRest(body, stop - start)) !== stop - start) return checked("corrupt");
  } finally {
    await body.close();
  }
  if (stop === st.size) return checked(null);
  return { kind: "partial", part: { chunk: index + 1, validator: st.validator, headerHash, bytes: stop } };
}

/** Checks one object completely (or, for an object in parts, the ranges from `part`). null = fine. */
export async function checkObject(
  ctx: VerifyCtx,
  t: Target,
  mode: VerifyMode,
  limits: Partial<VerifyLimits> = {},
  part?: Part,
): Promise<FindingCode | null> {
  const lim = limitsOf(limits);
  const meter: Meter = { objects: 0, ranges: 0 };
  let at = part;
  for (;;) {
    const o = await inspect(ctx, t, mode, lim, meter, at);
    if (o.kind === "error") {
      if (isRunLevel(o.error)) throw o.error;
      return "unreadable";
    }
    if (o.kind === "checked") return o.code;
    at = o.part;
  }
}

/** Sets files_total / bytes_total (bytes in full mode only). Idempotent. */
export async function verifyStart(ctx: VerifyCtx): Promise<{ files: number }> {
  const { versions } = parseVerifyState(ctx.run.verifyState);
  const entries = await d1(sumEntries(ctx.db, ctx.job.id));
  const kept = versions ? await d1(sumVersions(ctx.db, ctx.job.id)) : { files: 0, bytes: 0 };
  const files = entries.files + kept.files;
  const bytes = ctx.run.verifyMode === "full" ? entries.bytes + kept.bytes : 0;
  await d1(setVerifyTotals(ctx.db, ctx.run.id, files, bytes));
  return { files };
}

/** One row of the page: its row id and what to check. */
interface Row {
  id: number;
  t: Target;
}

async function rowsAfter(ctx: VerifyCtx, phase: "entries" | "versions", after: number, limit: number): Promise<Row[]> {
  const encrypted = ctx.job.transform === "encrypt";
  if (phase === "entries") {
    const rows = await d1(entriesAfter(ctx.db, ctx.job.id, after, limit));
    return rows.map((e) => ({
      id: e.id,
      t: {
        path: e.path,
        versionAt: 0,
        dstPath: e.dstPath,
        storedSize: e.dstSize,
        plainSize: encrypted ? e.size : null,
        encrypted,
      },
    }));
  }
  const rows = await d1(versionsAfter(ctx.db, ctx.job.id, after, limit));
  return rows.map((v) => ({
    id: v.id,
    t: { path: v.path, versionAt: v.createdAt, dstPath: v.versionPath, storedSize: v.size, plainSize: null, encrypted },
  }));
}

/**
 * The rows this step checks, from the fetched ones: a large object (full mode) alone; otherwise
 * up to the budget (always at least one), stopping before a large object and before a second row
 * with the same (path, versionAt), so no page stores two findings under one key.
 */
function pageOf(rows: readonly Row[], mode: VerifyMode, lim: VerifyLimits, part: Part | undefined): Row[] {
  const isLarge = (r: Row) => mode === "full" && r.t.storedSize > lim.partBytes;
  if (part !== undefined || isLarge(rows[0]!)) return [rows[0]!];
  const page: Row[] = [];
  const keys = new Set<string>();
  let bytes = 0;
  for (const r of rows) {
    const key = JSON.stringify([r.t.path, r.t.versionAt]);
    if (page.length > 0) {
      if (isLarge(r) || keys.has(key)) break;
      if (mode === "full" && (page.length >= lim.fullFiles || bytes + r.t.storedSize > lim.fullBytes)) break;
    }
    page.push(r);
    keys.add(key);
    bytes += r.t.storedSize;
  }
  return page;
}

/**
 * Checks `rows`, `concurrency` at a time, in page order. A run-level error (`isRunLevel`), or one
 * that is not a provider error, stops the page: nothing more is started, and it is rethrown once
 * the objects in flight have settled.
 */
async function checkPage(
  ctx: VerifyCtx,
  rows: readonly Row[],
  mode: VerifyMode,
  lim: VerifyLimits,
  meter: Meter,
  part: Part | undefined,
): Promise<Outcome[]> {
  const out: Outcome[] = new Array<Outcome>(rows.length);
  const halt: { err: unknown; set: boolean } = { err: undefined, set: false };
  const stop = (err: unknown) => {
    if (halt.set) return;
    halt.err = err;
    halt.set = true;
  };
  let next = 0;
  const worker = async () => {
    while (!halt.set && next < rows.length) {
      const i = next++;
      try {
        const o = await inspect(ctx, rows[i]!.t, mode, lim, meter, part);
        if (o.kind === "error" && isRunLevel(o.error)) stop(o.error);
        out[i] = o;
      } catch (err) {
        stop(err);
      }
    }
  };
  const width = Math.max(1, Math.min(ctx.job.concurrency, rows.length));
  await Promise.all(Array.from({ length: width }, worker));
  if (halt.set) throw halt.err;
  return out;
}

/** The class the page rule compares: every retryable error is one class; others by their name. */
const classOf = (e: ProviderError) => (e.retryable ? "retryable" : e.name);

/**
 * One step: reads the state from D1, checks the next page (or the next range of a large object),
 * and advances by advanceVerify. Answers { done, subrequests }. A lost compare-and-set (a replayed
 * step) answers from the state now stored, having written nothing. `lastAttempt` (the Workflow
 * passes `attempt > RETRIES`): nothing is rethrown for unreadable objects; see the rules.
 * `failed: true` when `exhausted` reached VERIFY_MAX_EXHAUSTED (the Workflow fails the run).
 * `limits` is a test seam (smaller budgets).
 */
export async function verifyStep(
  ctx: VerifyCtx,
  opts: { lastAttempt: boolean },
  limits: Partial<VerifyLimits> = {},
): Promise<{ done: boolean; failed?: true; subrequests: number }> {
  const lim = limitsOf(limits);
  const run = await d1(getRun(ctx.db, ctx.run.id));
  // A run that ended (cancelled, failed, finished) checks nothing more: the step ends by itself.
  if (run === null || run.kind !== "verify" || isTerminal(run.status)) return { done: true, subrequests: 0 };
  const raw = run.verifyState;
  const state = parseVerifyState(raw);
  const mode: VerifyMode = run.verifyMode === "full" ? "full" : "quick";
  const answer = (s: VerifyState, subrequests: number) =>
    s.exhausted >= VERIFY_MAX_EXHAUSTED
      ? { done: false, failed: true as const, subrequests }
      : { done: s.phase === "done", subrequests };
  if (state.phase === "done" || state.exhausted >= VERIFY_MAX_EXHAUSTED) return answer(state, 0);

  // Find the next rows, moving on to the versions (then to done) when a phase has none left.
  const fetchLimit = mode === "quick" ? lim.quickPage : lim.fullFiles;
  let phase: VerifyState["phase"] = state.phase;
  let after = state.after;
  let part = state.part;
  let rows: Row[] = [];
  while (phase !== "done") {
    rows = await rowsAfter(ctx, phase, after, fetchLimit);
    if (rows.length > 0) break;
    phase = phase === "entries" && state.versions ? "versions" : "done";
    after = 0;
    part = undefined; // an object in progress whose row is gone: nothing left to go on with
  }

  const meter: Meter = { objects: 0, ranges: 0 };
  const delta = { done: 0, failed: 0, skipped: 0, bytes: 0 };
  const findings: Finding[] = [];
  let nextPart: Part | undefined;
  let exhausted = state.exhausted;

  if (rows.length > 0) {
    const page = pageOf(rows, mode, lim, part);
    const outcomes = await checkPage(ctx, page, mode, lim, meter, part);
    const errors = outcomes.flatMap((o) => (o.kind === "error" ? [o.error] : []));
    if (!opts.lastAttempt && errors.length === outcomes.length) {
      const first = errors[0]!;
      if (errors.length >= 2 && errors.every((e) => classOf(e) === classOf(first))) throw first;
      if (errors.length === 1 && first.retryable) throw first;
    }
    // Decision 15 (controller ruling, fix round 1): a page that read something resets the count; a
    // page that read nothing counts at once when it holds two or more objects (an outage), and a
    // page of one only on its last attempt (one object's own permanent error is not an outage).
    if (errors.length < outcomes.length) exhausted = 0;
    else if (opts.lastAttempt || outcomes.length >= 2) exhausted++;

    // Bytes of the object in progress that earlier steps already added (bytes_done counts each
    // object's stored size once, whatever its result, so a finished run reaches bytes_total).
    const counted = part?.bytes ?? 0;
    for (const [i, row] of page.entries()) {
      const o = outcomes[i]!;
      if (o.kind === "partial") {
        nextPart = o.part;
        if (mode === "full") delta.bytes += o.part.bytes - counted;
        continue;
      }
      if (mode === "full") delta.bytes += Math.max(0, row.t.storedSize - counted);
      const code = o.kind === "error" ? "unreadable" : o.code;
      if (code === null) {
        delta.done++;
        continue;
      }
      if (NOT_VERIFIED.includes(code)) delta.skipped++;
      else delta.failed++;
      findings.push({ path: row.t.path, versionAt: row.t.versionAt, size: row.t.storedSize, code });
    }

    if (nextPart === undefined) {
      after = page[page.length - 1]!.id;
      // The page took every row there was: this phase is over, so the next step need not find that out.
      if (page.length === rows.length && rows.length < fetchLimit) {
        phase = phase === "entries" && state.versions ? "versions" : "done";
        after = 0;
      }
    }
  }

  const next: VerifyState = { phase, after, versions: state.versions, exhausted };
  if (nextPart !== undefined) next.part = nextPart;
  const nextRaw = formatVerifyState(next);
  const subrequests = meter.objects * VERIFY_OBJECT_COST + meter.ranges * VERIFY_RANGE_COST;
  const moved = await d1(advanceVerify(ctx.db, run.id, raw!, nextRaw, delta, findings));
  if (moved) return answer(next, subrequests);
  // Lost the compare-and-set: another attempt (or a replay) advanced first, or the run ended.
  const now = await d1(getRun(ctx.db, run.id));
  if (now === null || now.verifyState === null) return { done: true, subrequests };
  return answer(parseVerifyState(now.verifyState), subrequests);
}
