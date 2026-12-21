/**
 * OneDrive adapter (Microsoft Graph v1.0, the user's default drive), connected through OAuth
 * (src/oauth/*). Everything the engine sees goes through the Provider interface.
 *
 * - API requests go to the fixed origin `https://graph.microsoft.com/v1.0/drives/<driveId>/…` with
 *   the bearer token from `deps.tokens`, `redirect: "manual"`, and withRetry when the body can be
 *   sent again. A 401 rejects the token and the request is sent once more with a new one; a second
 *   401 is AuthExpired. Items are addressed by path: `root` for "", else `root:/<segments>:`, each
 *   segment percent-encoded (RFC 3986), so the engine path is the only name that reaches a URL.
 * - Every request (API and pre-authenticated URLs alike) must receive its response headers within
 *   HEADERS_TIMEOUT_MS (BODY_HEADERS_TIMEOUT_MS for a request that carries upload bytes), else it
 *   is aborted and fails Transient "<op> failed: timed out" (C2 L-4, R18); the timer stops when the
 *   headers arrive, so a download or listing body is never cut.
 * - Pre-authenticated URLs Graph returns (upload sessions, the download URL `…/content` redirects
 *   to, an item's `@microsoft.graph.downloadUrl` in `readWithEntry`, copy monitors) pass
 *   `providerUrl` (https only) and are fetched WITHOUT an Authorization
 *   header, with `redirect: "manual"`. They never reach an error, a log or a step result; a
 *   multipart upload keeps its session URL in the UploadSession, which the engine keeps sealed
 *   (`secretSession`).
 * - Listing: one `children` page per call (`$top=999`, a fixed `$select`). The cursor is the
 *   `$skiptoken` value (the name matched without case) of `@odata.nextLink` only: the next page
 *   is asked for on the fixed origin, by the folder's path, and the next link itself is never
 *   fetched. A cursor that looks like a URL is refused before any request. Files carry Graph's
 *   hash as the validator (D15: `quickxor:<b64>` whenever quickXorHash is there, else
 *   `sha256:<hex>`, else null) and fileSystemInfo's mtime.
 *   OneNote packages are unsupported "native"; remote items (shortcuts to another drive) "link".
 * - Names are case-insensitive on OneDrive (`caseSensitiveNames: false`); an entry's path is the
 *   path asked for. Windows-style name rules (`restrictedNames`) are checked by the engine.
 * - Name-case clashes (final review B I-1, owner's decision): Graph resolves a path without regard
 *   to case, so `Report.txt` and `report.txt` (or `Docs/a.txt` and `docs/a.txt`) from a
 *   case-sensitive source would be one file, the second replacing the first. Before the simple
 *   PUT (`write`) and before `createUploadSession` (`beginUpload`), the item at the path is read
 *   (one request, with its `parentReference.path`); when one is there whose name or any folder
 *   above it is spelt otherwise than in the path (compared after NFC, so only a difference other
 *   than Unicode normalization counts), the write is Fatal `name_case_conflict` and nothing is
 *   sent. Without a parent path in a known form only the name is checked (`placedAs`). An item
 *   at the exact name that is not a file (a folder, a OneNote notebook, a shortcut) is Fatal
 *   `not_a_file`, also before anything is sent (C2 L-1, R19): a write never relies on Graph
 *   refusing to replace it.
 *   When nothing is there, the write goes with conflictBehavior `fail` instead of `replace`, so a
 *   case variant that another write of the same batch commits meanwhile is not replaced: the 409
 *   (at the PUT, or at the commit of an upload session) is looked at again and becomes
 *   `name_case_conflict` when the item there has another case, `not_a_file` when it is not a file.
 *   A NEW file is refused the same way when its folder (or one above it) exists in another case:
 *   `docs/b.txt` would land in `Docs/` as `Docs/b.txt`, and a source file `Docs/b.txt` would then
 *   replace it as its own (one more request: the folder's path). So the folder keeps the case it
 *   was first created with, and every path under the other spelling fails, including a job whose
 *   destination folder is typed in another case than the drive shows. The `copy` and `move`
 *   sources and targets get the same checks (a new copy target's folder included) before
 *   anything is copied or deleted, and `delete` refuses an item whose path differs in case from
 *   the one asked for: a version of one file is never made from, into the folder of, or pruned
 *   as another's.
 * - Reads: `GET …/content` (bearer) → 302 → `GET <Location>` with Range and no Authorization. A
 *   206 must answer exactly the range (start and end); a 200 to a ranged request is cut to the
 *   range. An expired download URL (401/403/410) is Transient, so the retry asks `…/content` for a
 *   new one. With `ifMatch`, the item's hash is read first and must still match
 *   (PreconditionFailed), and the download then addresses the item by that id. `read` (ranged or
 *   whole, with or without `ifMatch`), `stat` and `list` keep their `$select`, which leaves
 *   `@microsoft.graph.downloadUrl` out. `readWithEntry` (a whole-file copy's source read; plan
 *   2026-11-23, R23, revisiting Plan 3C's "never used") asks for the item without `$select` (Graph
 *   left the address out under `$select` at Gate 2; the full item, with no `$expand`, is a few
 *   kilobytes, read within MAX_JSON_BYTES), builds `stat`'s entry from it and downloads from the
 *   address at once: two requests a file instead of three. The address is a short-lived
 *   capability: fresh for every file, used once within the call, never kept, logged, put in an
 *   error or persisted, sent without Authorization and without following a redirect (it must
 *   pass `providerUrl`). Missing, unusable, a thrown request or any answer but 200: that file
 *   takes `…/content` by the item's id. Should Graph refuse the item request without `$select`
 *   itself (a 4xx that is not 401, 403, 404, 410 or a retried one), that file and every later one
 *   of the instance take `stat`, then `read`.
 * - Writes: up to SIMPLE_UPLOAD_MAX (4 MiB, 0 included) one `PUT …/content` (the body is read into
 *   memory first, so the request can be retried); larger, an upload session sent by the aligned
 *   fragment sender (resumable.ts) in 320 KiB-aligned fragments. The parent folder is created
 *   first (Graph does not create it), then the name-case check runs (see above). A whole-file
 *   upload that fails cancels its session with one attempt given up after `cancelTimeoutMs`
 *   (10 s), so the cancel never delays the error.
 * - Multipart (D12): one upload session per file, opened by beginUpload with the engine's hint; a
 *   new beginUpload always opens a new session (nothing is reused, e.g. after a restart under a
 *   fresh plan). Parts send whole aligned fragments and return the rest as `carry`; the final
 *   fragment is held back until finishUpload, so the destination changes only there. A session
 *   Graph no longer knows is NotFound("onedrive upload session expired"); a commit whose answer
 *   was lost finds the session gone (NotFound): the engine fails the item UPLOAD_GONE (D14).
 *   abortUpload of a session without its URL (the clear stub of a lost sealed session) is a no-op.
 * - copy (D11): an existing target is deleted first (OneDrive personal ignores conflictBehavior),
 *   unless it already holds the source's size and validator (an earlier copy landed). Graph copies
 *   asynchronously: the monitor URL is polled once a second (deps.sleep) for up to `copyWaitMs`
 *   (then Transient "onedrive copy is still running"). The monitor answers any 2xx with a
 *   `status`, or a 303 once completed whose Location is the new item's API URL: that URL is never
 *   requested (the bearer token goes only to the fixed origin, by path); any file now at the
 *   target's path is the copy (the target was cleared before it started; sizes are not compared,
 *   as Business may report Office files at another size). A copy that fails `nameAlreadyExists`
 *   (an earlier copy landed meanwhile) is done when the target holds the source: the same size
 *   and, when both have one, the same validator; otherwise the target is deleted and the copy made
 *   once more.
 * - move: files only (anything else is Fatal `not_a_file`); `PATCH` name and parent; a file of the
 *   same name in the way is deleted and the PATCH sent once more.
 *   delete: `DELETE` by id; nothing there is success; a folder (or anything not a file) is Fatal.
 * - Errors (classifyGraph, D16): 429 and 509 → RateLimited, 503 / 5xx / 408 / 423 → Transient (the
 *   Retry-After kept; a 423 always carries the code `resourceLocked`, whatever code Graph sent or
 *   none, so one that outlasts the retries reads LOCKED_AT_STORAGE), 507 → Fatal code "quota",
 *   401 → AuthExpired, 403 → Fatal with Graph's code (never "reconnect": it is a permission or
 *   policy refusal), 404 → NotFound, 3xx and other 4xx → Fatal. Messages name the provider,
 *   operation, HTTP status and a sanitised code only — never a path, a token, an item id or a URL.
 *   Error bodies are read bounded before their code is taken.
 */
import { NAME_CASE_CONFLICT_HELP } from "../../shared/item-messages.js";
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
} from "./http.js";
import { boundedJson, jsonErrorCode, providerUrl } from "./json-http.js";
import { sendAligned, sendFinal, type ResumableTarget, type SendOptions } from "./resumable.js";
import { checkSize, SIZE_CHANGED } from "./upload.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  RateLimited,
  Transient,
  type Capabilities,
  type Entry,
  type ListPage,
  type PartReceipt,
  type PartResult,
  type Provider,
  type ReadOptions,
  type UnsupportedName,
  type UploadHint,
  type UploadSession,
} from "./types.js";
import type { AccessTokens } from "../oauth/tokens.js";

export interface OnedriveConfig {
  clientId: string;
  /** secret */
  clientSecret: string;
  /** secret */
  refreshToken: string;
  /** "consumers" | "organizations" | "common" | a tenant id */
  tenant: string;
  /** From GET /me/drive at connect; a reconnect must match it. */
  driveId: string;
  driveType: "personal" | "business" | "documentLibrary";
  /** Owner's name or email, for the UI only (the identity a reconnect must match is `driveId`). */
  account: string;
  /**
   * Encode names this storage cannot hold (src/providers/name-codec.ts, set "onedrive"). absent =
   * false: a remote saved before this option existed.
   */
  encodeNames?: boolean;
}

export interface OnedriveDeps {
  fetch?: typeof fetch;
  retry?: RetryOptions;
  tokens: AccessTokens;
  /** The wait between copy-monitor polls (default setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** How long `copy` polls its monitor before it answers Transient (default 10 min). */
  copyWaitMs?: number;
  /** The response-header timeouts (defaults HEADERS_TIMEOUT_MS and BODY_HEADERS_TIMEOUT_MS); tests only. */
  timeouts?: { headersMs?: number; bodyHeadersMs?: number };
  /** How long the best-effort session cancel after a failed `write` may take (default 10 s; tests shorten it). */
  cancelTimeoutMs?: number;
}

/** `capabilities.caseSensitiveNames`; also read without a provider through `staticCapabilitiesOf`. */
export const ONEDRIVE_CASE_SENSITIVE_NAMES = false;

/** `capabilities.maxNameBytes` of every OneDrive provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts). */
export const ONEDRIVE_MAX_NAME_BYTES = 255;
/** Upload-session fragments are multiples of this (320 KiB), except the one that ends the file. */
export const ONEDRIVE_ALIGN = 320 * 1024;
/** Files up to this size (4 MiB) are written with one `PUT …/content`. */
export const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;

/** The response-header timeouts (http.ts, R18), re-exported where OneDrive's tests read them. */
export { BODY_HEADERS_TIMEOUT_MS, HEADERS_TIMEOUT_MS } from "./http.js";

const GRAPH_API = "https://graph.microsoft.com/v1.0";
const GiB = 1024 ** 3;
/** The prefix of every error the fragment sender raises (and of upload-session errors here). */
const UPLOAD_OP = "OneDrive upload";
const LIST_PAGE = 999;
const ITEM_SELECT = "id,name,size,file,folder,package,remoteItem,lastModifiedDateTime,fileSystemInfo";
/**
 * The item's pre-authenticated download address (R23): read by `readWithEntry` only, from the item
 * it asks for without `$select` (Graph leaves it out of an answer to a `$select`).
 */
const DOWNLOAD_URL = "@microsoft.graph.downloadUrl";
/** What a read with `ifMatch` needs of the item. */
const MATCH_SELECT = "id,size,file";
/** What the write-target check needs of the item: its name, its parent's path and its kind (R19). */
const NAME_SELECT = "id,name,parentReference,file,folder,package,remoteItem";
/** A copy or move target: what `copy` reads of it, and what the name-case check needs. */
const TARGET_SELECT = `${ITEM_SELECT},parentReference`;
/** Most bytes of an error body read for its code. */
const ERROR_BODY_LIMIT = 16 * 1024;
const COPY_POLL_MS = 1000;
const DEFAULT_COPY_WAIT_MS = 10 * 60 * 1000;
/** A list cursor longer than this is not a skip token. */
const MAX_CURSOR = 8192;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const CAPABILITIES: Capabilities = {
  rangeRead: true,
  multipartUpload: true,
  fixedPartSize: false,
  minPartSize: ONEDRIVE_ALIGN,
  maxParts: 10_000,
  maxSingleUpload: 5 * GiB,
  // Each request carries at most one 10 MiB fragment (ONEDRIVE_ALIGN × DEFAULT_FRAGMENT_UNITS),
  // or a simple upload of at most SIMPLE_UPLOAD_MAX.
  maxRequestBody: Number.MAX_SAFE_INTEGER,
  maxNameBytes: ONEDRIVE_MAX_NAME_BYTES,
  maxPathBytes: 400,
  atomicMove: false,
  backslashInNames: false,
  caseSensitiveNames: ONEDRIVE_CASE_SENSITIVE_NAMES,
  uploadCarryBytes: ONEDRIVE_ALIGN,
  secretSession: true,
  restrictedNames: true,
  // Graph answers 429 with Retry-After when it throttles, which `apiJson`'s retry waits for (R2).
  scanConcurrency: 6,
  // Reads 6 (plan 2026-11-23, R2, ruled after Gate 2: no 429 in 23,790 files read 4 wide): a
  // whole-file read has one request in flight at a time (the item, then its download address,
  // R23), so six reads are six connections. Writes 4: Graph throttles per app; folder resolutions
  // in flight are shared (`folders`).
  smallReads: 6,
  smallWrites: 4,
};

// ------------------------------------------------------------------------------- errors

async function drain(res: Response): Promise<void> {
  if (res.body !== null) await res.body.cancel().catch(() => {});
}

/** Graph's error code from a bounded read of the body, or null. */
async function errorCode(res: Response, op: string): Promise<string | null> {
  try {
    return jsonErrorCode(await boundedText(res, op, ERROR_BODY_LIMIT));
  } catch {
    return null; // a body too large or broken off is worth no more than the status
  }
}

/**
 * Maps a Graph response to a typed error, or null for 2xx (D16). `op` names the provider and
 * operation ("onedrive list"); the message adds the HTTP status and Graph's code only.
 */
export async function classifyGraph(res: Response, op: string): Promise<ProviderError | null> {
  const status = res.status;
  if (status >= 200 && status < 300) return null;
  const code = await errorCode(res, op);
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  if (status === 507) return new Fatal(`${op} failed: HTTP 507 (quota)`, { status, code: "quota" });
  const message = `${op} failed: HTTP ${status}${code === null ? "" : ` (${code})`}`;
  // HTTP 423 is the file locked (open in Office, a sync client writing it) whatever Graph's body
  // names, or when it names nothing: its code is the lock's, so the item reads LOCKED_AT_STORAGE.
  const opts = status === 423 ? { status, code: "resourceLocked" } : code === null ? { status } : { status, code };
  if (status < 400) return new Fatal(message, opts); // requests use redirect: "manual"
  if (status === 429 || status === 509) return new RateLimited(message, retryAfterMs, opts);
  if (status === 401) return new AuthExpired(message, opts);
  if (status === 404 || status === 410) return new NotFound(message, opts);
  if (status >= 500 || status === 408 || status === 423) return new Transient(message, { ...opts, retryAfterMs });
  return new Fatal(message, opts);
}

const isNameTaken = (e: unknown) => e instanceof ProviderError && e.status === 409 && e.code === "nameAlreadyExists";

/**
 * Graph refused a request's form: the Fatal `classifyGraph` makes of a 4xx other than 403 (401 is
 * AuthExpired, 404 and 410 NotFound, 408, 423 and 429 retried). `readWithEntry` then falls back
 * (Task 5b fix round 1).
 */
const refusesForm = (e: unknown) => e instanceof Fatal && e.status !== null && e.status >= 400 && e.status < 500 && e.status !== 403;

/** A file, a shortcut or a notebook stands where a folder is needed. */
const notAFolder = (op: string) => new Fatal(`${op}: an item that is not a folder is in the way`, { code: "not_a_folder" });

/** A folder, a notebook or a shortcut stands where a file is written (C2 L-1, R19). */
const notAFile = (op: string) => new Fatal(`${op}: an item that is not a file is in the way`, { code: "not_a_file" });

/** Default of `OnedriveDeps.cancelTimeoutMs`. */
const CANCEL_TIMEOUT_MS = 10_000;

/** I-1: the path names an item whose path differs only in case (no path in the message), and what to do. */
const caseClash = (op: string) =>
  new Fatal(
    `${op}: an item whose path differs only in upper/lower case is already there (OneDrive ignores case). ${NAME_CASE_CONFLICT_HELP}`,
    { code: "name_case_conflict" },
  );

// ------------------------------------------------------------------------------- paths

/** RFC 3986 encoding of one path segment (also `!'()*`, which encodeURIComponent leaves alone). */
function encodeSegment(s: string): string {
  let out: string;
  try {
    out = encodeURIComponent(s);
  } catch {
    throw new Fatal("onedrive: the path is not valid Unicode");
  }
  return out.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The API address of the item at `path`: "root" for "", else "root:/<segments>:". */
function itemRef(path: string): string {
  if (path === "") return "root";
  const segments = path.split("/");
  for (const s of segments) {
    if (s === "" || s === "." || s === "..") throw new Fatal("onedrive: the path is not valid");
  }
  return `root:/${segments.map(encodeSegment).join("/")}:`;
}

/**
 * Whether `it` is named exactly the last segment of `path` (I-1). NFC forms are compared, so a
 * name OneDrive stores in another Unicode normalization than sent is not a clash; a difference in
 * case always is. Fatal for an item without a name.
 */
function namedAs(it: GraphItem, path: string, op: string): boolean {
  const name = it["name"];
  if (typeof name !== "string") throw new Fatal(`${op}: the item has no name`);
  return sameText(name, path.slice(path.lastIndexOf("/") + 1));
}

const sameText = (a: string, b: string) => a === b || a.normalize("NFC") === b.normalize("NFC");
const folded = (s: string) => s.normalize("NFC").toLowerCase();

/**
 * `parentReference.path` as Graph reports it: `/drive/root:` or `/drives/<id>/root:`, then the
 * parent folder's path from the drive's root (nothing for an item in the root). A OneDrive remote
 * has no base folder of its own (its paths start at the drive's root), so nothing else is cut.
 */
const PARENT_PATH = /^\/drives?\/(?:[^/]+\/)?root:(.*)$/;

/**
 * I-1: where `it`, the item Graph resolved for `path` (without regard to case), really stands.
 * "same": its name and every folder above it are spelt as in `path` (NFC forms compared); "case":
 * one of them differs only in case; "unknown": its name is right but Graph gave no parent path in
 * a known form (then only the name was checked; a release check). The parent path is compared
 * as sent and percent-decoded (Graph documents it as percent-encoded).
 */
function placedAs(it: GraphItem, path: string, op: string): "same" | "case" | "unknown" {
  if (!namedAs(it, path, op)) return "case";
  const raw = record(it["parentReference"])?.["path"];
  const m = typeof raw === "string" ? PARENT_PATH.exec(raw) : null;
  const rest = m?.[1];
  if (rest === undefined || (rest !== "" && !rest.startsWith("/"))) return "unknown";
  const sent = rest.slice(1);
  const forms = [sent];
  try {
    const decoded = decodeURIComponent(sent);
    if (decoded !== sent) forms.push(decoded);
  } catch {
    // not percent-encoded: compared as sent
  }
  const want = parentOf(path);
  if (forms.some((f) => sameText(f, want))) return "same";
  if (forms.some((f) => folded(f) === folded(want))) return "case";
  return "unknown";
}

const parentOf = (p: string) => {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
};
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const idRef = (id: string) => `items/${encodeURIComponent(id)}`;

// ------------------------------------------------------------------------------- items

/** A driveItem as far as this adapter reads it; every field is checked before use. */
type GraphItem = Record<string, unknown>;

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

type Kind = "file" | "folder" | "link" | "native" | "other";

/** remoteItem first: Graph may also put a folder or file facet beside it. */
function kindOf(it: GraphItem): Kind {
  if (record(it["remoteItem"]) !== null) return "link";
  if (record(it["package"]) !== null) return "native";
  if (record(it["folder"]) !== null || record(it["root"]) !== null) return "folder";
  if (record(it["file"]) !== null) return "file";
  return "other";
}

const QUICKXOR = /^[A-Za-z0-9+/]{1,64}={0,2}$/;
const SHA256 = /^[0-9A-Fa-f]{64}$/;

/** D15: `quickxor:<base64>` whenever quickXorHash is present, else `sha256:<hex>`, else null. */
function validatorOf(it: GraphItem): string | null {
  const hashes = record(record(it["file"])?.["hashes"]);
  if (hashes === null) return null;
  const quickXor = hashes["quickXorHash"];
  if (typeof quickXor === "string" && QUICKXOR.test(quickXor)) return `quickxor:${quickXor}`;
  const sha256 = hashes["sha256Hash"];
  if (typeof sha256 === "string" && SHA256.test(sha256)) return `sha256:${sha256.toLowerCase()}`;
  return null;
}

/**
 * Whether a target found after a copy holds the source: a file of the source's size whose
 * validator equals the source's when both have one (size alone only when either has none). A
 * stale target of the same size is plausible: ciphertext size follows plaintext size.
 */
function holdsSource(there: GraphItem, src: Entry): boolean {
  if (kindOf(there) !== "file" || sizeOf(there) !== src.size) return false;
  const v = validatorOf(there);
  return v === null || src.validator === null || v === src.validator;
}

function mtimeOf(it: GraphItem): number | null {
  const fs = record(it["fileSystemInfo"])?.["lastModifiedDateTime"];
  const raw = typeof fs === "string" ? fs : it["lastModifiedDateTime"];
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function sizeOf(it: GraphItem): number | null {
  const n = it["size"];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function idOf(it: GraphItem, op: string): string {
  const id = it["id"];
  if (typeof id !== "string" || id === "" || id.length > 1024) throw new Fatal(`${op}: the response has no item id`);
  return id;
}

function fileEntry(it: GraphItem, path: string, op: string): Entry {
  const size = sizeOf(it);
  if (size === null) throw new Fatal(`${op}: the item has no valid size`);
  return { path, size, mtime: mtimeOf(it), isDir: false, validator: validatorOf(it) };
}

/** The first `nextExpectedRanges` start of an upload session's status ("n-m" or "n-"). */
function expectedStart(body: unknown): number {
  const ranges = record(body)?.["nextExpectedRanges"];
  const first: unknown = Array.isArray(ranges) ? ranges[0] : undefined;
  const m = typeof first === "string" ? /^\s*(\d{1,16})-(\d*)\s*$/.exec(first) : null;
  const n = m === null ? NaN : Number(m[1]);
  if (!Number.isSafeInteger(n)) throw new Fatal(`${UPLOAD_OP}: the upload session answered no expected range`);
  return n;
}

/** The `$skiptoken` of an `@odata.nextLink` (never the link itself). */
function skipTokenOf(next: unknown, op: string): string {
  let token: string | null = null;
  if (typeof next === "string") {
    try {
      // The parameter name, without regard to case ("$skiptoken", "$skipToken"); its value only.
      for (const [key, value] of new URL(next).searchParams) {
        if (key.toLowerCase() === "$skiptoken") {
          token = value;
          break;
        }
      }
    } catch {
      token = null;
    }
  }
  if (token === null || token === "" || token.length > MAX_CURSOR) throw new Fatal(`${op}: the next page link carries no skip token`);
  return token;
}

/** Reads exactly `size` bytes of `body` into memory; Fatal(SIZE_CHANGED) when it is not that long. */
async function readExactly(body: ReadableStream<Uint8Array>, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  const reader = body.getReader();
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > size) throw new Fatal(SIZE_CHANGED);
      out.set(value, n);
      n += value.length;
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
  if (n !== size) throw new Fatal(SIZE_CHANGED);
  return out;
}

// ------------------------------------------------------------------------------- provider

interface ApiInit {
  json?: unknown;
  bytes?: Uint8Array;
  /** Return a 3xx response instead of failing it (the `…/content` redirect). */
  redirect?: boolean;
}

type Send = (input: string | URL, init: RequestInit) => Promise<Response>;

/** One poll of a copy monitor. */
type CopyState =
  | { state: "completed" | "redirected" | "running" | "gone" }
  | { state: "failed"; code: string | null };

class OnedriveProvider implements Provider {
  readonly capabilities: Capabilities = CAPABILITIES;
  private readonly cfg: OnedriveConfig;
  private readonly send: Send;
  private readonly retryOpts: RetryOptions;
  private readonly tokens: AccessTokens;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly copyWaitMs: number;
  private readonly cancelTimeoutMs: number;
  private readonly headersMs: number;
  private readonly bodyHeadersMs: number;
  /** Folder resolutions in flight (path → item id), shared by parallel callers. */
  private readonly folders = new Map<string, Promise<string>>();
  /**
   * Set once Graph refused `readWithEntry`'s item request without `$select` (`refusesForm`) and
   * the fallback's `stat` then answered (Task 5c): this instance's later `readWithEntry` calls take
   * `stat`, then `read` (Task 5b fix round 1). A flag only: nothing of the request or the answer is
   * kept. It lives on the provider instance, and a Workflow step builds its own, so each step that
   * meets the refusal pays for it once per file in flight (at most the lane's width, 6) before the
   * flag is set.
   */
  private wholeItemRefused = false;

  constructor(cfg: OnedriveConfig, deps: OnedriveDeps) {
    this.cfg = cfg;
    this.send = uncachedFetch(deps.fetch); // no GET or HEAD through Cloudflare's cache (API and data hosts)
    this.retryOpts = deps.retry ?? {};
    this.tokens = deps.tokens;
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.copyWaitMs = deps.copyWaitMs ?? DEFAULT_COPY_WAIT_MS;
    this.cancelTimeoutMs = deps.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS;
    this.headersMs = deps.timeouts?.headersMs ?? HEADERS_TIMEOUT_MS;
    this.bodyHeadersMs = deps.timeouts?.bodyHeadersMs ?? BODY_HEADERS_TIMEOUT_MS;
  }

  // ----------------------------------------------------------------------------- requests

  private url(rel: string): string {
    const id = this.cfg.driveId;
    if (typeof id !== "string" || id === "") throw new Fatal("onedrive: the remote has no drive id");
    const base = `${GRAPH_API}/drives/${encodeURIComponent(id)}`;
    return rel === "" || rel.startsWith("?") ? base + rel : `${base}/${rel}`;
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /**
   * Every request goes through here: its headers awaited at most `headersMs` (`bodyHeadersMs` with
   * upload bytes). `signal`: a caller's own abort (the bounded session cancel), beside the timer.
   */
  private fetchOr(op: string, url: string | URL, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const ms = hasUploadBytes(init.body) ? this.bodyHeadersMs : this.headersMs;
    return headersWithin(op, ms, signal, (s) => this.send(url, { ...init, signal: s }));
  }

  /**
   * One request to the fixed API origin with the bearer token. A 401 rejects the token and the
   * request goes once more with a new one; a second 401 is AuthExpired. Non-2xx is a typed error
   * (a 3xx is returned with `redirect`).
   */
  private async api(op: string, method: string, rel: string, init: ApiInit = {}): Promise<Response> {
    const url = this.url(rel);
    const headers: Record<string, string> = { accept: "application/json" };
    let body: string | Uint8Array | null = null;
    if (init.json !== undefined) {
      body = JSON.stringify(init.json);
      headers["content-type"] = "application/json";
    } else if (init.bytes !== undefined) {
      body = init.bytes;
      headers["content-type"] = "application/octet-stream";
    }
    for (let attempt = 1; ; attempt++) {
      const token = await this.tokens.get();
      const res = await this.fetchOr(op, url, {
        method,
        headers: { ...headers, authorization: `Bearer ${token}` },
        body,
        redirect: "manual",
      });
      if (res.status === 401) {
        await drain(res);
        this.tokens.reject(token);
        if (attempt < 2) continue;
        throw new AuthExpired(`${op} failed: HTTP 401`, { status: 401 });
      }
      if (init.redirect === true && REDIRECTS.has(res.status)) return res;
      const err = await classifyGraph(res, op);
      if (err !== null) throw err;
      return res;
    }
  }

  /** A request to a pre-authenticated URL Graph returned: never an Authorization header. */
  private data(
    op: string,
    method: string,
    url: URL,
    init: { headers?: Record<string, string>; body?: Uint8Array; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const req: RequestInit = { method, redirect: "manual" };
    if (init.headers !== undefined) req.headers = init.headers;
    if (init.body !== undefined) req.body = init.body;
    return this.fetchOr(op, url, req, init.signal);
  }

  private async apiJson(op: string, method: string, rel: string, init: ApiInit = {}, max?: number): Promise<GraphItem> {
    return this.retry(async () => {
      const res = await this.api(op, method, rel, init);
      const parsed = record(await boundedJson<unknown>(res, op, max));
      if (parsed === null) throw new Fatal(`${op} response is not an object`);
      return parsed;
    });
  }

  /** The item at `path`, or null when there is none. */
  private async getItem(path: string, op: string, select = ITEM_SELECT): Promise<GraphItem | null> {
    try {
      return await this.apiJson(op, "GET", `${itemRef(path)}?$select=${select}`);
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
  }

  /**
   * I-1: Fatal name_case_conflict when an item of another case stands at `path`; R19 (C2 L-1):
   * Fatal not_a_file when the item at the exact name is not a file (a folder, a OneNote notebook,
   * a shortcut), so a write never relies on Graph refusing to replace it. Answers the conflict
   * behaviour of the write that follows: `replace` when the exact file is there, else `fail`, so
   * a case variant another writer of the same batch creates meanwhile is not replaced either
   * (the 409 is checked again by `afterNameTaken`). Every write goes through it before any upload
   * request: `write` (simple PUT and upload session) and `beginUpload`.
   */
  private async refuseCaseClash(path: string, op: string): Promise<"replace" | "fail"> {
    const it = await this.getItem(path, op, NAME_SELECT);
    if (it === null) {
      await this.refuseFolderCase(path, op);
      return "fail";
    }
    if (placedAs(it, path, op) === "case") throw caseClash(op);
    if (kindOf(it) !== "file") throw notAFile(op);
    return "replace";
  }

  /**
   * For a new item at `path`: its folder must be spelt as asked too. Otherwise `docs/a.txt`
   * would land in `Docs/` as `Docs/a.txt`, which the source's own `Docs/a.txt` would then replace
   * as its own file, silently. The caller has created or found the folder; one more request.
   */
  private async refuseFolderCase(path: string, op: string): Promise<void> {
    const parent = parentOf(path);
    if (parent === "") return;
    const folder = await this.getItem(parent, op, NAME_SELECT);
    if (folder !== null && placedAs(folder, parent, op) === "case") throw caseClash(op);
  }

  /**
   * A write sent with `fail` answered 409 nameAlreadyExists: Fatal name_case_conflict when the item
   * now there has another case, Fatal not_a_file when a folder, a notebook or a shortcut took the
   * exact name meanwhile (R19: never taken for our own file), Transient when nothing is there any
   * more; returns when the exact name holds a file (our own earlier request whose answer was lost,
   * or another writer): the caller decides. Its callers: `write`'s simple PUT (which then replaces
   * that file), `write`'s upload session (cancelled first, one bounded attempt, then the error is
   * thrown) and `finishUpload` (its error replaces the 409; the item fails as it did with the 409).
   */
  private async afterNameTaken(path: string, op: string): Promise<void> {
    if ((await this.refuseCaseClash(path, op)) === "fail") throw new Transient(`${op}: the item changed while it was written`);
  }

  private async deleteId(id: string, op: string): Promise<void> {
    try {
      await drain(await this.retry(() => this.api(op, "DELETE", idRef(id))));
    } catch (e) {
      if (!(e instanceof NotFound)) throw e; // already gone
    }
  }

  private entryOf(it: GraphItem, path: string, op: string): Entry {
    switch (kindOf(it)) {
      case "folder":
        return { path, size: 0, mtime: mtimeOf(it), isDir: true, validator: null };
      case "file":
        return fileEntry(it, path, op);
      default:
        throw new Fatal(`${op}: the item is a shortcut, a notebook or another item that is not a file`, { code: "unsupported_item" });
    }
  }

  // ----------------------------------------------------------------------------- folders

  /** The id of the folder at `path`, created with its missing parents. Shared by parallel callers. */
  private folderId(path: string): Promise<string> {
    const pending = this.folders.get(path);
    if (pending !== undefined) return pending;
    const p = this.resolveFolder(path);
    this.folders.set(path, p);
    const clear = () => {
      if (this.folders.get(path) === p) this.folders.delete(path);
    };
    p.then(clear, clear);
    return p;
  }

  private async resolveFolder(path: string): Promise<string> {
    const op = "onedrive mkdirs";
    const it = await this.getItem(path, op);
    if (it !== null) {
      if (kindOf(it) !== "folder") throw notAFolder(op);
      return idOf(it, op);
    }
    if (path === "") throw new Fatal(`${op}: the drive has no root folder`);
    const parentId = await this.folderId(parentOf(path));
    try {
      const created = await this.apiJson(op, "POST", `${idRef(parentId)}/children`, {
        json: { name: baseName(path), folder: {}, "@microsoft.graph.conflictBehavior": "fail" },
      });
      return idOf(created, op);
    } catch (e) {
      if (!isNameTaken(e)) throw e;
      // Created meanwhile (another caller, or our own request whose answer was lost).
      const now = await this.getItem(path, op);
      if (now === null) throw new Transient(`${op}: the folder changed while it was created`);
      if (kindOf(now) !== "folder") throw notAFolder(op);
      return idOf(now, op);
    }
  }

  // ----------------------------------------------------------------------------- upload sessions

  private async openSession(path: string, op: string, conflict: "replace" | "fail"): Promise<URL> {
    const created = await this.apiJson(op, "POST", `${itemRef(path)}/createUploadSession`, {
      json: { item: { "@microsoft.graph.conflictBehavior": conflict } },
    });
    return providerUrl(created["uploadUrl"], UPLOAD_OP);
  }

  /** Throws for an upload-session answer that is not 2xx. */
  private async sessionError(res: Response): Promise<void> {
    const status = res.status;
    if (status === 404 || status === 410) {
      await drain(res);
      throw new NotFound("onedrive upload session expired", { status });
    }
    if (status === 401 || status === 403) {
      // The session URL carries its own authorisation: reconnecting would not help.
      await drain(res);
      throw new Fatal(`${UPLOAD_OP} failed: HTTP ${status}`, { status });
    }
    const err = await classifyGraph(res, UPLOAD_OP);
    if (err !== null) throw err;
  }

  /** The session at `url` as the fragment sender sees it. */
  private target(url: URL): ResumableTarget {
    const committed = async (): Promise<number | "done"> => {
      const res = await this.data(UPLOAD_OP, "GET", url);
      await this.sessionError(res);
      return expectedStart(await boundedJson<unknown>(res, UPLOAD_OP));
    };
    const send = async (start: number, bytes: Uint8Array, total: number): Promise<number | "done"> => {
      if (bytes.length === 0) throw new Fatal(`${UPLOAD_OP}: an empty fragment cannot be sent`);
      const res = await this.data(UPLOAD_OP, "PUT", url, {
        headers: { "content-range": `bytes ${start}-${start + bytes.length - 1}/${total}` },
        body: bytes,
      });
      if (res.status === 416) {
        // A fragment the session already holds (part of it, or all): ask where it is.
        await drain(res);
        return committed();
      }
      if (res.status === 200 || res.status === 201) {
        await drain(res); // the committed item
        return "done";
      }
      await this.sessionError(res);
      if (res.status !== 202) {
        await drain(res);
        throw new Fatal(`${UPLOAD_OP} failed: unexpected HTTP ${res.status}`, { status: res.status });
      }
      return expectedStart(await boundedJson<unknown>(res, UPLOAD_OP));
    };
    return { committed, send };
  }

  /** The URL, size and part size of a persisted session; Fatal (nothing sent) when it is not one of ours. */
  private sessionOf(s: UploadSession): { url: URL; total: number; partSize: number } {
    const url: unknown = s["url"];
    const total: unknown = s["total"];
    const partSize: unknown = s["partSize"];
    if (s.kind !== "onedrive" || typeof url !== "string" || url === "" || !posInt(total) || !posInt(partSize)) {
      throw new Fatal(`${UPLOAD_OP}: the upload session is not valid`);
    }
    return { url: providerUrl(url, UPLOAD_OP), total, partSize };
  }

  /**
   * Best-effort cancel of a session after a failed whole-file write (an unused one expires by
   * itself). One attempt, given up after `cancelTimeoutMs` (the request is aborted then), so a
   * hung DELETE never delays the error that ended the upload. Never throws.
   */
  private async dropSession(url: URL): Promise<void> {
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
        await drain(await this.data(UPLOAD_OP, "DELETE", url, { signal: abort.signal }));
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

  /** abortUpload's cancel: retried; a session that is gone already is success. */
  private async cancelSession(url: URL): Promise<void> {
    await this.retry(async () => {
      const res = await this.data(UPLOAD_OP, "DELETE", url);
      if (res.status === 404 || res.status === 410) {
        await drain(res); // gone already: expired, cancelled or completed
        return;
      }
      await this.sessionError(res);
      await drain(res);
    });
  }

  // ----------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true; note?: string } | { ok: false; detail: string }> {
    const op = "onedrive drive";
    try {
      const drive = await this.apiJson(op, "GET", "?$select=id,driveType");
      const id = drive["id"];
      if (typeof id !== "string" || id.toLowerCase() !== this.cfg.driveId.toLowerCase()) {
        return { ok: false, detail: "Microsoft answered with another drive than the one this remote was connected to — reconnect" };
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof AuthExpired) return { ok: false, detail: "Microsoft access was revoked or expired — reconnect" };
      if (e instanceof NotFound) return { ok: false, detail: "the OneDrive this remote was connected to was not found — reconnect" };
      if (e instanceof ProviderError) return { ok: false, detail: e.message };
      return { ok: false, detail: "onedrive connection test failed" };
    }
  }

  /** The request of `testConnection` (the drive, its id only), its errors as they are. */
  async checkAccess(): Promise<void> {
    await this.apiJson("onedrive drive", "GET", "?$select=id");
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    const op = "onedrive list";
    let rel = `${itemRef(dir)}/children?$top=${LIST_PAGE}&$select=${ITEM_SELECT}`;
    if (cursor !== undefined) {
      // A skip token only: a cursor is never a URL that is followed.
      if (cursor === "" || cursor.length > MAX_CURSOR || cursor.includes("://")) {
        throw new Fatal(`${op}: the cursor is not a skip token`);
      }
      rel += `&$skiptoken=${encodeURIComponent(cursor)}`;
    }
    const page = await this.apiJson(op, "GET", rel, {}, MAX_LISTING_BYTES);
    const value = page["value"];
    if (!Array.isArray(value)) throw new Fatal(`${op} response has no items`);
    const prefix = dir === "" ? "" : `${dir}/`;
    const entries: Entry[] = [];
    const unsupported: UnsupportedName[] = [];
    for (const raw of value) {
      const it = record(raw);
      const name = it?.["name"];
      if (it === null || typeof name !== "string") throw new Fatal(`${op}: an item has no name`);
      const path = prefix + name;
      const kind = kindOf(it);
      if (name === "" || name === "." || name === ".." || name.includes("/")) {
        unsupported.push({ path, isDir: kind === "folder", reason: "name" });
        continue;
      }
      switch (kind) {
        case "folder":
          entries.push({ path, size: 0, mtime: mtimeOf(it), isDir: true, validator: null });
          break;
        case "file":
          if (sizeOf(it) === null) unsupported.push({ path, isDir: false, reason: "size" });
          else entries.push(fileEntry(it, path, op));
          break;
        case "link": {
          // A shortcut to another drive's item is never followed (3B's "link": skipped, not failed).
          const isDir = record(record(it["remoteItem"])?.["folder"]) !== null || record(it["folder"]) !== null;
          unsupported.push({ path, isDir, reason: "link" });
          break;
        }
        case "native":
          unsupported.push({ path, isDir: false, reason: "native" }); // a OneNote notebook
          break;
        default:
          unsupported.push({ path, isDir: false, reason: "undescribed" });
      }
    }
    const out: ListPage = { entries };
    if (unsupported.length > 0) out.unsupported = unsupported;
    const next = page["@odata.nextLink"];
    if (next !== undefined && next !== null) out.cursor = skipTokenOf(next, op);
    return out;
  }

  async stat(path: string): Promise<Entry | null> {
    const op = "onedrive stat";
    const it = await this.getItem(path, op);
    return it === null ? null : this.entryOf(it, path, op);
  }

  async read(path: string, range?: { start: number; end: number }, opts: ReadOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const op = "onedrive read";
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal(`${op}: the range is invalid`);
      }
    }
    let ref = itemRef(path);
    if (opts.ifMatch !== undefined) {
      // D15: Graph honours no If-Match on downloads; the metadata is read right before instead.
      const it = await this.getItem(path, op, MATCH_SELECT);
      if (it === null) throw new NotFound(`${op} failed: HTTP 404`, { status: 404 });
      if (kindOf(it) !== "file") throw new Fatal(`${op}: the item is not a file`);
      if (validatorOf(it) !== opts.ifMatch) throw new PreconditionFailed(`${op}: the file changed (its hash is not the one required)`);
      ref = idRef(idOf(it, op));
    }
    if (range !== undefined && range.end === range.start) return emptyStream();
    return this.retry(() => this.download(ref, range));
  }

  /**
   * A whole file's bytes with its entry, in two requests (plan 2026-11-23, R23): the item, asked
   * for without `$select` (Graph answers `@microsoft.graph.downloadUrl` only then: Gate 2; no
   * `$expand`, so a few kilobytes, read within MAX_JSON_BYTES like every Graph answer), then a GET
   * of that address. The entry is the one `stat` builds from the same answer (the full item holds
   * every property `stat` selects). Not a file: its entry and an empty body (a
   * folder; a shortcut or notebook is the Fatal `stat` throws). When the address is missing or
   * unusable, or its GET throws or answers anything but 200, this file takes today's path, by the
   * id of the item just read: `…/content` → 302 → the download. The address is tried once, and
   * the item is not asked for again. When Graph refuses the item request itself (`refusesForm`),
   * the refusal is dropped and this file takes `stat`, then `read`; once that `stat` answered, every
   * later one of the instance does too (`statThenRead`); NotFound, AuthExpired, a 403 and the
   * retried kinds stay as they are.
   *
   * The address is a short-lived capability (whoever holds it can read the file): it lives in
   * this call's locals only (the parsed item, then the URL in `fromAddress`), never on the
   * instance, in the returned value or in an error, and gets no Authorization header.
   */
  async readWithEntry(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    const op = "onedrive stat";
    if (this.wholeItemRefused) return this.statThenRead(path);
    let it: GraphItem;
    try {
      it = await this.apiJson(op, "GET", itemRef(path));
    } catch (e) {
      if (e instanceof NotFound) throw new NotFound("onedrive read failed: HTTP 404", { status: 404 });
      if (refusesForm(e)) {
        // Graph refused the request form itself (Task 5b fix round 1): this file takes `stat`,
        // then `read`. The refusal is dropped, never passed on. Only once that `stat` answered (an
        // entry or null) is the form turned off for the instance (Task 5c): a refusal about this
        // one path or this moment, whose `stat` then fails too, leaves it on, and the `stat`'s
        // error is the caller's.
        const entry = await this.stat(path);
        this.wholeItemRefused = true;
        return this.readAfterStat(path, entry);
      }
      throw e;
    }
    const entry = this.entryOf(it, path, op);
    if (entry.isDir) return { entry, body: emptyStream() };
    const id = idOf(it, op);
    const direct = await this.fromAddress(it[DOWNLOAD_URL]);
    if (direct !== null) return { entry, body: direct };
    return { entry, body: await this.retry(() => this.download(idRef(id), undefined)) };
  }

  /**
   * `readWithEntry` the way it was before the item's address (Task 5b fix round 1): `stat` (its
   * `$select`), then, for a file, today's `read` (`…/content` → 302 → the download), one after the
   * other. Nothing there: the same NotFound as `readWithEntry`'s; a folder: its entry and an empty
   * body; anything else `stat` refuses: its Fatal.
   */
  private async statThenRead(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    return this.readAfterStat(path, await this.stat(path));
  }

  /** `statThenRead` from the entry its `stat` answered. */
  private async readAfterStat(path: string, entry: Entry | null): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    if (entry === null) throw new NotFound("onedrive read failed: HTTP 404", { status: 404 });
    if (entry.isDir) return { entry, body: emptyStream() };
    return { entry, body: await this.read(path) };
  }

  /**
   * One GET of the download address an item answered (R23): its body on a 200, else null (the
   * caller takes `…/content`). Never an error: an address `providerUrl` refuses, a request that
   * throws (a timeout, a network failure) and any other answer (drained; a 3xx is not followed)
   * are all null, so nothing about the address can reach an error, a log or a retry.
   */
  private async fromAddress(raw: unknown): Promise<ReadableStream<Uint8Array> | null> {
    const op = "onedrive download";
    let res: Response;
    try {
      res = await this.data(op, "GET", providerUrl(raw, op));
    } catch {
      return null;
    }
    if (res.status === 200) return res.body ?? emptyStream();
    await drain(res);
    return null;
  }

  /** `GET …/content` → 302 → the download URL, without Authorization. */
  private async download(ref: string, range: { start: number; end: number } | undefined): Promise<ReadableStream<Uint8Array>> {
    const op = "onedrive download";
    const res = await this.api(op, "GET", `${ref}/content`, { redirect: true });
    if (!REDIRECTS.has(res.status)) return this.ranged(res, range, op); // a 200 with the bytes
    const location = res.headers.get("location");
    await drain(res);
    const url = providerUrl(location, op);
    const dl = await this.data(op, "GET", url, range === undefined ? {} : { headers: { range: `bytes=${range.start}-${range.end - 1}` } });
    if (dl.status === 401 || dl.status === 403 || dl.status === 410) {
      // The download URL expired: the retry asks …/content for a new one.
      await drain(dl);
      throw new Transient(`${op} failed: HTTP ${dl.status} (the download link expired)`, { status: dl.status });
    }
    const err = await classifyGraph(dl, op);
    if (err !== null) throw err;
    return this.ranged(dl, range, op);
  }

  private async ranged(res: Response, range: { start: number; end: number } | undefined, op: string): Promise<ReadableStream<Uint8Array>> {
    const body = res.body ?? emptyStream();
    if (range === undefined) return body;
    if (res.status === 206) {
      const cr = /^bytes (\d+)-(\d+)\//.exec(res.headers.get("content-range") ?? "");
      if (cr === null || Number(cr[1]) !== range.start || Number(cr[2]) !== range.end - 1) {
        await body.cancel().catch(() => {});
        throw new Fatal(`${op} returned a different range than requested`);
      }
      return body;
    }
    return sliceStream(body, range.start, range.end - range.start, op); // Range ignored
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    const op = "onedrive write";
    let url: URL;
    try {
      checkSize(size, CAPABILITIES.maxSingleUpload, op);
      const ref = itemRef(path);
      const parent = parentOf(path);
      if (parent !== "") await this.folderId(parent);
      const conflict = await this.refuseCaseClash(path, op);
      if (size <= SIMPLE_UPLOAD_MAX) {
        const bytes = await readExactly(body, size);
        const put = (c: "replace" | "fail") =>
          this.retry(() => this.api(op, "PUT", `${ref}/content?@microsoft.graph.conflictBehavior=${c}`, { bytes }));
        try {
          await drain(await put(conflict));
        } catch (e) {
          if (!isNameTaken(e)) throw e;
          // Sent with `fail`: another case is now there (Fatal), or the exact name (our own PUT
          // whose answer was lost): that one is replaced.
          await this.afterNameTaken(path, op);
          await drain(await put("replace"));
        }
        return;
      }
      url = await this.openSession(path, op, conflict);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    try {
      await sendAligned(this.target(url), {
        align: ONEDRIVE_ALIGN,
        total: size,
        start: 0,
        body,
        size,
        commit: true,
        retry: this.retryOpts,
        op: UPLOAD_OP,
      });
    } catch (e) {
      await this.dropSession(url); // one bounded attempt (cancelTimeoutMs): it expires by itself
      if (isNameTaken(e)) await this.afterNameTaken(path, op); // the commit of a `fail` session
      throw e;
    }
  }

  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    const op = "onedrive beginUpload";
    if (hint === undefined || !posInt(hint.partSize) || !posInt(hint.totalSize)) {
      throw new Fatal(`${op}: the part size and total size are required`);
    }
    itemRef(path); // a path that cannot be addressed fails before any request
    const parent = parentOf(path);
    if (parent !== "") await this.folderId(parent);
    const url = await this.openSession(path, op, await this.refuseCaseClash(path, op));
    return { kind: "onedrive", path, url: url.href, total: hint.totalSize, partSize: hint.partSize };
  }

  async uploadPart(
    s: UploadSession,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
    carry?: Uint8Array,
  ): Promise<PartResult> {
    let session: { url: URL; total: number; partSize: number };
    try {
      session = this.sessionOf(s);
      if (!posInt(partNumber)) throw new Fatal(`${UPLOAD_OP}: the part number is invalid`);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const start = (partNumber - 1) * session.partSize;
    const o: SendOptions = {
      align: ONEDRIVE_ALIGN,
      total: session.total,
      start,
      body,
      size,
      commit: false,
      retry: this.retryOpts,
      op: UPLOAD_OP,
    };
    if (carry !== undefined) o.carry = carry;
    const { unsent } = await sendAligned(this.target(session.url), o);
    return { partNumber, etag: String(start + size), carry: unsent };
  }

  async finishUpload(s: UploadSession, _parts: PartReceipt[], carry?: Uint8Array): Promise<void> {
    const session = this.sessionOf(s);
    try {
      await sendFinal(this.target(session.url), {
        total: session.total,
        carry: carry ?? new Uint8Array(0),
        retry: this.retryOpts,
        op: UPLOAD_OP,
      });
    } catch (e) {
      // A session opened with `fail` (nothing was there at beginUpload) meets an item at commit.
      const path: unknown = s["path"];
      if (isNameTaken(e) && typeof path === "string") await this.afterNameTaken(path, "onedrive finishUpload");
      throw e;
    }
  }

  async abortUpload(s: UploadSession): Promise<void> {
    const url: unknown = s["url"];
    if (url === undefined || url === "") return; // the clear stub of a sealed session: it expires by itself
    await this.cancelSession(this.sessionOf(s).url);
  }

  async mkdirs(dir: string): Promise<void> {
    if (dir === "") return;
    await this.folderId(dir);
  }

  async move(from: string, to: string): Promise<void> {
    const op = "onedrive move";
    const src = await this.getItem(from, op, TARGET_SELECT);
    if (src === null) throw new NotFound(`${op} failed: the source does not exist`, { status: 404 });
    // As delete and copy: a folder, a notebook or a shortcut is never moved (final review B M-5).
    if (kindOf(src) !== "file") throw new Fatal(`${op}: the source is not a file`, { code: "not_a_file" });
    if (placedAs(src, from, op) === "case") throw caseClash(op); // another file, of another case
    if (from === to) return;
    const id = idOf(src, op);
    const parentId = await this.folderId(parentOf(to));
    const patch = async () =>
      drain(await this.retry(() => this.api(op, "PATCH", idRef(id), { json: { name: baseName(to), parentReference: { id: parentId } } })));
    try {
      await patch();
    } catch (e) {
      if (!isNameTaken(e)) throw e;
      const target = await this.getItem(to, op, TARGET_SELECT);
      if (target !== null) {
        if (idOf(target, op) === id) return; // an earlier PATCH landed
        if (kindOf(target) !== "file") throw new Fatal(`${op}: the target is not a file`, { code: "not_a_file" });
        if (placedAs(target, to, op) === "case") throw caseClash(op); // another file, of another case: never deleted
        await this.deleteId(idOf(target, op), op);
      }
      await patch();
    }
  }

  async copy(from: string, to: string, _known?: { size: number; validator: string | null }): Promise<void> {
    const op = "onedrive copy";
    // `known` is not enough: the copy request needs the source's item id.
    const src = await this.getItem(from, op, TARGET_SELECT);
    if (src === null) throw new NotFound(`${op} failed: the source does not exist`, { status: 404 });
    if (kindOf(src) !== "file") throw new Fatal(`${op}: the source is not a file`, { code: "not_a_file" });
    // The source is the file at exactly `from` (I-1): a version of `report.txt` is never made
    // from `Report.txt`, nor into `Report.txt`'s version folder.
    if (placedAs(src, from, op) === "case") throw caseClash(op);
    const srcId = idOf(src, op);
    const srcEntry = fileEntry(src, from, op);
    const parentId = await this.folderId(parentOf(to));
    const existing = await this.getItem(to, op, TARGET_SELECT);
    if (existing === null) await this.refuseFolderCase(to, op);
    else {
      // An item of another case at the target is never deleted or taken for the copy (I-1).
      if (placedAs(existing, to, op) === "case") throw caseClash(op);
      const existingId = idOf(existing, op);
      if (existingId === srcId) return; // the same item
      if (kindOf(existing) !== "file") throw new Fatal(`${op}: the target is not a file`, { code: "not_a_file" });
      const there = fileEntry(existing, to, op);
      // An earlier copy that landed after its step gave up: the target already holds the source.
      if (there.size === srcEntry.size && there.validator !== null && there.validator === srcEntry.validator) return;
      await this.deleteId(existingId, op);
    }
    await this.copyOnce(srcId, srcEntry, parentId, to, true);
  }

  /** One copy request and its monitor. `resolve`: a name conflict gets one more look (see copy). */
  private async copyOnce(srcId: string, src: Entry, parentId: string, to: string, resolve: boolean): Promise<void> {
    const op = "onedrive copy";
    let code: string | null;
    try {
      const res = await this.retry(() =>
        this.api(op, "POST", `${idRef(srcId)}/copy`, {
          json: { parentReference: { driveId: this.cfg.driveId, id: parentId }, name: baseName(to) },
        }),
      );
      const location = res.headers.get("location");
      await drain(res);
      const outcome = await this.pollCopy(providerUrl(location, op), to, src);
      if (outcome === "done") return;
      code = outcome.code;
    } catch (e) {
      if (!isNameTaken(e)) throw e;
      code = "nameAlreadyExists";
    }
    if (code === "nameAlreadyExists" && resolve) {
      // An earlier copy of this file (a step that gave up on it) may have landed meanwhile.
      const there = await this.getItem(to, op, TARGET_SELECT);
      if (there !== null) {
        if (kindOf(there) !== "file") throw new Fatal(`${op}: the target is not a file`, { code: "not_a_file" });
        if (placedAs(there, to, op) === "case") throw caseClash(op);
        if (holdsSource(there, src)) return;
        await this.deleteId(idOf(there, op), op);
      }
      return this.copyOnce(srcId, src, parentId, to, false);
    }
    throw new Fatal(`${op} failed${code === null ? "" : ` (${code})`}`, code === null ? {} : { code });
  }

  /** Polls the monitor once a second until the copy completes or fails, for up to copyWaitMs. */
  private async pollCopy(monitor: URL, to: string, src: Entry): Promise<"done" | { code: string | null }> {
    const op = "onedrive copy";
    let waited = 0;
    for (;;) {
      const r = await this.retry(() => this.pollOnce(monitor, op));
      if (r.state === "completed") return "done";
      if (r.state === "failed") return { code: r.code };
      if (r.state === "redirected") {
        // 303: completed, Location = the new item's API URL. It is not requested (the bearer token
        // goes only to the fixed origin, by path): the target is looked up by its path instead.
        // copy() cleared the target before this copy started, so any file there now is the copy;
        // its size is not compared (OneDrive for Business may report Office files at another size
        // than the source's), so a mismatch never makes this poll loop.
        const there = await this.getItem(to, op);
        if (there !== null && kindOf(there) === "file") return "done";
        throw new Transient(`${op}: the copy is not visible yet`);
      }
      if (r.state === "gone") {
        // The monitor no longer answers: done only when the target provably holds the source.
        const there = await this.getItem(to, op);
        if (there !== null && holdsSource(there, src)) return "done";
        throw new Fatal(`${op} failed: the copy status is no longer available`);
      }
      if (waited >= this.copyWaitMs) throw new Transient("onedrive copy is still running");
      await this.sleep(COPY_POLL_MS);
      waited += COPY_POLL_MS;
    }
  }

  private async pollOnce(monitor: URL, op: string): Promise<CopyState> {
    const res = await this.data(op, "GET", monitor);
    if (res.status === 303) {
      await drain(res);
      return { state: "redirected" };
    }
    if (res.status === 404 || res.status === 410) {
      await drain(res);
      return { state: "gone" };
    }
    if (res.status === 401 || res.status === 403) {
      await drain(res);
      throw new Fatal(`${op} failed: HTTP ${res.status}`, { status: res.status });
    }
    const err = await classifyGraph(res, op);
    if (err !== null) throw err;
    const body = record(await boundedJson<unknown>(res, op));
    const status = body?.["status"];
    if (status === "completed") return { state: "completed" };
    if (status === "failed" || status === "deleteFailed") return { state: "failed", code: jsonErrorCode(JSON.stringify(body)) };
    if (typeof status === "string") return { state: "running" }; // notStarted, inProgress, waiting, …
    throw new Fatal(`${op}: the copy status is not readable`);
  }

  async delete(path: string): Promise<void> {
    const op = "onedrive delete";
    const it = await this.getItem(path, op, TARGET_SELECT);
    if (it === null) return;
    const kind = kindOf(it);
    if (kind === "folder") throw new Fatal(`${op}: the path is a folder`, { code: "is_a_folder" });
    if (kind !== "file") throw new Fatal(`${op}: the item is not a file`, { code: "unsupported_item" });
    // Never the file of another path that differs only in case (I-1): a pruned version row or a
    // mirror deletion of `report.txt` must not remove `Report.txt`.
    if (placedAs(it, path, op) === "case") throw caseClash(op);
    await this.deleteId(idOf(it, op), op);
  }
}

export function createOnedriveProvider(cfg: OnedriveConfig, deps: OnedriveDeps): Provider {
  return new OnedriveProvider(cfg, deps);
}
