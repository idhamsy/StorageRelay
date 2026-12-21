/**
 * Whole-file transfer of one planned item: encrypt, decrypt or copy it as is, in one request.
 *
 * 1. Re-stat the source: gone → `source_missing`; size, modification time (to the second: an
 *    S3 HEAD has whole seconds where a listing may have milliseconds) or validator differ from
 *    the scan snapshot → `source_changed`. Nothing is written. One exception (Plan 3C D19,
 *    `adoptsSize`): an entry whose size is settled only when it is read (`sizeMayDiffer`, an
 *    exported Google document), without a validator on either side and with the same
 *    modification time, transfers at the stat's size: the body, the ciphertext size, the index
 *    entry, the item's size, `bytes_done` and `bytes_total` all use it.
 *    A source with `readWithEntry` (S3 and WebDAV from the GET's headers; OneDrive the item
 *    request, then its download address: plan 2026-11-23, R9 and R23) is read first, with the
 *    entry `stat` would answer, unless an old copy must be kept before the source is opened (a
 *    destination without atomic moves, versions on). The entry only confirms: a file whose entry
 *    matches the snapshot goes on with that body; anything else (another size, time or validator,
 *    a folder, no entry) cancels the body first, then takes the re-stat above, its decisions, and
 *    a plain `read`, so no two requests of one file are ever in flight. A NotFound of that read
 *    is `source_missing`, as a re-stat answering null is. A source whose read's entry (a file)
 *    did not confirm while the re-stat then did is read with `stat` then `read` from then on
 *    (`entriesDisagree`), so such a server costs one extra request once, not on every file.
 * 2. Build the body:
 *    - encrypt: a fresh `prepareFile` plan (1 MiB chunks), never persisted — a retry encrypts
 *      under a new file key and nonce prefix, so changed bytes can never reuse a nonce;
 *    - decrypt: the real header gives the plaintext size; the file's size must match it, and the
 *      key and wrapped file key are checked before anything is written;
 *    - plain: the bytes as they are.
 *    The source is counted (more or fewer bytes than scanned → `source_changed`), and the last
 *    piece of the body is withheld until the source ended at exactly its size and, for decrypt,
 *    `done` resolved. A destination that commits once it has all Content-Length bytes (S3)
 *    therefore never stores a body that failed; the stream error aborts the request.
 *    With `ctx.bufferUpTo` (a batch step's small lane), a file of at most that many bytes (the
 *    size transferred) is first read whole into one allocation of its size (`buffered`,
 *    streams.ts), still counted the same way and still on the source's side: the source's stream
 *    has ended, and its connection is released, before the destination is called, so the file
 *    holds one request at a time. A source that is longer, shorter or fails while it is read
 *    fails as it would streamed, with no destination request made. The body is then built from
 *    memory exactly as from the stream (the same bytes for plain and decrypt; for encrypt the
 *    same format under its own fresh plan).
 * 3. Place it: with an atomic move (WebDAV) into `.ecs-tmp-…` in the destination folder, then
 *    MOVE onto `dst_path`, deleting the temp on any failure, then stat `dst_path`: a file of
 *    another size there (a retried MOVE taken as done while an older file sits at the target, a
 *    server that stored a short body) fails the item; otherwise straight to `dst_path`.
 *    Previous versions (`job.keepVersions > 0`, versions.ts `keepReplaced`): whatever file is at
 *    `dst_path` is kept before it is overwritten, indexed or not. Without an atomic move (S3) the
 *    old object is copied aside after the re-stat and before the source is opened (no source
 *    connection is held during the copy, and no plan exists yet); with one (WebDAV) it is moved
 *    aside after the temp is verified and right before the final MOVE. A copy that cannot be kept
 *    fails the item and the destination is not overwritten. With `keepVersions = 0` no call and no
 *    extra request is made.
 *    The destination is told whether the file is new (`PlaceOptions.expectNew`, plan 2026-12-18,
 *    Task 1): new is a path without an index entry of the job (one flagged `repair` is an entry),
 *    read in the same query as step 0's. A hint only: an adapter may use it to choose the cheaper
 *    of two paths that end the same way. Without an atomic move, `write` gets it; with one, the
 *    final `move` gets it only when `ctx.moveRefusesExisting` is true (else `expectNew: false`;
 *    a destination with `moveWithEntry`, pCloud, gets nothing).
 *    The temp's own `write` and `keepReplaced`'s moves get nothing.
 * 0. An item no longer pending or active (a retried step calling again) gets its recorded
 *    outcome back, without any I/O. With a claim (`ctx.claim`, a batch attempt's), an unfinished
 *    item this attempt does not hold (not `active` with its claim) answers "lost" at once, also
 *    without any I/O. Then a file whose stored size (`expectedDstSize` of the scanned size, for
 *    encrypt and plain) is over what the destination takes in one upload (`maxSingleUpload`:
 *    reached only on an SFTP remote set to "whole files only") fails `overSingleUpload`, before
 *    any source or destination request and before an old copy is kept; `place` checks the exact
 *    body size again (a decrypt job, a size adopted under D19).
 * 4. Record the outcome in one `db.batch`: item done + index entry (from the scan snapshot, so
 *    the next plan compares like with like) + counters, or item failed + counter. Only an item
 *    still pending or active is changed or counted, so a retried step never counts twice.
 *
 * The claim fence (audit C2 M-1, plan rulings R15–R17). A step attempt that timed out may keep
 * running while its retry runs the same items, so a batch attempt passes its claim, which the
 * item's row holds while the attempt holds the item. The attempt has lost the item when the row is
 * not (`status = 'active' AND claim = <its claim>`): a takeover moved the claim, batch-fail or a
 * cancel changed the status. The temp name carries the claim (two attempts never write one temp
 * file, so no copy mixes the bytes of two attempts); the claim is checked at step 0 and once more
 * right before `keepReplaced` and the MOVE (a lost item: the temp is deleted, nothing is moved);
 * and every statement that records the outcome (item, size, counters, index entry and its repair
 * flag) carries the same condition, the index entry and the counters before the item's own
 * update, which goes last. A lost attempt answers "lost" and records nothing. What it does not
 * guarantee (R17): the last check and the MOVE are two requests, and a destination without
 * atomic moves is written in place, so a stale attempt can still put its own complete, authentic
 * copy at the target after the holder recorded its own (and run `keepReplaced`, not fenced,
 * before it), and a temp whose writer died after the takeover deleted it is left behind.
 * Without a claim (every other caller) the statements, their order and the temp name are as
 * before.
 *
 * Errors: Transient / RateLimited are rethrown for the step to retry (the item is untouched), with
 * one exception: a slow try (a file alone in its batch attempt whose body the step's deadline
 * stopped, `ctx.deadline`; plan sftp-big, Q8) is rethrown as a `Transient` with the code
 * `StepTooSlow` after the item's `attempts` moved by 1 under the claim (nothing else of the row
 * changes; the items API shows that count), or fails the item `wholeFileTooSlow` at SLOW_TRIES
 * such tries in the run, or on the step's last try (`ctx.lastTry`). A DbError is rethrown as well
 * (a D1 call failed, e.g. recording a version: never an item failure), and so is a connect
 * failure no retry can fix (`isConnectFatal`: a changed host key, a refused login): it ends the
 * run (Plan 3B Deviation 11) instead of failing every item with one connection each.
 * Everything else fails the item with a fixed message — a provider error is its catalogue text
 * (provider-errors.ts: from its class, status and code, never its message), crypto messages carry
 * sizes and key fingerprints — never a path or a key.
 */
import {
  FormatError,
  HEADER_LENGTH,
  IntegrityError,
  KeyError,
  ciphertextSize,
  createDecryptStream,
  encryptFile,
  openFile,
  prepareFile,
  readHeader,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  OVER_REQUEST_LIMIT,
  SIZE_DIFFERS_AFTER_UPLOAD,
  SOURCE_NAME_NOT_UTF8,
  notValidEncrypted,
  overSingleUpload,
  providerError,
  wholeFileTooSlow,
} from "../../shared/item-messages.js";
import { sizeLimitText } from "../../shared/whole-file-limits.js";
import { ITEM_FOLD_SQL, copyKeyId, upsertEntryStmt, type IndexEntry } from "../db/index-entries.js";
import { LEAVES_TOTAL_SQL, type ItemStatus, type RunItem } from "../db/items.js";
import type { Job } from "../db/jobs.js";
import { ACTIVE_STATUS_SQL, type Run } from "../db/runs.js";
import type { RemoteType } from "../providers/registry.js";
import { sideOf } from "../providers/side.js";
import {
  Fatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  Transient,
  isConnectFatal,
  type Entry,
  type Provider,
} from "../providers/types.js";
import { SIZE_CHANGED } from "../providers/upload.js";
import { DbError, ItemFailure, d1 } from "./errors.js";
import { joinRel, type PathMapper } from "./paths.js";
import { errorDetail, mappedItemError } from "./provider-errors.js";
import {
  STEP_TOO_SLOW_CODE,
  SourceSizeChanged,
  buffered,
  countedSource,
  exactLength,
  holdBack,
  peekPrefix,
  tempPathFor,
  untilDeadline,
  type CountedSource,
} from "./streams.js";
import { currentTimer } from "./timing.js";
import { keepReplaced } from "./versions.js";

export interface TransferCtx {
  db: D1Database;
  run: Run;
  job: Job;
  src: Provider;
  dst: Provider;
  subkeys: Subkeys;
  /** Seals persisted multipart sessions (`run_items.session_sealed`, see transfer-parts.ts). */
  sessionKey: CryptoKey;
  mapper: PathMapper;
  /**
   * The destination remote's type, for the item message of a too-large file (only WebDAV's reads
   * as a request limit; provider-errors.ts). Required, so that no context can leave it out.
   */
  dstType: RemoteType;
  /** The batch attempt's claim (8 hex); set for whole-file items of a batch step, absent elsewhere. */
  claim?: string;
  /**
   * A file of at most this many bytes (the size transferred) is read into memory before the
   * destination is called (`buffered`, streams.ts: one allocation of the file's size). Absent:
   * streamed, as before. The caller's value bounds the memory one file holds.
   */
  bufferUpTo?: number;
  /**
   * For the step's timing only: a file of at most this many source bytes is counted as small, a
   * larger one as large. Set by a batch attempt (SMALL_FILE_BYTES), wide or narrow. Absent: no
   * size-class kinds (the byte counters are still counted).
   */
  smallUpTo?: number;
  /**
   * Test seam: the automatic part size's ceiling in MiB (transfer-parts.ts `partMibFor`; default
   * `AUTO_PART_MAX_MIB`). Production never sets it.
   */
  autoPartMaxMib?: number;
  /**
   * The step's time budget for this file (plan sftp-big, Q8): set by a batch attempt that holds
   * one item; `now` is the clock `at` was taken from. A body still being read at `at` is stopped
   * (`untilDeadline`, streams.ts). Absent: no budget, as before.
   */
  deadline?: { at: number; now: () => number };
  /** The Workflow's last try of the step: a slow file fails now (plan sftp-big, Q8). */
  lastTry?: boolean;
  /**
   * This instance's probe saw the destination refuse a MOVE with `Overwrite: F` onto a file and
   * onto a folder (plan 2026-12-18, Task 3). Absent or false: every move asks for the target first.
   */
  moveRefusesExisting?: boolean;
}

/** Slow tries of one item in a run after which it fails `wholeFileTooSlow` (plan sftp-big, Q8). */
export const SLOW_TRIES = 2;

export type TransferOutcome = { status: "done"; bytes: number; dstSize: number } | { status: "failed"; error: string };
/** `TransferOutcome` is unchanged (transfer-parts.ts returns it too). Only transferWhole can answer "lost". */
export type WholeOutcome = TransferOutcome | { status: "lost" };

/** Thrown inside transferWhole when the attempt finds the item lost; never leaves the file. */
class ClaimLost extends Error {
  constructor() {
    super("the batch attempt no longer holds the item");
    this.name = "ClaimLost";
  }
}

export const SOURCE_MISSING = "source_missing";
export const SOURCE_CHANGED = "source_changed";

export type Side = "source" | "destination";

// Defined in errors.ts (versions.ts needs it without importing this file); re-exported under its old home.
export { ItemFailure };

/** What went wrong where, for classifying the error that ends a transfer. */
export interface State {
  /**
   * Which remote the next provider call talks to; for an error that carries its side
   * (src/providers/side.ts `sideOf`) `classify` uses that side instead.
   */
  side: Side;
  source: CountedSource | null;
  /** The decrypt stream's own failure (not the "cancelled" that follows an abort). */
  decryptError: unknown;
  /** The step's deadline stopped the body (`untilDeadline`; plan sftp-big, Q8). */
  slow?: boolean;
  /**
   * The part watch stopped a part's body (streams.ts `partWatch`; plan 2026-11-29-pcloud-api,
   * 10.7, R26), and where the waiting was. Set by its `onVerdict`, before the body errors:
   * transfer-parts.ts `transferPart` answers the verdict, whatever the destination threw.
   */
  slowPart?: Side;
}

interface Body {
  stream: ReadableStream<Uint8Array>;
  size: number;
  /** Resolves once the body is proven complete and authentic. */
  verified: () => Promise<unknown>;
}

const nothing = async () => {};

/**
 * The scan snapshot no longer describes the source: size, validator (when the snapshot has one),
 * or modification time to the whole second (when the snapshot has one; a source that lost its
 * mtime counts as changed).
 */
export function changedSince(item: RunItem, now: Entry): boolean {
  if (now.size !== item.size) return true;
  if (item.validator !== null && now.validator !== item.validator) return true;
  if (item.mtime !== null) {
    if (now.mtime === null || Math.floor(now.mtime / 1000) !== Math.floor(item.mtime / 1000)) return true;
  }
  return false;
}

/**
 * D19: `now` (a fresh stat) differs from the scan snapshot in its size only, and that size is the
 * one to transfer: the entry is flagged `sizeMayDiffer`, neither side has a validator, and the
 * snapshot's modification time is known and still matches.
 */
export function adoptsSize(item: RunItem, now: Entry): boolean {
  return (
    now.sizeMayDiffer === true &&
    item.validator === null &&
    now.validator === null &&
    item.mtime !== null &&
    now.size !== item.size &&
    !changedSince({ ...item, size: now.size }, now)
  );
}

/** The decrypt stream's documented rejection when its input or output was abandoned. */
export const isCancelled = (e: unknown) => e instanceof IntegrityError && /did not complete: cancelled/.test(e.message);

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}

async function drain(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  for (;;) if ((await reader.read()).done) return;
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

async function bodyOf(ctx: TransferCtx, item: RunItem, source: CountedSource, state: State): Promise<Body> {
  switch (ctx.job.transform) {
    case "plain":
      return { stream: holdBack(source.stream, nothing), size: item.size, verified: nothing };
    case "encrypt": {
      // Fresh per call and never stored (nonce-reuse rule). The CryptoKey is all encryption needs.
      const plan = await prepareFile(ctx.subkeys, { plaintextSize: item.size });
      plan.fileKeyRaw.fill(0);
      return {
        stream: holdBack(source.stream.pipeThrough(encryptFile(plan)), nothing),
        size: plan.ciphertextSize,
        verified: nothing,
      };
    }
    case "decrypt": {
      const { prefix, rest } = await peekPrefix(source.stream, HEADER_LENGTH);
      const header = readHeader(prefix);
      const expected = ciphertextSize(header.plaintextSize, header.chunkSize);
      if (expected !== item.size) {
        throw new IntegrityError(`file is ${item.size} bytes, its header describes ${expected}`);
      }
      await openFile(ctx.subkeys, prefix); // wrong key or damaged header: fail before writing
      const decrypt = createDecryptStream(ctx.subkeys);
      decrypt.done.catch((e: unknown) => {
        if (!isCancelled(e)) state.decryptError = e;
      });
      return {
        // Defense in depth (M9): the decrypt stream already errors before its last piece on a
        // bad tag or truncation; waiting for `done` as well costs nothing.
        stream: holdBack(rest.pipeThrough(decrypt), () => decrypt.done),
        size: header.plaintextSize,
        verified: () => decrypt.done,
      };
    }
  }
}

/**
 * Writes `body` to `dstPath`, through a temp name and MOVE where the destination has one. There,
 * on a job with versions on, the file at `dstPath` (the copy of source item `path`) is moved aside
 * once the temp is verified, right before the final MOVE.
 *
 * A body over what one request may carry at the destination (`maxRequestBody`: a WebDAV file goes
 * in one request, which Cloudflare limits to 100 MiB) is refused first, before any MKCOL or PUT,
 * and the source stream is cancelled (plan 2026-11-22, R17). The size is the exact body size (the
 * ciphertext for encrypt). A destination with parts never gets here with such a body
 * (`usesMultipart`, transfer-parts.ts).
 *
 * Then a body over what the destination takes in one upload (`maxSingleUpload`) is refused the
 * same way, before any folder is made or byte sent (plan 2026-12-04, SFTP big files). Only an SFTP
 * remote set to "whole files only" can reach it: it has no parts, so every file comes here, and
 * its limit (2 GiB) is below its request limit (none). Every other destination's whole bodies are
 * within it (a destination with parts sends a file over one part in parts; WebDAV's request
 * limit is the lower one and is checked first). Two checks of one limit: `copy` refuses on the scanned size before the source
 * is opened, which is exact for encrypt and plain; this one is the authority, on the exact body
 * size, for a decrypt job (the header's plaintext size) and a size adopted at transfer time (D19).
 *
 * `isNew`: the job's index has no entry for `path` (the hint, PlaceOptions; see the header's step 3).
 */
async function place(ctx: TransferCtx, path: string, dstPath: string, body: Body, isNew: boolean): Promise<void> {
  const { dst } = ctx;
  if (body.size > dst.capabilities.maxRequestBody) {
    await body.stream.cancel().catch(() => {});
    throw new ItemFailure(OVER_REQUEST_LIMIT);
  }
  if (body.size > dst.capabilities.maxSingleUpload) {
    await body.stream.cancel().catch(() => {});
    throw overSingleUploadFailure(dst.capabilities.maxSingleUpload);
  }
  let stream = body.stream;
  if (body.size === 0) {
    // An empty body would let the request finish before the source was checked: verify first.
    await drain(stream);
    await body.verified();
    stream = emptyStream();
  }
  if (!dst.capabilities.atomicMove) {
    await dst.write(dstPath, exactLength(stream, body.size), body.size, { expectNew: isNew });
    try {
      await body.verified();
    } catch (err) {
      await dst.delete(dstPath).catch(() => {});
      throw err;
    }
    return;
  }
  const parent = parentOf(dstPath);
  if (parent !== "") await dst.mkdirs(parent);
  const temp = await tempPathFor(dstPath, ctx.run.id, ctx.claim);
  /** What the move's own answer proved the destination holds (`moveWithEntry`), else null. */
  let proved: Entry | null = null;
  try {
    await dst.write(temp, exactLength(stream, body.size), body.size);
    await body.verified();
    // The fence's second check (C2 M-1): nothing is moved for an item this attempt lost.
    if (ctx.claim !== undefined && !(await holds(ctx, path, ctx.claim))) throw new ClaimLost();
    if (ctx.job.keepVersions > 0) await keepReplaced(ctx, path, dstPath);
    // pCloud (10.5, R24): the rename's own answer may prove the placed file, one call fewer.
    if (dst.moveWithEntry !== undefined) proved = await dst.moveWithEntry(temp, dstPath);
    else await dst.move(temp, dstPath, { expectNew: isNew && ctx.moveRefusesExisting === true });
  } catch (err) {
    await dst.delete(temp).catch(() => {}); // best effort; never logged (the name may be plaintext)
    throw err;
  }
  // One PROPFIND (M4): never record a copy the destination does not hold at its full size. Asked
  // only when the move's answer proved nothing; the size rule is the same either way.
  const placed = proved ?? (await dst.stat(dstPath));
  if (placed === null || placed.isDir || placed.size !== body.size) {
    throw new Fatal(PLACED_SIZE_DIFFERS);
  }
}

export const PLACED_SIZE_DIFFERS = "destination size differs after upload";

/** The item failure of a file over the destination's `maxSingleUpload` (`copy` and `place`), naming the limit. */
const overSingleUploadFailure = (limit: number) => new ItemFailure(overSingleUpload(sizeLimitText(limit)));

/**
 * Source providers (the context's own object: in a Workflow step, the one built for that step)
 * whose `readWithEntry` once answered an entry that did not confirm a snapshot their `stat` then
 * confirmed. `copy` does not call their `readWithEntry` again. Held weakly: nothing outlives the
 * provider, and nothing about a file is kept. One case cannot be reached today: an entry that
 * disagreed only in a size `adoptsSize` then adopts (D19), since only the Drive adapter sets
 * `sizeMayDiffer` and it has no `readWithEntry`; an adapter that ever has both latches its provider
 * in that case like in any other disagreement.
 */
const entriesDisagree = new WeakSet<Provider>();

/**
 * Runs the transfer; returns the source size transferred (the snapshot's, or the stat's under
 * `adoptsSize`) and the destination size. Throws what classify() maps. `isNew`: as `place`'s.
 */
async function copy(
  ctx: TransferCtx,
  item: RunItem,
  dstPath: string,
  state: State,
  isNew: boolean,
): Promise<{ size: number; dstSize: number }> {
  const srcPath = joinRel(ctx.job.srcPath, item.path);
  // A stored size over one upload is refused before the source is opened (plan sftp-big, M2).
  // Not for decrypt: the mapper assumes 1 MiB chunks, the body's size is the header's (`place` decides).
  const limit = ctx.dst.capabilities.maxSingleUpload;
  if (ctx.job.transform !== "decrypt" && ctx.mapper.expectedDstSize(item.size) > limit) {
    throw overSingleUploadFailure(limit);
  }
  // R9: the read that brings its own entry, when the source has one and no old copy has to be
  // kept before the source is opened. The entry may only confirm the snapshot; anything else
  // cancels that body first, then takes the path below from its `stat` (one request at a time).
  let snap: RunItem = item;
  let opened: ReadableStream<Uint8Array> | null = null;
  /** The read's entry described a file but did not confirm the snapshot. */
  let disagreed = false;
  if (
    typeof ctx.src.readWithEntry === "function" &&
    !entriesDisagree.has(ctx.src) &&
    !(ctx.job.keepVersions > 0 && !ctx.dst.capabilities.atomicMove)
  ) {
    const got = await ctx.src.readWithEntry(srcPath);
    if (got.entry !== null && !got.entry.isDir && !changedSince(item, got.entry)) opened = got.body;
    else {
      disagreed = got.entry !== null && !got.entry.isDir;
      await got.body.cancel().catch(() => {});
    }
  }
  if (opened === null) {
    const now = await ctx.src.stat(srcPath);
    if (now === null || now.isDir) throw new ItemFailure(SOURCE_MISSING);
    snap = adoptsSize(item, now) ? { ...item, size: now.size } : item;
    if (changedSince(snap, now)) throw new ItemFailure(SOURCE_CHANGED);
    // The stat confirms what the read's entry did not: this source's reads describe its files
    // otherwise than its stat does (a GET's Last-Modified that is not the PROPFIND's, an S3 GET
    // without Last-Modified), so every later file would cost three requests. It is read with
    // `stat`, then `read`, from now on (the R9 latch; plan 2026-11-23, Task 5 fix round 1).
    if (disagreed) entriesDisagree.add(ctx.src);
    if (ctx.job.keepVersions > 0 && !ctx.dst.capabilities.atomicMove) {
      // Copied aside before the source is opened: no source connection waits on the copy.
      state.side = "destination";
      await keepReplaced(ctx, item.path, dstPath);
      state.side = "source";
    }
    opened = await ctx.src.read(srcPath);
  }
  state.source = countedSource(opened, snap.size);
  if (ctx.bufferUpTo !== undefined && snap.size <= ctx.bufferUpTo) {
    // Still the source's side: a failure while reading is the source's. On a rejection
    // `state.source` stays the counted source (already cancelled; its cancel is harmless again).
    const t = currentTimer();
    const started = Date.now();
    try {
      state.source = await buffered(state.source, snap.size);
    } finally {
      t?.add("buffer", Date.now() - started);
    }
  }
  const body = await bodyOf(ctx, snap, state.source, state);
  // The step's time budget (plan sftp-big, Q8), after `bodyOf`: the last piece the destination
  // gets is the one `holdBack` released, so a body whose last byte was handed on is never stopped.
  // Only under a claim: a slow try is counted on the item while this attempt holds it.
  const { deadline } = ctx;
  const timed =
    deadline === undefined || ctx.claim === undefined
      ? body
      : {
          ...body,
          stream: untilDeadline(
            body.stream,
            deadline.at,
            () => {
              state.slow = true;
            },
            deadline.now,
          ),
        };
  state.side = "destination";
  await place(ctx, item.path, dstPath, timed, isNew);
  return { size: snap.size, dstSize: body.size };
}

/**
 * The item error for a failed transfer; rethrows what the step should retry, and a connect
 * failure no retry can fix (`isConnectFatal`), which ends the run: no item is failed for it.
 * `path`: the item's source path. A source with no file under a name holding U+FFFD (a name the
 * server stores in another encoding than UTF-8, listed under its lossy UTF-8 form, which no
 * request can name) is SOURCE_NAME_NOT_UTF8 instead of SOURCE_MISSING: a source NotFound, or the
 * ItemFailure(SOURCE_MISSING) of a stat that found nothing. Any other non-retryable provider error
 * is a catalogue text (provider-errors.ts; `dstType` as in TransferCtx, `dstPath` the item's
 * destination path, which a decrypt run names in plain where `path` is encrypted); one the
 * catalogue has no advice for is `providerError` and is logged with its class, status and code
 * (never its message).
 */
export function classify(err: unknown, state: State, runId: string, path?: string, dstType?: RemoteType, dstPath?: string): string {
  // First: whatever else went wrong around it, the run ends (never SOURCE_CHANGED for it).
  if (isConnectFatal(err)) throw err;
  if (
    state.source?.sizeChanged() === true ||
    err instanceof SourceSizeChanged ||
    err instanceof PreconditionFailed || // a conditional source read: the file is another version
    (err instanceof Fatal && err.message === SIZE_CHANGED)
  ) {
    return SOURCE_CHANGED;
  }
  const missing = path?.includes("\uFFFD") === true ? SOURCE_NAME_NOT_UTF8 : SOURCE_MISSING;
  if (err instanceof ItemFailure) return err.itemError === SOURCE_MISSING ? missing : err.itemError;
  // A body that failed its own checks surfaces at the destination as a broken request.
  const e = state.decryptError ?? err;
  if (e instanceof IntegrityError) return `integrity: ${e.message}`;
  if (e instanceof KeyError) return `wrong key: ${e.message}`;
  if (e instanceof FormatError) return notValidEncrypted(e.message);
  if (e instanceof ProviderError) {
    if (e.retryable) throw e;
    // The side the error was marked with first: a source stream that fails mid-body surfaces
    // through the destination's write while `state.side` already reads "destination".
    const side = sideOf(e) ?? state.side;
    if (e instanceof NotFound && side === "source") return missing;
    if (e instanceof Fatal && e.message === PLACED_SIZE_DIFFERS) return SIZE_DIFFERS_AFTER_UPLOAD;
    const mapped = mappedItemError(e, side, dstType, dstPath);
    if (mapped !== null) return mapped;
    const detail = errorDetail(e.status, e.code);
    const cls = /^[A-Za-z]{1,32}$/.test(e.name) ? e.name : "ProviderError";
    console.error(`run ${runId}: unmapped ${side} error: ${cls} ${detail}`);
    return providerError(side, detail);
  }
  // A bug: fail the item, logging the run and the error class only (messages may carry paths).
  const name = e instanceof Error ? e.name : typeof e;
  console.error(`transfer failed for run ${runId}: unexpected ${name}`);
  return "transfer failed (unexpected error)";
}

export const UNFINISHED = "status IN ('pending', 'active')";
/** The item is held by the batch attempt whose claim is bound (the fence, C2 M-1). */
const HELD = "status = 'active' AND claim = ?";

/**
 * Adds to the run's counters only while the item is unfinished (place before the item update);
 * with `claim`, only while that attempt holds it.
 */
export function countStmt(db: D1Database, run: Run, item: RunItem, sets: string, amount: number, claim?: string): D1PreparedStatement {
  const held = claim === undefined ? UNFINISHED : "status = 'active' AND claim = ?4";
  const stmt = db.prepare(
    `UPDATE runs SET ${sets} WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})
       AND EXISTS (SELECT 1 FROM run_items WHERE run_id = ?1 AND path = ?2 AND ${held})`,
  );
  return claim === undefined ? stmt.bind(run.id, item.path, amount) : stmt.bind(run.id, item.path, amount, claim);
}

/** Finishes the item while it is unfinished; with `claim`, only while that attempt holds it. */
export function finishItemStmt(db: D1Database, run: Run, item: RunItem, error: string | null, claim?: string): D1PreparedStatement {
  const status = error === null ? "done" : "failed";
  if (claim === undefined) {
    return db
      .prepare(`UPDATE run_items SET status = ?, error = ? WHERE run_id = ? AND path = ? AND ${UNFINISHED}`)
      .bind(status, error, run.id, item.path);
  }
  return db
    .prepare(`UPDATE run_items SET status = ?, error = ? WHERE run_id = ? AND path = ? AND ${HELD}`)
    .bind(status, error, run.id, item.path, claim);
}

/**
 * `upsertEntryStmt` (src/db/index-entries.ts: the same columns and assignments, `repair = 0`
 * included, and a new row's clash key from the run's item, ITEM_FOLD_SQL), written only while the
 * attempt with `claim` holds the item. It must come before the
 * item's own update in the batch: that update ends `active`. The `WHERE` also keeps SQLite's
 * `INSERT … SELECT … ON CONFLICT` unambiguous. Exported for the test that pins it to
 * `upsertEntryStmt` (a column added there must be added here).
 */
export function claimedEntryStmt(db: D1Database, run: Run, e: IndexEntry, claim: string): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, fold)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ${ITEM_FOLD_SQL}
       WHERE EXISTS (SELECT 1 FROM run_items WHERE run_id = ?10 AND path = ?2 AND status = 'active' AND claim = ?11)
       ON CONFLICT (job_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
         validator = excluded.validator, dst_path = excluded.dst_path, dst_size = excluded.dst_size,
         last_run_id = excluded.last_run_id, key_id = excluded.key_id, repair = 0`,
    )
    .bind(e.jobId, e.path, e.size, e.mtime, e.validator, e.dstPath, e.dstSize, e.lastRunId, e.keyId, run.id, claim);
}

/** Whether the attempt with `claim` still holds the item (one read; a failed read is a DbError). */
async function holds(ctx: TransferCtx, path: string, claim: string): Promise<boolean> {
  const row = await d1(
    ctx.db
      .prepare(`SELECT 1 AS held FROM run_items WHERE run_id = ? AND path = ? AND ${HELD}`)
      .bind(ctx.run.id, path, claim)
      .first(),
  );
  return row !== null;
}

/**
 * The item's row: its recorded outcome when it is already finished (else null), status and claim;
 * `indexed`: the job's index has an entry for the item's path (one flagged `repair` included).
 */
async function itemState(
  ctx: TransferCtx,
  item: RunItem,
): Promise<{ outcome: TransferOutcome | null; status: ItemStatus; claim: string | null; indexed: boolean }> {
  const row = await ctx.db
    .prepare(
      `SELECT i.status AS status, i.error AS error, i.claim AS claim, e.dst_size AS dst_size, e.path IS NOT NULL AS indexed
       FROM run_items i LEFT JOIN index_entries e ON e.job_id = ?1 AND e.path = i.path
       WHERE i.run_id = ?2 AND i.path = ?3`,
    )
    .bind(ctx.job.id, ctx.run.id, item.path)
    .first<{ status: ItemStatus; error: string | null; claim: string | null; dst_size: number | null; indexed: number }>();
  if (row === null) throw new RangeError("transfer: the run has no such item");
  return { outcome: outcomeOf(ctx, item, row), status: row.status, claim: row.claim, indexed: row.indexed !== 0 };
}

/** The item's recorded outcome when it is already finished, else null. */
export async function recordedOutcome(ctx: TransferCtx, item: RunItem): Promise<TransferOutcome | null> {
  return (await itemState(ctx, item)).outcome;
}

function outcomeOf(
  ctx: TransferCtx,
  item: RunItem,
  row: { status: ItemStatus; error: string | null; dst_size: number | null },
): TransferOutcome | null {
  switch (row.status) {
    case "pending":
    case "active":
      return null;
    case "failed":
      return { status: "failed", error: row.error ?? "failed" };
    case "done":
    case "skipped": {
      let dstSize = row.dst_size;
      if (dstSize === null) {
        try {
          dstSize = ctx.mapper.expectedDstSize(item.size);
        } catch {
          dstSize = 0;
        }
      }
      return { status: "done", bytes: item.size, dstSize };
    }
  }
}

/**
 * The returned outcome is informational; the item row and the run's DB counters are authoritative.
 * "lost" (only with `ctx.claim`): the attempt does not hold the item, and recorded nothing.
 */
export async function transferWhole(ctx: TransferCtx, item: RunItem): Promise<WholeOutcome> {
  const entered = Date.now();
  const { db, run, job, claim } = ctx;
  const dstPath = item.dstPath;
  if (dstPath === null) throw new RangeError("transferWhole: the item has no destination path");
  const now = await itemState(ctx, item);
  if (now.outcome !== null) return now.outcome;
  // The fence's first check, on the read above: no source or destination request for a lost item.
  if (claim !== undefined && !(now.status === "active" && now.claim === claim)) return { status: "lost" };
  const state: State = { side: "source", source: null, decryptError: null };

  let size: number;
  let dstSize: number;
  try {
    ({ size, dstSize } = await copy(ctx, item, dstPath, state, !now.indexed));
  } catch (err) {
    await state.source?.cancel(); // release the source connection
    // Before classify(), which may log or rethrow for a step that is no longer this attempt's.
    if (err instanceof ClaimLost) return { status: "lost" };
    if (err instanceof DbError) throw err; // never an item failure: the step retries (I1)
    let error: string;
    if (state.slow === true && claim !== undefined) {
      // The step's own deadline (Q8): counted on the item, only while this attempt holds it.
      const row = await d1(
        db
          .prepare(`UPDATE run_items SET attempts = attempts + 1 WHERE run_id = ? AND path = ? AND ${HELD} RETURNING attempts`)
          .bind(run.id, item.path, claim)
          .first<{ attempts: number }>(),
      );
      if (row === null) return { status: "lost" };
      if (row.attempts < SLOW_TRIES && ctx.lastTry !== true) {
        throw new Transient(STEP_TOO_SLOW_CODE, { code: STEP_TOO_SLOW_CODE });
      }
      // The text is chosen here, from the destination, and nowhere else (Ruling 15).
      error = wholeFileTooSlow(ctx.dst.capabilities.multipartUpload);
    } else {
      error = classify(err, state, run.id, item.path, ctx.dstType, dstPath);
    }
    const [, failed] = await db.batch([
      // A failed file leaves bytes_total (exactly once: the same guard as files_failed).
      countStmt(db, run, item, `files_failed = files_failed + ?3, ${LEAVES_TOTAL_SQL}`, 1, claim),
      finishItemStmt(db, run, item, error, claim),
    ]);
    // With a claim, an item update that changed nothing: lost meanwhile, nothing was recorded.
    if (claim !== undefined && failed!.meta.changes !== 1) return { status: "lost" };
    return { status: "failed", error };
  }

  // An adopted size (D19): the run's total and the item's size follow it (before the item is finished).
  const held = claim === undefined ? UNFINISHED : HELD;
  const sizeStmt = db.prepare(`UPDATE run_items SET size = ? WHERE run_id = ? AND path = ? AND ${held}`);
  const adopted =
    size === item.size
      ? []
      : [
          countStmt(db, run, item, "bytes_total = MAX(0, bytes_total + ?3)", size - item.size, claim),
          claim === undefined ? sizeStmt.bind(size, run.id, item.path) : sizeStmt.bind(size, run.id, item.path, claim),
        ];
  const entry: IndexEntry = {
    jobId: job.id,
    path: item.path,
    size,
    mtime: item.mtime,
    validator: item.validator,
    dstPath,
    dstSize,
    lastRunId: run.id,
    keyId: copyKeyId(job.transform, ctx.subkeys),
  };
  const counted = countStmt(db, run, item, "files_done = files_done + 1, bytes_done = bytes_done + ?3", size, claim);
  if (claim === undefined) {
    const recorded = await db.batch([...adopted, counted, finishItemStmt(db, run, item, null), upsertEntryStmt(db, entry, run.id)]);
    // The item's own update (the one before the index entry) changed its row: this call recorded the copy.
    if (recorded[adopted.length + 1]?.meta.changes === 1) countCopied(ctx, size, dstSize, entered);
    return { status: "done", bytes: size, dstSize };
  }
  // Every statement is conditioned on the claim, so the item's own update goes last (one
  // transaction: either all of them apply or none does).
  const results = await db.batch([
    ...adopted,
    counted,
    claimedEntryStmt(db, run, entry, claim),
    finishItemStmt(db, run, item, null, claim),
  ]);
  if (results[results.length - 1]!.meta.changes !== 1) return { status: "lost" };
  countCopied(ctx, size, dstSize, entered);
  return { status: "done", bytes: size, dstSize };
}

/**
 * The step's timing (plan 2026-11-23, Task 5c), for a copy this call made and recorded: the
 * source bytes transferred (`size`: the snapshot's, or the adopted one) and the bytes written
 * (`dstSize`), and with `ctx.smallUpTo` the file's class: its time since the call began as the
 * kind `file.small` or `file.large`, and its source bytes as `small.bytes` or `large.bytes`.
 * Numbers only; nothing outside a timed step; nothing here can throw.
 */
function countCopied(ctx: TransferCtx, size: number, dstSize: number, entered: number): void {
  const t = currentTimer();
  if (t === null) return;
  t.count("src.bytes", size);
  t.count("dst.bytes", dstSize);
  if (ctx.smallUpTo === undefined) return;
  const cls = size <= ctx.smallUpTo ? "small" : "large";
  t.add(`file.${cls}`, Date.now() - entered);
  t.count(`${cls}.bytes`, size);
}
