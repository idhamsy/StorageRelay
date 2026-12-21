/**
 * The one interface every storage adapter implements (spec §6.1), and the typed errors the
 * engine maps to retry / skip / fail.
 */

/**
 * One file or directory.
 * - `path`: relative to the remote root, "/"-separated, no leading or trailing "/".
 * - `size`: bytes (0 for directories).
 * - `mtime`: milliseconds since the epoch, or null when the provider has none.
 * - `validator`: a strong content/version id (e.g. an S3 ETag) or null. The nonce-reuse rule
 *   (spec §8.2) lets the engine re-encrypt a part only while this still matches.
 * - `sizeMayDiffer`: the size is settled only when the file is read (an exported Google document,
 *   Plan 3C D19; only the Drive adapter sets it). Such an entry has no validator. A whole-file
 *   transfer adopts the size of a fresh `stat` when the size is all that differs
 *   (src/engine/transfer-whole.ts `adoptsSize`).
 */
export interface Entry {
  path: string;
  size: number;
  mtime: number | null;
  isDir: boolean;
  validator: string | null;
  sizeMayDiffer?: true;
}

/**
 * A name `list` found but cannot represent as an Entry. `path` is the raw name relative to the
 * remote root. The engine records it as a failed item so the omission is visible.
 * - reason "name" (the default when absent): the name itself cannot be held, e.g. an S3 folder
 *   with an empty name ("a//b"; `path` is then its parent's path plus "/") or an object holding
 *   data whose key ends in "/".
 * - reason "undescribed": the server listed the name but would not describe it (a WebDAV child
 *   with no 2xx propstat, typically a permission problem); `isDir` is a best guess.
 * - reason "size": an S3 listing gave the file a size that is not a non-negative integer.
 * - reason "link": a symbolic link to a folder, a broken link or a special file (socket, device)
 *   on an SFTP server, a Drive shortcut, a OneDrive remote item, a Dropbox symlink. Unlike the others it is not a
 *   failure: the scan records it as a skipped item and the run gets one warning
 *   (src/engine/scan.ts SKIPPED_LINK).
 * - reason "duplicate": two or more items in one folder share this exact name (Google Drive; a
 *   file and a folder of one name on pCloud); nothing is picked. With `isDir` the folder is not
 *   scanned (src/engine/scan.ts DUPLICATE_FOLDER).
 * - reason "native": an item with no downloadable form (a Google Form, Site or Map; a Dropbox file
 *   that cannot be downloaded, such as a Paper document; a pCloud Crypto folder). A folder with
 *   this reason is always a pCloud Crypto folder: the scan fails it with PCLOUD_CRYPTO_FOLDER, so
 *   an adapter that lists another kind of folder so needs a text of its own first.
 * - reason "export_too_large": a Google document the provider refuses to export (too large).
 * - reason "export_failed": a Google document whose export failed (5xx after the retries, or
 *   another refusal); `path` is its exported name. The next run tries again.
 * - reason "unaddressable": the server sent the name in a form the app cannot address (a WebDAV
 *   child whose href segment is not valid UTF-8 percent-encoding, decodes to "." or "..", or
 *   holds an encoded "/"). `path` is the listed folder plus that segment as sent (still
 *   percent-encoded); `isDir` as for "undescribed" when the server did not describe it. With
 *   "Encode special names" on, also an S3 key whose name after the listing prefix holds "/" (not
 *   a zero-byte folder marker) or a common prefix not ending in "/" or whose name holds "/" (a
 *   server that ignores the delimiter): `path` is the listed folder plus that name as sent (a
 *   common prefix without its closing "/"). Its standard path is unknown, so the scan records a
 *   scan gap and mirror deletes nothing.
 */
export interface UnsupportedName {
  path: string;
  isDir: boolean;
  reason?:
    | "name"
    | "undescribed"
    | "size"
    | "link"
    | "duplicate"
    | "native"
    | "export_too_large"
    | "export_failed"
    | "unaddressable";
  /**
   * With reason "name": turning on "Encode special names" for this remote (off now) would make
   * the name usable — an S3 folder with an empty name, a Google Drive name holding "/" or that is
   * "." or "..". The scan then fails it with the message that offers the option
   * (UNSUPPORTED_NAME_ENCODABLE, UNSUPPORTED_FOLDER_ENCODABLE); otherwise with the one that does
   * not.
   */
  encodable?: true;
}

/** One `list` page. `unsupported` is absent when the page had no such names. */
export interface ListPage {
  entries: Entry[];
  cursor?: string;
  unsupported?: UnsupportedName[];
}

/** Options for `read`. */
export interface ReadOptions {
  /**
   * Read only while the file still has this validator (an S3 ETag, bare): otherwise the read
   * throws PreconditionFailed. Adapters without strong validators (WebDAV) ignore it.
   */
  ifMatch?: string;
}

/**
 * What the engine knows about the target of a whole-file write or move (src/engine/transfer-whole.ts
 * `place`). A hint: an adapter may only use it to choose between two paths that end the same way,
 * never to skip a check that keeps a file from being replaced blindly. Absent: today's path.
 */
export interface PlaceOptions {
  /** The engine has no index entry for this file: most likely nothing is at the target. */
  expectNew?: boolean;
}

export interface Capabilities {
  /** `read` honours `range` (otherwise callers must read whole files). */
  rangeRead: boolean;
  /** beginUpload / uploadPart / finishUpload / abortUpload are available. */
  multipartUpload: boolean;
  /** Every part except the last must be the same size (R2). */
  fixedPartSize: boolean;
  /** Smallest allowed part, in bytes, except the last part. */
  minPartSize: number;
  maxParts: number;
  /** Largest object `write` accepts, in bytes. */
  maxSingleUpload: number;
  /**
   * Largest body the engine may hand `write` or one `uploadPart`, in bytes: what the adapter sends
   * as one HTTP request body. Number.MAX_SAFE_INTEGER for an adapter that cuts what it is given
   * into smaller requests itself (Drive, OneDrive: 8 and 10 MiB fragments) or sends no HTTP
   * request (SFTP).
   */
  maxRequestBody: number;
  /**
   * Longest single path segment, in UTF-8 bytes.
   *
   * Format-relevant (docs/FORMAT.md 6.6, plan 2026-12-04 Ruling 2): when it is below
   * `maxPathBytes`, an encrypt job with encrypted names stores a name whose encrypted form is
   * longer than it in the split form (nested segments of at most LONG_NAME_SEGMENT = 143
   * characters; `splitLimit`, src/engine/paths.ts). This value decides only which names are
   * split, never how. Changing it later makes the next run copy again every file whose encrypted
   * name lies between the old and the new value; a changed value is added to KNOWN_NAME_LIMITS
   * (src/engine/paths.ts), whose test fails until it is.
   */
  maxNameBytes: number;
  /** Longest full path, in UTF-8 bytes. */
  maxPathBytes: number;
  /**
   * The most bytes of "/" + the path in the form encoding (`application/x-www-form-urlencoded`, as
   * `URLSearchParams` writes it: `pathFormBytes`, src/providers/form-length.ts) that the storage's
   * calls can carry; absent: no such limit. Where it is declared, `checkLimits`
   * (src/engine/paths.ts) also measures the temp name the engine uploads under beside the file,
   * against it and against `maxPathBytes` (the pCloud plan of 2026-11-29, 10.1, R21). Plain data.
   * Declared by pCloud only.
   */
  maxPathFormBytes?: number;
  /** `move` is a server-side atomic rename (not copy + delete). */
  atomicMove: boolean;
  /**
   * Names may contain a backslash safely. False for WebDAV: a server on Windows may take it for a
   * folder separator, so the S3 key segment `..\x` could land outside its folder.
   */
  backslashInNames: boolean;
  /** Names that differ only in letter case (or Unicode normalisation) are always different files. */
  caseSensitiveNames: boolean;
  /**
   * The server may drop the dots and spaces at the end of a name, as Windows does: "x.", "x " and
   * "x" are then one file. The clash key drops them too (src/engine/paths.ts `clashKeyFor`), so two
   * such names of a job never overwrite each other's copy (F2). Plain data. Declared by WebDAV and
   * SFTP, whose servers may run on Windows.
   */
  trailingDotsSpacesMayFold?: true;
  /** Largest `carry` uploadPart may return; 0 when it never returns one (S3, WebDAV, SFTP, Dropbox, pCloud). */
  uploadCarryBytes: number;
  /** The UploadSession holds a pre-authenticated URL: the engine keeps it only inside the sealed session. */
  secretSession: boolean;
  /** Windows-style name rules apply (OneDrive): see `restrictedNameError` in engine/paths.ts. */
  restrictedNames: boolean;
  /**
   * How many folders the scan may list at the same time on this storage (src/engine/scan.ts; the
   * engine clamps it to 1..6, a Worker's outgoing connections). `list` must be safe to call that
   * many times at once on one instance.
   */
  scanConcurrency: number;
  /** Whole files of at most 4 MiB the engine may read from this storage at the same time (a batch step's small lane; clamped to 1..6). */
  smallReads: number;
  /** The same for writes: `mkdirs`, `write`, `move`, `stat` and `delete` of that many different files must be safe at once on one instance. */
  smallWrites: number;
  /**
   * `read` with `ifMatch` is conditional atomically: the server checks the validator in the same
   * request that returns the bytes, and the adapter checks the response's validator too. Only then
   * may a retried part be sealed again under the persisted plan (spec §8.2; engine/transfer-parts.ts).
   * Absent = not atomic (Drive, OneDrive and pCloud check in a separate metadata request first;
   * Dropbox checks the download's own content hash but does not declare it in version 1, Dropbox
   * plan R8).
   */
  atomicConditionalRead?: true;
  /**
   * The adapter stops an upload request whose answer has not come after its body's size at
   * `bytesPerSecond`, never under `floorMs` (`uploadDeadlineMs`, src/providers/http.ts, which the
   * adapter's own timer uses too, so the two cannot drift). Absent: it has no such rule. Plain
   * data. The engine's part watch holds a part to the same deadline (src/engine/streams.ts
   * `partWatch`; plan 2026-11-29-pcloud-api, 10.7, R26). Declared by Dropbox and pCloud.
   */
  uploadDeadline?: UploadDeadline;
}

/** An adapter's deadline for the answer to an upload, by the body's size (`Capabilities.uploadDeadline`). */
export interface UploadDeadline {
  /** The slowest pace the body is given time for, in bytes a second. */
  bytesPerSecond: number;
  /** The least time given, in milliseconds, however small the body. */
  floorMs: number;
}

/**
 * Opaque per-adapter upload state. It is persisted between Workflow steps, so it must survive
 * `JSON.parse(JSON.stringify(session))`: strings and numbers only.
 */
export type UploadSession = {
  readonly kind: string;
  readonly path: string;
  readonly [k: string]: string | number;
};

export interface PartReceipt {
  partNumber: number;
  etag: string;
}

/** What `uploadPart` answers: the part's receipt, and the bytes it has not sent yet. */
export interface PartResult extends PartReceipt {
  /**
   * Bytes of this upload the adapter accepted but has not sent (resumable sessions take only
   * aligned fragments, and the final fragment is held back for finishUpload). At most
   * `capabilities.uploadCarryBytes`. The engine persists it (never in the receipts) and passes
   * it to the next uploadPart or to finishUpload. Absent or empty: nothing is unsent.
   */
  carry?: Uint8Array;
}

/** What the engine knows when an upload begins. Adapters that write at offsets need it; others ignore it. */
export interface UploadHint {
  /** Bytes of every part but the last. */
  partSize: number;
  /** Bytes of the finished file. */
  totalSize: number;
}

/**
 * How a provider with a name set (src/providers/name-codec.ts) stores standard names. Every
 * method takes one standard path segment.
 */
export interface ProviderNames {
  /** The name the storage holds for one standard segment (limits are measured on it). */
  native(segment: string): string;
  /** The name to show a person for one standard segment. */
  display(segment: string): string;
  /**
   * Set only where a standard name can become an empty native name that the storage cannot hold
   * or would not list back (S3, Google Drive; the standard name `‛`). `storage` names the type for
   * the item message; `refuses(path, size)`: whether a file of `size` bytes at the standard
   * destination path `path` (from the remote's root) would get one. The plan refuses such a file
   * before any request (`emptyNativeName`, shared/item-messages.ts).
   */
  readonly emptyNames?: {
    readonly storage: "S3" | "Google Drive";
    refuses(path: string, size: number): boolean;
  };
}

export interface Provider {
  readonly capabilities: Capabilities;
  /**
   * Absent: names are stored as they are. Present (a remote with `encodeNames` on): each standard
   * segment is stored as `names.native(segment)`; `list` answers standard paths.
   */
  readonly names?: ProviderNames;
  /** `note`: something worth telling the user about a connection that works (shown as it is). */
  testConnection(): Promise<{ ok: true; note?: string } | { ok: false; detail: string }>;
  /**
   * One quick request the storage answers only while it still accepts this remote's credentials
   * (the request `testConnection` starts with), its errors thrown as they are: AuthExpired (or a
   * connect failure no retry can fix) when the access was revoked, has expired or the login is
   * refused, a retryable error for an outage. Reads nothing of the files and changes nothing.
   * Every transfer run calls it once on its destination (src/workflows/transfer-run.ts
   * `checkDestination`), so a refused access is reported even by a run with nothing to copy.
   */
  checkAccess(): Promise<void>;
  /**
   * One level of `dir` ("" for the root): files and directories, plus names it cannot represent
   * (`unsupported`). Page until `cursor` is absent.
   */
  list(dir: string, cursor?: string): Promise<ListPage>;
  /** null when nothing exists at `path`. */
  stat(path: string): Promise<Entry | null>;
  /**
   * `range.end` is exclusive. Throws NotFound when `path` does not exist, PreconditionFailed when
   * `opts.ifMatch` no longer matches.
   */
  read(path: string, range?: { start: number; end: number }, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>>;
  /**
   * Optional. The whole file's bytes together with what `stat` would answer for it now, in fewer
   * round trips than `stat` then `read` (plan 2026-11-23 "transfer speed", R9 and R23). `entry`
   * null: the answer did not describe the file (the caller cancels `body` and asks `stat`). A
   * folder at `path` may answer its entry (`isDir`) with an empty body. Throws NotFound when
   * nothing is at `path`, like `read`. The engine uses the entry only to confirm the scan's
   * snapshot (src/engine/transfer-whole.ts `copy`).
   */
  readWithEntry?(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }>;
  /** Creates or replaces `path` with exactly `size` bytes. `opts`: the engine's hint (PlaceOptions); absent for every other caller. */
  write(path: string, body: ReadableStream<Uint8Array>, size: number, opts?: PlaceOptions): Promise<void>;
  /** `hint`: the engine always passes it; adapters that write parts at byte offsets need it. */
  beginUpload(path: string, hint?: UploadHint): Promise<UploadSession>;
  /**
   * Part n (1-based) starts at (n − 1) × hint.partSize. `carry`: what the previous uploadPart of
   * this upload returned as its `carry` (absent for the first part, and for adapters whose
   * `uploadCarryBytes` is 0); its bytes come before `body`.
   */
  uploadPart(
    s: UploadSession,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
    carry?: Uint8Array,
  ): Promise<PartResult>;
  /** `carry`: what the last uploadPart returned as its `carry`; sent before the upload commits. */
  finishUpload(s: UploadSession, parts: PartReceipt[], carry?: Uint8Array): Promise<void>;
  abortUpload(s: UploadSession): Promise<void>;
  /** Creates `dir` and any missing parents; succeeds if it already exists. */
  mkdirs(dir: string): Promise<void>;
  /** Renames `from` to `to`, replacing `to` if it exists. `opts`: the engine's hint (PlaceOptions); absent for every other caller. */
  move(from: string, to: string, opts?: PlaceOptions): Promise<void>;
  /**
   * Optional (WebDAV). Whether this server refuses a MOVE with `Overwrite: F` onto an existing file
   * and onto an existing folder, leaving both intact; tried with temp names inside `dir`, which it
   * creates if missing. Never throws: any error or doubt answers false. The Workflow asks it once
   * per instance (`transfer-start`); only its yes lets `move` use `expectNew` (plan 2026-12-18, S3).
   */
  refusesOverwrite?(dir: string): Promise<boolean>;
  /**
   * `move`, and what `stat(to)` would answer now when the move's own answer proves it; `null` when
   * it does not (the caller then asks `stat`). Throws what `move` throws. Optional, as
   * `readWithEntry` is: the engine uses it in place of `move` and its `stat` when placing a file
   * (src/engine/transfer-whole.ts `place`; the pCloud plan of 2026-11-29, 10.5, R24). pCloud only.
   */
  moveWithEntry?(from: string, to: string): Promise<Entry | null>;
  /**
   * Server-side copy of the file `from` to `to`, replacing `to`; the bytes never pass through the Worker.
   * `known` (the file's size and validator, from a stat the caller just made) saves the adapter's own stat.
   * Throws NotFound when `from` does not exist. Adapters with `atomicMove` may not support it (Fatal):
   * the engine moves on those.
   */
  copy(from: string, to: string, known?: { size: number; validator: string | null }): Promise<void>;
  delete(path: string): Promise<void>;
  /**
   * Releases what the provider holds open (an SSH connection). Safe to call twice; never throws.
   * The provider may be used again afterwards (it opens a new connection). Every Workflow step
   * closes the providers it built (src/providers/scope.ts); other callers close in a `finally`.
   */
  close?(): Promise<void>;
}

export interface ProviderErrorOptions {
  /** HTTP status, when the error came from a response. */
  status?: number;
  /** Provider error code (S3 `<Code>`, WebDAV exception name), sanitised. */
  code?: string;
  /** Server-requested delay before retrying, in milliseconds. */
  retryAfterMs?: number | null;
  cause?: unknown;
}

/**
 * Base of every provider failure. Messages name the provider, operation and HTTP status only:
 * never URLs (which may carry credentials or plaintext paths) and never request bodies.
 */
export class ProviderError extends Error {
  readonly retryable: boolean;
  readonly status: number | null;
  readonly code: string | null;
  /** Server-requested delay (Retry-After) in milliseconds, or null. */
  readonly retryAfterMs: number | null;

  constructor(message: string, retryable: boolean, opts: ProviderErrorOptions = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "ProviderError"; // names are literal in every class: bundlers may rename classes
    this.retryable = retryable;
    this.status = opts.status ?? null;
    this.code = opts.code ?? null;
    this.retryAfterMs = opts.retryAfterMs ?? null;
  }
}

/** 429: retryable, after `retryAfterMs` when the server said so. */
export class RateLimited extends ProviderError {
  declare readonly retryAfterMs: number | null;
  constructor(message: string, retryAfterMs: number | null, opts: Omit<ProviderErrorOptions, "retryAfterMs"> = {}) {
    super(message, true, { ...opts, retryAfterMs });
    this.name = "RateLimited";
  }
}

/** 5xx, 408, network errors: retryable. A 503 may carry `retryAfterMs`. */
export class Transient extends ProviderError {
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message, true, opts);
    this.name = "Transient";
  }
}

/** 404: not retryable. */
export class NotFound extends ProviderError {
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message, false, opts);
    this.name = "NotFound";
  }
}

/** 401/403: credentials expired or revoked; not retryable (the UI asks to reconnect). */
export class AuthExpired extends ProviderError {
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message, false, opts);
    this.name = "AuthExpired";
  }
}

/** 412 on a conditional read: the file is no longer the version asked for. Not retryable. */
export class PreconditionFailed extends ProviderError {
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message, false, opts);
    this.name = "PreconditionFailed";
  }
}

/** Other 4xx and protocol errors: not retryable. */
export class Fatal extends ProviderError {
  constructor(message: string, opts: ProviderErrorOptions = {}) {
    super(message, false, opts);
    this.name = "Fatal";
  }
}

/**
 * Codes of connect failures no retry can fix (Plan 3B Deviation 11): the server's host key is not
 * the pinned one, the login was refused, no algorithm in common, the host is not allowed. Such an
 * error ends the run instead of failing item after item (which would dial, and with a wrong
 * password log in, once per file).
 */
export const CONNECT_FATAL_CODES = ["HostKeyMismatch", "AuthFailed", "NoCommonAlgorithm", "HostNotAllowed"] as const;
export type ConnectFatalCode = (typeof CONNECT_FATAL_CODES)[number];

/** An error made by `connectFatal()`. */
export type ConnectFatalError = (Fatal | AuthExpired) & { readonly code: ConnectFatalCode };

/**
 * The errors `connectFatal()` made. A code alone never makes an error connect-fatal: an S3 or
 * WebDAV server's own error text (`<Code>AuthFailed</Code>`) is only a code, never in this set.
 */
const CONNECT_FATAL = new WeakSet<ProviderError>();

/**
 * A connect failure no retry can fix, as only the adapter that connects makes it (SFTP's
 * connection code; S3 and WebDAV only for HostNotAllowed, when the host rules refuse the stored
 * endpoint or base URL). "AuthFailed" is an AuthExpired (the run reads
 * "… refused access — reconnect the remote"); the others are Fatal. The message names the
 * operation only, never the host.
 */
export function connectFatal(code: ConnectFatalCode, message: string, cause?: unknown): ConnectFatalError {
  const opts: ProviderErrorOptions = cause === undefined ? { code } : { code, cause };
  const e = code === "AuthFailed" ? new AuthExpired(message, opts) : new Fatal(message, opts);
  CONNECT_FATAL.add(e);
  return e as ConnectFatalError;
}

/** An error made by `connectFatal()` (never one that merely carries one of its codes). */
export function isConnectFatal(e: unknown): e is ConnectFatalError {
  return e instanceof ProviderError && CONNECT_FATAL.has(e);
}
