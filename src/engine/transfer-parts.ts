/**
 * Multipart transfer of one planned item, one part per Workflow step: `beginParts`, then
 * `transferPart(k)` for k = 0 … parts_total − 1 in order, then `finishParts` (or `abortParts` to
 * cancel). All state lives in the item row, so any step can be retried.
 *
 * Parts (m = the file's part size in MiB, C = 1 MiB chunks, T = 16-byte tag). m is the job's
 * `partSizeMib`, at most what one request may carry at this destination (`partSizing`: 96 MiB
 * where `capabilities.maxRequestBody` is MAX_REQUEST_BODY, S3-type storage; Cloudflare's 100 MiB
 * limit on a request body, plan 2026-11-22 R11–R14), raised for a file that would need more parts
 * than the destination allows to the smallest whole MiB that fits, at most AUTO_PART_MAX_MIB and
 * that same request cap (`partMibFor`, spec 2026-11-17 goal 6). The same capped size decides which
 * files go up in parts (`partThresholdBytes`, also the Workflow's SQL threshold), so a file sent
 * whole is never over one request either. The session records the layout it was made with, so a
 * resumed upload keeps it whatever the job now says (a session made before the cap with larger
 * parts fails its next part at the adapter's backstop, and the file starts again). A file too
 * large even then fails `fileTooLarge`, which names the largest part size.
 *
 * - encrypt: the destination object (header, then every sealed chunk: CT bytes) is cut into parts
 *   of exactly P = m·(C + T) bytes but the last (R2 requires equal parts, the last not larger):
 *   parts_total = ceil(CT / P). Part k < K = ceil(chunks / m) seals plaintext chunks
 *   [k·m, (k+1)·m) with `encryptRange` (the header comes first when k = 0); its body is the bytes
 *   carried over from part k−1, then that output, less the bytes carried into part k+1 (96 in the
 *   middle of the file). When the end of the file does not fit the last chunk-bearing part, one
 *   more part uploads only the carry (≤ 96 bytes). Every chunk is sealed over one plaintext per
 *   plan (sealed a second time only by a retried part, under the nonce-reuse guard below).
 * - decrypt: part k opens chunks [k·c, (k+1)·c) of the source with `decryptRange`, where
 *   c = m MiB / the file's chunk size; parts are c chunks of plaintext but the last.
 * - plain: part k is source bytes [k·m MiB, …).
 * Every part's source read is counted (more or fewer bytes than its range → `source_changed`),
 * checked for its exact length, and its last piece withheld until the source ended exactly (and,
 * for decrypt, the range authenticated), as in transfer-whole.ts.
 *
 * Nonce-reuse guard (spec §8.2, FORMAT.md §9.3). The invariant: under one plan (file key and
 * nonce prefix) every chunk index is sealed over at most one plaintext. `part_in_flight = k` is
 * recorded (by compare-and-set) after the part's source read opened and before any byte is
 * pulled, so before anything is sealed, and cleared when the part is recorded done. A source read
 * that fails to open (a 503 on the ranged GET) leaves it unset: nothing was read or sealed, and
 * the retry is an ordinary first attempt. An attempt that loses the compare-and-set cancels its
 * source and seals nothing. A part entered with `part_in_flight` set is a retry that may already
 * have sent sealed bytes; it is the only place a chunk index is sealed a second time, and an
 * encrypt part continues under the persisted plan only when all of these hold:
 * 1. the source declares `capabilities.atomicConditionalRead` (its read is conditional on the
 *    validator in the same request that returns the bytes, and the adapter checks the response's
 *    validator: S3's If-Match plus the response-ETag check). Drive and OneDrive do not: they
 *    compare the validator in a metadata request and then download by id, so a file replaced
 *    between the two would be read, and sealed again under used nonces (check-then-read);
 * 2. the snapshot's validator is non-null and looks like a content MD5 ETag
 *    (`RESEALABLE_VALIDATOR`, bare and lower-case, multipart "-N" allowed): a plausibility
 *    filter, conditions 1 and 3 carry the proof. ETags of another shape are refused; a gateway
 *    whose MD5-shaped ETag does not change with the bytes (or an SSE-KMS/SSE-C ETag, which is
 *    not a content MD5 but changes on every write) remains a known limit;
 * 3. the re-stat shows the source unchanged since the snapshot the session was planned for
 *    (size, mtime, validator, bound inside the seal and equal to the row: `changedSince`);
 * 4. the session opened and matches the row (`openSession`).
 * Otherwise the upload is aborted, the plan discarded, and the file starts over under a fresh
 * plan (a fresh file key and nonce prefix) from the source as it now is ("restarted"; on the last
 * generation the orchestrator allows, `noRestart` fails the item instead). On any other part a
 * changed source fails the item `source_changed` (decrypt and plain parts, which carry no nonce,
 * always do that). Every source read is conditional on the snapshot's validator (`ifMatch`): on
 * the persisted-plan retry path the read is atomic (condition 1), so a file replaced between the
 * re-stat and the read is never read and the file restarts; elsewhere a replacement either fails
 * the read `source_changed` or, for a check-then-read adapter, is read under nonces used for the
 * first time and caught by the next part's re-stat or `finishParts`. Known limit: MD5 is not
 * collision-resistant, so whoever controls an S3 source object can craft a replacement with the
 * same ETag, size and modification second, and condition 3 then holds for other bytes.
 *
 * The session column holds JSON `{ v, upload, counted, partMib, sealed }`: the upload handle (so an
 * upload can still be aborted when the sealed part cannot be opened), the source bytes this item
 * has added to `bytes_done` and the part size in whole MiB (absent in older columns), in clear;
 * `sealed` is the PartSession (transform, snapshot, plan with its raw file key, receipts, carry)
 * sealed with `sessionKey` under AAD `item:<runId>:<path>`. A session that does not open
 * (tampered, moved to another row, APP_SECRET changed), was made for another transform or
 * snapshot, or does not fit its layout is lost: its upload is aborted when the handle names this
 * item's destination, and the file restarts. It is never logged.
 *
 * Counting: each part adds its source bytes to `bytes_done` together with `parts_done`, guarded
 * so a retried step never adds them twice; a restart, a failure or `abortParts` takes them back.
 * A failure is recorded here exactly once (item failed, `files_failed` + 1, its size out of
 * `bytes_total`: src/db/items.ts `LEAVES_TOTAL_SQL`), and only by the attempt that still holds
 * the item's session (a stale attempt changes nothing). Transient and
 * RateLimited errors — from the transfer or from aborting the upload — are rethrown before
 * anything is recorded, with the session intact; so is a connect failure no retry can fix
 * (`isConnectFatal`: a changed host key, a refused login), which ends the run with the upload
 * kept for the next run's janitor (dropping the session would orphan an SFTP temp file). An item
 * the orchestrator fails (`failItem`) whose abort meets such a failure, or a retryable one its
 * adapter's retries did not get past, is failed and counted with its session likewise kept. D1
 * errors are never item failures: they are rethrown as DbError without aborting anything. A part
 * whose bytes come too slowly to arrive before its deadline (plan 2026-11-29-pcloud-api, 10.7,
 * R26) is stopped by the part watch (streams.ts `partWatch`, around the part's source and body):
 * it answers retry with the Transient `SourceTooSlow` or `DestinationTooSlow`, whatever the
 * destination threw, with no request to the destination (the upload and the session stay), or,
 * on the item's last slow try (`slowFails`), fails the item `partTooSlow(side)` and aborts the
 * upload. The verdict never goes through `classify`. Returned outcomes are informational: the item
 * row and the run's counters are authoritative. An item no longer pending or active gets its
 * recorded outcome back without any I/O.
 *
 * Unsent bytes (Plan 3C, D12/D18): an adapter with a resumable session (`uploadCarryBytes` > 0)
 * may answer a part with a `carry`, bytes it accepted but has not sent. They live in their own
 * column, `unsent_sealed` = seal(sessionKey, base64(carry), "item-unsent:<runId>:<path>"), NULL
 * when there are none (a prefix of its own: no carry AAD equals any session AAD "item:<runId>:<path>",
 * whatever the path); the sealed session holds their SHA-256 (`unsentHash`), so a column that
 * does not belong to the session loses the session like any other mismatch. Only this file's row
 * read selects the column (page queries and compare-and-sets keep reading and binding the small
 * session column alone). It is written by the same UPDATE that records the part, handed to the
 * next uploadPart or to finishUpload, and cleared wherever the session is cleared or replaced. A
 * retried part gets the carry recorded before it (both columns change only on success). An
 * adapter whose `uploadCarryBytes` is 0 (S3, WebDAV, SFTP) never has one: a carry it returns is a
 * TransferMisuse, and a carry column under it loses the session. A destination that declares more
 * than MAX_UPLOAD_CARRY_BYTES is refused before any request (its item fails UPLOAD_CARRY_TOO_LARGE):
 * sealed, base64 inside JSON, such a carry would not fit a D1 value. Nothing here re-seals or
 * changes the layout: the carry is opaque destination bytes.
 *
 * Secret sessions (`secretSession`: the upload handle holds a pre-authenticated URL): the clear
 * envelope keeps only the handle's `kind` and `path`; the full handle exists only inside the
 * sealed part. When that part is lost, the stub is what an abort gets, and such adapters treat a
 * handle without its URL as nothing to abort (their sessions expire by themselves).
 *
 * Previous versions: on a job with `keepVersions > 0`, `finishParts` keeps whatever object is at
 * the destination path (versions.ts `keepReplaced`) right before CompleteMultipartUpload, which
 * is when S3 replaces it; a failed upload therefore costs no version. A version that cannot be
 * kept fails the item (the upload is aborted, the old object stays); a retryable error leaves
 * the session and its parts as they are, and the retry sends no part again.
 */
import {
  DEFAULT_CHUNK_SIZE,
  HEADER_LENGTH,
  IntegrityError,
  TAG_LENGTH,
  chunkCiphertextOffset,
  chunkCount,
  chunkPlaintextRange,
  ciphertextSize,
  constantTimeEqual,
  decryptRange,
  encryptRange,
  fromBase64,
  openFile,
  plaintextSizeFromCiphertext,
  prepareFile,
  readHeader,
  restoreFilePlan,
  serializeFilePlan,
  toBase64,
  type FileHeader,
  type FilePlan,
  type RangeOptions,
  type SerializedFilePlan,
} from "@storagerelay/crypto";
import { fileTooLarge, partTooSlow } from "../../shared/item-messages.js";
import { PART_STEP_BUDGET_FAIL_MIN, PART_STEP_BUDGET_MIN } from "../../shared/whole-file-limits.js";
import { copyKeyId, upsertEntryStmt } from "../db/index-entries.js";
import { LEAVES_TOTAL_SQL, type RunItem } from "../db/items.js";
import type { Job, Transform } from "../db/jobs.js";
import { ACTIVE_STATUS_SQL } from "../db/runs.js";
import {
  NotFound,
  PreconditionFailed,
  ProviderError,
  isConnectFatal,
  type Capabilities,
  type PartReceipt,
  type Provider,
  type ReadOptions,
  type UploadSession,
} from "../providers/types.js";
import { open, seal } from "../secrets.js";
import { DbError, ItemFailure, d1 } from "./errors.js";
import { joinRel } from "./paths.js";
import { countedSource, exactLength, holdBack, partWatch, slowPartError, type PartWatchTimers } from "./streams.js";
import {
  SOURCE_CHANGED,
  SOURCE_MISSING,
  UNFINISHED,
  changedSince,
  classify,
  isCancelled,
  recordedOutcome,
  type State,
  type TransferCtx,
  type TransferOutcome,
} from "./transfer-whole.js";
import { keepReplaced } from "./versions.js";

const MiB = 1024 * 1024;

/** A content-MD5 ETag as the S3 adapter stores it (bare, lower-case; multipart "-N" allowed). */
export const RESEALABLE_VALIDATOR = /^[0-9a-f]{32}(-[1-9][0-9]{0,4})?$/;

/** Conditions 1 and 2 of the nonce-reuse invariant (header): the read may be repeated for the same bytes. */
export function resealable(caps: Capabilities, validator: string | null): boolean {
  return caps.atomicConditionalRead === true && validator !== null && RESEALABLE_VALIDATOR.test(validator);
}

/**
 * The largest `uploadCarryBytes` the engine accepts: 512 KiB (Graph's carry is under 320 KiB, Drive's
 * under 256 KiB). Base64 inside JSON, then sealed, a carry takes about 1.78 times its size in
 * `unsent_sealed`, and D1 refuses a value over 2 MB.
 */
export const MAX_UPLOAD_CARRY_BYTES = 512 * 1024;

/** A destination declares more unsent bytes per part than the engine can keep (fixed text, no path). */
export const UPLOAD_CARRY_TOO_LARGE = "the destination declares more unsent bytes per part than the engine can keep";

/** A caller broke a precondition (parts out of order, no session, no destination path). */
export class TransferMisuse extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferMisuse";
  }
}

// Defined in errors.ts (versions.ts needs it without importing this file); re-exported under its old home.
export { DbError };

/** CompleteMultipartUpload answered NoSuchUpload (N3). */
export const UPLOAD_GONE =
  "the destination no longer has this upload (it may have completed without being recorded) — the next run uploads the file again";

/** Another attempt holds the part's in-flight flag: this one read and sealed nothing. */
class LostFlag extends Error {
  constructor() {
    super("another attempt holds the part");
    this.name = "LostFlag";
  }
}

/** The source as a session was planned for. */
export interface Snapshot {
  size: number;
  mtime: number | null;
  validator: string | null;
}

/** The item's upload state, sealed in `run_items.session_sealed`. */
export interface PartSession {
  v: 1;
  /** The job transform the session was made for. */
  transform: Transform;
  /** The source the plan and layout were made for; must equal the row's and the re-stat's. */
  snapshot: Snapshot;
  upload: UploadSession;
  /** encrypt: the file plan, raw file key included. */
  plan?: SerializedFilePlan;
  /** decrypt: base64 of the source's 96 header bytes as the upload began. */
  header?: string;
  /** One per part done, by part number. */
  receipts: PartReceipt[];
  /** encrypt: base64 of the ≤ 96 bytes carried into the next part. */
  carry: string;
  /** Destination bytes of every part but the last. */
  partBytesCt: number;
  /** encrypt and decrypt: chunks per part; plain: source bytes per part. */
  perPart: number;
  /**
   * Hex SHA-256 of the adapter's unsent bytes held in `run_items.unsent_sealed`; absent when
   * there are none (and always for adapters whose `uploadCarryBytes` is 0).
   */
  unsentHash?: string;
}

/** What the session column holds. */
interface Envelope {
  v: 1;
  /** The upload handle; with `secretSession`, only its `kind` and `path`. */
  upload: UploadSession;
  /** Source bytes this item has added to the run's `bytes_done` so far. */
  counted: number;
  /**
   * The part size the session was made with, in whole MiB from 1 to AUTO_PART_MAX_MIB (`partMibOf`):
   * in clear, so `itemPartMib` answers it without opening the seal. Absent in a column written
   * before it existed, and when the session's size is not such a value.
   */
  partMib?: number;
  sealed: string;
}

const SESSION_LOST = "upload session could not be read (was APP_SECRET changed?)";

/**
 * Whether the item goes up in parts: the destination has multipart and it is over one part of the
 * job's own size, capped at what one request may carry (`partThresholdBytes`; the automatic part
 * size never changes which files go up in parts).
 */
export function usesMultipart(job: Job, dst: Provider, item: RunItem): boolean {
  return item.size > partThresholdBytes(job, dst.capabilities);
}

const ceilDiv = (a: number, b: number) => Math.floor((a + b - 1) / b);

/** 1 MiB chunks per part of `mib` MiB (encrypt, and decrypt of files with 1 MiB chunks). */
const chunksPerPart = (mib: number, chunkSize: number) => Math.max(1, Math.floor((mib * MiB) / chunkSize));

/** The largest part size the automatic part size picks, in MiB (spec 2026-11-17 §5.3.16). */
export const AUTO_PART_MAX_MIB = 1024;

/** The ceiling of the automatic part size for this transfer (a test seam may lower it). */
const ceilingOf = (ctx: Pick<TransferCtx, "autoPartMaxMib">) => ctx.autoPartMaxMib ?? AUTO_PART_MAX_MIB;

/**
 * Whole MiB of a part that fits one request at this destination (R11): the largest m whose
 * encrypted part, header included, m·(1 MiB + 16) + 96, is at most `maxRequestBody` (so a plain
 * or decrypted part of m MiB fits too); Infinity without a cap. 96 for MAX_REQUEST_BODY.
 */
export function requestCapMib(caps: Pick<Capabilities, "maxRequestBody">): number {
  return caps.maxRequestBody >= Number.MAX_SAFE_INTEGER
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor((caps.maxRequestBody - HEADER_LENGTH) / (MiB + TAG_LENGTH)));
}

/**
 * The job's part size as this destination can take it: never over one request (R12). Its
 * `job` goes to `partMibFor` and `smallestFit`, its `ceilingMib` as their ceiling, so neither the
 * job's own size nor the automatic one is ever over `requestCapMib`. The stored job is unchanged.
 */
export function partSizing(
  job: Pick<Job, "partSizeMib" | "transform">,
  caps: Pick<Capabilities, "maxRequestBody">,
  ceilingMib: number = AUTO_PART_MAX_MIB,
) {
  const cap = requestCapMib(caps);
  return {
    job: { transform: job.transform, partSizeMib: Math.min(job.partSizeMib, cap) },
    ceilingMib: Math.min(ceilingMib, cap),
  };
}

/**
 * Bytes above which an item goes up in parts (never, without multipart at the destination): one
 * part of the capped part size (`partSizing`). `usesMultipart` and the Workflow's SQL threshold
 * (transfer-run.ts `partBytesOf`) both use it, so they cannot drift; a file at or under it goes
 * whole, in one request within the cap (at most `ciphertextSize(96 MiB)` = MAX_REQUEST_BODY).
 */
export function partThresholdBytes(job: Pick<Job, "partSizeMib" | "transform">, caps: Capabilities): number {
  return caps.multipartUpload ? partSizing(job, caps).job.partSizeMib * MiB : Number.MAX_SAFE_INTEGER;
}

/**
 * Parts a file of `size` bytes takes with parts of `mib` MiB: for encrypt, ceil(ciphertext size /
 * P) destination parts; for plain, ceil(size / mib MiB); for decrypt, ceil(chunks / mib), assuming
 * 1 MiB chunks (`start` counts with the file's own chunk size from its header). Never more for a
 * larger `mib`.
 */
function partsAt(transform: Transform, size: number, mib: number): number {
  const C = DEFAULT_CHUNK_SIZE;
  try {
    if (transform === "encrypt") {
      return ceilDiv(ciphertextSize(size, C), chunksPerPart(mib, C) * (C + TAG_LENGTH));
    }
    if (transform === "decrypt") {
      return ceilDiv(chunkCount(plaintextSizeFromCiphertext(size, C), C), chunksPerPart(mib, C));
    }
  } catch {
    // Not a size this transform can have; the transfer will say why.
  }
  return Math.max(1, ceilDiv(size, mib * MiB));
}

/**
 * The smallest whole MiB in [`from`, max(`from`, `ceiling`)] whose part count (`parts`, never more
 * for a larger value) is at most `maxParts`; the top of that range when none is.
 */
function smallestFit(from: number, ceiling: number, maxParts: number, parts: (mib: number) => number): number {
  let hi = Math.max(from, ceiling);
  if (parts(from) <= maxParts) return from;
  if (!(parts(hi) <= maxParts)) return hi;
  let lo = from; // parts(lo) > maxParts, parts(hi) ≤ maxParts
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (parts(mid) <= maxParts) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The part size, in whole MiB, this file is uploaded with: the smallest value from the job's
 * `partSizeMib` up to `ceilingMib` whose part count (as `partCount` estimates it) is at most
 * `maxParts`; `ceilingMib` itself when none fits (the upload then fails with `fileTooLarge`).
 */
export function partMibFor(
  job: Pick<Job, "partSizeMib" | "transform">,
  size: number,
  maxParts: number,
  ceilingMib: number = AUTO_PART_MAX_MIB,
): number {
  return smallestFit(job.partSizeMib, ceilingMib, maxParts, (m) => partsAt(job.transform, size, m));
}

/**
 * Parts the item will take at its part size (`partMibFor` against `maxParts`): for encrypt,
 * ceil(ciphertext size / P) destination parts; for plain, ceil(size / part size); for decrypt,
 * ceil(chunks / part size in MiB), assuming 1 MiB chunks (`beginParts` records the exact count
 * from the file's header).
 */
export function partCount(job: Job, item: RunItem, maxParts: number, ceilingMib: number = AUTO_PART_MAX_MIB): number {
  return partsAt(job.transform, item.size, partMibFor(job, item.size, maxParts, ceilingMib));
}

// ---------------------------------------------------------------------------------- layout

interface Layout {
  parts: number;
  /** Parts that read the source (encrypt: a last part may upload only the carry). */
  reading: number;
  /** Source bytes part k < reading reads (decrypt: after the header). */
  range(k: number): { start: number; end: number };
  /** Source bytes part k adds to `bytes_done` (decrypt part 0 includes the header). */
  counts(k: number): number;
  /** encrypt and decrypt: the chunks part k < reading covers. */
  chunks(k: number): RangeOptions;
  /** encrypt: bytes carried into part k from part k−1. */
  carryIn(k: number): number;
  /** Destination bytes of part k. */
  size(k: number): number;
  /** The finished object's size. */
  dstSize: number;
}

interface LayoutParams {
  perPart: number;
  plan?: SerializedFilePlan | undefined;
  header?: string | undefined;
}

function layoutOf(transform: Transform, size: number, s: LayoutParams): Layout {
  if (transform === "plain") {
    const per = s.perPart;
    const range = (k: number) => ({ start: k * per, end: Math.min((k + 1) * per, size) });
    const parts = Math.max(1, ceilDiv(size, per));
    return {
      parts,
      reading: parts,
      range,
      counts: (k) => range(k).end - range(k).start,
      chunks: () => {
        throw new TransferMisuse("plain parts have no chunks");
      },
      carryIn: () => 0,
      size: (k) => range(k).end - range(k).start,
      dstSize: size,
    };
  }
  const header = headerOf(s);
  const cs = header.chunkSize;
  const n = chunkCount(header.plaintextSize, cs);
  const m = s.perPart;
  const K = ceilDiv(n, m);
  const chunks = (k: number) => ({ firstChunk: k * m, endChunk: Math.min((k + 1) * m, n) });
  if (transform === "encrypt") {
    const plain = header.plaintextSize;
    const P = m * (cs + TAG_LENGTH);
    const CT = ciphertextSize(plain, cs);
    const parts = ceilDiv(CT, P); // K, or K + 1 when the end does not fit part K − 1
    const range = (k: number) =>
      k < K ? { start: k * m * cs, end: Math.min((k + 1) * m * cs, plain) } : { start: plain, end: plain };
    return {
      parts,
      reading: K,
      range,
      counts: (k) => range(k).end - range(k).start,
      chunks,
      // Part k ≥ 1 starts at stream offset k·P; chunk-bearing part k's own output at 96 + k·P.
      carryIn: (k) => (k === 0 ? 0 : k < K ? HEADER_LENGTH : CT - K * P),
      size: (k) => (k < parts - 1 ? P : CT - (parts - 1) * P),
      dstSize: CT,
    };
  }
  const range = (k: number) => {
    const { firstChunk, endChunk } = chunks(k);
    return {
      start: chunkCiphertextOffset(firstChunk, cs),
      end: endChunk === n ? size : chunkCiphertextOffset(endChunk, cs),
    };
  };
  return {
    parts: K,
    reading: K,
    range,
    counts: (k) => (k === 0 ? range(k).end : range(k).end - range(k).start),
    chunks,
    carryIn: () => 0,
    size: (k) => plaintextBytes(header, chunks(k)),
    dstSize: header.plaintextSize,
  };
}

function headerOf(s: LayoutParams): FileHeader {
  const b64 = s.plan?.header ?? s.header;
  if (b64 === undefined) throw new TransferMisuse("the session has no header");
  return readHeader(fromBase64(b64));
}

/** Plaintext bytes of chunks `r` of a file with this header. */
function plaintextBytes(h: FileHeader, r: RangeOptions): number {
  const first = chunkPlaintextRange(r.firstChunk, h.plaintextSize, h.chunkSize);
  const last = chunkPlaintextRange(r.endChunk - 1, h.plaintextSize, h.chunkSize);
  return last.end - first.start;
}

/**
 * The bytes `parts_done` parts added to `bytes_done`, when the envelope that recorded them is
 * unreadable: exact for encrypt and plain (whole parts of the file's part size, `partMibFor`, as
 * long as the job's part size has not changed since the upload began), an estimate assuming 1 MiB
 * chunks for decrypt.
 */
function estimatedCounted(ctx: TransferCtx, row: PartRow): number {
  const { job } = ctx;
  const done = row.parts_done;
  if (done === 0) return 0;
  const C = DEFAULT_CHUNK_SIZE;
  const s = partSizing(job, ctx.dst.capabilities, ceilingOf(ctx));
  const mib = partMibFor(s.job, row.size, ctx.dst.capabilities.maxParts, s.ceilingMib);
  if (job.transform === "decrypt") return Math.min(row.size, HEADER_LENGTH + done * chunksPerPart(mib, C) * (C + TAG_LENGTH));
  const per = job.transform === "encrypt" ? chunksPerPart(mib, C) * C : mib * MiB;
  return Math.min(row.size, done * per);
}

// --------------------------------------------------------------------------------- session

const aadOf = (runId: string, path: string) => `item:${runId}:${path}`;
/** Its own prefix: never equal to a session AAD (`aadOf`), whatever the path holds. */
const unsentAadOf = (runId: string, path: string) => `item-unsent:${runId}:${path}`;

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha256Hex = async (b: Uint8Array) => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", b)));

/**
 * The most unsent bytes the destination may hand back from one part (0: never any), never above
 * MAX_UPLOAD_CARRY_BYTES (a destination declaring more cannot begin an upload, see `start`).
 */
function carryLimit(dst: Provider): number {
  const n = dst.capabilities.uploadCarryBytes;
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_UPLOAD_CARRY_BYTES) : 0;
}

function isUpload(u: unknown): u is UploadSession {
  if (typeof u !== "object" || u === null) return false;
  const o = u as Record<string, unknown>;
  return typeof o.kind === "string" && typeof o.path === "string";
}

function isSnapshot(x: unknown): x is Snapshot {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  return (
    Number.isSafeInteger(o.size) &&
    (o.mtime === null || typeof o.mtime === "number") &&
    (o.validator === null || typeof o.validator === "string")
  );
}

/** A part size an envelope may carry: a whole MiB from 1 to AUTO_PART_MAX_MIB. */
const isPartMib = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 1 && (n as number) <= AUTO_PART_MAX_MIB;

/**
 * The session's part size in whole MiB, from its plaintext bytes per part (encrypt: without the
 * tags, so a part of m MiB counts as m); null when it has none.
 */
function partMibOf(s: PartSession): number | null {
  const plainBytes = s.transform === "encrypt" ? s.partBytesCt - s.perPart * TAG_LENGTH : s.partBytesCt;
  return plainBytes > 0 ? Math.ceil(plainBytes / MiB) : null;
}

/** A column as an envelope; null when it is not one (a `partMib` that is present must be `isPartMib`). */
function parseEnvelope(column: string): Envelope | null {
  try {
    const e = JSON.parse(column) as Partial<Envelope>;
    if (e.v !== 1 || !isUpload(e.upload) || typeof e.sealed !== "string") return null;
    if (!Number.isSafeInteger(e.counted) || (e.counted as number) < 0) return null;
    if (e.partMib !== undefined && !isPartMib(e.partMib)) return null;
    return e as Envelope;
  } catch {
    return null;
  }
}

async function openEnvelope(key: CryptoKey, runId: string, path: string, e: Envelope): Promise<PartSession | null> {
  let s: PartSession;
  try {
    s = await open<PartSession>(key, e.sealed, aadOf(runId, path));
  } catch {
    return null;
  }
  if (
    typeof s !== "object" ||
    s === null ||
    s.v !== 1 ||
    typeof s.transform !== "string" ||
    !isSnapshot(s.snapshot) ||
    !isUpload(s.upload) ||
    !Array.isArray(s.receipts) ||
    typeof s.carry !== "string" ||
    !Number.isSafeInteger(s.partBytesCt) ||
    !Number.isSafeInteger(s.perPart) ||
    s.perPart < 1 ||
    (s.unsentHash !== undefined && (typeof s.unsentHash !== "string" || !/^[0-9a-f]{64}$/.test(s.unsentHash)))
  ) {
    return null;
  }
  return s;
}

/**
 * The PartSession in an item's session column, or null when it cannot be opened under this key
 * for this run and path (lost).
 */
export async function openPartSession(
  key: CryptoKey,
  runId: string,
  path: string,
  column: string,
): Promise<PartSession | null> {
  const e = parseEnvelope(column);
  return e === null ? null : openEnvelope(key, runId, path, e);
}

/**
 * The part size, in whole MiB, the item's parts go up with (the Workflow's step cost): the one
 * its recorded session was made with (a resumed upload keeps it, whatever the job now says),
 * otherwise `partMibFor` for its size. Nothing is sent: the envelope's clear `partMib` is
 * answered without opening the seal; a column without one (written before it existed) is opened,
 * locally.
 */
export async function itemPartMib(ctx: TransferCtx, item: RunItem): Promise<number> {
  if (item.sessionSealed !== null) {
    const e = parseEnvelope(item.sessionSealed);
    if (e !== null && e.partMib !== undefined) return e.partMib;
    const s = e === null ? null : await openEnvelope(ctx.sessionKey, ctx.run.id, item.path, e);
    if (s !== null && s.transform === ctx.job.transform) {
      const mib = partMibOf(s);
      if (mib !== null) return mib;
    }
  }
  const s = partSizing(ctx.job, ctx.dst.capabilities, ceilingOf(ctx));
  return partMibFor(s.job, item.size, ctx.dst.capabilities.maxParts, s.ceilingMib);
}

async function sealColumn(ctx: TransferCtx, path: string, s: PartSession, counted: number): Promise<string> {
  const sealed = await seal(ctx.sessionKey, s, aadOf(ctx.run.id, path));
  // A secret session's handle (a pre-authenticated URL) never appears in clear.
  const upload: UploadSession = ctx.dst.capabilities.secretSession ? { kind: s.upload.kind, path: s.upload.path } : s.upload;
  const partMib = partMibOf(s);
  const e: Envelope = { v: 1, upload, counted, ...(isPartMib(partMib) ? { partMib } : {}), sealed };
  return JSON.stringify(e);
}

/** The `unsent_sealed` value for `bytes`. */
const sealUnsent = (ctx: TransferCtx, path: string, bytes: Uint8Array): Promise<string> =>
  seal(ctx.sessionKey, toBase64(bytes), unsentAadOf(ctx.run.id, path));

/**
 * The unsent bytes session `s` was recorded with: undefined when it has none (no `unsentHash` and
 * a NULL column), null when they do not fit (one without the other, a column that does not open
 * under its AAD, is empty, longer than the destination allows or does not hash to `unsentHash`,
 * or any at all on a destination that declares none).
 */
async function openUnsent(ctx: TransferCtx, path: string, s: PartSession, column: string | null): Promise<Uint8Array | undefined | null> {
  if (s.unsentHash === undefined && column === null) return undefined;
  const max = carryLimit(ctx.dst);
  if (max === 0 || s.unsentHash === undefined || column === null) return null;
  let bytes: Uint8Array;
  try {
    const b64 = await open<unknown>(ctx.sessionKey, column, unsentAadOf(ctx.run.id, path));
    if (typeof b64 !== "string") return null;
    bytes = fromBase64(b64);
  } catch {
    return null;
  }
  if (bytes.length === 0 || bytes.length > max) return null;
  return (await sha256Hex(bytes)) === s.unsentHash ? bytes : null;
}

const sameSnapshot = (a: Snapshot, b: Snapshot) => a.size === b.size && a.mtime === b.mtime && a.validator === b.validator;

// ------------------------------------------------------------------------------------- row

interface PartRow {
  size: number;
  mtime: number | null;
  validator: string | null;
  parts_total: number;
  parts_done: number;
  part_in_flight: number | null;
  session_sealed: string | null;
  /** The adapter's unsent bytes, sealed (see the header); read here only. */
  unsent_sealed: string | null;
}

async function partRow(ctx: TransferCtx, item: RunItem): Promise<PartRow> {
  const row = await d1(
    ctx.db
      .prepare(
        `SELECT size, mtime, validator, parts_total, parts_done, part_in_flight, session_sealed, unsent_sealed
         FROM run_items WHERE run_id = ? AND path = ?`,
      )
      .bind(ctx.run.id, item.path)
      .first<PartRow>(),
  );
  if (row === null) throw new TransferMisuse("transfer: the run has no such item");
  return row;
}

/** The item as its row now describes it (a restart refreshes the snapshot). */
const current = (item: RunItem, row: PartRow): RunItem => ({
  ...item,
  size: row.size,
  mtime: row.mtime,
  validator: row.validator,
  partsTotal: row.parts_total,
  partsDone: row.parts_done,
  partInFlight: row.part_in_flight,
  sessionSealed: row.session_sealed,
});

function dstPathOf(item: RunItem, fn: string): string {
  if (item.dstPath === null) throw new TransferMisuse(`${fn}: the item has no destination path`);
  return item.dstPath;
}

/** The handle of the upload the column names, trusted only when it is this item's. */
function uploadOf(item: RunItem, s: PartSession | null, e: Envelope | null): UploadSession | null {
  if (s !== null) return s.upload;
  if (e !== null && e.upload.path === item.dstPath) return e.upload;
  return null;
}

/**
 * The upload a session column names, from its envelope's clear handle, trusted only when the
 * handle is for `dstPath` (the item's own destination); null otherwise. For cleaning up after a
 * run whose engine is gone, which cannot open the sealed part under its own run. For a secret
 * session it is only `{ kind, path }` (see the header): such an adapter has nothing to abort.
 */
export function recordedUpload(column: string, dstPath: string | null): UploadSession | null {
  const e = parseEnvelope(column);
  return e !== null && dstPath !== null && e.upload.path === dstPath ? e.upload : null;
}

/**
 * Runs `abortUpload`, rethrowing only what the step should retry and a connect failure no retry
 * can fix (`isConnectFatal`): either way the caller records nothing, so the item keeps its
 * session (and the upload it names) for a later attempt or a later run's janitor. Any other
 * abort error is swallowed.
 */
async function abortOrRetry(dst: Provider, upload: UploadSession | null): Promise<void> {
  if (upload === null) return;
  try {
    await dst.abortUpload(upload);
  } catch (e) {
    if (isConnectFatal(e) || (e instanceof ProviderError && e.retryable)) throw e;
  }
}

/** What an item's session column says, opened and checked against the job and the row. */
interface Opened {
  column: string | null;
  envelope: Envelope | null;
  /** null: lost (unreadable, another transform or snapshot, or not fitting its layout). */
  session: PartSession | null;
  /** encrypt: the restored plan. */
  plan: FilePlan | null;
  layout: Layout | null;
  /** Bytes this session has counted into `bytes_done`. */
  counted: number;
  /** The adapter's unsent bytes to hand to the next uploadPart or finishUpload (undefined: none). */
  unsent: Uint8Array | undefined;
}

async function openSession(ctx: TransferCtx, item: RunItem, row: PartRow): Promise<Opened> {
  const column = row.session_sealed;
  const envelope = column === null ? null : parseEnvelope(column);
  const counted = envelope?.counted ?? estimatedCounted(ctx, row);
  const lost: Opened = { column, envelope, session: null, plan: null, layout: null, counted, unsent: undefined };
  if (envelope === null) return lost;
  const s = await openEnvelope(ctx.sessionKey, ctx.run.id, item.path, envelope);
  if (s === null || s.transform !== ctx.job.transform || !sameSnapshot(s.snapshot, row)) return lost;
  let plan: FilePlan | null = null;
  if (s.transform === "encrypt") {
    // A plan that does not restore (another master key, a damaged key) is as lost as the session.
    if (s.plan === undefined) return lost;
    plan = await restoreFilePlan(ctx.subkeys, s.plan).catch(() => null);
    if (plan === null) return lost;
  }
  if (s.transform === "decrypt" && s.header === undefined) return lost;
  let layout: Layout;
  try {
    layout = layoutOf(s.transform, row.size, s);
  } catch {
    plan?.fileKeyRaw.fill(0);
    return lost;
  }
  const fits =
    layout.parts === row.parts_total &&
    row.parts_done <= layout.parts &&
    (row.parts_done === layout.parts || fromBase64(s.carry).length === layout.carryIn(row.parts_done));
  // The unsent bytes must be the ones this session was recorded with (none when it has none).
  const unsent = fits ? await openUnsent(ctx, item.path, s, row.unsent_sealed) : null;
  if (unsent === null) {
    plan?.fileKeyRaw.fill(0);
    return lost;
  }
  return { column, envelope, session: s, plan, layout, counted, unsent };
}

// ---------------------------------------------------------------------------------- statements

/** Run counters, only while the item is unfinished and still holds `column`. */
function runsIfSession(ctx: TransferCtx, item: RunItem, column: string | null, sets: string, ...values: number[]) {
  return ctx.db
    .prepare(
      `UPDATE runs SET ${sets} WHERE id = ?1 AND status IN (${ACTIVE_STATUS_SQL})
         AND EXISTS (SELECT 1 FROM run_items WHERE run_id = ?1 AND path = ?2 AND ${UNFINISHED}
                     AND session_sealed IS ?3)`,
    )
    .bind(ctx.run.id, item.path, column, ...values);
}

/** Item columns, only while the item is unfinished and still holds `column`. */
function itemIfSession(ctx: TransferCtx, item: RunItem, column: string | null, sets: string, ...values: unknown[]) {
  return ctx.db
    .prepare(
      `UPDATE run_items SET ${sets} WHERE run_id = ?1 AND path = ?2 AND ${UNFINISHED} AND session_sealed IS ?3`,
    )
    .bind(ctx.run.id, item.path, column, ...values);
}

// ---------------------------------------------------------------------------------- start

/**
 * Starts the item's upload and persists its session. Without `restart`, the source must still
 * match the item's snapshot and the item must have no session. With it, the snapshot becomes the
 * source as it is now, replacing the session column `restart.column` and taking back the bytes
 * it had counted. Throws what classify() maps, or DbError.
 */
async function start(
  ctx: TransferCtx,
  item: RunItem,
  state: State,
  restart: { column: string | null; counted: number } | null,
): Promise<void> {
  const { job, dst } = ctx;
  const dstPath = dstPathOf(item, "beginParts");
  if (dst.capabilities.uploadCarryBytes > MAX_UPLOAD_CARRY_BYTES) {
    // Before any request: every part record would exceed D1's value limit. The engine's own
    // text, as an item failure (not a provider error, which would read as the generic one).
    state.side = "destination";
    throw new ItemFailure(UPLOAD_CARRY_TOO_LARGE);
  }
  const srcPath = joinRel(job.srcPath, item.path);
  const now = await ctx.src.stat(srcPath);
  if (now === null || now.isDir) throw new ItemFailure(SOURCE_MISSING);
  if (restart === null && changedSince(item, now)) throw new ItemFailure(SOURCE_CHANGED);
  const snap: RunItem =
    restart === null ? item : { ...item, size: now.size, mtime: now.mtime, validator: now.validator };

  const caps = dst.capabilities;
  // The file's part size (goal 6): the job's, or the smallest larger one that fits maxParts; both
  // at most what one request may carry at this destination (R12).
  const s = partSizing(job, caps, ceilingOf(ctx));
  const mib = partMibFor(s.job, snap.size, caps.maxParts, s.ceilingMib);
  let plan: SerializedFilePlan | undefined;
  let header: string | undefined;
  let perPart: number;
  let partBytesCt: number;
  switch (job.transform) {
    case "plain":
      perPart = mib * MiB;
      partBytesCt = perPart;
      break;
    case "encrypt": {
      const fresh = await prepareFile(ctx.subkeys, { plaintextSize: snap.size, chunkSize: DEFAULT_CHUNK_SIZE });
      plan = serializeFilePlan(fresh);
      fresh.fileKeyRaw.fill(0);
      perPart = chunksPerPart(mib, DEFAULT_CHUNK_SIZE);
      partBytesCt = perPart * (DEFAULT_CHUNK_SIZE + TAG_LENGTH);
      break;
    }
    case "decrypt": {
      const bytes = await readHeaderBytes(ctx.src, srcPath, snap);
      const h = readHeader(bytes);
      const expected = ciphertextSize(h.plaintextSize, h.chunkSize);
      if (expected !== snap.size) throw new IntegrityError(`file is ${snap.size} bytes, its header describes ${expected}`);
      await openFile(ctx.subkeys, bytes); // wrong key or damaged header: fail before uploading
      header = toBase64(bytes);
      // Counted with the file's own chunk size (partMibFor assumes 1 MiB chunks).
      const n = chunkCount(h.plaintextSize, h.chunkSize);
      const own = smallestFit(s.job.partSizeMib, s.ceilingMib, caps.maxParts, (m) => ceilDiv(n, chunksPerPart(m, h.chunkSize)));
      perPart = chunksPerPart(own, h.chunkSize);
      partBytesCt = perPart * h.chunkSize;
      break;
    }
  }
  const layout = layoutOf(job.transform, snap.size, { perPart, plan, header });
  if (layout.parts > caps.maxParts) throw new ItemFailure(fileTooLarge(caps.maxParts, s.ceilingMib));
  if (layout.parts > 1 && partBytesCt < caps.minPartSize) {
    throw new ItemFailure(`parts of ${partBytesCt} bytes are below the destination's minimum of ${caps.minPartSize}`);
  }

  state.side = "destination";
  const upload = await dst.beginUpload(dstPath, { partSize: partBytesCt, totalSize: layout.dstSize });
  let column: string | null = null;
  try {
    const session: PartSession = {
      v: 1,
      transform: job.transform,
      snapshot: { size: snap.size, mtime: snap.mtime, validator: snap.validator },
      upload,
      receipts: [],
      carry: "",
      partBytesCt,
      perPart,
    };
    if (plan !== undefined) session.plan = plan;
    if (header !== undefined) session.header = header;
    column = await sealColumn(ctx, item.path, session, 0);
    const res = await d1(
      restart === null
        ? ctx.db.batch([
            itemIfSession(
              ctx,
              item,
              null,
              "session_sealed = ?4, parts_total = ?5, parts_done = 0, part_in_flight = NULL, unsent_sealed = NULL",
              column,
              layout.parts,
            ),
          ])
        : ctx.db.batch([
            runsIfSession(
              ctx,
              item,
              restart.column,
              "bytes_done = MAX(0, bytes_done - ?4), bytes_total = MAX(0, bytes_total + ?5)",
              restart.counted,
              snap.size - item.size,
            ),
            itemIfSession(
              ctx,
              item,
              restart.column,
              `session_sealed = ?4, parts_total = ?5, parts_done = 0, part_in_flight = NULL, unsent_sealed = NULL,
               size = ?6, mtime = ?7, validator = ?8`,
              column,
              layout.parts,
              snap.size,
              snap.mtime,
              snap.validator,
            ),
          ]),
    );
    if (res[res.length - 1]!.meta.changes !== 1) {
      // The item moved on meanwhile (finished, or another attempt began it): drop this upload.
      await dst.abortUpload(upload).catch(() => {});
    }
  } catch (err) {
    // A D1 call that failed may still have committed (its answer was lost): if the row now
    // holds this upload's session, the upload is recorded and the step's retry continues it.
    if (err instanceof DbError && column !== null && (await recordedSession(ctx, item).catch(() => null)) === column) {
      throw err;
    }
    // This upload was never recorded (or the record failed): nothing else can abort it.
    await dst.abortUpload(upload).catch(() => {});
    throw err;
  }
}

/** The item's sealed session column as stored now. */
async function recordedSession(ctx: TransferCtx, item: RunItem): Promise<string | null> {
  return (await partRow(ctx, item)).session_sealed;
}

/** Source reads are conditional on the snapshot's strong validator, when it has one. */
const readOpts = (item: Pick<RunItem, "validator">): ReadOptions =>
  item.validator === null ? {} : { ifMatch: item.validator };

async function readHeaderBytes(src: Provider, path: string, item: Pick<RunItem, "size" | "validator">): Promise<Uint8Array> {
  if (item.size < HEADER_LENGTH) return new Uint8Array(0); // readHeader rejects it as too short
  const stream = await src.read(path, { start: 0, end: HEADER_LENGTH }, readOpts(item));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Errors that are never the item's fault: rethrown as they are, with nothing aborted. */
const notItemErrors = (err: unknown) => err instanceof DbError || err instanceof TransferMisuse;

/**
 * Records the failure of an item: classifies `err` (rethrowing what the step should retry),
 * aborts the upload (rethrowing a retryable abort error, so the step reruns and nothing is
 * recorded yet), then — only while the item still holds `column` — clears the session, takes back
 * its counted bytes, item failed, `files_failed` + 1, its size out of `bytes_total`. Returns the
 * error, and whether this attempt recorded it (false: a newer attempt owns the item).
 */
async function fail(
  ctx: TransferCtx,
  item: RunItem,
  state: State,
  err: unknown,
  opened: Pick<Opened, "column" | "counted"> & { upload: UploadSession | null },
): Promise<{ error: string; recorded: boolean }> {
  await state.source?.cancel();
  if (notItemErrors(err)) throw err;
  // First, before anything is aborted or recorded: what classify rethrows (a retryable error, a
  // connect failure that ends the run) leaves the upload, the session and the item untouched.
  const error = classify(err, state, ctx.run.id, item.path, ctx.dstType, item.dstPath ?? undefined);
  await abortOrRetry(ctx.dst, opened.upload);
  const res = await d1(
    ctx.db.batch([
      runsIfSession(
        ctx,
        item,
        opened.column,
        `files_failed = files_failed + 1, bytes_done = MAX(0, bytes_done - ?4), ${LEAVES_TOTAL_SQL}`,
        opened.counted,
      ),
      itemIfSession(
        ctx,
        item,
        opened.column,
        "status = 'failed', error = ?4, session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL, parts_done = 0",
        error,
      ),
    ]),
  );
  return { error, recorded: res[1]!.meta.changes === 1 };
}

/**
 * What transferPart returns when another attempt owns the item: what it recorded, or "restarted"
 * (the item moved on: re-read it and run the parts from `parts_done`).
 */
async function movedOn(ctx: TransferCtx, item: RunItem): Promise<"ok" | "restarted" | { failed: string }> {
  const now = await recordedOutcome(ctx, item);
  if (now === null) return "restarted";
  return now.status === "failed" ? { failed: now.error } : "ok";
}

/** What transferPart returns for a failure this attempt did (or did not) record. */
async function failedResult(
  ctx: TransferCtx,
  item: RunItem,
  f: { error: string; recorded: boolean },
): Promise<"ok" | "restarted" | { failed: string }> {
  if (f.recorded) return { failed: f.error };
  return movedOn(ctx, item);
}

/**
 * Starts the item's multipart upload: re-stats the source (as transferWhole does), prepares a
 * fresh plan (encrypt) or checks the header (decrypt), begins the upload and persists the
 * session with `parts_total`. A failure is recorded on the item. An item that already has a
 * session (a retried step) is left as it is.
 */
export async function beginParts(ctx: TransferCtx, item: RunItem): Promise<void> {
  dstPathOf(item, "beginParts");
  if ((await recordedOutcome(ctx, item)) !== null) return;
  const row = await partRow(ctx, item);
  if (row.session_sealed !== null) return;
  const cur = current(item, row);
  const state: State = { side: "source", source: null, decryptError: null };
  try {
    await start(ctx, cur, state, null);
  } catch (err) {
    await fail(ctx, cur, state, err, { column: null, counted: 0, upload: null });
  }
}

// ---------------------------------------------------------------------------------- parts

/** Prepends `carryIn`; with `keep` > 0, withholds the stream's last `keep` bytes as `tail()`. */
function carried(carryIn: Uint8Array, keep: number): { stream: TransformStream<Uint8Array, Uint8Array>; tail(): Uint8Array } {
  let tail = new Uint8Array(0);
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      if (carryIn.length > 0) controller.enqueue(carryIn.slice());
    },
    transform(chunk, controller) {
      if (keep === 0) return controller.enqueue(chunk);
      if (chunk.length >= keep) {
        if (tail.length > 0) controller.enqueue(tail);
        if (chunk.length > keep) controller.enqueue(chunk.subarray(0, chunk.length - keep));
        tail = chunk.slice(chunk.length - keep);
        return;
      }
      const all = new Uint8Array(tail.length + chunk.length);
      all.set(tail, 0);
      all.set(chunk, tail.length);
      if (all.length > keep) controller.enqueue(all.subarray(0, all.length - keep));
      tail = all.slice(Math.max(0, all.length - keep));
    },
  });
  return { stream, tail: () => tail };
}

const nothing = async () => {};

function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
}

/**
 * Uploads part k; returns its receipt, the bytes to carry into part k+1 (encrypt) and the bytes
 * the adapter has not sent yet (`unsent`, its `carry`). `unsent` in: what the previous part left
 * unsent, handed to the adapter (never when undefined, so adapters without a carry are called as
 * before). `arm` records the part's in-flight flag: it is called once the part's source read is
 * open (for decrypt, after the header check) and before the body pipeline exists, so before any
 * byte is pulled. When it answers false the source is cancelled and LostFlag thrown: nothing was
 * read or sealed.
 *
 * The part watch (streams.ts `partWatch`; plan 2026-11-29-pcloud-api, 10.7, R26) wraps the counted
 * source and the body handed to the destination, with `pace`'s step deadline and clock and the
 * destination's `uploadDeadline`. Its verdict sets `state.slowPart` before it errors the body;
 * `transferPart` answers it. It is stopped (its timer cleared) however the part ends.
 */
async function sendPart(
  ctx: TransferCtx,
  item: RunItem,
  s: PartSession,
  plan: FilePlan | null,
  layout: Layout,
  k: number,
  state: State,
  arm: () => Promise<boolean>,
  unsent: Uint8Array | undefined,
  pace: PartPace,
): Promise<{ receipt: PartReceipt; carry: Uint8Array; unsent: Uint8Array | undefined }> {
  const { job, src } = ctx;
  const srcPath = joinRel(job.srcPath, item.path);
  const last = k === layout.parts - 1;
  const reads = k < layout.reading;

  let opened: Awaited<ReturnType<typeof openFile>> | null = null;
  if (job.transform === "decrypt") {
    // The header must still be the one the upload began with (the file was not replaced).
    const bytes = await readHeaderBytes(src, srcPath, item);
    if (bytes.length !== HEADER_LENGTH || !constantTimeEqual(bytes, fromBase64(s.header!))) {
      throw new ItemFailure(SOURCE_CHANGED);
    }
    opened = await openFile(ctx.subkeys, bytes);
  }

  const range = layout.range(k);
  const length = range.end - range.start;
  // Conditional on the snapshot's validator: a source replaced after the part's re-stat is never
  // read (and so never sealed under a persisted plan) — PreconditionFailed instead.
  const raw = length === 0 ? emptyStream() : await src.read(srcPath, range, readOpts(item));
  // M15: the flag is set only now that the read opened, and before anything can pull from it.
  let armed: boolean;
  try {
    armed = await arm();
  } catch (err) {
    await raw.cancel().catch(() => {});
    throw err;
  }
  if (!armed) {
    await raw.cancel().catch(() => {});
    throw new LostFlag();
  }
  const size = layout.size(k);
  const watch = partWatch({
    size,
    uploadDeadline: ctx.dst.capabilities.uploadDeadline,
    stepDeadlineAt: pace.stepDeadlineAt,
    now: pace.now,
    timers: pace.timers,
    onVerdict: (side) => {
      state.slowPart = side;
    },
  });
  try {
    state.source = countedSource(raw, length);
    // The source as the watch sees it: how long each of its reads took.
    const source = watch.source(state.source.stream);
    let body: ReadableStream<Uint8Array>;
    let verified: () => Promise<unknown> = nothing;
    let until: () => Promise<unknown> = nothing;
    let tail: () => Uint8Array = () => new Uint8Array(0);
    switch (job.transform) {
      case "plain":
        body = source;
        break;
      case "encrypt": {
        const c = carried(fromBase64(s.carry), last ? 0 : layout.carryIn(k + 1));
        const sealed = reads ? source.pipeThrough(encryptRange(plan!, layout.chunks(k))) : source;
        body = sealed.pipeThrough(c.stream);
        tail = c.tail;
        break;
      }
      case "decrypt": {
        const d = decryptRange(opened!, layout.chunks(k));
        d.done.catch((e: unknown) => {
          if (!isCancelled(e)) state.decryptError = e;
        });
        body = source.pipeThrough(d);
        until = () => d.done;
        verified = () => d.done;
        break;
      }
    }
    state.side = "destination";
    // Exact length, then the last piece withheld until the source ended at exactly its range (and,
    // for decrypt, the range authenticated): a destination that commits a part once it has
    // Content-Length bytes never keeps a part whose source changed. The watch sees what the
    // destination takes, after all of it.
    const sent = watch.body(holdBack(exactLength(body, size), until));
    const result =
      unsent === undefined
        ? await ctx.dst.uploadPart(s.upload, k + 1, sent, size)
        : await ctx.dst.uploadPart(s.upload, k + 1, sent, size, unsent);
    await verified();
    // The adapter's carry is kept out of the receipt (receipts are stored and handed back as they are).
    const { carry: left, ...receipt } = result;
    return { receipt, carry: tail(), unsent: left };
  } finally {
    // No timer outlives the part, however it ended.
    watch.stop();
  }
}

/** What the part watch takes from the step (`TransferPartOptions`): its deadline, its clock, its timers. */
interface PartPace {
  stepDeadlineAt: number;
  now: () => number;
  timers: PartWatchTimers | undefined;
}

/**
 * Uploads part k (0-based) of a begun item. "ok" when the part is recorded (or was already);
 * "restarted" when the nonce-reuse guard or a lost session discarded the upload and began a new
 * one, or a newer attempt owns the item (re-read it and run the parts from `parts_done`);
 * `{ failed }` when the item failed (recorded here). Parts must run in order: k above
 * `parts_done`, or an item never begun, is a TransferMisuse.
 */
export interface TransferPartOptions {
  /**
   * When set, a part that would restart the file (the guard refused a retry, the session was
   * lost, the source was replaced under a persisted plan) fails the item with this error instead:
   * the upload is aborted and no fresh one is begun. The orchestrator sets it on the last
   * generation it allows.
   */
  noRestart?: string;
  /**
   * When set, a part the watch stops (plan 2026-11-29-pcloud-api, 10.7, R26) fails the item with
   * `partTooSlow(side)` (its upload aborted) instead of answering retry, and the watch's step
   * deadline is PART_STEP_BUDGET_FAIL_MIN, not PART_STEP_BUDGET_MIN, from the step's start: the
   * abort needs time of its own. The orchestrator sets it on an item's last slow try.
   */
  slowFails?: boolean;
  /**
   * The step's start on `now`'s clock, read before the run was loaded and the providers built
   * (the part watch's deadline counts from it). Absent: when this call began.
   */
  stepStartedAt?: number;
  /** The clock of the part watch and of `stepStartedAt`. Absent: Date.now. */
  now?: () => number;
  /** The part watch's timers (a test's). Absent: the runtime's. */
  timers?: PartWatchTimers;
}

export async function transferPart(
  ctx: TransferCtx,
  item: RunItem,
  k: number,
  opts: TransferPartOptions = {},
): Promise<"ok" | "restarted" | { failed: string }> {
  const clock = opts.now ?? Date.now;
  const started = opts.stepStartedAt ?? clock();
  const budgetMin = opts.slowFails === true ? PART_STEP_BUDGET_FAIL_MIN : PART_STEP_BUDGET_MIN;
  const pace: PartPace = { stepDeadlineAt: started + budgetMin * 60_000, now: clock, timers: opts.timers };
  dstPathOf(item, "transferPart");
  const recorded = await recordedOutcome(ctx, item);
  if (recorded !== null) return recorded.status === "failed" ? { failed: recorded.error } : "ok";
  const row = await partRow(ctx, item);
  if (Number.isSafeInteger(k) && k >= 0 && k < row.parts_done) return "ok";
  if (row.session_sealed === null) throw new TransferMisuse("transferPart: the item has no upload session (beginParts first)");
  if (k !== row.parts_done || k >= row.parts_total) throw new TransferMisuse("transferPart: parts run in order");

  const cur = current(item, row);
  const o = await openSession(ctx, cur, row);
  const { column, envelope, session: s, plan, layout, counted } = o;
  const upload = uploadOf(cur, s, envelope);
  const state: State = { side: "source", source: null, decryptError: null };

  const restart = async (): Promise<"restarted"> => {
    // Out of restarts: fail the item (its upload is aborted by `fail`) instead of beginning anew.
    if (opts.noRestart !== undefined) throw new ItemFailure(opts.noRestart);
    await abortOrRetry(ctx.dst, upload);
    await start(ctx, cur, state, { column, counted });
    return "restarted";
  };
  /** This attempt re-seals a part under the persisted plan (the guard let it continue). */
  let persistedRetry = false;

  try {
    if (s === null || layout === null) return await restart();
    const retry = row.part_in_flight !== null;
    const now = await ctx.src.stat(joinRel(ctx.job.srcPath, item.path));
    if (now === null || now.isDir) throw new ItemFailure(SOURCE_MISSING);
    if (retry && s.transform === "encrypt") {
      // This part may already have sent bytes sealed under the plan: seal them again only for
      // provably the same plaintext (spec §8.2, the header's four conditions): an atomic
      // conditional read with an MD5-shaped validator, and the source still the snapshot the
      // session was planned for (which openSession checked equals the row).
      if (!resealable(ctx.src.capabilities, s.snapshot.validator) || changedSince(cur, now)) return await restart();
      persistedRetry = true;
    } else if (changedSince(cur, now)) {
      throw new ItemFailure(SOURCE_CHANGED);
    }
    // A compare-and-set (M7), run by sendPart once the source read opened (M15): of two attempts
    // that both read the row before either set the flag, only one goes on to pull and seal; the
    // other cancels its source and answers "restarted" (LostFlag below), and its re-run finds the
    // flag set and takes the retry guard above. A retry already holds the flag.
    const arm = retry
      ? async () => true
      : async () => {
          const res = await d1(
            ctx.db
              .prepare(
                `UPDATE run_items SET part_in_flight = ?4
                 WHERE run_id = ?1 AND path = ?2 AND ${UNFINISHED} AND session_sealed IS ?3 AND part_in_flight IS NULL`,
              )
              .bind(ctx.run.id, cur.path, column, k)
              .run(),
          );
          return res.meta.changes === 1;
        };

    const { receipt, carry, unsent } = await sendPart(ctx, cur, s, plan, layout, k, state, arm, o.unsent, pace);
    const left = unsent !== undefined && unsent.length > 0 ? unsent : undefined;
    if (left !== undefined && left.length > carryLimit(ctx.dst)) {
      throw new TransferMisuse("transferPart: the destination left more bytes unsent than its uploadCarryBytes");
    }
    const next: PartSession = {
      ...s,
      receipts: [...s.receipts.filter((r) => r.partNumber !== receipt.partNumber), receipt],
      carry: toBase64(carry),
    };
    delete next.unsentHash;
    let unsentColumn: string | null = null;
    if (left !== undefined) {
      next.unsentHash = await sha256Hex(left);
      unsentColumn = await sealUnsent(ctx, item.path, left);
    }
    const nextColumn = await sealColumn(ctx, item.path, next, counted + layout.counts(k));
    const res = await d1(
      ctx.db.batch([
        runsIfSession(ctx, cur, column, "bytes_done = bytes_done + ?4", layout.counts(k)),
        itemIfSession(
          ctx,
          cur,
          column,
          "session_sealed = ?4, parts_done = ?5, part_in_flight = NULL, unsent_sealed = ?6",
          nextColumn,
          k + 1,
          unsentColumn,
        ),
      ]),
    );
    // Not recorded (M9): the session moved on under this attempt; report what the item is now.
    if (res[1]!.meta.changes !== 1) return await movedOn(ctx, cur);
    return "ok";
  } catch (err) {
    if (err instanceof LostFlag) return await movedOn(ctx, cur); // its source is already cancelled
    if (notItemErrors(err)) {
      await state.source?.cancel();
      throw err;
    }
    if (state.slowPart !== undefined) {
      // The part watch stopped the part (10.7, R26): its verdict, whatever was caught. The
      // destination's request does not pass the body's error on by identity (`headersWithin`
      // makes a codeless Transient of it), and a decrypt stream it tore down may have set
      // `decryptError`, which `classify` would read first: so the verdict never goes through it.
      const side = state.slowPart;
      if (opts.slowFails === true) {
        // The item's last slow try: `fail` aborts the upload and records the slow text
        // (`classify` answers an ItemFailure's own text before it reads `decryptError`).
        return failedResult(ctx, cur, await fail(ctx, cur, state, new ItemFailure(partTooSlow(side)), { column, counted, upload }));
      }
      // Retry: nothing goes to the destination; the upload and the session stay for the next try.
      await state.source?.cancel();
      throw slowPartError(side);
    }
    if (persistedRetry && err instanceof PreconditionFailed && state.side === "source") {
      // Replaced after the re-stat: nothing of it was read or sealed. Start over under a fresh plan.
      await state.source?.cancel();
      state.source = null;
      try {
        return await restart();
      } catch (again) {
        return failedResult(ctx, cur, await fail(ctx, cur, state, again, { column, counted, upload }));
      }
    }
    return failedResult(ctx, cur, await fail(ctx, cur, state, err, { column, counted, upload }));
  } finally {
    plan?.fileKeyRaw.fill(0);
  }
}

/**
 * The ETag S3 gives an object completed from `receipts`: the hex MD5 of the parts' binary MD5s
 * in part order, "-", the part count. A part's ETag is its MD5 on S3 (not under SSE-KMS or SSE-C,
 * nor on stores with a scheme of their own); a receipt whose ETag is not 32 hex digits gives
 * null, and so does an empty list: no object can then be proved to be this upload.
 */
export async function multipartEtag(receipts: readonly PartReceipt[]): Promise<string | null> {
  if (receipts.length === 0) return null;
  const sorted = [...receipts].sort((a, b) => a.partNumber - b.partNumber);
  const md5s = new Uint8Array(16 * sorted.length);
  for (const [i, r] of sorted.entries()) {
    const hex = r.etag.trim().replace(/^"(.*)"$/, "$1").toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) return null;
    for (let j = 0; j < 16; j++) md5s[16 * i + j] = parseInt(hex.slice(2 * j, 2 * j + 2), 16);
  }
  const digest = new Uint8Array(await crypto.subtle.digest("MD5", md5s)); // workerd supports MD5
  return `${[...digest].map((b) => b.toString(16).padStart(2, "0")).join("")}-${sorted.length}`;
}

/**
 * Whether a Complete that answered NoSuchUpload had in fact landed (review I-2): an earlier
 * attempt's Complete (or the adapter's own retry of it) completed the upload and its response was
 * lost. Only for an S3 upload: true when `dstPath` now holds a file of `dstSize` bytes whose ETag
 * is exactly the one these receipts make (`multipartEtag`). Anything else — no such object, a
 * store whose part ETags are not MD5s, another object — is false, and the item fails UPLOAD_GONE
 * as before. Exact, not a heuristic: equal part MD5s in the same order are the same bytes.
 */
async function completeLanded(
  ctx: TransferCtx,
  upload: UploadSession,
  receipts: readonly PartReceipt[],
  dstPath: string,
  dstSize: number,
): Promise<boolean> {
  if (upload.kind !== "s3") return false;
  const expected = await multipartEtag(receipts);
  if (expected === null) return false;
  const now = await ctx.dst.stat(dstPath);
  return now !== null && !now.isDir && now.size === dstSize && now.validator?.toLowerCase() === expected;
}

/**
 * Completes the upload of an item whose parts are all done: re-stats the source (a change after
 * the last part fails `source_changed` and aborts), keeps the destination's old object on a job
 * with versions on, `finishUpload` with every receipt, then item done + index entry (from the
 * snapshot) + `files_done`, like transferWhole. The parts already counted the bytes. A lost
 * session fails the item (the next run uploads it again). A Complete answering NoSuchUpload is
 * taken as done when the destination now holds exactly the object these parts make
 * (`completeLanded`: a Complete whose response was lost), recorded like any success; otherwise
 * the item fails UPLOAD_GONE. A DbError from keeping the version aborts nothing: the step retries.
 */
export async function finishParts(ctx: TransferCtx, item: RunItem): Promise<TransferOutcome> {
  const dstPath = dstPathOf(item, "finishParts");
  const recorded = await recordedOutcome(ctx, item);
  if (recorded !== null) return recorded;
  const row = await partRow(ctx, item);
  if (row.session_sealed === null) throw new TransferMisuse("finishParts: the item has no upload session");
  if (row.parts_done !== row.parts_total) throw new TransferMisuse("finishParts: parts are still missing");
  const cur = current(item, row);
  const o = await openSession(ctx, cur, row);
  o.plan?.fileKeyRaw.fill(0);
  const { column, envelope, session: s, layout, counted, unsent } = o;
  const upload = uploadOf(cur, s, envelope);
  const state: State = { side: "source", source: null, decryptError: null };

  let dstSize: number;
  try {
    if (s === null || layout === null) throw new ItemFailure(SESSION_LOST);
    dstSize = layout.dstSize;
    const now = await ctx.src.stat(joinRel(ctx.job.srcPath, item.path));
    if (now === null || now.isDir) throw new ItemFailure(SOURCE_MISSING);
    if (changedSince(cur, now)) throw new ItemFailure(SOURCE_CHANGED);
    state.side = "destination";
    if (ctx.job.keepVersions > 0) await keepReplaced(ctx, cur.path, dstPath);
    try {
      if (unsent === undefined) await ctx.dst.finishUpload(s.upload, s.receipts);
      else await ctx.dst.finishUpload(s.upload, s.receipts, unsent);
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
      // N3; review I-2: an earlier Complete may have landed with its response lost.
      if (!(await completeLanded(ctx, s.upload, s.receipts, dstPath, layout.dstSize))) throw new ItemFailure(UPLOAD_GONE);
    }
  } catch (err) {
    const f = await fail(ctx, cur, state, err, { column, counted, upload });
    if (f.recorded) return { status: "failed", error: f.error };
    return (await recordedOutcome(ctx, cur)) ?? { status: "failed", error: f.error };
  }

  const { db, run, job } = ctx;
  await d1(
    db.batch([
      runsIfSession(ctx, cur, column, "files_done = files_done + 1"),
      itemIfSession(ctx, cur, column, "status = 'done', error = NULL, session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL"),
      upsertEntryStmt(db, {
        jobId: job.id,
        path: cur.path,
        size: cur.size,
        mtime: cur.mtime,
        validator: cur.validator,
        dstPath,
        dstSize,
        lastRunId: run.id,
        keyId: copyKeyId(job.transform, ctx.subkeys),
      }, run.id),
    ]),
  );
  return { status: "done", bytes: cur.size, dstSize };
}

/**
 * Cancels the item's upload: `abortUpload` (retryable errors are rethrown for the step to retry),
 * then the session and its unsent bytes are cleared, `parts_done` reset and the counted bytes
 * taken back. The item's
 * status is left as it is. Nothing to abort, or an item already finished: no-op. An abort that
 * meets a connect failure no retry can fix (`isConnectFatal`: the destination's host key changed,
 * its login is refused) changes nothing and returns: the session stays, and the next run's
 * janitor (which takes the sessions of finished runs) aborts the upload once the remote is fixed.
 * Clearing it here would orphan the upload (an SFTP temp file); throwing would keep a cancel from
 * finishing.
 */
export async function abortParts(ctx: TransferCtx, item: RunItem): Promise<void> {
  if ((await recordedOutcome(ctx, item)) !== null) return;
  const row = await partRow(ctx, item);
  if (row.session_sealed === null) return;
  const cur = current(item, row);
  const o = await openSession(ctx, cur, row);
  o.plan?.fileKeyRaw.fill(0);
  try {
    await abortOrRetry(ctx.dst, uploadOf(cur, o.session, o.envelope));
  } catch (e) {
    if (isConnectFatal(e)) return;
    throw e;
  }
  await d1(
    ctx.db.batch([
      runsIfSession(ctx, cur, o.column, "bytes_done = MAX(0, bytes_done - ?4)", o.counted),
      itemIfSession(ctx, cur, o.column, "session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL, parts_done = 0"),
    ]),
  );
}

/**
 * Fails an unfinished item with `error` on behalf of the orchestrator (a step whose retries ran
 * out, a file that keeps restarting). An upload the item's session names is aborted, best
 * effort: every abort error is swallowed, the item is failed anyway. In one guarded batch the
 * bytes the session counted are taken back, the session is cleared, the item is failed,
 * `files_failed` + 1 and its size leaves `bytes_total`, only while the item is unfinished and
 * still holds the session column read here, so calling again changes nothing. Works for
 * whole-file items too (no session). Returns whether this call recorded the failure. `error` is stored as is: it must name no path.
 *
 * An abort that did not reach the storage, or may yet succeed, did not happen: a connect failure
 * no retry can fix (`isConnectFatal`), or a retryable error (Transient, RateLimited: the
 * adapter's own retries ran out, e.g. an SFTP connection lost on every attempt, an S3 503). The
 * item is still failed and counted, but its session is KEPT with its unsent bytes (as
 * `abortParts` keeps them), so the next run's janitor, which takes every session of a finished
 * run whatever the item's status, aborts the upload once the remote answers. Clearing it would
 * orphan the upload (an SFTP temp file). Any other abort error clears the session: that storage
 * will not remove the upload for a later run either. A kept session on a failed item is never
 * picked up again in its own run (`UNFINISHED`), and a later call returns false.
 */
export async function failItem(ctx: TransferCtx, item: RunItem, error: string): Promise<boolean> {
  if ((await recordedOutcome(ctx, item)) !== null) return false;
  const row = await partRow(ctx, item);
  const cur = current(item, row);
  let counted = 0;
  let keepSession = false;
  if (row.session_sealed !== null) {
    const o = await openSession(ctx, cur, row);
    o.plan?.fileKeyRaw.fill(0);
    counted = o.counted;
    const upload = uploadOf(cur, o.session, o.envelope);
    if (upload !== null) {
      try {
        await ctx.dst.abortUpload(upload);
      } catch (e) {
        // Kept for the next run's janitor when the abort may yet succeed (plan sftp-big, Ruling 9).
        keepSession = isConnectFatal(e) || (e instanceof ProviderError && e.retryable);
      }
    }
  }
  const res = await d1(
    ctx.db.batch([
      runsIfSession(
        ctx,
        cur,
        row.session_sealed,
        `files_failed = files_failed + 1, bytes_done = MAX(0, bytes_done - ?4), ${LEAVES_TOTAL_SQL}`,
        counted,
      ),
      itemIfSession(
        ctx,
        cur,
        row.session_sealed,
        keepSession
          ? "status = 'failed', error = ?4, part_in_flight = NULL, parts_done = 0"
          : "status = 'failed', error = ?4, session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL, parts_done = 0",
        error,
      ),
    ]),
  );
  return res[1]!.meta.changes === 1;
}
