/**
 * Google Docs export (Plan 3C Task 10, owner's decision 1, D19): the formats, the size cache and
 * the bounded buffers the Drive adapter (gdrive.ts) uses for Google-native documents.
 *
 * - Docs → .docx, Sheets → .xlsx, Slides → .pptx, Drawings → .pdf (`EXPORTS`). Other Google
 *   types (Forms, Sites, Maps…) have no export and stay unsupported "native".
 * - An export is at most `MAX_EXPORT_BYTES` (Google's limit, which Drive answers with 403
 *   `exportSizeLimitExceeded`). A body is read only while it stays within that; a declared length
 *   over it plus 1 MiB is refused unread (a compressed answer declares its compressed length).
 *   Either way the error is Fatal with code `export_too_large`, its message naming no document.
 * - `ExportSizeCache`: the size of the last export per document and `modifiedTime`
 *   (`gdoc_export_sizes`, migration 0009), so an unchanged document is not exported by every
 *   listing. A size over `MAX_EXPORT_BYTES` stands for "too large to export". Each row carries
 *   when it was last read or written (`seen_at`, migration 0012); the scheduler deletes rows not
 *   seen for 90 days (src/db/oauth.ts `sweepOAuth`).
 * - `HeldExports`: the exports one provider instance holds between `stat` and `read` (D19), with
 *   a byte budget. Bytes count while an export downloads (a third of the budget, its size being
 *   unknown yet), while it is held and while a `read` streams it; anything that would pass the
 *   budget first evicts the oldest held, unread exports (their `read` then exports again). The
 *   default budget, `MAX_HELD_EXPORT_BYTES`, is one export per whole-file transfer a step runs at
 *   once (a job's concurrency is at most 3), so a step's exports stay within 30 MiB; only bytes
 *   being streamed cannot be evicted (three transfers stream at most three exports).
 */
import { getExportSize, putExportSize } from "../db/oauth.js";
import { Fatal, Transient } from "./types.js";

export const EXPORTS: Readonly<Record<string, { mime: string; ext: string }>> = {
  "application/vnd.google-apps.document":     { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" },
  "application/vnd.google-apps.spreadsheet":  { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" },
  "application/vnd.google-apps.presentation": { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", ext: "pptx" },
  "application/vnd.google-apps.drawing":      { mime: "application/pdf", ext: "pdf" },
};
/**
 * Google's limit; the read is bounded at this + 1 MiB. It must stay below the smallest part size
 * (`MIN_PART_SIZE_MIB`, src/api/jobs.ts), so an export is always transferred whole (final review
 * B M-1; a test pins it).
 */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
export const EXPORT_PARALLEL = 3;

/** Default budget of `HeldExports`: one export per whole-file transfer in flight (job concurrency ≤ 3). */
export const MAX_HELD_EXPORT_BYTES = EXPORT_PARALLEL * MAX_EXPORT_BYTES;

/** The `Fatal` code of a document too large to export. */
export const EXPORT_TOO_LARGE_CODE = "export_too_large";

const MiB = 1024 * 1024;
/** A declared Content-Length over this is refused without reading the body. */
const DECLARED_BOUND = MAX_EXPORT_BYTES + MiB;
/** Largest piece a served export is cut into. */
const PIECE = MiB;

export interface ExportSizeCache {
  get(fileId: string): Promise<{ modifiedTime: string; size: number } | null>;
  put(fileId: string, modifiedTime: string, size: number): Promise<void>;
}

/**
 * The cache of remote `remoteId` in D1 (`gdoc_export_sizes`; its rows go with the remote). `now`
 * stamps `seen_at` on every put and on a read that refreshes it.
 */
export function d1ExportSizes(db: D1Database, remoteId: string, now: () => number = Date.now): ExportSizeCache {
  return {
    get: (fileId) => getExportSize(db, remoteId, fileId, now()),
    put: (fileId, modifiedTime, size) => putExportSize(db, remoteId, fileId, modifiedTime, size, now()),
  };
}

/** The extensions of `EXPORTS`. */
export const EXPORT_EXTS: ReadonlySet<string> = new Set(Object.values(EXPORTS).map((e) => e.ext));

/** The export of a Google type, or undefined when it has none. */
export function exportOf(mimeType: string): { mime: string; ext: string } | undefined {
  return Object.hasOwn(EXPORTS, mimeType) ? EXPORTS[mimeType] : undefined;
}

export const exportTooLarge = () =>
  new Fatal("gdrive export: the document is too large to export", { code: EXPORT_TOO_LARGE_CODE });

/** One export's bytes, kept as the pieces the body arrived in (never joined: no second copy). */
export interface ExportBytes {
  readonly chunks: readonly Uint8Array[];
  readonly size: number;
}

/**
 * Reads an export body within `MAX_EXPORT_BYTES` (see the header); with `keep` false the bytes
 * are only counted. A body that breaks off is Transient (the caller's retry exports again).
 */
export async function readExport(res: Response, op: string, keep: boolean): Promise<ExportBytes> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > DECLARED_BOUND) {
    await res.body?.cancel().catch(() => {});
    throw exportTooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body === null) return { chunks, size };
  const reader = res.body.getReader();
  for (;;) {
    let r: ReadableStreamReadResult<Uint8Array>;
    try {
      r = await reader.read();
    } catch {
      // No cause: a runtime's network error text may quote the URL.
      throw new Transient(`${op} failed: the download broke off`);
    }
    if (r.done) break;
    size += r.value.length;
    if (size > MAX_EXPORT_BYTES) {
      await reader.cancel().catch(() => {});
      throw exportTooLarge();
    }
    if (keep) chunks.push(r.value);
  }
  return { chunks, size };
}

/**
 * Bytes [start, end) of `b` as a stream of copies of at most 1 MiB each (the pieces themselves
 * are never handed out, so a consumer that detaches its chunks cannot damage them).
 * - Without `release`: `b` is held elsewhere (a partial read); nothing is dropped.
 * - With `release` (review M1): the stream owns `b`. Each piece is dropped once it is served (or
 *   skipped before `start`) and `release(its length)` is called; when the stream ends or is
 *   cancelled the rest is released at once. In all, `release` gets exactly `b.size` bytes. The
 *   caller must keep no other reference to `b`.
 */
export function streamExport(
  b: ExportBytes,
  start: number,
  end: number,
  release?: (n: number) => void,
): ReadableStream<Uint8Array> {
  const pieces: (Uint8Array | null)[] = [...b.chunks];
  const lengths = pieces.map((p) => p!.length);
  let unreleased = b.size;
  let index = 0; // the piece that holds `pos`
  let base = 0; // offset of that piece
  let pos = start;
  let finished = false;
  const drop = (i: number) => {
    if (release === undefined || pieces[i] === null) return;
    pieces[i] = null;
    unreleased -= lengths[i]!;
    release(lengths[i]!);
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (release === undefined) return;
    pieces.fill(null);
    const rest = unreleased;
    unreleased = 0;
    if (rest > 0) release(rest);
  };
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (index < pieces.length && base + lengths[index]! <= pos) {
        drop(index);
        base += lengths[index]!;
        index++;
      }
      const piece = index < pieces.length ? pieces[index] : null;
      if (pos >= end || piece === null || piece === undefined) {
        controller.close();
        finish();
        return;
      }
      const from = pos - base;
      const to = Math.min(piece.length, end - base, from + PIECE);
      controller.enqueue(piece.slice(from, to));
      pos = base + to;
    },
    cancel() {
      finish();
    },
  });
}

/** The exports one provider instance holds, within a byte budget (see the header). */
export class HeldExports {
  private readonly held = new Map<string, ExportBytes>(); // insertion order: oldest first
  private used = 0;

  constructor(private readonly budget: number = MAX_HELD_EXPORT_BYTES) {}

  /** Bytes counted now: exports downloading, held and being served. */
  get bytes(): number {
    return this.used;
  }

  get(key: string): ExportBytes | undefined {
    return this.held.get(key);
  }

  /**
   * Counts `n` more bytes, first evicting the oldest held exports while the total would pass the
   * budget. Bytes being served cannot be evicted: past that the budget is exceeded, never waited on.
   */
  admit(n: number): void {
    for (const [key, b] of this.held) {
      if (this.used + n <= this.budget) break;
      this.held.delete(key);
      this.used -= b.size;
    }
    this.used += n;
  }

  /**
   * Counts an export that is downloading, whose size is not known yet, as a third of the budget
   * (one of the EXPORT_PARALLEL a step may run), evicting as `admit` does. Call the returned
   * function once the download ended, before the bytes are kept or served.
   */
  reserve(): () => void {
    const n = Math.floor(this.budget / EXPORT_PARALLEL);
    this.admit(n);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(n);
    };
  }

  /** Holds `b` under `key` (replacing what was there). */
  keep(key: string, b: ExportBytes): void {
    this.drop(key);
    this.admit(b.size);
    this.held.set(key, b);
  }

  /** Removes `key`'s export from the map; its bytes stay counted until `release`. */
  take(key: string): ExportBytes | undefined {
    const b = this.held.get(key);
    if (b !== undefined) this.held.delete(key);
    return b;
  }

  /** Stops counting `n` bytes a finished read was serving. */
  release(n: number): void {
    this.used = Math.max(0, this.used - n);
  }

  /** Forgets `key`'s export. */
  drop(key: string): void {
    const b = this.held.get(key);
    if (b === undefined) return;
    this.held.delete(key);
    this.used -= b.size;
  }
}

/** `fn` over `items`, at most `limit` at a time; results in the order of `items`. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
