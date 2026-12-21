/**
 * SFTP adapter (Plan 3B, Tasks 6 and 7): an SFTPv3 server reached over SSH (sftp-conn.ts), behind
 * the Provider interface.
 *
 * - Validator: always null. SFTP gives a size and a modification time in whole seconds and
 *   nothing else, which is never a strong validator (spec §8.2): a persisted part plan is never
 *   reused for a file read from SFTP, and `read` ignores `ifMatch`.
 * - Connection: one SSH connection per provider instance, opened by the first operation
 *   (`withRetry(openSftp)`: only Transient connect failures are retried) and shared by every
 *   operation, multiplexed by SFTP request id. A lost connection (ConnectionLost, a request
 *   timeout) is discarded and the next operation reconnects. A connect failure no retry can fix
 *   (`isConnectFatal`: a changed host key, a refused login, no common algorithm, a host that may
 *   not be dialled) is remembered: every later operation, `testConnection` included, rethrows that
 *   same error without dialling, also after `close()`. `close()` ends the connection; it may be
 *   called twice, and the provider reconnects when used again. Every Workflow step closes the
 *   providers it built (scope.ts).
 * - Paths: `root` is "" (the login folder), a relative folder (resolved by the server under the
 *   login folder) or an absolute one; engine paths are appended with "/", and a root of "/"
 *   gives "/rel", never "//rel" (`rootPrefix`). Every wire path, temp and aside names included,
 *   is made by `full`. Names are UTF-8.
 * - Listing: OPENDIR, READDIR to EOF, CLOSE; one page per folder, no cursor; "." and ".." are
 *   dropped. Its size is capped like WebDAV's (MAX_LISTING_BYTES over name bytes + 64 per name).
 *   A link to a file is listed as that file (its target's size and time); a link to a folder, a
 *   broken link and a special file are `unsupported` with reason "link" (a skipped item, Plan 3B
 *   ruling 3). A name listed without file-type bits is STAT'ed once.
 * - Reads and writes: 32 KiB per READ or WRITE (less when the server is not OpenSSH and ssh2's
 *   own limit is lower), at most 64 in flight per stream (2 MiB of memory). A short read is
 *   completed by asking for the rest. A write's source is counted: more or fewer bytes than
 *   declared is Fatal(SIZE_CHANGED) and the file is removed.
 * - Multipart (Deviations 1–3, 6): `beginUpload` needs the upload hint and creates an empty
 *   temp file `.ecs-tmp-<8 random hex>-<first 16 hex of SHA-256(path)>` beside the target
 *   (random per call, so a restarted file never shares a temp file with the attempt it
 *   replaces); a beginUpload that fails after the file may exist removes that name again. Part
 *   n is written at (n − 1) × partSize into that file, opened without create or
 *   truncate, so a retried part rewrites the same range; the receipt is the part's byte count.
 *   Resume is by part boundary: the engine's part list is the truth, never the temp file's size
 *   (pipelined WRITEs land out of order). `finishUpload` checks the receipts and the temp file's
 *   size against the total, then `move`s it over the target. OP_UNSUPPORTED on the temp file's
 *   create or on a part's open or write is renamed PartsBeginUnsupported / PartWriteUnsupported
 *   (`partsRefusedError`): a server that takes whole files only. `abortUpload` removes only a name
 *   that is a temp name for this target in the target's own folder. The session is checked
 *   before every request, so a tampered session can never write to, rename or remove another
 *   file.
 *   A remote set to "whole files only" (`wholeFiles: true`, for such a server) declares
 *   `multipartUpload: false` and `maxSingleUpload` SFTP_WHOLE_MAX_BYTES
 *   (shared/whole-file-limits.ts; `SftpDeps.maxWholeBytes` in tests), and `write` checks the
 *   size against that figure. Nothing else changes: the part methods stay as they are, so the
 *   janitor can still abort an upload a run began before the option was switched on.
 * - Moves: `posix-rename@openssh.com` when the server advertises it (replaces atomically).
 *   Without it, the rename-aside sequence (Plan 3B ruling 5, see `move`): the old target is
 *   renamed to a temp-form name beside it (a name the scan ignores), the new file is renamed
 *   into place, the aside is removed; if the second rename fails, or the first one is lost with
 *   the connection (it may have landed), the aside is renamed back, on a fresh connection when
 *   the failure lost the connection (ruling I-1). A second rename that landed with its answer
 *   lost makes the put-back fail; the aside is then removed, as step 6 would have, once the
 *   source is gone and the target has the source's size (else it stays). One complete
 *   copy is reachable at every moment; only a put-back that cannot reach the server leaves the
 *   old file under the aside name (the documented leftover). `REMOVE` of the target is never
 *   sent.
 * - `copy` is not supported (Fatal, no request): the engine moves on SFTP (`atomicMove`), so a
 *   version is always a rename on the server.
 * - Retries inside the adapter (withRetry): connecting, and the requests without a body that are
 *   safe to repeat: stat, list, mkdirs, delete, opening a read, the connection test, the STAT of
 *   `finishUpload`, `abortUpload`. write, move, beginUpload, uploadPart and the rename of
 *   `finishUpload` are tried once; the Workflow step retries them.
 * - Timeouts: a control request fails after 60 s without an answer. READs and WRITEs fail only
 *   when some are in flight and the connection has given no answer at all for 120 s (one idle
 *   watch per connection, re-armed by every answer): a slow link that keeps answering never
 *   times out, however long one request waits in its queue, and transfers sharing a slow socket
 *   do not time each other out. Each is Transient and discards the connection (a timeout may
 *   also surface as ConnectionLost when ssh2 fails the request first as the connection closes).
 * - Errors name the operation and a fixed code only (sftpError for status answers, `mapError`
 *   for the rest): never a host, user, path, name or server text. A failure in the middle of a
 *   session is never connect-fatal (only `openSftp` makes those). Nothing is logged.
 */
import { Buffer } from "node:buffer";
import { SFTP_WHOLE_MAX_BYTES } from "../../shared/whole-file-limits.js";
import { isTempName, TEMP_PREFIX } from "../engine/streams.js";
import { emptyStream, MAX_LISTING_BYTES, withRetry, type RetryOptions } from "./http.js";
import {
  openSftp,
  presentedHostKey,
  SFTP_TIMEOUTS,
  sftpError,
  type SftpDeps,
  type SftpLogin,
  type SftpSession,
} from "./sftp-conn.js";
import { sideOf } from "./side.js";
import { checkSize, SIZE_CHANGED } from "./upload.js";
import {
  Fatal,
  isConnectFatal,
  NotFound,
  ProviderError,
  Transient,
  type Capabilities,
  type ConnectFatalError,
  type Entry,
  type ListPage,
  type PartReceipt,
  type Provider,
  type ReadOptions,
  type UnsupportedName,
  type UploadHint,
  type UploadSession,
} from "./types.js";

export type { SftpDeps } from "./sftp-conn.js";

export interface SftpConfig extends SftpLogin {
  /** "" is the login folder; else an absolute ("/data/backups") or relative folder, no trailing "/". */
  root: string;
  /** A server that takes a file only in one write: no parts, each file up to SFTP_WHOLE_MAX_BYTES. Stored only when true. */
  wholeFiles?: true;
}

/** Not guaranteed: servers on macOS and Windows fold case. Also read through `staticCapabilitiesOf` (registry.ts). */
export const SFTP_CASE_SENSITIVE_NAMES = false;

/** `capabilities.maxNameBytes` of every SFTP provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts). */
export const SFTP_MAX_NAME_BYTES = 255;

/** One READ or WRITE. */
export const SFTP_IO_BYTES = 32 * 1024;
/** Requests in flight per stream (2 MiB). */
export const SFTP_WINDOW = 64;
/**
 * One write() or one part. A separate constant from SFTP_WHOLE_MAX_BYTES (the limit of a remote
 * set to "whole files only", shared/whole-file-limits.ts): the two are equal at 2 GiB, for
 * different reasons, and must not be merged.
 */
export const SFTP_MAX_UPLOAD = 2 * 1024 * 1024 * 1024;

/** A multipart upload, as the engine persists it between Workflow steps: strings and numbers only. */
export type SftpUpload = { kind: "sftp"; path: string; tmp: string; partSize: number; totalSize: number };

const BAD_HINT = "sftp beginUpload: the part size and total size are required";
const BAD_SESSION = "sftp upload session is not valid";
const PARTS_DO_NOT_ADD_UP = "sftp finishUpload: the parts do not add up to the file";

/**
 * OP_UNSUPPORTED on the parted path, renamed so the item says which request the server refused
 * and that the remote's "whole files only" option avoids it (shared/item-messages.ts
 * `partsRefused`): some hosted
 * servers take a file written in one go but refuse the temp file's exclusive create
 * (`PartsBeginUnsupported`: its OPEN or CLOSE) or a part's OPEN, WRITE at an offset or CLOSE
 * (`PartWriteUnsupported`). Every other error, and one the source stream marked as its own, is
 * returned as it is.
 */
function partsRefusedError(e: unknown, op: string, code: "PartsBeginUnsupported" | "PartWriteUnsupported"): unknown {
  // A marked error came from the source stream (countedSource): it stays the source's.
  if (!(e instanceof Fatal) || e.code !== "Unsupported" || sideOf(e) !== null) return e;
  return new Fatal(`${op} failed: ${code}`, { code, cause: e });
}
const INCOMPLETE = "sftp upload is incomplete";

/** SFTPv3 status codes the adapter tells apart itself (the rest go through sftpError). */
const FX_EOF = 1;
const FX_FAILURE = 4;
/** SSH_FXF_* open flags. */
const OPEN_READ = 0x01;
const OPEN_WRITE = 0x02;
const OPEN_CREAT = 0x08;
const OPEN_TRUNC = 0x10;
const OPEN_EXCL = 0x20;
/** File-type bits of the permissions attribute (POSIX st_mode). */
const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
/** Bytes counted per listed name on top of its own, as WebDAV's cap counts XML around a name. */
const LISTING_BYTES_PER_NAME = 64;

const utf8 = new TextEncoder();
const utf8Length = (s: string) => utf8.encode(s).length;

/** testConnection: the login worked, then a request timed out or the connection was lost. */
const STOPPED_ANSWERING = "the server accepted the login, then stopped answering — try again later";

const NO_ATOMIC_RENAME_NOTE =
  "this server has no atomic rename: while a file is replaced, the old copy sits under a temporary name for a moment";

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * `.ecs-tmp-<8 random hex>-<first 16 hex of SHA-256(path)>` in `path`'s folder: a name the
 * engine's `isTempName` accepts, so the scan ignores it. Random per call.
 */
export async function sftpTempPath(path: string): Promise<string> {
  const name = `${TEMP_PREFIX}${hex(crypto.getRandomValues(new Uint8Array(4)))}-${await pathHash(path)}`;
  return `${folderOf(path)}${name}`;
}

/** The first 16 hex of SHA-256(path): the last part of every temp name made for `path`. */
async function pathHash(path: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(path)));
  return hex(digest.subarray(0, 8));
}

/**
 * What goes before an engine path on the wire: "" for the login folder, else the root with one
 * trailing "/". A root of "/" (the server's top folder) gives "/docs/a", never "//docs/a": POSIX
 * leaves a leading "//" implementation-defined, and Cygwin or Windows servers may read it as a
 * UNC path to another host.
 */
function rootPrefix(root: string): string {
  if (root === "") return "";
  return root.endsWith("/") ? root : `${root}/`;
}

/** `path`'s folder with its trailing "/" ("" for a name at the root). */
function folderOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

const positiveInteger = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Part numbers 1 … k without a gap or a repeat, and byte-count receipts that sum to `totalSize`. */
function partsAddUp(parts: PartReceipt[], totalSize: number): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  if (!parts.every((p: unknown) => typeof p === "object" && p !== null)) return false; // receipts come back through JSON
  const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  let sum = 0;
  for (const [i, part] of sorted.entries()) {
    if (part.partNumber !== i + 1) return false;
    if (typeof part.etag !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(part.etag)) return false;
    sum += Number(part.etag);
  }
  return sum === totalSize;
}

/** The timer functions Progress uses; injected by its unit test. */
interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The idle watch of one connection, for the READs and WRITEs in flight on it (the requests of
 * every read stream, write and part sharing the connection). It fires only while such requests
 * are in flight and the connection has given no answer at all for `ms`: every answer on the
 * connection (`answered`, any request, control requests included, or a READ or WRITE being
 * answered) is progress and re-arms the timer. So a slow link that keeps answering never times
 * out, however long one request waits behind the others, and concurrent transfers sharing a
 * slow socket do not time each other out; a server that stops answering fails them `ms` after
 * its last answer. When it fires, `onIdle` runs (it discards the connection), then EVERY
 * request still in flight is failed (each through its own `fail`), and every later request
 * fails at once. Each `sent` is its own entry, whatever `fail` function it passes.
 */
class Progress {
  private readonly ms: number;
  private readonly onIdle: () => void;
  private readonly timers: Timers;
  /** One entry per request in flight (an object of its own, so two requests never collapse into one). */
  private readonly waiting = new Set<{ fail: () => void }>();
  private timer: unknown = undefined;
  private armed = false;
  private expired = false;

  constructor(ms: number, onIdle: () => void, timers: Timers = REAL_TIMERS) {
    this.ms = ms;
    this.onIdle = onIdle;
    this.timers = timers;
  }

  /**
   * A READ or WRITE was sent; `fail` settles it if the connection goes idle (at once when it
   * already did). Returns what to call when it is answered (a second call does nothing).
   */
  sent(fail: () => void): () => void {
    if (this.expired) {
      fail();
      return () => undefined;
    }
    const entry = { fail };
    this.waiting.add(entry);
    if (!this.armed) this.arm();
    return () => {
      if (this.waiting.delete(entry)) this.arm();
    };
  }

  /** Any other answer on the connection: progress for everything in flight. */
  answered(): void {
    if (this.armed) this.arm();
  }

  /** (Re)starts the wait while anything is in flight; stops it otherwise. */
  private arm(): void {
    if (this.armed) this.timers.clear(this.timer);
    this.armed = this.waiting.size > 0;
    this.timer = this.armed ? this.timers.set(() => this.fire(), this.ms) : undefined;
  }

  private fire(): void {
    this.armed = false;
    this.timer = undefined;
    this.expired = true;
    this.onIdle();
    const all = [...this.waiting];
    this.waiting.clear();
    for (const { fail } of all) fail();
  }
}

/** Internal pieces, exported for the unit tests only (test/worker/providers/sftp.test.ts). */
export const __testing = { Progress } as const;

/** The attributes the adapter reads (ssh2's Stats; any field may be absent on the wire). */
interface RawAttrs {
  mode?: number;
  size?: number;
  mtime?: number;
}

type Kind = "dir" | "file" | "link" | "other" | "untyped";

/** The file type from the permissions bits; "untyped" when the server sent none. */
function kindOf(a: RawAttrs): Kind {
  if (typeof a.mode !== "number") return "untyped";
  switch (a.mode & S_IFMT) {
    case 0:
      return "untyped";
    case S_IFDIR:
      return "dir";
    case S_IFREG:
      return "file";
    case S_IFLNK:
      return "link";
    default:
      return "other"; // socket, device, FIFO
  }
}

const validSize = (size: unknown): size is number => typeof size === "number" && Number.isSafeInteger(size) && size >= 0;
const mtimeOf = (a: RawAttrs): number | null => (typeof a.mtime === "number" && Number.isFinite(a.mtime) ? a.mtime * 1000 : null);
const dirEntry = (path: string): Entry => ({ path, size: 0, mtime: null, isDir: true, validator: null });

/** One live connection. `dead` once it was lost, timed out or closed: never used again. */
interface Conn {
  readonly session: SftpSession;
  dead: boolean;
  /** Bytes per READ / WRITE: SFTP_IO_BYTES, or ssh2's lower limit for a non-OpenSSH server. */
  readonly readBytes: number;
  readonly writeBytes: number;
  /** The idle watch of its READs and WRITEs (idleMs without any answer on the connection). */
  readonly watch: Progress;
}

/** A connect failure handed through an operation's withRetry without being retried again. */
class ConnectFailure {
  readonly error: unknown;
  constructor(error: unknown) {
    this.error = error;
  }
}

/** The SFTP status a request was answered with, for the errors `request` made (move tells FAILURE apart). */
const answeredStatus = new WeakMap<ProviderError, number>();

/**
 * The error of one request on an open session. Only a status answer goes through sftpError (EOF,
 * where a caller does not expect it, is told apart first); every other error is mapped here, so a
 * failure in the middle of a session is never read as a connect failure: one with an ssh2
 * `level` (the channel or the socket broke) or "No response from server" (the channel closed
 * with the request in flight) is Transient ConnectionLost; anything else (a malformed answer, a
 * throw from ssh2) is Fatal.
 */
function mapError(err: unknown, op: string): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof Error) {
    const { code, level } = err as { code?: unknown; level?: unknown };
    if (level === undefined && typeof code === "number") {
      const mapped = code === FX_EOF ? new Fatal(`${op} failed: UnexpectedEof`, { code: "UnexpectedEof" }) : sftpError(err, op);
      answeredStatus.set(mapped, code);
      return mapped;
    }
    if (level !== undefined || err.message === "No response from server") {
      return new Transient(`${op} failed: ConnectionLost`, { code: "ConnectionLost" });
    }
  }
  return new Fatal(`${op} failed: SftpFailure`, { code: "SftpFailure" });
}

const isEof = (err: unknown) => err instanceof Error && (err as { code?: unknown }).code === FX_EOF;

/** ssh2's per-request data limit (internal, pinned at 1.17.0); SFTP_IO_BYTES when unreadable. */
function ioLimit(session: SftpSession, field: "_maxReadLen" | "_maxWriteLen"): number {
  const max = (session.sftp as unknown as Record<string, unknown>)[field];
  return typeof max === "number" && max > 0 ? Math.min(SFTP_IO_BYTES, max) : SFTP_IO_BYTES;
}

/** True when ssh2's channel can no longer carry a request (its callback would never run). */
function channelClosed(session: SftpSession): boolean {
  const state = (session.sftp as unknown as { outgoing?: { state?: unknown } }).outgoing?.state;
  return state !== undefined && state !== "open";
}

async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** One read slot: up to `length` bytes at `offset`; `eof` when the file ended inside it. */
interface ReadResult {
  data: Uint8Array;
  eof: boolean;
}

class SftpProvider implements Provider {
  readonly capabilities: Capabilities;
  private readonly cfg: SftpConfig;
  private readonly deps: SftpDeps;
  private readonly retryOpts: RetryOptions;
  private readonly timeouts: { connectMs: number; requestMs: number; idleMs: number };
  private readonly maxListingBytes: number;
  private current: Conn | null = null;
  private dialing: Promise<Conn> | null = null;
  /** A connect failure no retry can fix: rethrown by every later operation, never dialled again. */
  private failed: ConnectFatalError | null = null;
  /** Folders mkdirs made or found through this instance; a delete or move forgets them. */
  private readonly ensured = new Set<string>();
  /**
   * Folder levels whose MKDIR is in flight, by path: calls of `mkdirs` that overlap (a batch
   * step's small lane) share it, so each level is sent once (plan 2026-11-23, Task 1). Removed
   * when it settles; one that failed rejects every caller waiting on it and leaves the level not
   * ensured, so the next `mkdirs` sends it again.
   */
  private readonly making = new Map<string, Promise<void>>();

  constructor(cfg: SftpConfig, deps: SftpDeps) {
    this.cfg = cfg;
    this.deps = deps;
    this.retryOpts = deps.retry ?? {};
    this.timeouts = deps.timeouts ?? SFTP_TIMEOUTS;
    this.maxListingBytes = deps.maxListingBytes ?? MAX_LISTING_BYTES;
    const whole = cfg.wholeFiles === true;
    this.capabilities = {
      rangeRead: true,
      // A server that takes whole files only gets every file in one write (Ruling 4 of plan
      // 2026-12-04: these two keys and `write`'s size check are all the option changes).
      multipartUpload: !whole,
      fixedPartSize: true,
      minPartSize: 1,
      maxParts: 10_000,
      maxSingleUpload: whole ? (deps.maxWholeBytes ?? SFTP_WHOLE_MAX_BYTES) : SFTP_MAX_UPLOAD,
      // A socket, not fetch(): Cloudflare's request body limit does not apply.
      maxRequestBody: Number.MAX_SAFE_INTEGER,
      maxNameBytes: SFTP_MAX_NAME_BYTES,
      maxPathBytes: 4096 - utf8Length(rootPrefix(cfg.root)),
      atomicMove: true,
      backslashInNames: false,
      caseSensitiveNames: SFTP_CASE_SENSITIVE_NAMES,
      // A server on Windows (Win32-OpenSSH) drops dots and spaces at the end of a name (F2).
      trailingDotsSpacesMayFold: true,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      // On the one shared connection (`conn()`), like the pipelined requests of SFTP_WINDOW; 4, not
      // 6: a folder is read whole (up to maxListingBytes each) (R3, R4).
      scanConcurrency: 4,
      // Also on the one connection, each file with its own handle; overlapping `mkdirs` share each
      // folder's MKDIR (`making`) (plan 2026-11-23, R2).
      // Reads 6: gate G3a of the speed plan 2026-12-18, on the test Worker: 2,000 small files SFTP
      // (OpenSSH 9.2 on a rented VM) to R2, Parallel transfers 3: 69.3, 67.0 and 68.9 files a minute
      // at 4, 90.9 at 6 (+31 %); every run 2,000 of 2,000, 0 failed, 0 retries, 0 lost connections.
      // Three runs at 4 and one at 6, on one server. Writes stay 4 (not measured at another width).
      smallReads: 6,
      smallWrites: 4,
    };
  }

  // ---------------------------------------------------------------------------- paths

  /** Engine path → the path sent to the server; refuses empty, "." and ".." segments and NUL. */
  private full(rel: string): string {
    if (rel !== "") {
      if (rel.includes("\0") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) {
        throw new Fatal("sftp path is not valid");
      }
      if (utf8Length(rel) > this.capabilities.maxPathBytes) throw new Fatal("sftp path is too long");
    }
    const root = this.cfg.root;
    if (root === "") return rel === "" ? "." : rel;
    return rel === "" ? root : `${rootPrefix(root)}${rel}`;
  }

  private forget(path: string): void {
    for (const d of this.ensured) if (d === path || d.startsWith(`${path}/`)) this.ensured.delete(d);
  }

  // ---------------------------------------------------------------------------- connection

  /** The shared connection, opened on first use; the remembered connect failure, if any. */
  private conn(): Promise<Conn> {
    if (this.failed !== null) return Promise.reject(this.failed);
    const c = this.current;
    if (c !== null) {
      if (!c.dead && !channelClosed(c.session)) return Promise.resolve(c);
      this.drop(c);
    }
    if (this.dialing === null) {
      const dialing: Promise<Conn> = this.dial().finally(() => {
        if (this.dialing === dialing) this.dialing = null;
      });
      this.dialing = dialing;
    }
    return this.dialing;
  }

  private async dial(): Promise<Conn> {
    let session: SftpSession;
    try {
      session = await withRetry(() => openSftp(this.cfg, this.deps), this.retryOpts);
    } catch (e) {
      if (isConnectFatal(e)) this.failed = e;
      throw e;
    }
    const c: Conn = {
      session,
      dead: false,
      readBytes: ioLimit(session, "_maxReadLen"),
      writeBytes: ioLimit(session, "_maxWriteLen"),
      watch: new Progress(this.timeouts.idleMs, () => this.drop(c)),
    };
    const lost = () => this.drop(c);
    session.sftp.once("end", lost);
    session.sftp.once("close", lost);
    this.current = c;
    return c;
  }

  /** Discards a connection: never used again; the next operation dials. */
  private drop(c: Conn): void {
    if (this.current === c) this.current = null;
    if (c.dead) return;
    c.dead = true;
    c.session.close();
  }

  /**
   * Runs `fn` on the connection with withRetry: a retryable failure (a lost connection) is tried
   * again on a fresh connection. A connect failure is not retried here: `dial` already retried it.
   */
  private async idempotent<T>(fn: (c: Conn) => Promise<T>): Promise<T> {
    try {
      return await withRetry(async () => {
        let c: Conn;
        try {
          c = await this.conn();
        } catch (e) {
          throw new ConnectFailure(e);
        }
        return fn(c);
      }, this.retryOpts);
    } catch (e) {
      if (e instanceof ConnectFailure) throw e.error;
      throw e;
    }
  }

  /** Transient Timeout for `op`, after discarding `c` (a request on it may never be answered). */
  private timedOut(c: Conn, op: string): ProviderError {
    this.drop(c);
    return new Transient(`${op} failed: Timeout`, { code: "Timeout" });
  }

  /**
   * One SFTP request on `c`. `limit` is a number of milliseconds for a control request (Transient
   * Timeout when it has no answer by then), or "transfer" for a READ or WRITE, watched by the
   * connection's idle watch (Timeout when the connection gives no answer at all for idleMs);
   * either way the connection is then discarded. Every answer re-arms the idle watch. Errors are
   * mapped by mapError; a lost connection is discarded. (A timeout can also reach a caller as
   * ConnectionLost, when ssh2 fails the request first as the discarded connection closes; both
   * are Transient.)
   */
  private request<T>(
    c: Conn,
    op: string,
    limit: number | "transfer",
    send: (done: (err: unknown, value: T) => void) => void,
  ): Promise<T> {
    if (c.dead || channelClosed(c.session)) {
      this.drop(c);
      return Promise.reject(new Transient(`${op} failed: ConnectionLost`, { code: "ConnectionLost" }));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const expire = (e: ProviderError) => {
        if (settled) return;
        settled = true;
        reject(e);
      };
      let answered: () => void;
      if (typeof limit === "number") {
        const timer = setTimeout(() => {
          if (!settled) expire(this.timedOut(c, op));
        }, limit);
        answered = () => clearTimeout(timer);
      } else {
        answered = c.watch.sent(() => expire(new Transient(`${op} failed: Timeout`, { code: "Timeout" })));
      }
      if (settled) return; // the connection had already gone idle: nothing is sent
      const done = (err: unknown, value: T) => {
        if (settled) return;
        settled = true;
        answered();
        c.watch.answered();
        if (err === undefined || err === null) {
          resolve(value);
          return;
        }
        const e = mapError(err, op);
        if (e instanceof Transient) this.drop(c);
        reject(e);
      };
      try {
        send(done);
      } catch (err) {
        done(err ?? new Error("request failed"), undefined as T);
      }
    });
  }

  private control<T>(c: Conn, op: string, send: (done: (err: unknown, value: T) => void) => void): Promise<T> {
    return this.request(c, op, this.timeouts.requestMs, send);
  }

  private statRaw(c: Conn, op: string, path: string): Promise<RawAttrs> {
    return this.control<RawAttrs>(c, op, (done) => c.session.sftp.stat(path, (err, st) => done(err, st as RawAttrs)));
  }

  /** STAT, with NotFound as null. */
  private async statOrNull(c: Conn, op: string, path: string): Promise<RawAttrs | null> {
    try {
      return await this.statRaw(c, op, path);
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
  }

  private rename(c: Conn, op: string, from: string, to: string): Promise<void> {
    return this.control<void>(c, op, (done) => c.session.sftp.rename(from, to, (err) => done(err, undefined)));
  }

  /** CLOSE of a handle, best effort: a failure here changes nothing the caller can act on. */
  private async closeHandle(c: Conn, op: string, handle: Buffer): Promise<void> {
    try {
      await this.control<void>(c, op, (done) => c.session.sftp.close(handle, (err) => done(err, undefined)));
    } catch {
      // The handle dies with the connection anyway.
    }
  }

  // ---------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true; note?: string } | { ok: false; detail: string }> {
    const op = "sftp check";
    /** Errors of requests on an open session (the connection itself was made). */
    const inSession = new WeakSet<object>();
    try {
      const outcome = await this.idempotent(async (c) => {
        try {
          const real = await this.control<string>(c, op, (done) => c.session.sftp.realpath(this.full(""), (err, p) => done(err, p)));
          const st = await this.statOrNull(c, op, real);
          return { kind: st === null ? null : kindOf(st), posixRename: c.session.extensions.posixRename };
        } catch (e) {
          if (typeof e === "object" && e !== null) inSession.add(e);
          throw e;
        }
      });
      if (outcome.kind === null) return { ok: false, detail: "the folder was not found — check the folder" };
      if (outcome.kind !== "dir") return { ok: false, detail: "the folder setting names a file" };
      return outcome.posixRename ? { ok: true } : { ok: true, note: NO_ATOMIC_RENAME_NOTE };
    } catch (e) {
      const detail = testFailureDetail(e, typeof e === "object" && e !== null && inSession.has(e));
      if (detail === null) throw e; // the generic mapping in api/remotes.ts
      return { ok: false, detail };
    }
  }

  /**
   * The start of `testConnection`: the connection (its login and host key) and a REALPATH of the
   * base folder, errors as they are.
   */
  async checkAccess(): Promise<void> {
    const op = "sftp check";
    await this.idempotent(async (c) => {
      await this.control<string>(c, op, (done) => c.session.sftp.realpath(this.full(""), (err, p) => done(err, p)));
    });
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    if (cursor !== undefined) throw new Fatal("sftp list does not page");
    const op = "sftp list";
    const target = this.full(dir);
    const childOf = (name: string) => (dir === "" ? name : `${dir}/${name}`);
    return this.idempotent(async (c) => {
      const raw = await this.readFolder(c, op, target);
      const entries: Entry[] = [];
      const unsupported: UnsupportedName[] = [];
      const fileOrSize = (path: string, a: RawAttrs) => {
        if (validSize(a.size)) entries.push({ path, size: a.size, mtime: mtimeOf(a), isDir: false, validator: null });
        else unsupported.push({ path, isDir: false, reason: "size" });
      };
      const toStat: Array<{ path: string; kind: "link" | "untyped" }> = [];
      for (const { filename, attrs } of raw) {
        if (filename === "." || filename === "..") continue;
        const path = childOf(filename);
        if (filename === "" || filename.includes("/")) {
          unsupported.push({ path, isDir: false, reason: "name" });
          continue;
        }
        const kind = kindOf(attrs);
        if (kind === "dir") entries.push(dirEntry(path));
        else if (kind === "file") fileOrSize(path, attrs);
        else if (kind === "other") unsupported.push({ path, isDir: false, reason: "link" });
        else toStat.push({ path, kind });
      }
      // A link (followed) or a name listed without type bits: one STAT each, pipelined.
      await eachLimit(toStat, SFTP_WINDOW, async ({ path, kind }) => {
        let st: RawAttrs | null;
        try {
          st = await this.statRaw(c, op, this.full(path));
        } catch (e) {
          if (e instanceof ProviderError && e.retryable) throw e;
          st = null; // missing (a broken link), or not ours to read
        }
        const k = st === null ? null : kindOf(st);
        if (kind === "link") {
          if (k === "file") fileOrSize(path, st!);
          else unsupported.push({ path, isDir: k === "dir", reason: "link" });
        } else if (k === "dir") entries.push(dirEntry(path));
        else if (k === "file") fileOrSize(path, st!);
        else if (k === "other" || k === "link") unsupported.push({ path, isDir: false, reason: "link" });
        else unsupported.push({ path, isDir: false, reason: "undescribed" });
      });
      return unsupported.length > 0 ? { entries, unsupported } : { entries };
    });
  }

  /** OPENDIR, READDIR until EOF, CLOSE (also on failure); capped at maxListingBytes. */
  private async readFolder(c: Conn, op: string, target: string): Promise<Array<{ filename: string; attrs: RawAttrs }>> {
    const sftp = c.session.sftp;
    const handle = await this.control<Buffer>(c, op, (done) => sftp.opendir(target, (err, h) => done(err, h)));
    const out: Array<{ filename: string; attrs: RawAttrs }> = [];
    let bytes = 0;
    try {
      for (;;) {
        const page = await this.control<Array<{ filename: string; attrs: RawAttrs }> | null>(c, op, (done) =>
          sftp.readdir(handle, (err, list) => (isEof(err) ? done(null, null) : done(err, list))),
        );
        if (page === null) break;
        for (const item of page) {
          bytes += utf8Length(item.filename) + LISTING_BYTES_PER_NAME;
          if (bytes > this.maxListingBytes) throw new Fatal(`${op} response is too large`);
          out.push({ filename: item.filename, attrs: item.attrs ?? {} });
        }
      }
    } finally {
      await this.closeHandle(c, op, handle);
    }
    return out;
  }

  async stat(path: string): Promise<Entry | null> {
    const op = "sftp stat";
    const target = this.full(path);
    return this.idempotent(async (c) => {
      const st = await this.statOrNull(c, op, target);
      if (st === null) return null;
      switch (kindOf(st)) {
        case "dir":
          return dirEntry(path);
        case "file":
          if (!validSize(st.size)) throw new Fatal(`${op} failed: InvalidSize`, { code: "InvalidSize" });
          return { path, size: st.size, mtime: mtimeOf(st), isDir: false, validator: null };
        case "untyped":
          throw new Fatal(`${op} failed: NoFileType`, { code: "NoFileType" });
        default:
          return null; // a socket, a device: not a file this app can copy
      }
    });
  }

  /** `_opts.ifMatch` is ignored: SFTP has no strong validator (every Entry.validator is null). */
  async read(path: string, range?: { start: number; end: number }, _opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    const op = "sftp read";
    const target = this.full(path);
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal(`${op} range is invalid`);
      }
    }
    // Opened here, so a missing file is NotFound from read itself, before any stream exists.
    const { c, handle, size } = await this.idempotent(async (c) => {
      const handle = await this.control<Buffer>(c, op, (done) => c.session.sftp.open(target, OPEN_READ, (err, h) => done(err, h)));
      if (range !== undefined) return { c, handle, size: null };
      try {
        const st = await this.control<RawAttrs>(c, op, (done) => c.session.sftp.fstat(handle, (err, s) => done(err, s as RawAttrs)));
        return { c, handle, size: validSize(st.size) ? st.size : null };
      } catch (e) {
        await this.closeHandle(c, op, handle);
        throw e;
      }
    });
    if (range !== undefined && range.end === range.start) {
      await this.closeHandle(c, op, handle);
      return emptyStream();
    }
    return this.readStream(c, handle, range?.start ?? 0, range?.end ?? null, size);
  }

  /**
   * A stream of [start, end) (end null: to EOF) keeping up to SFTP_WINDOW READs in flight,
   * delivered in offset order. Past `hint` (the size FSTAT gave for a whole read) one READ at a
   * time checks for more. Its READs time out only when the connection stops answering
   * (the connection's idle watch). The handle is closed on end, error and cancel.
   */
  private readStream(c: Conn, handle: Buffer, start: number, end: number | null, hint: number | null): ReadableStream<Uint8Array> {
    const op = "sftp read";
    const sftp = c.session.sftp;
    const io = c.readBytes;
    const stop = end ?? Number.POSITIVE_INFINITY;
    const ahead = end ?? hint ?? Number.POSITIVE_INFINITY;
    const queue: Promise<ReadResult>[] = [];
    let next = start;
    let closed = false;

    const readOnce = (buf: Buffer, at: number, position: number) =>
      this.request<number>(c, op, "transfer", (done) =>
        // ssh2 already answers EOF as 0 bytes; told apart here too, so EOF never reaches mapError.
        sftp.read(handle, buf, at, buf.length - at, position, (err, n) => (isEof(err) ? done(null, 0) : done(err, n))),
      );
    /** `length` bytes at `offset`; a short answer is completed by asking for the rest. */
    const readFull = async (offset: number, length: number): Promise<ReadResult> => {
      const buf = Buffer.alloc(length);
      let got = 0;
      while (got < length) {
        const n = await readOnce(buf, got, offset + got);
        if (n <= 0) break; // EOF
        got += n;
      }
      return { data: new Uint8Array(buf.buffer, buf.byteOffset, got), eof: got < length };
    };
    const fill = () => {
      while (queue.length < SFTP_WINDOW && next < stop) {
        if (next >= ahead && queue.length > 0) break; // past the size FSTAT gave: one READ at a time
        const length = Math.min(io, stop - next);
        const slot = readFull(next, length);
        slot.catch(() => undefined); // a slot dropped unread (cancel, EOF) must not reject unhandled
        queue.push(slot);
        next += length;
      }
    };
    const finish = async () => {
      if (closed) return;
      closed = true;
      queue.length = 0;
      await this.closeHandle(c, op, handle);
    };

    // The controller is settled before the CLOSE is awaited, so a cancel arriving meanwhile
    // never meets a controller that was closed under it.
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (closed) return;
        fill();
        const slot = queue.shift();
        if (slot === undefined) {
          const closing = finish();
          controller.close();
          await closing;
          return;
        }
        let result: ReadResult;
        try {
          result = await slot;
        } catch (e) {
          if (closed) return; // cancelled meanwhile: the controller takes nothing more
          const closing = finish();
          controller.error(e);
          await closing;
          return;
        }
        if (closed) return;
        if (result.eof && end !== null) {
          const closing = finish();
          controller.error(new Transient(`${op} failed: file ended before the requested range`));
          await closing;
          return;
        }
        if (result.data.length > 0) controller.enqueue(result.data);
        if (result.eof) {
          const closing = finish();
          controller.close();
          await closing;
        }
      },
      cancel: async () => {
        await finish();
      },
    });
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    const op = "sftp write";
    let target: string;
    let c: Conn;
    let handle: Buffer;
    try {
      checkSize(size, this.capabilities.maxSingleUpload, op);
      target = this.full(path);
      c = await this.conn();
      const conn = c;
      handle = await this.control<Buffer>(conn, op, (done) =>
        conn.session.sftp.open(target, OPEN_WRITE | OPEN_CREAT | OPEN_TRUNC, (err, h) => done(err, h)),
      );
    } catch (e) {
      await body.cancel().catch(() => undefined);
      throw e;
    }
    let sizeChanged: boolean;
    try {
      sizeChanged = await this.writeFrom(c, handle, body, size, 0, op);
    } catch (e) {
      await this.closeHandle(c, op, handle);
      throw e;
    }
    if (sizeChanged) {
      await this.closeHandle(c, op, handle);
      await this.control<void>(c, op, (done) => c.session.sftp.unlink(target, (err) => done(err, undefined))).catch(() => undefined);
      throw new Fatal(SIZE_CHANGED);
    }
    try {
      if (c.session.extensions.fsync) {
        await this.control<void>(c, op, (done) => c.session.sftp.ext_openssh_fsync(handle, (err) => done(err, undefined)));
      }
    } catch (e) {
      await this.closeHandle(c, op, handle);
      throw e;
    }
    await this.control<void>(c, op, (done) => c.session.sftp.close(handle, (err) => done(err, undefined)));
  }

  /**
   * Pipelined WRITEs of `body` at `start`, `start + io`, …, at most SFTP_WINDOW unacknowledged
   * (the source is not pulled while the window is full). Returns true when the source gave more
   * than `size` bytes or ended short of it (nothing more is written then). The first failed
   * WRITE stops the pulling and is thrown once every WRITE in flight has settled; an error of
   * the source itself is thrown as it is. The WRITEs time out only when the connection gives no
   * answer for `idleMs` (the connection's idle watch). The handle stays open for the caller.
   */
  private async writeFrom(
    c: Conn,
    handle: Buffer,
    body: ReadableStream<Uint8Array>,
    size: number,
    start: number,
    op: string,
  ): Promise<boolean> {
    const sftp = c.session.sftp;
    const io = c.writeBytes;
    const reader = body.getReader();
    const inflight = new Set<Promise<void>>();
    // Assigned in callbacks: `as` keeps TypeScript from narrowing it to null here.
    let failure = null as ProviderError | null;
    let offset = start;
    let seen = 0;
    let sizeChanged = false;
    let sourceError: { error: unknown } | null = null;
    let carry: Uint8Array = new Uint8Array(0);

    const send = (bytes: Uint8Array) => {
      const at = offset;
      offset += bytes.length;
      const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const p: Promise<void> = this.request<void>(c, op, "transfer", (done) =>
        sftp.write(handle, buf, 0, buf.length, at, (err) => done(err, undefined)),
      ).then(
        () => {
          inflight.delete(p);
        },
        (e: unknown) => {
          inflight.delete(p);
          failure ??= e instanceof ProviderError ? e : mapError(e, op);
        },
      );
      inflight.add(p);
    };
    /** Waits for room in the window; false once a WRITE failed. */
    const room = async (): Promise<boolean> => {
      while (inflight.size >= SFTP_WINDOW && failure === null) await Promise.race(inflight);
      return failure === null;
    };

    let finished = false;
    try {
      pull: for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (e) {
          sourceError = { error: e };
          break;
        }
        if (chunk.done) {
          finished = true;
          break;
        }
        let v = chunk.value;
        seen += v.byteLength;
        if (seen > size) {
          sizeChanged = true;
          break;
        }
        if (carry.length > 0) {
          const head = v.subarray(0, io - carry.length);
          v = v.subarray(head.length);
          const joined = new Uint8Array(carry.length + head.length);
          joined.set(carry);
          joined.set(head, carry.length);
          carry = new Uint8Array(0);
          if (joined.length < io) {
            carry = joined;
            continue;
          }
          if (!(await room())) break;
          send(joined);
        }
        while (v.length >= io) {
          if (!(await room())) break pull;
          send(v.subarray(0, io));
          v = v.subarray(io);
        }
        // A copy: the source may reuse its chunk's memory once the next one is asked for.
        carry = v.slice();
      }
      if (finished && failure === null) {
        if (seen !== size) sizeChanged = true;
        else if (carry.length > 0 && (await room())) send(carry);
      }
    } finally {
      if (!finished) await reader.cancel().catch(() => undefined);
      await Promise.all(inflight);
    }
    if (sourceError !== null) throw sourceError.error;
    if (failure !== null) throw failure;
    return sizeChanged;
  }

  /**
   * The session `s` when it is one this adapter made for its own path: kind "sftp", positive
   * sizes, and `tmp` a temp name (`isTempName`) in the folder of `path` carrying the hash of
   * `path`. Anything else is null, so a tampered or foreign session can never make the adapter
   * write to, rename or remove another file.
   */
  private async uploadOf(s: UploadSession): Promise<SftpUpload | null> {
    if (typeof s !== "object" || s === null) return null;
    const { kind, path, tmp, partSize, totalSize } = s as Record<string, unknown>;
    if (kind !== "sftp" || typeof path !== "string" || typeof tmp !== "string" || path === "") return null;
    if (!positiveInteger(partSize) || !positiveInteger(totalSize)) return null;
    try {
      this.full(path);
      this.full(tmp);
    } catch {
      return null;
    }
    const folder = folderOf(path);
    if (!tmp.startsWith(folder)) return null;
    const name = tmp.slice(folder.length);
    if (!isTempName(name) || !name.endsWith(`-${await pathHash(path)}`)) return null;
    return { kind: "sftp", path, tmp, partSize, totalSize };
  }

  /**
   * Creates an empty temp file beside `path` (random name per call, exclusive create) after
   * making `path`'s folder. Needs the hint: part n is written at (n − 1) × partSize. Tried once;
   * when it fails after the file may have been made, that name is removed (best effort, on a
   * fresh connection after a lost one).
   */
  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    const op = "sftp beginUpload";
    if (
      hint === undefined ||
      !positiveInteger(hint.partSize) ||
      !positiveInteger(hint.totalSize) ||
      Math.ceil(hint.totalSize / hint.partSize) > this.capabilities.maxParts
    ) {
      throw new Fatal(BAD_HINT);
    }
    if (path === "") throw new Fatal("sftp path is empty");
    this.full(path); // validates every segment before anything is sent
    const folder = folderOf(path);
    if (folder !== "") await this.mkdirs(folder.slice(0, -1));
    const tmp = await sftpTempPath(path);
    const target = this.full(tmp);
    const c = await this.conn();
    let opened = false;
    try {
      const handle = await this.control<Buffer>(c, op, (done) =>
        c.session.sftp.open(target, OPEN_WRITE | OPEN_CREAT | OPEN_EXCL, (err, h) => done(err, h)),
      );
      opened = true;
      await this.control<void>(c, op, (done) => c.session.sftp.close(handle, (err) => done(err, undefined)));
    } catch (e) {
      // The temp file may exist (an OPEN whose answer was lost, or a failed CLOSE) and nothing
      // would ever name it again: remove that exact name, which only this call made.
      if (opened || e instanceof Transient) await this.removeQuietly(op, target);
      throw partsRefusedError(e, op, "PartsBeginUnsupported");
    }
    const upload: SftpUpload = { kind: "sftp", path, tmp, partSize: hint.partSize, totalSize: hint.totalSize };
    return upload;
  }

  /** REMOVE of `target` (a wire path) on the current or a fresh connection, best effort; never throws. */
  private async removeQuietly(op: string, target: string): Promise<void> {
    try {
      const c = await this.conn();
      await this.control<void>(c, op, (done) => c.session.sftp.unlink(target, (err) => done(err, undefined)));
    } catch {
      // missing (it was never made), or unreachable: nothing more to do
    }
  }

  /**
   * Writes part `partNumber` at (partNumber − 1) × partSize into the temp file, opened read +
   * write without create or truncate (a missing temp file is NotFound), so a retried part
   * rewrites the same range and leaves the other parts' bytes alone. The source is counted as in
   * `write`; a size change is Fatal(SIZE_CHANGED) and the temp file is left for the abort.
   * The receipt is the part's byte count. Tried once.
   */
  async uploadPart(s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number): Promise<PartReceipt> {
    const op = "sftp uploadPart";
    let c: Conn;
    let handle: Buffer;
    let start: number;
    try {
      const upload = await this.uploadOf(s);
      if (upload === null) throw new Fatal(BAD_SESSION);
      checkSize(size, SFTP_MAX_UPLOAD, op);
      if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > this.capabilities.maxParts) {
        throw new Fatal(`${op}: the part number is out of range`);
      }
      start = (partNumber - 1) * upload.partSize;
      if (size > upload.partSize || start + size > upload.totalSize) throw new Fatal(`${op}: the part does not fit the upload`);
      const target = this.full(upload.tmp);
      c = await this.conn();
      const conn = c;
      handle = await this.control<Buffer>(conn, op, (done) =>
        conn.session.sftp.open(target, OPEN_READ | OPEN_WRITE, (err, h) => done(err, h)),
      );
    } catch (e) {
      await body.cancel().catch(() => undefined);
      throw partsRefusedError(e, op, "PartWriteUnsupported");
    }
    let sizeChanged: boolean;
    try {
      sizeChanged = await this.writeFrom(c, handle, body, size, start, op);
    } catch (e) {
      await this.closeHandle(c, op, handle);
      throw partsRefusedError(e, op, "PartWriteUnsupported");
    }
    if (sizeChanged) {
      await this.closeHandle(c, op, handle);
      throw new Fatal(SIZE_CHANGED); // the temp file stays: abortUpload removes it
    }
    try {
      if (c.session.extensions.fsync) {
        await this.control<void>(c, op, (done) => c.session.sftp.ext_openssh_fsync(handle, (err) => done(err, undefined)));
      }
    } catch (e) {
      await this.closeHandle(c, op, handle);
      throw e;
    }
    try {
      await this.control<void>(c, op, (done) => c.session.sftp.close(handle, (err) => done(err, undefined)));
    } catch (e) {
      throw partsRefusedError(e, op, "PartWriteUnsupported");
    }
    return { partNumber, etag: String(size) };
  }

  /**
   * Checks the receipts (parts 1 … k, no gap, byte counts summing to totalSize) and the temp
   * file (missing → NotFound, the engine's UPLOAD_GONE; any size but totalSize → Fatal), then
   * `move`s it over the target: one posix-rename, or the rename-aside sequence. A lost answer of
   * the final rename is never taken for success (Deviation 6).
   */
  async finishUpload(s: UploadSession, parts: PartReceipt[]): Promise<void> {
    const op = "sftp finishUpload";
    const upload = await this.uploadOf(s);
    if (upload === null) throw new Fatal(BAD_SESSION);
    if (!partsAddUp(parts, upload.totalSize)) throw new Fatal(PARTS_DO_NOT_ADD_UP);
    const target = this.full(upload.tmp);
    const st = await this.idempotent((c) => this.statOrNull(c, op, target));
    if (st === null) throw new NotFound(`${op} failed: NoSuchFile`, { code: "NoSuchFile" });
    if (kindOf(st) !== "file" || st.size !== upload.totalSize) throw new Fatal(INCOMPLETE);
    await this.move(upload.tmp, upload.path);
  }

  /** Removes the temp file (a missing one is success). An invalid session removes nothing. */
  async abortUpload(s: UploadSession): Promise<void> {
    const op = "sftp abortUpload";
    const upload = await this.uploadOf(s);
    if (upload === null) return; // never an unlink of a name that is not this upload's temp file
    const target = this.full(upload.tmp);
    try {
      await this.idempotent((c) => this.control<void>(c, op, (done) => c.session.sftp.unlink(target, (err) => done(err, undefined))));
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
  }

  async mkdirs(dir: string): Promise<void> {
    const op = "sftp mkdirs";
    if (dir === "") return;
    this.full(dir); // validates every segment
    const segments = dir.split("/");
    for (let i = 1; i <= segments.length; i++) {
      const rel = segments.slice(0, i).join("/");
      if (this.ensured.has(rel)) continue;
      // A level another call is making right now: wait for that request instead of sending one.
      let pending = this.making.get(rel);
      if (pending === undefined) {
        const p = this.makeLevel(op, rel);
        this.making.set(rel, p);
        // Registered before any caller awaits `p`, so the entry is gone when they go on: a caller
        // that failed with it and calls again sends a new MKDIR.
        const clear = () => {
          if (this.making.get(rel) === p) this.making.delete(rel);
        };
        p.then(clear, clear);
        pending = p;
      }
      await pending;
    }
  }

  /** One level of `mkdirs`: its MKDIR, and a STAT when that fails. Ensured only on success. */
  private async makeLevel(op: string, rel: string): Promise<void> {
    const target = this.full(rel);
    await this.idempotent(async (c) => {
      try {
        await this.control<void>(c, op, (done) => c.session.sftp.mkdir(target, (err) => done(err, undefined)));
      } catch (e) {
        if (e instanceof ProviderError && e.retryable) throw e;
        // Already there (FAILURE), or refused: only a folder at the path is success.
        const st = await this.statOrNull(c, op, target);
        if (st !== null && kindOf(st) === "dir") return;
        if (e instanceof Fatal) throw e;
        throw new Fatal(`${op} failed: SftpFailure`, { code: "SftpFailure" });
      }
    });
    this.ensured.add(rel);
  }

  /**
   * Renames `from` to `to`, replacing a file at `to`. With `posix-rename@openssh.com`: one
   * atomic request. Without it, the rename-aside sequence (Plan 3B ruling 5):
   * 1. RENAME(from, to): success means the target did not exist (every first upload, every
   *    version move).
   * 2. Only SSH_FX_FAILURE leads on (SFTPv3's answer for an existing target); every other answer
   *    is thrown as mapped, nothing else is tried.
   * 3. STAT(from) missing → NotFound. STAT(to): missing → the first failure; a folder → Fatal;
   *    anything but a regular file → the first failure.
   * 4. RENAME(to, aside), the aside a temp-form name beside the target (one file system). If it
   *    fails Transient, it may have landed with its answer lost (the target then sits under the
   *    aside name): `putBack` renames the aside back (NoSuchFile there means it never landed)
   *    and the failure is thrown.
   * 5. RENAME(from, to); if it fails, RENAME(aside, to) puts the old file back (best effort, see
   *    `putBack`) and the failure is thrown.
   * 6. REMOVE(aside); a failure here is swallowed (the move is done).
   * At every moment `to` or the aside holds the complete old file, or `to` the complete new one.
   * `finishUpload` ends here too, so its final rename is covered the same way.
   * Never retried inside the adapter.
   */
  async move(from: string, to: string): Promise<void> {
    const op = "sftp move";
    if (from === "" || to === "") throw new Fatal("sftp path is empty");
    const src = this.full(from);
    const dst = this.full(to);
    this.forget(from);
    this.forget(to);
    if (from === to) return;
    const c = await this.conn();
    const sftp = c.session.sftp;
    if (c.session.extensions.posixRename) {
      await this.control<void>(c, op, (done) => sftp.ext_openssh_rename(src, dst, (err) => done(err, undefined)));
      return;
    }
    let first: ProviderError;
    try {
      await this.rename(c, op, src, dst);
      return;
    } catch (e) {
      if (!(e instanceof ProviderError) || answeredStatus.get(e) !== FX_FAILURE) throw e;
      first = e;
    }
    const source = await this.statOrNull(c, op, src);
    if (source === null) throw new NotFound(`${op} failed: NoSuchFile`, { code: "NoSuchFile" });
    const existing = await this.statOrNull(c, op, dst);
    if (existing === null) throw first;
    const kind = kindOf(existing);
    if (kind === "dir") throw new Fatal(`${op} failed: the target is a folder`, { code: "not_a_file" });
    if (kind !== "file") throw first;
    const aside = this.full(await sftpTempPath(to));
    try {
      await this.rename(c, op, dst, aside);
    } catch (e) {
      if (e instanceof Transient) await this.putBack(c, op, aside, dst, e, null);
      throw e;
    }
    try {
      await this.rename(c, op, src, dst);
    } catch (e) {
      // Only a lost answer can hide a rename that landed; an answered failure did not move it.
      await this.putBack(c, op, aside, dst, e, e instanceof Transient ? { src, size: source.size } : null);
      throw e;
    }
    await this.control<void>(c, op, (done) => sftp.unlink(aside, (err) => done(err, undefined))).catch(() => undefined);
  }

  /**
   * RENAME(aside, to) after a rename of the rename-aside sequence failed, best effort. When that
   * failure was Transient the connection is gone (request() discarded it), so the put-back goes
   * over one fresh connection (ruling I-1); otherwise over the same one. It is a plain RENAME,
   * which this server never lets replace a file (it just refused to), so it cannot clobber a
   * file at `to`:
   * - after the first rename (to → aside) whose answer was lost: it brings the target back if
   *   that rename landed, and answers NoSuchFile (fine: nothing is aside) if it did not;
   * - after the second rename (from → to) whose answer was lost (`landed`: the source and its
   *   size from step 3; null after an answered failure, which did not move anything): if that
   *   rename landed, the put-back is refused (FAILURE) because the new file is at `to`. The move
   *   is then done in effect, and the old copy under the aside name, which step 6 would have
   *   removed, is removed here, but only when all three show the new file at `to`: the source
   *   is gone, `to` is a regular file, and its size is the source's. Anything else (a foreign
   *   file at `to`, the source still there) keeps the aside and changes nothing.
   * Only when the server cannot be reached again is the aside left behind (the documented
   * leftover). Nothing here throws.
   */
  private async putBack(
    c: Conn,
    op: string,
    aside: string,
    dst: string,
    failure: unknown,
    landed: { src: string; size: number | undefined } | null,
  ): Promise<void> {
    let conn = c;
    if (failure instanceof Transient || c.dead || channelClosed(c.session)) {
      try {
        conn = await this.conn();
      } catch {
        return;
      }
    }
    try {
      await this.rename(conn, op, aside, dst);
      return;
    } catch (e) {
      if (landed === null || !(e instanceof ProviderError) || answeredStatus.get(e) !== FX_FAILURE) return;
    }
    try {
      if ((await this.statOrNull(conn, op, landed.src)) !== null) return; // the new file did not move
      const st = await this.statOrNull(conn, op, dst);
      if (st === null || kindOf(st) !== "file" || !validSize(st.size) || st.size !== landed.size) return;
      await this.control<void>(conn, op, (done) => conn.session.sftp.unlink(aside, (err) => done(err, undefined)));
    } catch {
      // best effort: the old copy stays under the aside name
    }
  }

  async copy(_from: string, _to: string, _known?: { size: number; validator: string | null }): Promise<void> {
    throw new Fatal("sftp copy is not supported");
  }

  async delete(path: string): Promise<void> {
    const op = "sftp delete";
    if (path === "") throw new Fatal("sftp refuses to delete the root");
    const target = this.full(path);
    this.forget(path);
    try {
      // REMOVE never removes a folder: the server answers FAILURE (Fatal).
      await this.idempotent((c) => this.control<void>(c, op, (done) => c.session.sftp.unlink(target, (err) => done(err, undefined))));
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
  }

  async close(): Promise<void> {
    const dialing = this.dialing;
    if (dialing !== null) await dialing.catch(() => undefined);
    const c = this.current;
    if (c !== null) this.drop(c);
  }
}

/**
 * The connection test's wording for the typed failures; null for the rest (api/remotes.ts maps
 * those). `inSession`: the error came from a request after the connection was made, so a
 * Transient there is a server that stopped answering, not one that could not be reached.
 */
function testFailureDetail(e: unknown, inSession: boolean): string | null {
  if (!(e instanceof ProviderError)) return null;
  if (isConnectFatal(e)) {
    switch (e.code) {
      case "HostKeyMismatch":
        return (
          `the server's host key is not the one saved with this remote (it now presents ${presentedHostKey(e) ?? "an unknown key"}) — ` +
          "if you changed the server, edit the remote and confirm the new key; otherwise the connection may be intercepted"
        );
      case "NoCommonAlgorithm":
        return (
          "no encryption method in common: this app offers AES-CTR with SHA-2 MACs and NIST-curve or DH group 14/16 key exchange; " +
          "servers that allow only AES-GCM, chacha20 or curve25519 cannot be used"
        );
      case "AuthFailed":
        return "the server rejected the user name, password or key";
      default:
        return null;
    }
  }
  if (inSession && e instanceof Transient) return STOPPED_ANSWERING;
  if (e instanceof Transient && (e.code === "ConnectFailed" || e.code === "Timeout")) {
    return "the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses";
  }
  if (e instanceof NotFound) return "the folder was not found — check the folder";
  return null;
}

export function createSftpProvider(cfg: SftpConfig, deps: SftpDeps = {}): Provider {
  return new SftpProvider(cfg, deps);
}
