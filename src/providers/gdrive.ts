/**
 * Google Drive adapter (Drive API v3, My Drive only), connected through OAuth (Plan 3C Task 7).
 * Everything the engine sees goes through the Provider interface.
 *
 * - Requests: every request goes to https://www.googleapis.com with the bearer token from the
 *   token source and `redirect: "manual"`. No request has a streamed body, so every one goes
 *   through withRetry (the upload sender retries its own). A 401 rejects the token and the request
 *   is sent once more with a new one; a second 401 is AuthExpired. Errors of the token source
 *   (the connect-fatal "reconnect" error included) pass through unchanged. The response headers
 *   must arrive within HEADERS_TIMEOUT_MS (BODY_HEADERS_TIMEOUT_MS for a request that carries
 *   upload bytes), else the request is aborted and fails Transient "<op> failed: timed out" (C2
 *   L-4, R18); the timer stops when the headers arrive, so a download, listing or export body is
 *   never cut.
 * - Errors (D16, `classifyGdrive`): 429 and 403 `rateLimitExceeded` / `userRateLimitExceeded` →
 *   RateLimited; any other 403 → Fatal with Drive's reason as the code (a quota or permission
 *   problem, not "reconnect"); 401 → AuthExpired; 404 → NotFound; 5xx / 408 → Transient; 3xx
 *   and the rest → Fatal. Messages name the operation, the status and the sanitised reason only:
 *   never a path, a name, a file id, a token or a session URI. Error bodies are read bounded.
 * - Paths (D8): resolved segment by segment from `root` with `files.list` (`'<parent>' in
 *   parents and name = '<escaped>' and trashed = false`), then an exact, case-sensitive name match
 *   (Drive's `name =` folds case). More than one match at any segment is Fatal `duplicate_name`
 *   for every operation: nothing is ever picked. Folder ids are cached per instance (one Workflow
 *   step); concurrent lookups and creations of one folder share a promise. A Drive 404 inside an
 *   operation (a cached id that is gone) clears the cache and the operation runs once more.
 * - Listing: one `files.list` page of the folder, ordered by name; the cursor is Drive's
 *   `nextPageToken`. Names that appear more than once on the page are all unsupported
 *   "duplicate"; when one of them is a folder every one is reported `isDir: true` (a failed file
 *   placeholder would not stop mirror deletions under the folder). Shortcuts are "link" (never
 *   followed), other Google-native types "native", invalid names "name", files without a numeric
 *   size "size". Validators are `md5Checksum` (lower-case hex).
 * - Google documents (Task 10, D19; only with `deps.exportSizes`, which the registry always
 *   passes; without it every Google-native file is "native"): a Doc, Sheet, Slides file or Drawing
 *   named `Report` is listed as `Report.docx` (`.xlsx`, `.pptx`, `.pdf`, gdrive-export.ts
 *   `EXPORTS`) with `validator: null`, `sizeMayDiffer: true` and the cached export size (when the
 *   cache row has the same `modifiedTime`), else the size of a fresh export, counted without
 *   keeping the bytes and then cached; a page exports `EXPORT_PARALLEL` at a time. The duplicate
 *   check runs on these listed names. A document that cannot be exported keeps its exported name
 *   (review C1): over the limit "export_too_large"; an export that still answers 5xx after the
 *   retries, or is refused (another 4xx, a per-file `downloadQuotaExceeded` or a 403 without a
 *   readable reason included), "export_failed" (review I2). Rate limits and the account-wide
 *   quotas `dailyLimitExceeded` / `quotaExceeded` (RateLimited for an export, with Retry-After),
 *   auth and network errors fail the listing step, which backs off and retries; one that
 *   outlasts the step's retries ends the run. An export that answers 404 is not taken as proof
 *   (C2 L-2, R20): the document is read once by id (`files.get`, `id,trashed`), and only a 404
 *   there or `trashed: true` (deleted or trashed since the page was listed) leaves it out of the
 *   listing; anything else answered makes it "export_failed", which keeps its path out of a
 *   mirror job's deletions.
 *   Resolution matches every item by its listed name only (review M3): a last segment
 *   `Report.docx` is the file of that name or a document `Report` of that kind (a document and
 *   such a file are `duplicate_name`), never a Doc titled "Report.docx" (that one is
 *   `Report.docx.docx`), and `write`, `copy` and `move` onto a document fail instead of making a
 *   twin. `stat` of `Report.docx` exports the document, holds the bytes in the instance
 *   (`HeldExports`, keyed by file id and version, within a byte budget), writes the size to the
 *   cache and returns it with `sizeMayDiffer: true`; `read` serves that buffer (or exports
 *   first), releasing each piece once it is served when it reads to the end. Over the limit is
 *   Fatal `export_too_large`. `delete` of any Google-native item and `move` of one are Fatal
 *   `native` (review I1). Other Google-native files ("native") stay unsupported and are never
 *   exported.
 * - Uploads: one resumable session per file (D12), through the aligned fragment sender
 *   (resumable.ts). `write` sends the whole file; multipart sends whole 256 KiB units per part and
 *   carries the rest, holding the final fragment back for `finishUpload`, which commits. A path
 *   with a file gets an update session on that file's id (it keeps its id); a free path a create
 *   session. Every `beginUpload` opens a new session: a session is never reused for another
 *   upload, so bytes it holds always belong to this upload's plan. The session URI from
 *   `Location` must be https://www.googleapis.com/… (checked when it is opened and every time a
 *   persisted session is used; nothing is sent otherwise) and carries the bearer token like every
 *   Drive request; no other URL from a response is ever fetched. A session Drive no longer knows
 *   (404/410) is NotFound("gdrive upload session expired").
 * - A create is checked after it commits (D20): the name is listed again, and with more than one
 *   exact match the smallest `(createdTime, id)` stays; when ours is not it, ours is removed and
 *   the operation fails Fatal `concurrent_create`. When the survivor holds exactly our bytes (its
 *   md5 is the one Drive answered for ours) the operation succeeds instead: a copy whose survivor
 *   holds the source's bytes (our own earlier copy whose answer was lost), and a write or upload
 *   whose survivor holds the bytes it sent (an earlier attempt of the same step, started again by
 *   the platform, that committed first). Never two live copies left by us, never other bytes kept
 *   silently: different or unknown bytes still fail. A completion answer that names no file
 *   cannot tell ours apart: with more than one match nothing is removed and the operation fails
 *   `duplicate_name`. Folders created by
 *   `mkdirs` are merged the same way (ours is removed when it is empty); a file of the folder's
 *   name that appeared meanwhile wins, and the folder fails "a file is in the way". A failed
 *   `write` cancels its session (best effort).
 * - `copy` (server-side `files.copy`) and `move` (rename and reparent) replace an existing target
 *   by removing it first (D11). `delete` moves to the trash (owner's decision 2) or, with
 *   `trash: false`, deletes permanently; a folder or a shortcut (`link`) is refused.
 * - Names (`encodeNames`, spec 2026-11-17 §5.3): off, a Drive name is the path segment itself,
 *   and a name holding "/" or named "." or ".." is unsupported "name". On, every name goes
 *   through NAME_CODECS.gdrive: `list` groups a page by the native listed name (duplicates are
 *   found exactly as off) and answers each as `toStandard(name)` ("2023/24" is `2023／24`, "." is
 *   `‛.`; an exported document's `<title>.<ext>` too), and every method takes standard paths:
 *   each segment Drive is asked for, and each name it creates or renames to, is
 *   `toNative(segment)`. Folder ids stay cached by standard path (a bijection of the native
 *   names); a native name is never joined with "/" and split again (it may hold "/"). Length
 *   limits are measured on the native names. The native name "" (standard `‛`) is refused
 *   ("gdrive names may not be empty"; a listed one is unsupported "name"): Drive may refuse it
 *   or store it as "Untitled", which would never be found again.
 * - The provider holds nothing open and defines no `close`.
 */
import {
  BODY_HEADERS_TIMEOUT_MS,
  boundedText,
  emptyStream,
  HEADERS_TIMEOUT_MS,
  hasUploadBytes,
  headersWithin,
  MAX_LISTING_BYTES,
  parseRetryAfter,
  sliceStream,
  withRetry,
  type RetryOptions,
  uncachedFetch,
  cacheModeFor,
} from "./http.js";
import {
  EXPORT_EXTS,
  EXPORT_PARALLEL,
  EXPORT_TOO_LARGE_CODE,
  HeldExports,
  MAX_EXPORT_BYTES,
  exportOf,
  exportTooLarge,
  mapLimit,
  readExport,
  streamExport,
  type ExportBytes,
  type ExportSizeCache,
} from "./gdrive-export.js";
import { boundedJson, jsonErrorCode, providerUrl } from "./json-http.js";
import { NAME_CODECS, type NameCodec } from "./name-codec.js";
import { sendAligned, sendFinal, type ResumableTarget } from "./resumable.js";
import { checkSize } from "./upload.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  RateLimited,
  Transient,
  isConnectFatal,
  type Capabilities,
  type Entry,
  type ListPage,
  type PartReceipt,
  type PartResult,
  type Provider,
  type ProviderNames,
  type ReadOptions,
  type UnsupportedName,
  type UploadHint,
  type UploadSession,
} from "./types.js";
import type { AccessTokens } from "../oauth/tokens.js";

export interface GdriveConfig {
  clientId: string;
  /** secret */
  clientSecret: string;
  /** secret */
  refreshToken: string;
  /** The connected account's email, shown in the UI only. */
  account: string;
  /** Drive `about.user.permissionId`: stable when the email changes; a reconnect must match it. */
  accountId: string;
  /**
   * Encode names this storage cannot hold (src/providers/name-codec.ts, set "gdrive"). absent =
   * false: a remote saved before this option existed.
   */
  encodeNames?: boolean;
}

export interface GdriveDeps {
  fetch?: typeof fetch;
  /** Backoff tuning for retried requests (tests pass a no-op sleep). */
  retry?: RetryOptions;
  tokens: AccessTokens;
  /** Deletions go to the trash (default true, owner's decision); false only in tests. */
  trash?: boolean;
  /** How long the best-effort session cancel after a failed `write` may take (default 10 s; tests shorten it). */
  cancelTimeoutMs?: number;
  /** Export sizes of Google documents (Task 10); without it Google-native files are never exported. */
  exportSizes?: ExportSizeCache;
  /** Bytes of exports the instance holds at most (default MAX_HELD_EXPORT_BYTES; tests lower it). */
  exportBudget?: number;
  /** The response-header timeouts (defaults HEADERS_TIMEOUT_MS and BODY_HEADERS_TIMEOUT_MS); tests only. */
  timeouts?: { headersMs?: number; bodyHeadersMs?: number };
}

/** Default of `GdriveDeps.cancelTimeoutMs`. */
const CANCEL_TIMEOUT_MS = 10_000;

/** The response-header timeouts (http.ts, R18), re-exported where Drive's tests read them. */
export { BODY_HEADERS_TIMEOUT_MS, HEADERS_TIMEOUT_MS } from "./http.js";

/**
 * `capabilities.caseSensitiveNames` of every Drive provider (D9): names that differ in case are
 * different files, and resolution matches exactly. Also read through `staticCapabilitiesOf`.
 */
export const GDRIVE_CASE_SENSITIVE_NAMES = true;

/** `capabilities.maxNameBytes` of every Google Drive provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts). */
export const GDRIVE_MAX_NAME_BYTES = 1000;

/** Drive's resumable upload unit: every request but the last is a multiple of it. */
export const GDRIVE_ALIGN = 256 * 1024;

const CAPABILITIES: Capabilities = {
  rangeRead: true,
  multipartUpload: true,
  fixedPartSize: false,
  minPartSize: 262_144,
  maxParts: 10_000,
  maxSingleUpload: 5 * 1024 ** 3,
  // Each request carries at most one 8 MiB fragment (GDRIVE_ALIGN × DEFAULT_FRAGMENT_UNITS).
  maxRequestBody: Number.MAX_SAFE_INTEGER,
  // Provisional: Drive documents no name or path limit, and none has been measured on a real account.
  maxNameBytes: GDRIVE_MAX_NAME_BYTES,
  maxPathBytes: 16_000,
  atomicMove: false,
  backslashInNames: true,
  caseSensitiveNames: GDRIVE_CASE_SENSITIVE_NAMES,
  uploadCarryBytes: 262_144,
  secretSession: true,
  restrictedNames: false,
  // 4, not 6: a page of documents runs up to EXPORT_PARALLEL exports of its own (R2).
  scanConcurrency: 4,
  // 3: the instance holds exports for at most three transfers (MAX_HELD_EXPORT_BYTES); folder
  // lookups and creations in flight are shared (`lookups`, `ensuring`) (plan 2026-11-23, R2).
  smallReads: 3,
  smallWrites: 3,
};

const API = "https://www.googleapis.com";
const API_HOST = "www.googleapis.com";
const GOOGLE = "application/vnd.google-apps.";
const FOLDER = `${GOOGLE}folder`;
const SHORTCUT = `${GOOGLE}shortcut`;
const ITEM_FIELDS = "id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,version,trashed,shortcutDetails";
const LIST_FIELDS = `nextPageToken,files(${ITEM_FIELDS})`;
/** Fields a create (session, folder, copy) answers with: enough for the D20 check (md5 for a file). */
const CREATED_FIELDS = "id,createdTime,md5Checksum";
/** Pages of one name's matches read at most; a name with more is Fatal. */
const MAX_RESOLVE_PAGES = 10;
/** Most bytes of an error body read for its reason. */
const ERROR_BODY_LIMIT = 16 * 1024;
/** Prefix of the upload sender's own errors (resumable.ts `op`). */
const UPLOAD_OP = "Google Drive upload";
/** Drive 403 reasons that mean "slow down", not "refused". */
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
/**
 * Drive 403 reasons of an account-wide usage limit (Google's documented 403 usage errors besides
 * the two rate limits; `sharingRateLimitExceeded` concerns sharing, which the app never does).
 * Fatal with the reason like any other 403 (D16), carrying Retry-After; an export turns them into
 * RateLimited (`accountQuota`), so a listing's step backs off instead of failing the run at once.
 */
const ACCOUNT_QUOTA_REASONS = new Set(["dailyLimitExceeded", "quotaExceeded"]);

const utf8 = new TextEncoder();
const NO_BYTES = new Uint8Array(0);

/** `\` → `\\`, `'` → `\'` for a `q` string literal. */
export function escapeQuery(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Maps a Drive response to a typed error, or null for 2xx (D16). `op` names the provider and
 * operation ("gdrive files.list"); the message adds the status and Drive's sanitised reason only.
 */
export async function classifyGdrive(res: Response, op: string): Promise<ProviderError | null> {
  const status = res.status;
  if (status >= 200 && status < 300) return null;
  let code: string | null = null;
  try {
    code = jsonErrorCode(await boundedText(res, op, ERROR_BODY_LIMIT));
  } catch {
    // A body that is too large or breaks off is worth no more than the status.
  }
  const message = `${op} failed: HTTP ${status}${code === null ? "" : ` (${code})`}`;
  const opts = code === null ? { status } : { status, code };
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  if (status < 400) return new Fatal(message, opts); // redirects are never followed, never success
  if (status === 429) return new RateLimited(message, retryAfterMs, opts);
  if (status === 403 && code !== null && RATE_LIMIT_REASONS.has(code)) return new RateLimited(message, retryAfterMs, opts);
  if (status === 403 && code !== null && ACCOUNT_QUOTA_REASONS.has(code)) return new Fatal(message, { ...opts, retryAfterMs });
  if (status === 401) return new AuthExpired(message, opts);
  if (status === 404) return new NotFound(message, opts);
  if (status >= 500 || status === 408) return new Transient(message, { ...opts, retryAfterMs });
  return new Fatal(message, opts); // other 403s (quota, permission) included: retrying cannot help
}

/** One Drive file resource, as `ITEM_FIELDS` selects it. Fields are checked where they are used. */
interface Item {
  id: string;
  name: string;
  mimeType: string;
  size?: unknown;
  md5Checksum?: unknown;
  modifiedTime?: unknown;
  createdTime?: unknown;
  version?: unknown;
  trashed?: unknown;
  shortcutDetails?: unknown;
}

/** A file a create answered with (`CREATED_FIELDS`). */
interface Created {
  id: string;
  createdTime?: unknown;
  /** Drive's md5 of the bytes it stored (a binary file only; absent stays absent). */
  md5Checksum?: unknown;
}

function asItem(v: unknown): Item | null {
  if (typeof v !== "object" || v === null) return null;
  const f = v as Record<string, unknown>;
  if (typeof f.id !== "string" || f.id === "" || typeof f.name !== "string" || typeof f.mimeType !== "string") return null;
  return f as unknown as Item;
}

function parseList(body: unknown, op: string): { files: Item[]; next: string | undefined } {
  const unexpected = () => new Fatal(`${op} returned an unexpected body`);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw unexpected();
  const b = body as { files?: unknown; nextPageToken?: unknown };
  const raw = b.files ?? [];
  if (!Array.isArray(raw)) throw unexpected();
  const files: Item[] = [];
  for (const v of raw) {
    const item = asItem(v);
    if (item === null) throw unexpected();
    files.push(item);
  }
  const next = typeof b.nextPageToken === "string" && b.nextPageToken !== "" ? b.nextPageToken : undefined;
  return { files, next };
}

function asCreated(v: unknown, op: string): Created {
  const f = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  if (f === null || typeof f.id !== "string" || f.id === "") throw new Fatal(`${op} returned an unexpected body`);
  return f.md5Checksum === undefined
    ? { id: f.id, createdTime: f.createdTime }
    : { id: f.id, createdTime: f.createdTime, md5Checksum: f.md5Checksum };
}

const isFolder = (i: Item) => i.mimeType === FOLDER;
const isShortcut = (i: Item) => i.mimeType === SHORTCUT;
/** Google-native (Docs, Forms, Sites…): no downloadable bytes. Folders and shortcuts are not. */
const isNative = (i: Item) => i.mimeType.startsWith(GOOGLE) && !isFolder(i) && !isShortcut(i);

function sizeOf(i: Item): number | null {
  if (typeof i.size !== "string" || !/^\d+$/.test(i.size)) return null;
  const n = Number(i.size);
  return Number.isSafeInteger(n) ? n : null;
}

function mtimeOf(i: Item): number | null {
  if (typeof i.modifiedTime !== "string") return null;
  const t = Date.parse(i.modifiedTime);
  return Number.isNaN(t) ? null : t;
}

function validatorOf(i: { md5Checksum?: unknown }): string | null {
  return typeof i.md5Checksum === "string" && /^[0-9A-Fa-f]{32}$/.test(i.md5Checksum) ? i.md5Checksum.toLowerCase() : null;
}

/**
 * The md5 of the bytes an upload's create stored, as Drive's completion answer gives it (never one
 * computed here), in the form `validatorOf` gives a listed survivor's; null without an answer or
 * without a valid md5 (D20 then fails concurrent_create as before).
 */
function sameBytes(file: Created | null): string | null {
  return file === null ? null : validatorOf(file);
}

/** Where an export of `i` is held: its id and version (a change makes a new key). */
function heldKey(i: Item): string {
  const version = typeof i.version === "string" ? i.version : typeof i.modifiedTime === "string" ? i.modifiedTime : "";
  return `${i.id}:${version}`;
}

/** What a listing knows of a document's export: its size, or why it has none. */
type ListedExport = number | "too_large" | "failed" | "gone";

/**
 * An export refused for an account-wide usage limit (ACCOUNT_QUOTA_REASONS) as RateLimited, with
 * Drive's Retry-After: the request is retried (withRetry), then the step backs off and retries,
 * and only a limit that outlasts the step's retries ends the run ("the scan step kept failing
 * (dailyLimitExceeded)"). Every other error is returned as it is.
 */
function accountQuota(e: unknown): unknown {
  if (!(e instanceof Fatal) || e.status !== 403 || e.code === null || !ACCOUNT_QUOTA_REASONS.has(e.code)) return e;
  return new RateLimited(e.message, e.retryAfterMs, { status: 403, code: e.code });
}

/**
 * An export error that makes the document an unsupported "export_failed" entry instead of failing
 * the listing (controller's ruling, review I2): an answer of HTTP 500 or more after the retries,
 * or a refusal no retry fixes (a 4xx other than 401 and 429; among them the per-file 403
 * `downloadQuotaExceeded` and a 403 whose reason cannot be read). Thrown instead, so the step
 * retries or the run ends: RateLimited (the rate limits and, from `accountQuota`, an account-wide
 * quota), AuthExpired, a connect failure, a network error or a broken body (no status), a 408.
 */
function exportFailed(e: unknown): boolean {
  if (!(e instanceof ProviderError) || e instanceof RateLimited || e instanceof AuthExpired || isConnectFatal(e)) return false;
  if (!e.retryable) return true;
  return e.status !== null && e.status >= 500;
}

function shortcutToFolder(i: Item): boolean {
  const d = i.shortcutDetails;
  return typeof d === "object" && d !== null && (d as { targetMimeType?: unknown }).targetMimeType === FOLDER;
}

/** A name the engine can hold as one path segment (with `encodeNames` off). */
const validName = (n: string) => n !== "" && n !== "." && n !== ".." && !n.includes("/");

/** `createdTime` in ms; one without a usable time sorts last (it never wins a D20 tie-break). */
function createdOf(c: { createdTime?: unknown }): number {
  const t = typeof c.createdTime === "string" ? Date.parse(c.createdTime) : Number.NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/** The item that stays when several share a name: the smallest `(createdTime, id)`. */
function survivor<T extends { id: string; createdTime?: unknown }>(items: T[]): T | undefined {
  let best: T | undefined;
  for (const x of items) {
    if (best === undefined) {
      best = x;
      continue;
    }
    const tx = createdOf(x);
    const tb = createdOf(best);
    if (tx < tb || (tx === tb && x.id < best.id)) best = x;
  }
  return best;
}

const duplicateName = () => new Fatal("gdrive: two items share a name in one folder", { code: "duplicate_name" });
const concurrentCreate = () =>
  new Fatal("gdrive: another writer created this file at the same time", { code: "concurrent_create" });
const isConcurrentCreate = (e: unknown): boolean => e instanceof Fatal && e.code === "concurrent_create";
const unusableSession = () => new Fatal(`${UPLOAD_OP}: the provider returned an unusable URL`);

/** A session URI Drive returned: https://www.googleapis.com/… only (no other host, port or credentials). */
function sessionUri(raw: unknown): string {
  const url = providerUrl(raw, UPLOAD_OP); // https (no credentials), or Fatal
  if (url.protocol !== "https:" || url.hostname !== API_HOST || url.port !== "") throw unusableSession();
  return raw as string;
}

const isPositiveCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

const parentOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** `dir` and one standard name, as a path (src/engine/paths.ts `joinRel`). */
const childPath = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);

/** What a persisted session holds besides `kind` and `path`. */
interface Session {
  uri: string;
  total: number;
  partSize: number;
  mode: "create" | "update";
  /** The folder a create session creates in (for the D20 check at finishUpload). */
  parentId: string;
}

/** An opened session and where it writes. */
interface Opened {
  uri: string;
  mode: "create" | "update";
  parentId: string;
}

/** What a completing session request answered with (the D20 check needs the new file). */
interface Done {
  file: Created | null;
}

interface Req {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  signal?: AbortSignal;
}

const JSON_TYPE = "application/json; charset=UTF-8";

const filesUrl = (params: Record<string, string>) => `${API}/drive/v3/files?${new URLSearchParams(params)}`;
const fileUrl = (id: string, params: Record<string, string>, suffix = "") =>
  `${API}/drive/v3/files/${encodeURIComponent(id)}${suffix}?${new URLSearchParams(params)}`;

class GdriveProvider implements Provider {
  readonly capabilities: Capabilities = { ...CAPABILITIES };
  /** Set only with `encodeNames` on: absent, names are stored as they are. */
  declare readonly names?: ProviderNames;
  /** NAME_CODECS.gdrive with `encodeNames` on, else null. */
  private readonly codec: NameCodec | null;
  private readonly send: (r: Request) => Promise<Response>;
  private readonly retryOpts: RetryOptions;
  private readonly tokens: AccessTokens;
  private readonly trash: boolean;
  private readonly cancelTimeoutMs: number;
  private readonly headersMs: number;
  private readonly bodyHeadersMs: number;
  /** Folder ids by path ("" is the `root` alias). */
  private readonly dirIds = new Map<string, string>();
  /** Folder lookups in flight, by path. */
  private readonly lookups = new Map<string, Promise<string | null>>();
  /** Folder creations (`mkdirs`) in flight, by path. */
  private readonly ensuring = new Map<string, Promise<string>>();
  /** Export sizes; undefined: Google documents are not exported. */
  private readonly exportSizes: ExportSizeCache | undefined;
  /** Exports made by `stat` (or a partial `read`) and not yet read to the end. */
  private readonly held: HeldExports;

  constructor(cfg: GdriveConfig, deps: GdriveDeps) {
    // The rule of `nameCodecOf` (registry.ts), which gdrive.ts cannot import (registry.ts imports it).
    this.codec = cfg.encodeNames === true ? NAME_CODECS.gdrive : null;
    if (this.codec !== null) {
      const codec = this.codec;
      this.names = Object.freeze({
        native: codec.toNative,
        display: codec.display,
        // Standard `‛` is the native "", which `segmentsOf` refuses (Fatal): the plan refuses it first.
        emptyNames: Object.freeze({
          storage: "Google Drive" as const,
          refuses: (path: string): boolean => path.split("/").some((s) => codec.toNative(s) === ""),
        }),
      });
    }
    this.send = uncachedFetch(deps.fetch); // no GET or HEAD through Cloudflare's cache
    this.retryOpts = deps.retry ?? {};
    this.tokens = deps.tokens;
    this.trash = deps.trash ?? true;
    this.cancelTimeoutMs = deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
    this.headersMs = deps.timeouts?.headersMs ?? HEADERS_TIMEOUT_MS;
    this.bodyHeadersMs = deps.timeouts?.bodyHeadersMs ?? BODY_HEADERS_TIMEOUT_MS;
    this.exportSizes = deps.exportSizes;
    this.held = new HeldExports(deps.exportBudget);
  }

  // ---------------------------------------------------------------------------- requests

  /** One request with the bearer token; a 401 rejects the token and sends once more with a new one. Not classified. */
  private async request(op: string, url: string, init: Req = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.tokens.get();
      const res = await this.sendOnce(op, url, init, token);
      if (res.status !== 401) return res;
      await res.body?.cancel().catch(() => {});
      this.tokens.reject(token);
      if (attempt > 0) throw new AuthExpired(`${op} failed: HTTP 401`, { status: 401 });
    }
  }

  /** One request, its headers awaited at most `headersMs` (`bodyHeadersMs` with upload bytes); see headersWithin. */
  private sendOnce(op: string, url: string, init: Req, token: string): Promise<Response> {
    const headers = new Headers(init.headers ?? {});
    headers.set("authorization", `Bearer ${token}`);
    const body = init.body ?? null;
    const ms = hasUploadBytes(body) ? this.bodyHeadersMs : this.headersMs;
    const method = init.method ?? "GET";
    // A caller's own signal (dropSession's) still aborts the request, beside the timer. no-store
    // on a GET or HEAD only (cacheModeFor).
    return headersWithin(op, ms, init.signal, (signal) =>
      this.send(new Request(url, { method, headers, body, redirect: "manual", ...cacheModeFor(method), signal })),
    );
  }

  /** A request whose non-2xx answer is thrown as a typed error. */
  private async call(op: string, url: string, init: Req = {}): Promise<Response> {
    const res = await this.request(op, url, init);
    const err = await classifyGdrive(res, op);
    if (err !== null) throw err;
    return res;
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /** A retried request answered with JSON, read bounded. */
  private json<T>(op: string, url: string, init: Req = {}, max?: number): Promise<T> {
    return this.retry(async () => boundedJson<T>(await this.call(op, url, init), op, max));
  }

  /**
   * Runs `fn`; when Drive answers 404 for an id inside it (a cached folder that is gone), forgets
   * every cached id and runs it once more. Only for operations without a consumed body.
   */
  private async fresh<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof NotFound) || e.status !== 404) throw e;
      this.dirIds.clear();
      return fn();
    }
  }

  /** Forgets the cached ids of `path` and everything under it. */
  private forget(path: string): void {
    for (const p of this.dirIds.keys()) if (p === path || p.startsWith(`${path}/`)) this.dirIds.delete(p);
  }

  // ---------------------------------------------------------------------------- resolution

  /**
   * The engine path's segments as Drive names them (with `encodeNames` on, each `toNative`);
   * Fatal for empty, "." or ".." segments and over-long paths (on: measured on the native names).
   */
  private segmentsOf(path: string): string[] {
    if (path === "") return [];
    const codec = this.codec;
    if (codec !== null) return this.nativeSegmentsOf(path, codec);
    if (utf8.encode(path).length > CAPABILITIES.maxPathBytes) throw new Fatal("gdrive path is too long");
    const segments = path.split("/");
    for (const s of segments) {
      if (s === "" || s === "." || s === "..") throw new Fatal("gdrive paths may not contain empty, '.' or '..' segments");
      if (utf8.encode(s).length > CAPABILITIES.maxNameBytes) throw new Fatal("gdrive name is too long");
    }
    return segments;
  }

  /** `segmentsOf` with `encodeNames` on: standard segments checked as off, limits on the native names. */
  private nativeSegmentsOf(path: string, codec: NameCodec): string[] {
    const segments = path.split("/");
    for (const s of segments) {
      if (s === "" || s === "." || s === "..") throw new Fatal("gdrive paths may not contain empty, '.' or '..' segments");
    }
    const native = segments.map((s) => codec.toNative(s));
    // Standard `‛` is the native "": Drive may refuse an empty name or store it as "Untitled", so
    // it could never be found again (a silent non-round-trip, and a new copy every run).
    if (native.some((n) => n === "")) throw new Fatal("gdrive names may not be empty");
    // The native path as Drive would show it: its names and one byte per separator.
    let pathBytes = native.length - 1;
    for (const n of native) {
      const bytes = utf8.encode(n).length;
      if (bytes > CAPABILITIES.maxNameBytes) throw new Fatal("gdrive name is too long");
      pathBytes += bytes;
    }
    if (pathBytes > CAPABILITIES.maxPathBytes) throw new Fatal("gdrive path is too long");
    return native;
  }

  /** The name Drive holds for the last segment of a (checked) standard path. */
  private leaf(path: string): string {
    const name = nameOf(path);
    return this.codec === null ? name : this.codec.toNative(name);
  }

  /** A non-empty path, checked. */
  private filePath(path: string, op: string): void {
    if (path === "") throw new Fatal(`gdrive ${op}: the path is empty`);
    this.segmentsOf(path);
  }

  /**
   * Every untrashed item of `parentId` the listing shows as `name` (`listedName`, review M3): files,
   * folders and the Google types that are not exported by their own name, and, when documents are
   * exported, documents only by their exported name ("Report" for a Doc when `name` is
   * "Report.docx"; a Doc titled "Report.docx" is "Report.docx.docx", never "Report.docx").
   */
  private async matches(parentId: string, name: string): Promise<Item[]> {
    const out = (await this.named(parentId, name)).filter((f) => this.listedName(f) === name);
    const dot = name.lastIndexOf(".");
    if (this.exportSizes !== undefined && dot > 0 && EXPORT_EXTS.has(name.slice(dot + 1))) {
      for (const f of await this.named(parentId, name.slice(0, dot))) {
        if (this.listedName(f) === name) out.push(f);
      }
    }
    return out;
  }

  /** Every untrashed item of `parentId` named exactly `name` (all pages, at most MAX_RESOLVE_PAGES). */
  private async named(parentId: string, name: string): Promise<Item[]> {
    const op = "gdrive files.list";
    const q = `'${escapeQuery(parentId)}' in parents and name = '${escapeQuery(name)}' and trashed = false`;
    const out: Item[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_RESOLVE_PAGES; page++) {
      const params: Record<string, string> = { q, fields: LIST_FIELDS, pageSize: "100", spaces: "drive", corpora: "user" };
      if (pageToken !== undefined) params.pageToken = pageToken;
      const { files, next } = parseList(await this.json<unknown>(op, filesUrl(params), {}, MAX_LISTING_BYTES), op);
      // Drive's `name =` folds case; a trashed match is dropped again in case the filter slipped.
      for (const f of files) if (f.name === name && f.trashed !== true) out.push(f);
      if (next === undefined) return out;
      pageToken = next;
    }
    throw new Fatal("gdrive files.list: too many items match one name");
  }

  /** The one item of `parentId` named exactly `name`, or null; Fatal duplicate_name for more. */
  private async child(parentId: string, name: string): Promise<Item | null> {
    const found = await this.matches(parentId, name);
    if (found.length > 1) throw duplicateName();
    return found[0] ?? null;
  }

  /** The id of the folder at `path` ("root" for ""), or null when there is none (or a file is there). */
  private folderId(path: string): Promise<string | null> {
    if (path === "") return Promise.resolve("root");
    const hit = this.dirIds.get(path);
    if (hit !== undefined) return Promise.resolve(hit);
    const pending = this.lookups.get(path);
    if (pending !== undefined) return pending;
    const p = (async () => {
      const parent = await this.folderId(parentOf(path));
      if (parent === null) return null;
      const item = await this.child(parent, this.leaf(path));
      if (item === null || !isFolder(item)) return null;
      this.dirIds.set(path, item.id);
      return item.id;
    })();
    this.lookups.set(path, p);
    const clear = () => {
      if (this.lookups.get(path) === p) this.lookups.delete(path);
    };
    p.then(clear, clear);
    return p;
  }

  /** The item at a non-empty `path` (its last segment listed fresh) and its folder's id. */
  private async locate(path: string): Promise<{ parentId: string | null; item: Item | null }> {
    const parentId = await this.folderId(parentOf(path));
    if (parentId === null) return { parentId: null, item: null };
    const item = await this.child(parentId, this.leaf(path));
    if (item !== null && isFolder(item)) this.dirIds.set(path, item.id);
    return { parentId, item };
  }

  /** Fatal unless `item` is a file with bytes (not a shortcut, not a Google-native document). */
  private requireFile(item: Item, op: string): void {
    if (isShortcut(item)) throw new Fatal(`gdrive ${op}: the path is a shortcut`, { code: "link" });
    if (isNative(item)) throw new Fatal(`gdrive ${op}: a Google document has no downloadable form`, { code: "native" });
  }

  /** The folder at `path`, created with its missing parents; in-flight creations are shared. */
  private ensureDir(path: string): Promise<string> {
    if (path === "") return Promise.resolve("root");
    const hit = this.dirIds.get(path);
    if (hit !== undefined) return Promise.resolve(hit);
    const pending = this.ensuring.get(path);
    if (pending !== undefined) return pending;
    const p = (async () => {
      const parentId = await this.ensureDir(parentOf(path));
      const name = this.leaf(path);
      const found = await this.child(parentId, name);
      let id: string;
      if (found !== null) {
        if (!isFolder(found)) throw new Fatal("gdrive mkdirs: a file is in the way", { code: "not_a_folder" });
        id = found.id;
      } else {
        id = await this.createFolder(parentId, name);
      }
      this.dirIds.set(path, id);
      return id;
    })();
    this.ensuring.set(path, p);
    const clear = () => {
      if (this.ensuring.get(path) === p) this.ensuring.delete(path);
    };
    p.then(clear, clear);
    return p;
  }

  /**
   * Creates the folder `name` in `parentId`, then lists the name again: when another client
   * created one at the same time, the smallest `(createdTime, id)` stays and ours is removed if
   * it is still empty (a non-empty twin is Fatal duplicate_name). An item of that name that is not
   * a folder (a file `a` our own batch committed while `a/b` needed the folder `a`; the lookup
   * before the create saw nothing) wins too: ours is removed when empty and the caller fails "a
   * file is in the way" (final review B M-2), so the two never stay as twins.
   */
  private async createFolder(parentId: string, name: string): Promise<string> {
    const op = "gdrive create folder";
    const created = asCreated(
      await this.json<unknown>(op, filesUrl({ fields: CREATED_FIELDS }), {
        method: "POST",
        headers: { "content-type": JSON_TYPE },
        body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
      }),
      op,
    );
    const named = await this.matches(parentId, name);
    if (named.some((f) => !isFolder(f))) {
      if (!(await this.isEmpty(created.id))) throw duplicateName();
      await this.remove(created.id);
      throw new Fatal("gdrive mkdirs: a file is in the way", { code: "not_a_folder" });
    }
    const folders = named.filter(isFolder);
    const all: Created[] = folders.some((f) => f.id === created.id) ? folders : [...folders, created];
    const keep = survivor(all) ?? created;
    if (keep.id === created.id) return created.id;
    if (!(await this.isEmpty(created.id))) throw duplicateName();
    await this.remove(created.id);
    return keep.id;
  }

  private async isEmpty(folderId: string): Promise<boolean> {
    const op = "gdrive files.list";
    const q = `'${escapeQuery(folderId)}' in parents and trashed = false`;
    const body = await this.json<unknown>(op, filesUrl({ q, fields: "files(id)", pageSize: "1", spaces: "drive", corpora: "user" }));
    const files = (body as { files?: unknown } | null)?.files;
    return Array.isArray(files) && files.length === 0;
  }

  /** Trashes (or, with `trash: false`, deletes) the item `id`; one that is gone already is success. */
  private async remove(id: string): Promise<void> {
    const op = this.trash ? "gdrive trash" : "gdrive delete";
    try {
      await this.retry(async () => {
        const res = this.trash
          ? await this.call(op, fileUrl(id, { fields: "id" }), {
              method: "PATCH",
              headers: { "content-type": JSON_TYPE },
              body: JSON.stringify({ trashed: true }),
            })
          : await this.call(op, fileUrl(id, {}), { method: "DELETE" });
        await res.body?.cancel().catch(() => {});
      });
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
  }

  /**
   * D20: after a create committed in `parentId`, lists `name` again. With more than one exact
   * match the smallest `(createdTime, id)` stays; when ours is not it, ours is removed and the
   * operation fails concurrent_create.
   * - `ours` null (the completion answer named no file): the listing decides. One match can only
   *   be ours; more cannot be told apart, so nothing is removed and the operation fails
   *   duplicate_name (two live files of the name stay, as Drive allows). None yet
   *   is Transient: the retry asks the session again (it answers with the file) or the listing
   *   has caught up.
   * - Ours not listed: it is read by id. Gone or in the trash (a retried finish after losing, the
   *   survivor removed since) fails, unless the survivor holds exactly `sameAs` (a finish retried
   *   after a success below); otherwise the listing has not caught up and ours still counts.
   * - `sameAs`: the md5 of the bytes ours holds (copy: the source's; write and finishUpload: the
   *   md5 Drive answered for ours, `sameBytes`). When the survivor holds exactly those bytes (our
   *   own copy whose answer was lost and that was then sent again, or an earlier attempt of the
   *   same step that committed first), ours is removed and the operation succeeds. Null (no md5
   *   known) or other bytes: concurrent_create.
   */
  private async checkCreated(
    parentId: string,
    name: string,
    ours: Created | null,
    sameAs: string | null = null,
  ): Promise<void> {
    const found = await this.matches(parentId, name);
    if (ours === null) {
      if (found.length === 1) return;
      if (found.length === 0) throw new Transient("gdrive: the new file is not listed yet");
      throw duplicateName();
    }
    const listed = found.find((f) => f.id === ours.id);
    let mine: Created;
    try {
      mine = listed ?? (await this.unlisted(ours.id));
    } catch (e) {
      // Ours gone or in the trash, as an earlier finish of this session left it when the copy that
      // stays held exactly its bytes (a step started again after that success): still a success.
      const stays = survivor(found);
      if (isConcurrentCreate(e) && sameAs !== null && stays !== undefined && validatorOf(stays) === sameAs) return;
      throw e;
    }
    const all: Created[] = listed !== undefined ? found : [...found, mine];
    if (all.length <= 1) return;
    const keep = survivor(all);
    if (keep === undefined || keep.id === mine.id) return;
    await this.remove(mine.id);
    const winner = found.find((f) => f.id === keep.id);
    if (sameAs !== null && winner !== undefined && validatorOf(winner) === sameAs) return;
    throw concurrentCreate();
  }

  /** Our created file, which the listing did not show: concurrent_create when it is gone or trashed. */
  private async unlisted(id: string): Promise<Item> {
    const op = "gdrive files.get";
    let item: Item | null;
    try {
      item = asItem(await this.json<unknown>(op, fileUrl(id, { fields: ITEM_FIELDS })));
    } catch (e) {
      if (e instanceof NotFound) throw concurrentCreate();
      throw e;
    }
    if (item === null) throw new Fatal(`${op} returned an unexpected body`);
    if (item.trashed === true) throw concurrentCreate();
    return item;
  }

  /**
   * Best-effort cancel of a session that will not be used again (an unused one expires after a
   * week). One attempt, given up after `cancelTimeoutMs` (the request is aborted then), so a hung
   * DELETE never delays the error that ended the upload.
   */
  private async dropSession(uri: string): Promise<void> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve();
      }, this.cancelTimeoutMs);
    });
    const attempt = (async () => {
      try {
        const res = await this.request("gdrive upload cancel", sessionUri(uri), { method: "DELETE", signal: abort.signal });
        await res.body?.cancel().catch(() => {});
      } catch {
        // Best effort: the error that ended the upload is what matters.
      }
    })();
    try {
      await Promise.race([attempt, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------- upload sessions

  /** Opens a resumable session for `path` (an update of the file there, or a create). */
  private async open(path: string, total: number): Promise<Opened> {
    const parentId = await this.ensureDir(parentOf(path));
    const name = this.leaf(path);
    const item = await this.child(parentId, name);
    const query = new URLSearchParams({ uploadType: "resumable", fields: CREATED_FIELDS });
    if (item !== null) {
      if (isFolder(item)) throw new Fatal("gdrive upload: a folder is in the way", { code: "not_a_file" });
      this.requireFile(item, "upload");
      const url = `${API}/upload/drive/v3/files/${encodeURIComponent(item.id)}?${query}`;
      return { uri: await this.openSession("PATCH", url, "{}", total), mode: "update", parentId };
    }
    const url = `${API}/upload/drive/v3/files?${query}`;
    return { uri: await this.openSession("POST", url, JSON.stringify({ name, parents: [parentId] }), total), mode: "create", parentId };
  }

  private openSession(method: string, url: string, meta: string, total: number): Promise<string> {
    const op = "gdrive upload start";
    return this.retry(async () => {
      const res = await this.call(op, url, {
        method,
        headers: { "content-type": JSON_TYPE, "x-upload-content-length": String(total) },
        body: meta,
      });
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      return sessionUri(location);
    });
  }

  /** The persisted session's fields, checked (its URI pinned to Drive) before anything is sent. */
  private sessionOf(s: UploadSession, op: string): Session {
    if (s.kind !== "gdrive") throw new Fatal(`gdrive ${op}: not a Google Drive upload session`);
    const { uri, total, partSize, mode, parentId } = s;
    if (uri === undefined) throw new Fatal(`gdrive ${op}: the upload session has no URI`);
    const checked = sessionUri(uri);
    if (!isPositiveCount(total) || !isPositiveCount(partSize) || (mode !== "create" && mode !== "update")) {
      throw new Fatal(`gdrive ${op}: the upload session is invalid`);
    }
    if (typeof parentId !== "string" || parentId === "") throw new Fatal(`gdrive ${op}: the upload session is invalid`);
    return { uri: checked, total, partSize, mode, parentId };
  }

  /** The session as the fragment sender sees it; a completing answer's file lands in `done`. */
  private target(uri: string, total: number, done: Done): ResumableTarget {
    const status = `bytes */${total}`;
    return {
      committed: () => this.sessionPut(uri, status, NO_BYTES, done),
      send: (start, bytes, sum) =>
        bytes.length === 0
          ? this.sessionPut(uri, `bytes */${sum}`, NO_BYTES, done)
          : // No copy needed: `new Request` copies the body bytes, and the sender awaits this call
            // before it reuses its buffer.
            this.sessionPut(uri, `bytes ${start}-${start + bytes.length - 1}/${sum}`, bytes, done),
    };
  }

  /** One PUT on the session URI: 308 → the bytes it holds (`Range` end + 1, 0 without); 200/201 → "done". */
  private async sessionPut(uri: string, range: string, body: Uint8Array, done: Done): Promise<number | "done"> {
    const op = "gdrive upload";
    const res = await this.request(op, uri, {
      method: "PUT",
      headers: { "content-range": range, "content-length": String(body.length) },
      body,
    });
    if (res.status === 308) {
      const held = res.headers.get("range");
      await res.body?.cancel().catch(() => {});
      if (held === null) return 0;
      const m = /^bytes=0-(\d+)$/.exec(held.trim());
      if (m === null) throw new Fatal(`${op}: the session answered an invalid range`);
      return Number(m[1]) + 1;
    }
    if (res.status === 200 || res.status === 201) {
      try {
        done.file = asCreated(await boundedJson<unknown>(res, op), op);
      } catch {
        // Only a create needs the file; without it checkCreated falls back to the listing.
      }
      return "done";
    }
    if (res.status === 404 || res.status === 410) {
      await res.body?.cancel().catch(() => {});
      throw new NotFound("gdrive upload session expired", { status: res.status });
    }
    throw (await classifyGdrive(res, op)) ?? new Fatal(`${op} failed: HTTP ${res.status}`, { status: res.status });
  }

  // ---------------------------------------------------------------------------- Google documents

  /** The export of `i` when this instance exports documents and `i` is one of an exportable kind. */
  private exportable(i: Item): { mime: string; ext: string } | undefined {
    return this.exportSizes !== undefined && isNative(i) ? exportOf(i.mimeType) : undefined;
  }

  /** The name `i` is listed under: the exported name of a document, else its own. */
  private listedName(i: Item): string {
    const e = this.exportable(i);
    return e === undefined ? i.name : `${i.name}.${e.ext}`;
  }

  /** One export of `item` (retried), kept or only counted; Drive's own size refusal is export_too_large. */
  private async exportBytes(item: Item, exp: { mime: string }, keep: boolean): Promise<ExportBytes> {
    const op = "gdrive export";
    try {
      return await this.retry(async () => {
        try {
          return await readExport(await this.call(op, fileUrl(item.id, { mimeType: exp.mime }, "/export")), op, keep);
        } catch (e) {
          throw accountQuota(e);
        }
      });
    } catch (e) {
      if (e instanceof Fatal && e.code === "exportSizeLimitExceeded") throw exportTooLarge();
      throw e;
    }
  }

  /** An export to keep or serve: counted against the instance's budget while it downloads. */
  private async exportCounted(item: Item, exp: { mime: string }): Promise<ExportBytes> {
    const done = this.held.reserve();
    try {
      return await this.exportBytes(item, exp, true);
    } finally {
      done();
    }
  }

  /**
   * A listed document's export size: the cached one while `modifiedTime` is unchanged, else a
   * fresh export's (counted, not kept), then cached; a size over the limit is cached too, so a
   * document too large is not downloaded again by every listing.
   */
  private async listedSize(item: Item, exp: { mime: string }): Promise<ListedExport> {
    const cache = this.exportSizes!;
    const modified = typeof item.modifiedTime === "string" ? item.modifiedTime : null;
    if (modified !== null) {
      const hit = await cache.get(item.id);
      if (hit !== null && hit.modifiedTime === modified) return hit.size > MAX_EXPORT_BYTES ? "too_large" : hit.size;
    }
    let size: number;
    try {
      size = (await this.exportBytes(item, exp, false)).size;
    } catch (e) {
      if (e instanceof Fatal && e.code === EXPORT_TOO_LARGE_CODE) {
        if (modified !== null) await cache.put(item.id, modified, MAX_EXPORT_BYTES + 1);
        return "too_large";
      }
      if (e instanceof NotFound) return this.afterExportNotFound(item);
      if (exportFailed(e)) return "failed";
      throw e;
    }
    if (modified !== null) await cache.put(item.id, modified, size);
    return size;
  }

  /**
   * An export answered 404 (C2 L-2, R20). Drive's 404 is not proof that the document is gone (it
   * may answer so for a passing inconsistency or some access states), and a document left out of
   * a listing is, for a mirror job, a deleted source file whose copy may be deleted. One
   * `files.get` (`id,trashed`) decides: a 404 there, or `trashed: true`, is "gone" (deleted or
   * trashed since the page was listed: not listed); anything else answered is "failed" (an
   * "export_failed" entry, which keeps the path out of mirror deletions). What fails the listing
   * on an export (RateLimited, an account-wide quota, auth, network) is thrown the same way here.
   */
  private async afterExportNotFound(item: Item): Promise<"gone" | "failed"> {
    const op = "gdrive files.get";
    let body: unknown;
    try {
      body = await this.retry(async () => {
        try {
          return await boundedJson<unknown>(await this.call(op, fileUrl(item.id, { fields: "id,trashed" })), op);
        } catch (e) {
          throw accountQuota(e);
        }
      });
    } catch (e) {
      if (e instanceof NotFound) return "gone";
      if (exportFailed(e)) return "failed";
      throw e;
    }
    const found = typeof body === "object" && body !== null ? (body as { trashed?: unknown }) : null;
    return found?.trashed === true ? "gone" : "failed";
  }

  /** `stat` of a document at its exported name: the export, held for `read` (D19), and its size cached. */
  private async statExported(path: string, item: Item, exp: { mime: string }): Promise<Entry> {
    const key = heldKey(item);
    let bytes = this.held.get(key);
    if (bytes === undefined) {
      bytes = await this.exportCounted(item, exp);
      this.held.keep(key, bytes);
      if (typeof item.modifiedTime === "string") await this.exportSizes!.put(item.id, item.modifiedTime, bytes.size);
    }
    return { path, size: bytes.size, mtime: mtimeOf(item), isDir: false, validator: null, sizeMayDiffer: true };
  }

  /**
   * `read` of a document at its exported name: from the held export, or a new one. A read to the
   * end takes the export out of the instance; the stream then owns it and releases each piece,
   * and its share of the budget, once the piece is served (review M1). A partial read leaves it
   * held for the next range. Such a partial stream is not counted on its own: if its export is
   * evicted meanwhile, the bytes live on uncounted until the stream ends (review M2). Only a
   * multipart part reads partially, one range per part step, so that is at most one export.
   */
  private async readExported(
    item: Item,
    exp: { mime: string },
    range: { start: number; end: number } | undefined,
  ): Promise<ReadableStream<Uint8Array>> {
    const key = heldKey(item);
    const toEnd = (b: ExportBytes) => range === undefined || range.end >= b.size;
    const serve = (b: ExportBytes, counted: boolean) => {
      const start = Math.min(range?.start ?? 0, b.size);
      const end = Math.min(range?.end ?? b.size, b.size);
      return streamExport(b, start, end, counted ? (n) => this.held.release(n) : undefined);
    };
    const kept = this.held.get(key);
    if (kept !== undefined) {
      if (!toEnd(kept)) return serve(kept, false);
      this.held.take(key);
      return serve(kept, true);
    }
    const fresh = await this.exportCounted(item, exp);
    if (!toEnd(fresh)) {
      this.held.keep(key, fresh);
      return serve(fresh, false);
    }
    this.held.admit(fresh.size);
    return serve(fresh, true);
  }

  /** One listing page as the engine sees it (see the module comment, "Listing" and "Google documents"). */
  private async pageOf(dir: string, files: Item[], cursor: string | undefined): Promise<ListPage> {
    const byName = new Map<string, Item[]>();
    for (const f of files) {
      if (f.trashed === true) continue;
      const name = this.listedName(f);
      const group = byName.get(name);
      if (group === undefined) byName.set(name, [f]);
      else group.push(f);
    }
    const entries: Entry[] = [];
    const unsupported: UnsupportedName[] = [];
    const documents: { path: string; item: Item; exp: { mime: string } }[] = [];
    const codec = this.codec;
    for (const [name, items] of byName) {
      // With `encodeNames` on, every native name has a standard form: only "" is refused for its name.
      // An empty name (never expected from Drive) stays unsupported: its standard `‛` is refused.
      const path = codec === null ? (dir === "" ? name : `${dir}/${name}`) : childPath(dir, codec.toStandard(name));
      if (codec === null ? !validName(name) : name === "") {
        // The option (off) would carry any name but the empty one.
        const encodable = codec === null && name !== "";
        for (const i of items) unsupported.push({ path, isDir: isFolder(i), reason: "name", ...(encodable ? { encodable: true as const } : {}) });
        continue;
      }
      if (items.length > 1) {
        // A folder among them: every one is a folder to the scan, so mirror deletions under it stop.
        const isDir = items.some(isFolder);
        for (let n = 0; n < items.length; n++) unsupported.push({ path, isDir, reason: "duplicate" });
        continue;
      }
      const i = items[0]!;
      const exp = this.exportable(i);
      if (isFolder(i)) entries.push({ path, size: 0, mtime: mtimeOf(i), isDir: true, validator: null });
      else if (isShortcut(i)) unsupported.push({ path, isDir: shortcutToFolder(i), reason: "link" });
      else if (exp !== undefined) documents.push({ path, item: i, exp });
      else if (isNative(i)) unsupported.push({ path, isDir: false, reason: "native" });
      else {
        const size = sizeOf(i);
        if (size === null) unsupported.push({ path, isDir: false, reason: "size" });
        else entries.push({ path, size, mtime: mtimeOf(i), isDir: false, validator: validatorOf(i) });
      }
    }
    const sizes = await mapLimit(documents, EXPORT_PARALLEL, (d) => this.listedSize(d.item, d.exp));
    documents.forEach(({ path, item }, k) => {
      const size = sizes[k]!;
      if (typeof size === "number") {
        entries.push({ path, size, mtime: mtimeOf(item), isDir: false, validator: null, sizeMayDiffer: true });
      } else if (size === "too_large") {
        unsupported.push({ path, isDir: false, reason: "export_too_large" });
      } else if (size === "failed") {
        unsupported.push({ path, isDir: false, reason: "export_failed" });
      }
      // "gone": its export answered 404 and so did files.get (or it is in the trash): deleted or
      // trashed since the page was listed, so not listed (afterExportNotFound).
    });
    return {
      entries,
      ...(cursor === undefined ? {} : { cursor }),
      ...(unsupported.length > 0 ? { unsupported } : {}),
    };
  }

  // ---------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      const about = await this.json<{ user?: { permissionId?: unknown } } | null>(
        "gdrive about",
        `${API}/drive/v3/about?${new URLSearchParams({ fields: "user(emailAddress,permissionId)" })}`,
      );
      if (typeof about?.user?.permissionId !== "string") {
        return { ok: false, detail: "Google Drive answered unexpectedly — try again later" };
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof AuthExpired) return { ok: false, detail: "Google access was revoked or expired — reconnect" };
      if (e instanceof ProviderError && e.retryable) return { ok: false, detail: "Google Drive is not answering — try again later" };
      return { ok: false, detail: "Google Drive refused the request — check the app's access" };
    }
  }

  /** The request of `testConnection` (`about`, the user's ids only), its errors as they are. */
  async checkAccess(): Promise<void> {
    await this.json<unknown>("gdrive about", `${API}/drive/v3/about?${new URLSearchParams({ fields: "user(permissionId)" })}`);
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    const op = "gdrive files.list";
    this.segmentsOf(dir);
    return this.fresh(async () => {
      const id = await this.folderId(dir);
      if (id === null) throw new NotFound(`${op} failed: the folder does not exist`);
      const params: Record<string, string> = {
        q: `'${escapeQuery(id)}' in parents and trashed = false`,
        fields: LIST_FIELDS,
        pageSize: "1000",
        orderBy: "name",
        spaces: "drive",
        corpora: "user",
      };
      if (cursor !== undefined) params.pageToken = cursor;
      const { files, next } = parseList(await this.json<unknown>(op, filesUrl(params), {}, MAX_LISTING_BYTES), op);
      return this.pageOf(dir, files, next);
    });
  }

  async stat(path: string): Promise<Entry | null> {
    this.filePath(path, "stat");
    return this.fresh(async () => {
      const { item } = await this.locate(path);
      if (item === null) return null;
      const mtime = mtimeOf(item);
      if (isFolder(item)) return { path, size: 0, mtime, isDir: true, validator: null };
      // A document is found at its exported name only (`matches`).
      const exp = this.exportable(item);
      if (exp !== undefined) return this.statExported(path, item, exp);
      this.requireFile(item, "stat");
      const size = sizeOf(item);
      if (size === null) throw new Fatal("gdrive stat: the file has no valid size");
      return { path, size, mtime, isDir: false, validator: validatorOf(item) };
    });
  }

  async read(path: string, range?: { start: number; end: number }, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>> {
    const op = "gdrive download";
    this.filePath(path, "read");
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal("gdrive read range is invalid");
      }
    }
    return this.fresh(async () => {
      // The last segment is listed fresh: its md5 is the file's current one.
      const { item } = await this.locate(path);
      if (item === null) throw new NotFound(`${op} failed: the file does not exist`);
      if (isFolder(item)) throw new Fatal("gdrive read: the path is a folder");
      // A document is found at its exported name only (`matches`).
      const doc = this.exportable(item);
      if (doc === undefined) this.requireFile(item, "read");
      if (opts?.ifMatch !== undefined && validatorOf(item) !== opts.ifMatch) {
        throw new PreconditionFailed("gdrive read: the file changed");
      }
      if (range !== undefined && range.end === range.start) return emptyStream();
      if (doc !== undefined) return this.readExported(item, doc, range);
      // A ranged read must be byte ranges of the stored file, not of a compressed representation.
      const headers: Record<string, string> = range ? { range: `bytes=${range.start}-${range.end - 1}`, "accept-encoding": "identity" } : {};
      const res = await this.retry(() => this.call(op, fileUrl(item.id, { alt: "media" }), { headers }));
      const body = res.body ?? emptyStream();
      if (range === undefined) return body;
      if (res.status === 206) {
        const cr = /^bytes (\d+)-(\d+)\//.exec(res.headers.get("content-range") ?? "");
        if (cr === null || Number(cr[1]) !== range.start) {
          await body.cancel().catch(() => {});
          throw new Fatal(`${op} returned a different range than requested`);
        }
        return sliceStream(body, 0, range.end - range.start, op); // never more than asked for
      }
      return sliceStream(body, range.start, range.end - range.start, op); // Range ignored: cut it here
    });
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    let opened: Opened;
    try {
      this.filePath(path, "write");
      checkSize(size, CAPABILITIES.maxSingleUpload, "gdrive write");
      opened = await this.fresh(() => this.open(path, size));
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const done: Done = { file: null };
    try {
      await sendAligned(this.target(opened.uri, size, done), {
        align: GDRIVE_ALIGN,
        total: size,
        start: 0,
        body,
        size,
        commit: true,
        retry: this.retryOpts,
        op: UPLOAD_OP,
      });
    } catch (e) {
      // The body is consumed: this session is never used again.
      await this.dropSession(opened.uri);
      throw e;
    }
    if (opened.mode === "create") await this.checkCreated(opened.parentId, this.leaf(path), done.file, sameBytes(done.file));
  }

  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    if (hint === undefined || !isPositiveCount(hint.partSize) || !isPositiveCount(hint.totalSize)) {
      throw new Fatal("gdrive beginUpload: the part size and total size are required");
    }
    const { partSize, totalSize } = hint;
    this.filePath(path, "beginUpload");
    // A new session every time: one is never reused for another upload (or another plan).
    const o = await this.fresh(() => this.open(path, totalSize));
    return { kind: "gdrive", path, uri: o.uri, total: totalSize, partSize, mode: o.mode, parentId: o.parentId };
  }

  async uploadPart(
    s: UploadSession,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
    carry?: Uint8Array,
  ): Promise<PartResult> {
    let session: Session;
    try {
      session = this.sessionOf(s, "uploadPart");
      if (!isPositiveCount(partNumber)) throw new Fatal("gdrive uploadPart: the part number is invalid");
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const start = (partNumber - 1) * session.partSize;
    const { unsent } = await sendAligned(this.target(session.uri, session.total, { file: null }), {
      align: GDRIVE_ALIGN,
      total: session.total,
      start,
      ...(carry === undefined ? {} : { carry }),
      body,
      size,
      commit: false,
      retry: this.retryOpts,
      op: UPLOAD_OP,
    });
    return { partNumber, etag: String(start + size), carry: unsent };
  }

  async finishUpload(s: UploadSession, _parts: PartReceipt[], carry?: Uint8Array): Promise<void> {
    const session = this.sessionOf(s, "finishUpload");
    const done: Done = { file: null };
    await sendFinal(this.target(session.uri, session.total, done), {
      total: session.total,
      carry: carry ?? NO_BYTES,
      retry: this.retryOpts,
      op: UPLOAD_OP,
    });
    if (session.mode === "create") await this.checkCreated(session.parentId, this.leaf(s.path), done.file, sameBytes(done.file));
  }

  /** DELETE on the session URI (404/410/499 are success). A session without its URI (only the stub survived) is nothing to abort. */
  async abortUpload(s: UploadSession): Promise<void> {
    if (s.uri === undefined) return;
    const uri = sessionUri(s.uri);
    const op = "gdrive upload cancel";
    await this.retry(async () => {
      const res = await this.request(op, uri, { method: "DELETE" });
      if ((res.status >= 200 && res.status < 300) || res.status === 404 || res.status === 410 || res.status === 499) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      throw (await classifyGdrive(res, op)) ?? new Fatal(`${op} failed: HTTP ${res.status}`, { status: res.status });
    });
  }

  async mkdirs(dir: string): Promise<void> {
    if (this.segmentsOf(dir).length === 0) return;
    await this.fresh(() => this.ensureDir(dir));
  }

  async move(from: string, to: string): Promise<void> {
    const op = "gdrive move";
    this.filePath(from, "move");
    this.filePath(to, "move");
    await this.fresh(async () => {
      const src = await this.locate(from);
      if (src.item === null || src.parentId === null) throw new NotFound(`${op} failed: the source does not exist`);
      // Never a Google-native item or a shortcut (review I1): the engine only moves files it wrote.
      this.requireFile(src.item, "move");
      if (from === to) return;
      const item = src.item;
      const toParent = await this.ensureDir(parentOf(to));
      const toName = this.leaf(to);
      const existing = await this.child(toParent, toName);
      if (existing !== null && existing.id !== item.id) {
        if (isFolder(existing)) throw new Fatal("gdrive move: a folder is in the way", { code: "not_a_file" });
        this.requireFile(existing, "move");
        await this.remove(existing.id);
      }
      const params: Record<string, string> = { fields: "id" };
      if (toParent !== src.parentId) {
        params.addParents = toParent;
        params.removeParents = src.parentId;
      }
      await this.retry(async () => {
        const res = await this.call(op, fileUrl(item.id, params), {
          method: "PATCH",
          headers: { "content-type": JSON_TYPE },
          body: JSON.stringify({ name: toName }),
        });
        await res.body?.cancel().catch(() => {});
      });
      this.forget(from);
      this.forget(to);
    });
  }

  async copy(from: string, to: string, _known?: { size: number; validator: string | null }): Promise<void> {
    const op = "gdrive copy";
    this.filePath(from, "copy");
    this.filePath(to, "copy");
    await this.fresh(async () => {
      const src = await this.locate(from);
      if (src.item === null) throw new NotFound(`${op} failed: the source does not exist`);
      const item = src.item;
      if (isFolder(item)) throw new Fatal("gdrive copy: the source is a folder");
      this.requireFile(item, "copy");
      if (from === to) return;
      const parentId = await this.ensureDir(parentOf(to));
      const name = this.leaf(to);
      const existing = await this.child(parentId, name);
      if (existing !== null) {
        if (isFolder(existing)) throw new Fatal("gdrive copy: a folder is in the way", { code: "not_a_file" });
        this.requireFile(existing, "copy");
        await this.remove(existing.id);
      }
      const created = asCreated(
        await this.json<unknown>(op, fileUrl(item.id, { fields: CREATED_FIELDS }, "/copy"), {
          method: "POST",
          headers: { "content-type": JSON_TYPE },
          body: JSON.stringify({ name, parents: [parentId] }),
        }),
        op,
      );
      await this.checkCreated(parentId, name, created, validatorOf(item));
    });
  }

  async delete(path: string): Promise<void> {
    if (path === "") throw new Fatal("gdrive refuses to delete the root");
    this.filePath(path, "delete");
    await this.fresh(async () => {
      const { item } = await this.locate(path);
      if (item === null) return;
      if (isFolder(item)) throw new Fatal("gdrive delete: the path is a folder");
      // A shortcut is never deleted (as move and copy refuse it): it is not a copy we wrote.
      if (isShortcut(item)) throw new Fatal("gdrive delete: the path is a shortcut", { code: "link" });
      // A Google-native item (a document at its exported name, a Form, a Site) is the user's own,
      // never a copy we wrote: refused visibly (review I1), so a mirror deletion fails that one
      // item and keeps its index entry instead of counting it deleted.
      if (isNative(item)) throw new Fatal("gdrive delete: a Google document is never deleted", { code: "native" });
      await this.remove(item.id);
    });
  }
}

export function createGdriveProvider(cfg: GdriveConfig, deps: GdriveDeps): Provider {
  return new GdriveProvider(cfg, deps);
}
