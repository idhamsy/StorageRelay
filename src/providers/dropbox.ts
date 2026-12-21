/**
 * Dropbox adapter (API v2, plain fetch, no SDK), connected through OAuth (src/oauth/*; the Dropbox
 * plan of 2026-11-27). Everything the engine sees goes through the Provider interface. Written
 * from Dropbox's documentation (the plan's "Facts checked while planning") and what Gate 0
 * measured on a real account; the fake (test/fakes/fake-dropbox.ts) is only the test server.
 *
 * Task 4: requests, errors, paths, listing, stat, ranged and conditional reads, `readWithEntry`,
 * the connection test. Task 5: small writes, folders, delete, move, copy and the case rule (below).
 * Task 6: upload sessions (below).
 *
 * - Writes (Task 5). Every request body is at most MAX_REQUEST_BODY: `write` and `uploadPart`
 *   check the size before they read anything, and `request` refuses a larger body (bytes, or a
 *   stream by its declared length) before sending (the backstop). Every committing request
 *   (`upload`, `create_folder_v2`, `delete_v2`, `move_v2`, `copy_v2`, the session's `finish`)
 *   goes through `retryWrite`: each may be sent again, because a repeat after a commit
 *   that landed meets its own result and each caller reads that as done; RateLimited answers (the
 *   account's write lock, a 429 or a 409 `too_many_write_operations` in any route's shape) get up
 *   to WRITE_LOCK_RETRIES more tries beyond the ordinary attempts, unless the server asked for a
 *   wait longer than WRITE_LOCK_MAX_WAIT_MS. A move or copy whose second request (after the
 *   target was deleted) lands with its answer lost is read as done too; nothing is deleted after
 *   that second request, and the source itself is never deleted (`sameItem`).
 * - The case rule (Global Constraints, Review Focus 4). Dropbox ignores case, so before a write,
 *   move, copy or delete `placedAs` walks the path's folders from the top (one `get_metadata` per
 *   folder per instance, kept only for folders, shared by concurrent callers) and reads the item:
 *   a folder on the way or the item spelt otherwise (Dropbox's own `name`, NFC forms compared) is
 *   Fatal `name_case_conflict` before anything is changed; a folder where a file goes is
 *   `not_a_file`, a file where a folder goes `not_a_folder`. A write commits with `add` when
 *   nothing is there and `update` with the file's rev when it is (R6), so a file replaced in
 *   between is never overwritten blindly: its `conflict` gets one more look and one more commit.
 *   A small file the engine says is new (`expectNew`: no index entry) gets the folder walk only
 *   and is committed with `add` at once; Dropbox's own `add` then decides what the look would
 *   have (a `conflict` leads to the look and the commit above; identical bytes under another
 *   case come back under the existing name, which the name check refuses: assumed, confirmed at
 *   the real-account gate), so nothing is
 *   replaced or written under another spelling without the look. Delete sends `parent_rev`;
 *   move and copy delete a file at the target by its rev first (the API has no overwrite), and
 *   take a target that holds the source's bytes for an earlier request that landed. Deletions
 *   are Dropbox's ordinary ones (restorable from the account's deleted files);
 *   `permanently_delete` is never called. What the cache cannot see (the trade OneDrive's
 *   folder cache makes too, a race with another client only): a folder kept as "exists, spelt X"
 *   is trusted for the instance's life (one Workflow step), so a folder another client deletes
 *   and makes again in another case meanwhile is written into under the new spelling; and a
 *   missing parent that another client makes in another case between the look and an upload
 *   takes the upload (Dropbox creates parents itself, and its answer names only the last
 *   component).
 *
 * - Two fixed origins, both constants, and nothing else: JSON calls ("RPC") go to
 *   `https://api.dropboxapi.com/2/<route>` with the arguments as the JSON body
 *   (`Content-Type: application/json`; a route without arguments sends the body `null`); content
 *   calls go to `https://content.dropboxapi.com/2/<route>` with the arguments in the
 *   `Dropbox-API-Arg` header (`headerJson`: every character above 0x7E, and 0x7F, written as a
 *   JSON backslash-u escape, as Dropbox requires of a header). `files/download` sends no body
 *   and so no `Content-Type`. Every request: POST, the bearer token from `deps.tokens`,
 *   `redirect: "manual"`, its response headers awaited at most HEADERS_TIMEOUT_MS
 *   (BODY_HEADERS_TIMEOUT_MS when it carries upload bytes; `headersWithin`, http.ts). No URL
 *   from a response is ever fetched (Dropbox returns none the adapter needs). A 401 whose tag is
 *   `expired_access_token` or `invalid_access_token`, or that carries no readable tag (an edge's
 *   bodiless 401, as OneDrive's adapter treats any 401), rejects the token and the request is
 *   sent once more with a new one; a second such 401 is AuthExpired. A 401 `missing_scope` or
 *   `user_suspended` is Fatal at once: no new token can fix it. Requests whose body can be sent
 *   again run under withRetry.
 * - The argument header has no length limit of its own: Gate 0 saw about 12 KB accepted, which
 *   covers a path of 3,936 bytes of 2-byte characters (about 11.8 KB escaped). A path of 1-byte
 *   characters that the escaping makes six bytes each (0x7F, control characters) could reach
 *   about 23.6 KB; that was not measured, and whatever Dropbox answers is classified as usual.
 * - Errors (`classifyDropbox`, R17). A 409 is an endpoint error `{ error_summary, error,
 *   user_message? }`: only `error`'s tags are read (`errorTags`: a member object is followed; a
 *   null member, or a void tag with no member at all, ends the walk; a member whose value is a
 *   struct has its fields beside ".tag", and the first of them that is a union is followed, as
 *   upload's `{ ".tag": "path", "reason": {…}, "upload_session_id": … }`). `error_summary` and
 *   `user_message` are never read. The code is the tags joined with "_", cut to 64 characters
 *   (`path_not_found`, `path_conflict_file`, `lookup_failed_not_found`); no code holds a dot.
 *   A 409 carries `status: 409` only when one of its tags is `conflict` (the engine reads a
 *   destination's 409 as CONFLICT_AT_DESTINATION); every other 409 carries no status, only its
 *   code. Rules, in order: `not_found` under `path`, `path_lookup` or `from_lookup` → NotFound;
 *   on an `upload_session/*` route, `not_found` (top level, append_v2) or under `lookup_failed`
 *   (finish) → NotFound "dropbox upload session expired", `closed` at the top level → Fatal,
 *   `closed` under `lookup_failed` → NotFound "dropbox upload session expired" (R4.3),
 *   `incorrect_offset` in either shape → DropboxOffsetMismatch (a Transient carrying Dropbox's
 *   `correct_offset`, for the offset probe, R3); the quota tags → Fatal code `quota`;
 *   `too_many_write_operations` → RateLimited (no server delay: the retry's own backoff);
 *   `internal_error` → Transient; `reset` → Fatal `cursor_reset`; `malformed_path`,
 *   `disallowed_name` → Fatal `name_refused`; `no_write_permission`, `access_restricted`,
 *   `locked`, `unsupported_file` → Fatal with that bare code; a `conflict` → Fatal, status 409,
 *   the joined code; anything else → Fatal with the joined code. Other statuses: 2xx → null;
 *   3xx, 400 and other 4xx → Fatal; 401 `missing_scope` / `user_suspended` → Fatal with that
 *   code, other 401 → AuthExpired; 403 → Fatal with its tags (never "reconnect": an access
 *   refusal); 429 → RateLimited after `Retry-After` (else the body's `retry_after`); 408 and 5xx
 *   → Transient (Retry-After kept). Messages name the provider, the operation, the status when
 *   the error carries one and the code: never a path, a token, an id, a cursor or response text.
 *   Error bodies are read bounded (16 KiB) before their tags are taken.
 * - Paths: an engine path "a/b" is "/a/b" for Dropbox, the root "" is "" (`apiPath`); an empty,
 *   "." or ".." segment is Fatal before any request. Dropbox ignores case (`caseSensitiveNames:
 *   false`) and stores names in NFC (Gate 0 1e): a name it lists may differ from the name written
 *   by normalisation alone, so names are compared after NFC, never byte for byte (Task 5's case
 *   rule). An entry's path is the listed folder's path as asked plus the entry's `name` (Dropbox's
 *   own spelling of the last component); `path_display` and `path_lower` are never read (their
 *   inner components may be in another case).
 * - Listing (R10): one folder per call, `files/list_folder` (`recursive: false`, `limit: 1000`,
 *   non-downloadable files included) or `files/list_folder/continue` with Dropbox's cursor, which
 *   is sent only in a JSON body to the fixed origin and must be printable ASCII of at most 16 KiB
 *   (both ways). `deleted` entries are dropped (a continued cursor also serves the folder's changes
 *   since the listing began, so a file may arrive twice, on one page or on two. The adapter passes
 *   both on: the scan's per-page `seen` set keeps the first of one page, and across pages the
 *   item insert ignores the second row; the copy then confirms the snapshot against a fresh
 *   answer. What a whole run makes of a file listed twice with two sizes is Task 9's to show). A
 *   file that cannot be downloaded (`is_downloadable: false`: a
 *   Paper document) is unsupported "native" (Q4); one with `symlink_info` unsupported "link". A
 *   cursor Dropbox reset is Fatal `cursor_reset` (the scan records the folder as not listed); a
 *   folder that is a file is Fatal `path_not_folder`, one that is missing NotFound.
 * - Entries (R7): `validator` is `dbx:<content_hash>` (64 hex, lower case), null without it;
 *   `mtime` is `client_modified` (whole seconds); a folder has neither. `stat("")` answers the
 *   root without a request (Dropbox has no metadata for it).
 * - Reads (R8, R9): one `files/download` by path. A range is `Range: bytes=<start>-<end − 1>`; a
 *   206 must answer exactly that range in `Content-Range`; a 200 to a ranged request is cut to the
 *   range (`sliceStream`); a 416 is Fatal; an empty range answers an empty stream without a
 *   download. With `ifMatch`, the `content_hash` of the answer's own `Dropbox-API-Result` header
 *   must equal it, else the body is cancelled and PreconditionFailed thrown (also when the header
 *   describes a file without a `content_hash`: a validator was required and the file has none);
 *   a missing or unparsable header is then Fatal; without `ifMatch` the header is not needed.
 *   `atomicConditionalRead` is not declared in version 1 (R8). `readWithEntry` is the same one
 *   request: the result header is the entry (null when it is missing or does not describe a
 *   file); a folder at the path (`path/not_file`) answers its entry and an empty body, after one
 *   `get_metadata`.
 * - testConnection: `users/get_current_account` must answer the config's `account_id`, then the
 *   root is listed with `limit: 1`. A team member's account (root and home namespace differ)
 *   gets a note: the remote works in the member's own folder only (Q5). `checkAccess` (every
 *   run's access check) is that first call alone, its errors as they are.
 * - Upload sessions (Task 6; R2, R3, R4, R14). One sequential session per file: `beginUpload`
 *   looks at the target (the case rule) and keeps in the session `{ kind, path, id, total,
 *   partSize, rev }` the rev of the file there ("" for none), which fixes the commit of every
 *   finish (`add`, or `update` with that rev). Each engine part is one `append_v2` of exactly its
 *   bytes (at most MAX_REQUEST_BODY, any length: no 4 MiB alignment in a sequential session,
 *   Gate 0 2b), after the offset probe (an empty `append_v2` at the part's start: Gate 0 2a–2e),
 *   so a part whose earlier attempt landed is never sent twice and a part never answers done
 *   unless the session holds exactly its end. The session's errors at a part (top level):
 *   `not_found` → NotFound (the engine's DESTINATION_GONE), `closed` → Fatal; at the finish (under
 *   `lookup_failed`): `not_found` and `closed` → NotFound (UPLOAD_GONE), `incorrect_offset` →
 *   Fatal. The destination path changes only at the finish, which is always the same request
 *   and is simply sent again (Gate 0 2g; R4: no commit is ever guessed). `abortUpload` does
 *   nothing: Dropbox has no call to drop a session, which ends by itself after 7 days. `write`
 *   of more than 4 MiB uses a session of its own (start, one append, finish). A data append's
 *   response headers come after Dropbox has read the whole body, which is read from the source
 *   while it is sent, so it is given time by its length: at least 1 Mbit/s end to end, never less
 *   than BODY_HEADERS_TIMEOUT_MS (a part of 96 MiB: 13.4 min). Worst times, each under the
 *   one-hour step: `uploadPart` 4 × 2 min + 3 × 30 s (the probe) + 13.4 min (the append) =
 *   22.9 min; a finish 4 × 2 min + 5.5 min of waits = 13.5 min while every 429 answers at once;
 *   `write` over 4 MiB a start (9.5 min), an append (13.4 min) and up to two finishes (27 min),
 *   about 50 min. Not counted: `beginUpload`'s and `write`'s looks at the path (`placedAs`, one
 *   `get_metadata` per folder on a cold cache and one for the item, each up to 9.5 min; a new
 *   small file's `write` makes the folder walk only, `foldersOn`), and 429s that answer slowly
 *   (at worst 12 requests × 2 min + 5.5 min for a finish). Running past the hour is safe: the
 *   step is retried, and every request here may be repeated.
 */
import { NAME_CASE_CONFLICT_HELP } from "../../shared/item-messages.js";
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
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
  UPLOAD_MIN_BYTES_PER_SECOND,
  uploadDeadlineMs,
  withRetry,
  type RetryOptions,
  uncachedFetch,
} from "./http.js";
import { boundedJson, MAX_JSON_BYTES } from "./json-http.js";
import { checkSize, sendSized, SIZE_CHANGED } from "./upload.js";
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
  type PlaceOptions,
  type Provider,
  type ProviderErrorOptions,
  type ReadOptions,
  type UnsupportedName,
  type UploadHint,
  type UploadSession,
} from "./types.js";
import type { AccessTokens } from "../oauth/tokens.js";

export interface DropboxConfig {
  /** The app key. */
  clientId: string;
  /** secret: the app secret */
  clientSecret: string;
  /** secret */
  refreshToken: string;
  /** `account_id` from users/get_current_account at connect; a reconnect must match it. */
  accountId: string;
  /** The account's email, for the UI only. */
  account: string;
  /** The account is a team member (root_info names a team root): the UI's note only. */
  team?: true;
}

export interface DropboxDeps {
  fetch?: typeof fetch;
  retry?: RetryOptions;
  tokens: AccessTokens;
  /** The response-header timeouts (defaults HEADERS_TIMEOUT_MS and BODY_HEADERS_TIMEOUT_MS); tests only. */
  timeouts?: { headersMs?: number; bodyHeadersMs?: number };
}

/** `capabilities.caseSensitiveNames`; also read without a provider through `staticCapabilitiesOf`. */
export const DROPBOX_CASE_SENSITIVE_NAMES = false;

/** `capabilities.maxNameBytes` of every Dropbox provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts). */
export const DROPBOX_MAX_NAME_BYTES = 255;
/** Files up to this size (4 MiB, 0 included) are written with one `files/upload` (R5, Task 5). */
export const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;

/** The two origins the bearer token is ever sent to. */
const API_ORIGIN = "https://api.dropboxapi.com";
const CONTENT_ORIGIN = "https://content.dropboxapi.com";
const MiB = 1024 * 1024;
/** Entries asked for per listing page (R10; Dropbox calls it approximate). */
const LIST_LIMIT = 1000;
/** A listing cursor: printable ASCII, at most 16 KiB (R10). */
const CURSOR = /^[!-~]{1,16384}$/;
/** Most bytes of an error body read for its tags. */
const ERROR_BODY_LIMIT = 16 * 1024;
/** The message of every lost or spent upload session (R4.3, R17): the engine's UPLOAD_GONE. */
export const SESSION_GONE = "dropbox upload session expired";
const SESSION_ROUTES = "files/upload_session/";

const CAPABILITIES: Capabilities = {
  // `files/download` honours one byte range (206 with Content-Range; Gate 0 step 3).
  rangeRead: true,
  // Upload sessions (Task 6): one sequential session per file, one append per part.
  multipartUpload: true,
  // A sequential session takes appends of any length (Gate 0 2b: 5,000,000 bytes).
  fixedPartSize: false,
  minPartSize: 1,
  maxParts: 10_000,
  // "Do not use this to upload a file larger than 150 MiB" (files/upload).
  maxSingleUpload: 150 * MiB,
  // Every request body is one part or one whole file, at most the app's cap (R11 of 2026-11-22):
  // the engine cuts parts of at most 96 MiB, as for S3.
  maxRequestBody: MAX_REQUEST_BODY,
  // Gate 0 1b: a name of 255 characters is accepted, 256 is `path/malformed_path`.
  maxNameBytes: DROPBOX_MAX_NAME_BYTES,
  // Gate 0 1a, 1c: paths of 4,000 characters accepted (nothing longer tried), minus 64 for an
  // App-folder app's `/Apps/<app name>` prefix (R11).
  maxPathBytes: 3936,
  // Dropbox's move is a server-side rename, but it never replaces a target (Task 5 deletes it
  // first), so it is not the engine's atomic replace.
  atomicMove: false,
  // "/" and "\" are always disallowed in a name (Dropbox's help page on file names).
  backslashInNames: false,
  // "Paths in the Dropbox API are case-insensitive" (case-preserving): mirror with plaintext
  // names is refused, as on OneDrive (R11).
  caseSensitiveNames: DROPBOX_CASE_SENSITIVE_NAMES,
  // No alignment: nothing is ever held back from a part.
  uploadCarryBytes: 0,
  // A session id is useless without the token (R14).
  secretSession: false,
  // Dropbox refuses its own few names (`desktop.ini`, …) itself: `name_refused` (R11).
  restrictedNames: false,
  // Different folders are different list parameters; identical concurrent lists answer 429 (R10).
  scanConcurrency: 4,
  // R12: reads 4, writes 1 (each commit takes the account's write lock; Q7). `smallWidthFor`
  // takes max(job.concurrency, min(reads, writes)), so a job at the default concurrency still
  // writes two at a time. Gate A step 6 (2026-11-30, 2,000 small files from S3 to Dropbox, two
  // lanes): 31 min, about 64 files a minute, dst.write 1.86 s on average, no 429 and no rate-limit
  // wait; each upload was preceded
  // by one `get_metadata` that answered not_found (1,980 409s), a second request per file; a new
  // small file (`expectNew`) is committed without that look. Writes
  // stay 1: nothing was measured at 2, and the write lock is per namespace. Reads 4 and the scan's
  // 4 stay as planned: step 6 read from S3, not from Dropbox, so it measured neither.
  smallReads: 4,
  smallWrites: 1,
  // A data append's answer is waited for as long as its body takes at 1 Mbit/s, never under 5
  // minutes (`appendHeadersMs`): the engine's part watch holds a part to the same deadline (R26).
  uploadDeadline: { bytesPerSecond: UPLOAD_MIN_BYTES_PER_SECOND, floorMs: BODY_HEADERS_TIMEOUT_MS },
};

/**
 * How long a streamed request body of `length` bytes (a data append, or `write`'s own append over
 * 4 MiB) waits for its answer: its length at 1 Mbit/s end to end, never less than `floor`
 * (BODY_HEADERS_TIMEOUT_MS; a test seam lowers it). The capability `uploadDeadline` declares the
 * same numbers, through the same function (`uploadDeadlineMs`, http.ts). 96 MiB: 13.4 minutes.
 */
export function appendHeadersMs(length: number, floor: number = BODY_HEADERS_TIMEOUT_MS): number {
  return uploadDeadlineMs({ bytesPerSecond: UPLOAD_MIN_BYTES_PER_SECOND, floorMs: floor }, length);
}

// ------------------------------------------------------------------------------- JSON

type Obj = Record<string, unknown>;

const record = (v: unknown): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null);

/** The backslash and "u" that open a JSON escape, built without typing one. */
const ESCAPE_OPEN = `${String.fromCharCode(92)}u`;
/** The last character sent as itself in the argument header: "~". */
const LAST_PLAIN = 0x7e;

/**
 * JSON for the `Dropbox-API-Arg` header: "Non-ASCII characters and 0x7F must use JSON …XXXX
 * escape sequences to be HTTP-header-safe". Every UTF-16 code unit above 0x7E is written as the
 * backslash-u escape of its four hex digits (a character outside the BMP as its two surrogates);
 * JSON.stringify already escapes the control characters below 0x20.
 */
export function headerJson(value: unknown): string {
  // `undefined` (never passed) has no JSON: it is sent as null rather than as no argument at all.
  const s: string = value === undefined ? "null" : JSON.stringify(value);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += code > LAST_PLAIN ? `${ESCAPE_OPEN}${code.toString(16).padStart(4, "0")}` : s.charAt(i);
  }
  return out;
}

// ------------------------------------------------------------------------------- errors

/** A union tag we read: a short identifier, so it can never carry a name or free text. */
const TAG = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** What a code must look like (src/engine/provider-errors.ts CODE): no dot, no "/". */
const CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MAX_TAG_DEPTH = 8;

/** `v` when it is a union value (an object with a string ".tag"), else null. */
function unionOf(v: unknown): Obj | null {
  const r = record(v);
  return r !== null && typeof r[".tag"] === "string" ? r : null;
}

/**
 * The tags of a Dropbox union value, outermost first. At each level the ".tag" is taken; then
 * - a member named like the tag that is a union is followed (`{ ".tag": "path", "path": {…} }`);
 * - a member named like the tag that is anything else ends the walk: a nullable field without a
 *   value (`"malformed_path": null`, Gate 0 1b) or a plain value;
 * - no such member: a void tag (`{ ".tag": "closed" }`, Gate 0 2h) ends the walk, unless the tag's
 *   value is a struct, whose fields stone writes beside ".tag": then the first of them that is a
 *   union is followed (upload's `{ ".tag": "path", "reason": {…}, "upload_session_id": "…" }`).
 * A ".tag" that is not a short identifier ends the walk without being taken. Never throws.
 */
export function errorTags(error: unknown): string[] {
  const tags: string[] = [];
  let cur = unionOf(error);
  while (cur !== null && tags.length < MAX_TAG_DEPTH) {
    const t = cur[".tag"];
    if (typeof t !== "string" || !TAG.test(t)) break;
    tags.push(t);
    if (Object.hasOwn(cur, t)) {
      cur = unionOf(cur[t]);
      continue;
    }
    let next: Obj | null = null;
    for (const [k, v] of Object.entries(cur)) {
      if (k === ".tag") continue;
      next = unionOf(v);
      if (next !== null) break;
    }
    cur = next;
  }
  return tags;
}

/** The tags joined with "_" and cut to 64 characters; null when there are none. */
function joinTags(tags: readonly string[]): string | null {
  if (tags.length === 0) return null;
  const code = tags.join("_").slice(0, 64);
  return CODE.test(code) ? code : null;
}

/** The body of an error response as a JSON object, read bounded; null when it is none. */
async function errorBody(res: Response, op: string): Promise<Obj | null> {
  let text: string;
  try {
    text = await boundedText(res, op, ERROR_BODY_LIMIT);
  } catch {
    return null; // too large or broken off: worth no more than the status
  }
  try {
    return record(JSON.parse(text));
  } catch {
    return null; // a 400's plain text, a proxy's page
  }
}

/**
 * An upload session's `incorrect_offset` (R3): retryable, with the offset Dropbox holds. The
 * offset probe of `uploadPart` (Task 6) reads `correctOffset`; anywhere else it is a Transient.
 */
export class DropboxOffsetMismatch extends Transient {
  readonly correctOffset: number;
  constructor(message: string, correctOffset: number, opts: ProviderErrorOptions = {}) {
    super(message, opts);
    this.name = "Transient"; // the engine sees a Transient (names are literal: bundlers may rename classes)
    this.correctOffset = correctOffset;
  }
}

/** Lookup unions whose `not_found` means nothing is at the path (files.stone). */
const LOOKUP_TAGS: ReadonlySet<string> = new Set(["path", "path_lookup", "from_lookup"]);
/** A full account or team space (WriteError, RelocationError, CreateFolderError). */
const QUOTA_TAGS: ReadonlySet<string> = new Set([
  "insufficient_space",
  "insufficient_quota",
  "team_folder_insufficient_space",
  "member_folder_insufficient_space",
]);
/** Codes passed on bare (Task 5 maps them in src/engine/provider-errors.ts). */
const BARE_TAGS: readonly string[] = ["no_write_permission", "access_restricted", "locked", "unsupported_file"];

/** `correct_offset` of an `incorrect_offset`, top level (append_v2) or under `lookup_failed` (finish). */
function correctOffsetOf(error: Obj | null, nested: boolean): number | null {
  const holder = nested ? record(error?.["lookup_failed"]) : error;
  const n = holder?.["correct_offset"];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** A 409 (an endpoint error) by its tags (R17; the header's rules). */
function endpointError(op: string, error: Obj | null, route: string | undefined): ProviderError {
  const tags = errorTags(error);
  const code = joinTags(tags);
  const codeOpts: ProviderErrorOptions = code === null ? {} : { code };
  const named = `${op} failed: ${code ?? "an error Dropbox did not describe"}`;
  const has = (t: string) => tags.includes(t);
  const bare = (c: string) => new Fatal(`${op} failed: ${c}`, { code: c });
  const [top, second] = tags;

  if (top !== undefined && LOOKUP_TAGS.has(top) && second === "not_found") return new NotFound(named, codeOpts);
  if (route?.startsWith(SESSION_ROUTES) === true) {
    const nested = top === "lookup_failed";
    const leaf = nested ? second : top;
    if (leaf === "not_found" || (nested && leaf === "closed")) return new NotFound(SESSION_GONE, codeOpts);
    if (leaf === "closed") return new Fatal(named, codeOpts); // append_v2 to a committed session (Gate 0 2h)
    if (leaf === "incorrect_offset") {
      const at = correctOffsetOf(error, nested);
      if (at === null) return new Fatal(`${op}: the upload session answered no valid offset`, codeOpts);
      return new DropboxOffsetMismatch(named, at, codeOpts);
    }
  }
  if (tags.some((t) => QUOTA_TAGS.has(t))) return bare("quota");
  if (has("too_many_write_operations")) return new RateLimited(named, null, codeOpts);
  if (has("internal_error")) return new Transient(named, codeOpts);
  if (has("reset")) return bare("cursor_reset");
  if (has("malformed_path") || has("disallowed_name")) return bare("name_refused");
  for (const t of BARE_TAGS) if (has(t)) return bare(t);
  if (has("conflict")) return new Fatal(`${op} failed: HTTP 409${code === null ? "" : ` (${code})`}`, { status: 409, ...codeOpts });
  return new Fatal(named, codeOpts);
}

/**
 * Maps a Dropbox response to a typed error, or null for 2xx (R17; the header's rules). `op` names
 * the provider and operation ("dropbox list"); `route` ("files/upload_session/finish") switches on
 * the upload-session rules. The body is read (bounded) only for its tags.
 */
export async function classifyDropbox(res: Response, op: string, route?: string): Promise<ProviderError | null> {
  const status = res.status;
  if (status >= 200 && status < 300) return null;
  const body = await errorBody(res, op);
  const error = record(body?.["error"]);
  const message = (code: string | null) => `${op} failed: HTTP ${status}${code === null ? "" : ` (${code})`}`;
  const opts = (code: string | null): ProviderErrorOptions => (code === null ? { status } : { status, code });
  if (status <= 400) return new Fatal(message(null), { status }); // 3xx (redirect: "manual") and 400
  if (status === 409) return endpointError(op, error, route);
  if (status === 401) {
    const code = joinTags(errorTags(error).slice(0, 1));
    if (code === "missing_scope" || code === "user_suspended") return new Fatal(message(code), opts(code));
    return new AuthExpired(message(code), opts(code));
  }
  if (status === 403) {
    const code = joinTags(errorTags(error));
    return new Fatal(message(code), opts(code));
  }
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  if (status === 429) {
    const code = joinTags(errorTags(error?.["reason"]).slice(0, 1));
    const seconds = error?.["retry_after"];
    const fromBody = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
    return new RateLimited(message(code), retryAfterMs ?? fromBody, opts(code));
  }
  if (status >= 500 || status === 408) return new Transient(message(null), { status, retryAfterMs });
  return new Fatal(message(null), { status });
}

// ------------------------------------------------------------------------------- paths and entries

/** The Dropbox path of an engine path: "" for the root, else "/" + path; Fatal for an empty, "." or ".." segment. */
function apiPath(path: string, op: string): string {
  if (path === "") return "";
  for (const s of path.split("/")) {
    if (s === "" || s === "." || s === "..") throw new Fatal(`${op}: the path is not valid`);
  }
  return `/${path}`;
}

const CONTENT_HASH = /^[0-9A-Fa-f]{64}$/;

/** R7: `dbx:<content_hash>` in lower case, or null. */
function validatorOf(m: Obj): string | null {
  const h = m["content_hash"];
  return typeof h === "string" && CONTENT_HASH.test(h) ? `dbx:${h.toLowerCase()}` : null;
}

function mtimeOf(m: Obj): number | null {
  const v = m["client_modified"];
  if (typeof v !== "string") return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : ms;
}

function sizeOf(m: Obj): number | null {
  const n = m["size"];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const dirEntry = (path: string): Entry => ({ path, size: 0, mtime: null, isDir: true, validator: null });

function fileEntry(m: Obj, path: string, op: string): Entry {
  const size = sizeOf(m);
  if (size === null) throw new Fatal(`${op}: the file has no valid size`);
  return { path, size, mtime: mtimeOf(m), isDir: false, validator: validatorOf(m) };
}

/** A listed name the engine can address: not empty, ".", "..", and without "/". */
const usableName = (name: string) => name !== "" && name !== "." && name !== ".." && !name.includes("/");

/** The `Dropbox-API-Result` header of a download, parsed; null when it is missing or not an object. */
function resultOf(res: Response): Obj | null {
  const raw = res.headers.get("dropbox-api-result");
  if (raw === null) return null;
  try {
    return record(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function drain(res: Response): Promise<void> {
  if (res.body !== null) await res.body.cancel().catch(() => {});
}

// ------------------------------------------------------------------------------- upload sessions: helpers

/** The largest file one session may hold: 2^41 − 2^22 bytes (upload_session/start). */
const MAX_SESSION_BYTES = 2 ** 41 - 2 ** 22;
/** A session id as the adapter keeps it: printable ASCII (Dropbox's are `pid_upload_session:` + base64url). */
const SESSION_ID = /^[!-~]{1,512}$/;
const APPEND_ROUTE = "files/upload_session/append_v2";
/** The body of the probe, the start and the finish (R2: they carry no bytes). */
const EMPTY = new Uint8Array(0);

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The persisted session (strings and numbers only; plan Task 6). */
interface DropboxSession {
  path: string;
  id: string;
  total: number;
  partSize: number;
  /** The rev of the file `beginUpload` found at the path, "" when there was none (R4.1). */
  rev: string;
}

/** The session the engine persisted; Fatal (nothing sent) when it is not one of ours. */
function sessionOf(s: UploadSession, op: string): DropboxSession {
  const { path, id, total, partSize, rev } = s as Record<string, unknown>;
  if (
    s.kind !== "dropbox" ||
    typeof path !== "string" ||
    path === "" ||
    typeof id !== "string" ||
    !SESSION_ID.test(id) ||
    !posInt(total) ||
    total > MAX_SESSION_BYTES ||
    !posInt(partSize) ||
    typeof rev !== "string" ||
    (rev !== "" && !REV.test(rev))
  ) {
    throw new Fatal(`${op}: the upload session is not valid`);
  }
  return { path, id, total, partSize, rev };
}

/** Reads `body` to its end; Fatal(SIZE_CHANGED) when it is not exactly `size` bytes. */
async function readToEnd(body: ReadableStream<Uint8Array>, size: number): Promise<void> {
  const reader = body.getReader();
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > size) throw new Fatal(SIZE_CHANGED);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  }
  if (n !== size) throw new Fatal(SIZE_CHANGED);
}

/** `body` without its first `n` bytes (a part whose start the session holds already, R3). */
function withoutFirst(body: ReadableStream<Uint8Array>, n: number): ReadableStream<Uint8Array> {
  let left = n;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        if (left >= chunk.length) {
          left -= chunk.length;
          return;
        }
        controller.enqueue(left > 0 ? chunk.subarray(left) : chunk);
        left = 0;
      },
    }),
  );
}

// ------------------------------------------------------------------------------- writes: names and helpers

/** RateLimited answers a commit may meet beyond the ordinary attempts (`retryWrite`). */
const WRITE_LOCK_RETRIES = 8;
/** The jittered wait after a RateLimited commit without a usable Retry-After: up to this × 2^n. */
const WRITE_LOCK_BASE_MS = 250;
/** No wait after a RateLimited commit is longer than this. */
const WRITE_LOCK_MAX_WAIT_MS = 30_000;
/** A rev: hex, at least 9 characters (files.stone's Rev pattern). */
const REV = /^[0-9a-f]{9,}$/;

/** Two names are the same name when their NFC forms are equal: Dropbox stores names in NFC (Gate 0 1e). */
const sameText = (a: string, b: string) => a === b || a.normalize("NFC") === b.normalize("NFC");
/** The key a folder is kept under: Dropbox ignores case and normalisation. */
const folded = (s: string) => s.normalize("NFC").toLowerCase();
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The path names an item whose path differs only in case (no path in the message), and what to do. */
const caseClash = (op: string) =>
  new Fatal(`${op}: an item whose path differs only in upper/lower case is already there (Dropbox ignores case). ${NAME_CASE_CONFLICT_HELP}`, {
    code: "name_case_conflict",
  });
/** A folder stands where a file is written, moved, copied or deleted. */
const notAFile = (op: string) => new Fatal(`${op}: an item that is not a file is in the way`, { code: "not_a_file" });
/** A file stands where a folder is needed. */
const notAFolder = (op: string) => new Fatal(`${op}: an item that is not a folder is in the way`, { code: "not_a_folder" });

/** A 409 with a `conflict` tag (R17: the only 409 that keeps its status). */
const isConflict = (e: unknown) => e instanceof Fatal && e.status === 409;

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

/** The answered `name` of an item; Fatal when there is none. */
function nameOf(m: Obj, op: string): string {
  const name = m["name"];
  if (typeof name !== "string" || name === "") throw new Fatal(`${op}: the item has no name`);
  return name;
}

/** A file's `rev`; Fatal when it is missing or not one. */
function revOf(m: Obj, op: string): string {
  const rev = m["rev"];
  if (typeof rev !== "string" || !REV.test(rev)) throw new Fatal(`${op}: the file has no valid rev`);
  return rev;
}

/**
 * Whether `there` (a file's metadata) holds the bytes of `src`: the same size and the same
 * content hash, both present. Without a hash on either side nothing is proven.
 */
function holdsSource(there: Obj, src: Obj): boolean {
  if (there[".tag"] !== undefined && there[".tag"] !== "file") return false;
  const a = validatorOf(there);
  return a !== null && a === validatorOf(src) && sizeOf(there) !== null && sizeOf(there) === sizeOf(src);
}

/** The status and code of a RateLimited, for one made again without its delay. */
function rateOpts(e: RateLimited): Omit<ProviderErrorOptions, "retryAfterMs"> {
  const opts: Omit<ProviderErrorOptions, "retryAfterMs"> = {};
  if (e.status !== null) opts.status = e.status;
  if (e.code !== null) opts.code = e.code;
  return opts;
}

/** Whether two answers describe one item (the same Dropbox `id`). */
const sameItem = (a: Obj, b: Obj) => typeof a["id"] === "string" && a["id"] !== "" && a["id"] === b["id"];

/** What a write target is (`placedAs`): nothing, or a file of exactly this name with its rev. */
type Placed = { kind: "free" } | { kind: "file"; rev: string; meta: Obj };

/** What a folder on a path is, as `get_metadata` answered it: its name as Dropbox spells it. */
type FolderState = { kind: "folder"; name: string } | { kind: "file" } | { kind: "missing" };

// ------------------------------------------------------------------------------- provider

type Send = (input: string, init: RequestInit) => Promise<Response>;
type ByteRange = { start: number; end: number };

class DropboxProvider implements Provider {
  readonly capabilities: Capabilities = CAPABILITIES;
  private readonly cfg: DropboxConfig;
  private readonly send: Send;
  private readonly retryOpts: RetryOptions;
  private readonly tokens: AccessTokens;
  private readonly headersMs: number;
  private readonly bodyHeadersMs: number;
  /** Folders looked at (folded path → state), shared by concurrent callers (`folderState`). */
  private readonly folders = new Map<string, Promise<FolderState>>();
  /** Folders being created (folded path), shared by concurrent callers (`createFolder`). */
  private readonly creating = new Map<string, Promise<void>>();

  constructor(cfg: DropboxConfig, deps: DropboxDeps) {
    this.cfg = cfg;
    // No GET or HEAD through Cloudflare's cache; every Dropbox call is a POST, which it never caches.
    this.send = uncachedFetch(deps.fetch);
    this.retryOpts = deps.retry ?? {};
    this.tokens = deps.tokens;
    this.headersMs = deps.timeouts?.headersMs ?? HEADERS_TIMEOUT_MS;
    this.bodyHeadersMs = deps.timeouts?.bodyHeadersMs ?? BODY_HEADERS_TIMEOUT_MS;
  }

  // ----------------------------------------------------------------------------- requests

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /**
   * One request to `<origin>/2/<route>` with the bearer token. A 401 tagged
   * `expired_access_token` or `invalid_access_token`, or without a readable tag, rejects the token
   * and the request goes once more with a new one; a second is AuthExpired. Non-2xx is a typed
   * error (`classifyDropbox`).
   */
  private async request(
    op: string,
    origin: typeof API_ORIGIN | typeof CONTENT_ORIGIN,
    route: string,
    headers: Record<string, string>,
    body: string | Uint8Array | ReadableStream<Uint8Array> | null,
    /** A streamed body's length (`sendSized` makes it exact); required with a stream. */
    streamLength?: number,
  ): Promise<Response> {
    const url = `${origin}/2/${route}`;
    // The backstop of the request cap (Global Constraints): no body over MAX_REQUEST_BODY is sent,
    // whatever a caller passes (`write` and `uploadPart` check the size before they read anything).
    const length = body instanceof Uint8Array ? body.length : body instanceof ReadableStream ? streamLength : 0;
    if (length === undefined || !Number.isSafeInteger(length) || length < 0) {
      if (body instanceof ReadableStream) await body.cancel().catch(() => {});
      throw new Fatal(`${op}: a streamed request body needs its length`);
    }
    if (length > MAX_REQUEST_BODY) {
      if (body instanceof ReadableStream) await body.cancel().catch(() => {});
      throw new Fatal(`${op}: ${length} bytes is over the ${MAX_REQUEST_BODY}-byte limit of one request`);
    }
    // The response headers come after Dropbox has read the body, and a streamed body is read from
    // the source while it is sent: it gets time by its length (at least 1 Mbit/s end to end, the
    // source's reading included), never less than BODY_HEADERS_TIMEOUT_MS (96 MiB: 13.4 min).
    const ms =
      body instanceof ReadableStream && length > 0
        ? appendHeadersMs(length, this.bodyHeadersMs)
        : hasUploadBytes(body)
          ? this.bodyHeadersMs
          : this.headersMs;
    for (let attempt = 1; ; attempt++) {
      const token = await this.tokens.get();
      const init: RequestInit = { method: "POST", headers: { ...headers, authorization: `Bearer ${token}` }, body, redirect: "manual" };
      const res = await headersWithin(op, ms, undefined, (signal) => this.send(url, { ...init, signal }));
      const err = await classifyDropbox(res, op, route);
      if (err === null) return res;
      // A token problem, or a 401 with no readable tag: a new token may help. missing_scope and
      // user_suspended are Fatal (classifyDropbox), so they never come here.
      if (err instanceof AuthExpired && (err.code === null || err.code === "expired_access_token" || err.code === "invalid_access_token")) {
        this.tokens.reject(token);
        // A streamed body is consumed and cannot go again here: the step sends the part again,
        // and its first request (the offset probe) takes a new token.
        if (body instanceof ReadableStream) throw new Transient(`${op}: the access token was refused; the request goes again`);
        if (attempt < 2) continue;
      }
      throw err;
    }
  }

  /**
   * withRetry for a request that commits (`upload`, `create_folder_v2`, `delete_v2`, `move_v2`,
   * `copy_v2`, the session's `finish`). Every one of them may be sent again: a repeat
   * after a commit that landed but whose answer was lost meets its own result, which each caller
   * reads as done (an `add` or `update` onto identical bytes answers that file, R6; a folder that
   * exists; a delete or move whose source is gone; a copy whose target holds the source).
   * A RateLimited answer (the account's write lock: 429 or 409 `too_many_write_operations`, Q7)
   * does not use up the attempts of the other retryable errors: up to WRITE_LOCK_RETRIES more are
   * made, each after the server's `Retry-After` when it is above zero, else a jittered wait (a
   * `Retry-After` of zero under contention would only meet the lock again). A `Retry-After` over
   * WRITE_LOCK_MAX_WAIT_MS gets no extra tries (that is not the lock; withRetry and then the step
   * wait it out), and once the extra tries are used up a zero `Retry-After` is dropped, so
   * withRetry's own attempts back off instead of going out at once. A 429 is an answer, not a
   * timeout, so the time bounds of http.ts (HEADERS_TIMEOUT_MS) still hold for the rest: at most
   * 8 × 30 s + 3 × 30 s of waits on top of them.
   */
  private retryWrite<T>(fn: () => Promise<T>): Promise<T> {
    let limited = 0;
    const sleep = this.retryOpts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const random = this.retryOpts.random ?? Math.random;
    return this.retry(async () => {
      for (;;) {
        try {
          return await fn();
        } catch (e) {
          if (!(e instanceof RateLimited)) throw e;
          // A long Retry-After (too_many_requests can ask for minutes) is not the lock: no extra
          // tries inside the time the server asked for; withRetry and then the step wait it out.
          if ((e.retryAfterMs ?? 0) > WRITE_LOCK_MAX_WAIT_MS) throw e;
          // The extra tries are used up: withRetry's own attempts back off (a Retry-After of 0
          // would send its three at once).
          if (limited >= WRITE_LOCK_RETRIES) throw e.retryAfterMs === 0 ? new RateLimited(e.message, null, rateOpts(e)) : e;
          const wait =
            e.retryAfterMs !== null && e.retryAfterMs > 0
              ? Math.min(e.retryAfterMs, WRITE_LOCK_MAX_WAIT_MS)
              : random() * Math.min(WRITE_LOCK_MAX_WAIT_MS, WRITE_LOCK_BASE_MS * 2 ** Math.min(limited, 6));
          limited++;
          await sleep(wait);
        }
      }
    });
  }

  /** One RPC call (JSON body; `null` for a route without arguments); its answer must be a JSON object. */
  private async rpcOnce(op: string, route: string, args: unknown, max: number = MAX_JSON_BYTES): Promise<Obj> {
    const res = await this.request(op, API_ORIGIN, route, { "content-type": "application/json" }, JSON.stringify(args));
    const parsed = record(await boundedJson<unknown>(res, op, max));
    if (parsed === null) throw new Fatal(`${op} response is not an object`);
    return parsed;
  }

  /** An RPC call that reads, retried. */
  private rpc(op: string, route: string, args: unknown, max: number = MAX_JSON_BYTES): Promise<Obj> {
    return this.retry(() => this.rpcOnce(op, route, args, max));
  }

  /** An RPC call that commits, retried by `retryWrite`. */
  private rpcWrite(op: string, route: string, args: unknown): Promise<Obj> {
    return this.retryWrite(() => this.rpcOnce(op, route, args));
  }

  /**
   * `files/get_metadata` of `path`; null when nothing is there. A file standing on the way is
   * nothing there too, whether Dropbox answers it `path/not_found` or LookupError's
   * `path/not_folder` (the documentation does not say which).
   */
  private async metadata(path: string, op: string): Promise<Obj | null> {
    try {
      return await this.rpc(op, "files/get_metadata", { path: apiPath(path, op) });
    } catch (e) {
      if (e instanceof NotFound || (e instanceof Fatal && e.code === "path_not_folder")) return null;
      throw e;
    }
  }

  /**
   * One `files/download` of `path` (R8): with `range`, the bytes asked for; with `ifMatch`, only
   * while the answer's content hash is that validator. Answers the result header's metadata
   * (null when missing or unparsable) and the body.
   */
  private async download(path: string, range: ByteRange | undefined, ifMatch: string | undefined, op: string): Promise<{ meta: Obj | null; body: ReadableStream<Uint8Array> }> {
    const headers: Record<string, string> = { "dropbox-api-arg": headerJson({ path: apiPath(path, op) }) };
    if (range !== undefined) headers["range"] = `bytes=${range.start}-${range.end - 1}`;
    const res = await this.request(op, CONTENT_ORIGIN, "files/download", headers, null);
    const meta = resultOf(res);
    if (ifMatch !== undefined) {
      if (meta === null) {
        await drain(res);
        throw new Fatal(`${op}: the answer did not describe the file`);
      }
      if (validatorOf(meta) !== ifMatch) {
        await drain(res);
        throw new PreconditionFailed(`${op}: the file changed (its content hash is not the one required)`);
      }
    }
    return { meta, body: await this.ranged(res, range, op) };
  }

  /** The body of a download: whole on a 200; exactly the range on a 206; a 200 to a range cut to it. */
  private async ranged(res: Response, range: ByteRange | undefined, op: string): Promise<ReadableStream<Uint8Array>> {
    const body = res.body ?? emptyStream();
    if (range === undefined && res.status === 200) return body;
    if (range !== undefined && res.status === 206) {
      const cr = /^bytes (\d+)-(\d+)\//.exec(res.headers.get("content-range") ?? "");
      if (cr === null || Number(cr[1]) !== range.start || Number(cr[2]) !== range.end - 1) {
        await body.cancel().catch(() => {});
        throw new Fatal(`${op} returned a different range than requested`);
      }
      return body;
    }
    if (range !== undefined && res.status === 200) return sliceStream(body, range.start, range.end - range.start, op); // Range ignored
    await body.cancel().catch(() => {});
    throw new Fatal(`${op} failed: unexpected HTTP ${res.status}`, { status: res.status });
  }

  // ----------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true; note?: string } | { ok: false; detail: string }> {
    try {
      const account = await this.rpc("dropbox account", "users/get_current_account", null);
      const id = account["account_id"];
      if (typeof id !== "string" || id !== this.cfg.accountId) {
        return { ok: false, detail: "Dropbox answered with another account than the one this remote was connected to — reconnect" };
      }
      await this.rpc("dropbox list", "files/list_folder", { path: "", recursive: false, limit: 1, include_deleted: false });
      const root = record(account["root_info"]);
      const rootNs = root?.["root_namespace_id"];
      const homeNs = root?.["home_namespace_id"];
      if (typeof rootNs === "string" && typeof homeNs === "string" && rootNs !== homeNs) {
        return { ok: true, note: "This is a Dropbox team account: the remote works in your own member folder; team folders are not reached." };
      }
      return { ok: true };
    } catch (e) {
      if (e instanceof AuthExpired) return { ok: false, detail: "Dropbox access was revoked or expired — reconnect" };
      if (e instanceof Fatal && e.code === "missing_scope") {
        return { ok: false, detail: "the Dropbox app lacks a permission this app needs — tick it on the app's Permissions tab, then reconnect" };
      }
      if (e instanceof ProviderError) return { ok: false, detail: e.message };
      return { ok: false, detail: "dropbox connection test failed" };
    }
  }

  /** `users/get_current_account`, the identity call of `testConnection`: one small RPC. */
  async checkAccess(): Promise<void> {
    await this.rpc("dropbox account", "users/get_current_account", null);
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    const op = "dropbox list";
    let page: Obj;
    if (cursor === undefined) {
      const args = { path: apiPath(dir, op), recursive: false, limit: LIST_LIMIT, include_deleted: false, include_non_downloadable_files: true };
      page = await this.rpc(op, "files/list_folder", args, MAX_LISTING_BYTES);
    } else {
      if (!CURSOR.test(cursor)) throw new Fatal(`${op}: the cursor is not a Dropbox cursor`);
      page = await this.rpc(op, "files/list_folder/continue", { cursor }, MAX_LISTING_BYTES);
    }
    const raw = page["entries"];
    if (!Array.isArray(raw)) throw new Fatal(`${op} response has no entries`);
    const prefix = dir === "" ? "" : `${dir}/`;
    const entries: Entry[] = [];
    const unsupported: UnsupportedName[] = [];
    for (const item of raw) {
      const m = record(item);
      const tag = m?.[".tag"];
      const name = m?.["name"];
      if (m === null || typeof name !== "string") throw new Fatal(`${op}: an entry has no name`);
      if (tag === "deleted") continue; // a change since the listing began (R10)
      const path = prefix + name;
      if (!usableName(name)) {
        unsupported.push({ path, isDir: tag === "folder", reason: "name" });
        continue;
      }
      if (tag === "folder") {
        entries.push(dirEntry(path));
      } else if (tag !== "file") {
        unsupported.push({ path, isDir: false, reason: "undescribed" });
      } else if (record(m["symlink_info"]) !== null) {
        unsupported.push({ path, isDir: false, reason: "link" }); // never followed
      } else if (m["is_downloadable"] === false) {
        unsupported.push({ path, isDir: false, reason: "native" }); // a Paper document (Q4)
      } else if (sizeOf(m) === null) {
        unsupported.push({ path, isDir: false, reason: "size" });
      } else {
        entries.push(fileEntry(m, path, op));
      }
    }
    const out: ListPage = { entries };
    if (unsupported.length > 0) out.unsupported = unsupported;
    const more = page["has_more"];
    if (more === true) {
      const next = page["cursor"];
      if (typeof next !== "string" || !CURSOR.test(next)) throw new Fatal(`${op} response has no usable cursor`);
      out.cursor = next;
    } else if (more !== false) {
      throw new Fatal(`${op} response does not say whether more entries follow`);
    }
    return out;
  }

  async stat(path: string): Promise<Entry | null> {
    const op = "dropbox stat";
    if (path === "") return dirEntry(""); // the root has no metadata
    const m = await this.metadata(path, op);
    if (m === null) return null;
    switch (m[".tag"]) {
      case "folder":
        return dirEntry(path);
      case "file":
        return fileEntry(m, path, op);
      default:
        throw new Fatal(`${op}: the item is neither a file nor a folder`);
    }
  }

  async read(path: string, range?: ByteRange, opts: ReadOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const op = "dropbox read";
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal(`${op}: the range is invalid`);
      }
      if (end === start) {
        // Nothing to download; the validator is still checked when one is required.
        if (opts.ifMatch !== undefined) {
          const now = await this.stat(path);
          if (now === null) throw new NotFound(`${op} failed: path_not_found`, { code: "path_not_found" });
          if (now.isDir || now.validator !== opts.ifMatch) throw new PreconditionFailed(`${op}: the file changed (its content hash is not the one required)`);
        }
        return emptyStream();
      }
    }
    const { body } = await this.retry(() => this.download(path, range, opts.ifMatch, op));
    return body;
  }

  /**
   * The whole file and its entry in one request (R9): the download's result header is the entry
   * (null when the header is missing or does not describe a file of a valid size). A folder at
   * `path` (`path/not_file`) answers its entry and an empty body, after one `get_metadata`.
   */
  async readWithEntry(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    const op = "dropbox read";
    let got: { meta: Obj | null; body: ReadableStream<Uint8Array> };
    try {
      got = await this.retry(() => this.download(path, undefined, undefined, op));
    } catch (e) {
      if (e instanceof Fatal && e.code === "path_not_file") {
        const now = await this.stat(path);
        if (now?.isDir === true) return { entry: now, body: emptyStream() };
      }
      throw e;
    }
    const { meta, body } = got;
    const entry = meta !== null && sizeOf(meta) !== null ? fileEntry(meta, path, op) : null;
    return { entry, body };
  }

  // ----------------------------------------------------------------------------- the case rule (Task 5)

  /**
   * The state of the folder at `dir` (one `get_metadata` per folder per instance, shared by
   * concurrent callers). Only a folder is kept: a missing folder or a file is asked for again
   * next time, so a folder made meanwhile (by `mkdirs`, an upload, another client) is seen.
   */
  private folderState(dir: string, op: string): Promise<FolderState> {
    const key = folded(dir);
    const kept = this.folders.get(key);
    if (kept !== undefined) return kept;
    const p = (async (): Promise<FolderState> => {
      const m = await this.metadata(dir, op);
      if (m === null) return { kind: "missing" };
      if (m[".tag"] === "folder") return { kind: "folder", name: nameOf(m, op) };
      return { kind: "file" };
    })();
    this.folders.set(key, p);
    const drop = () => {
      if (this.folders.get(key) === p) this.folders.delete(key);
    };
    p.then((s) => {
      if (s.kind !== "folder") drop();
    }, drop);
    return p;
  }

  /**
   * The folder `dir` as a step of a path: "folder" when it exists spelt exactly as `dir`'s last
   * segment (NFC forms compared), "missing" when nothing is there; Fatal `name_case_conflict` when
   * it is spelt otherwise, `not_a_folder` when a file stands there. Dropbox's own `name` of the
   * folder is compared, never a component of `path_display` (Review Focus 4).
   */
  private async folderOn(dir: string, op: string): Promise<"folder" | "missing"> {
    const s = await this.folderState(dir, op);
    switch (s.kind) {
      case "folder":
        if (!sameText(s.name, baseName(dir))) throw caseClash(op);
        return "folder";
      case "file":
        throw notAFolder(op);
      case "missing":
        return "missing";
    }
  }

  /**
   * The folder walk of `placedAs`, alone: `path`'s folders from the top (`folderOn`). True when
   * every one exists spelt exactly so; false at the first missing one (nothing below it exists).
   * Fatal `name_case_conflict` for a folder spelt otherwise, `not_a_folder` for a file on the way.
   */
  private async foldersOn(path: string, op: string): Promise<boolean> {
    if (path === "") throw new Fatal(`${op}: the root is not a file`);
    apiPath(path, op);
    const segs = path.split("/");
    for (let i = 1; i < segs.length; i++) {
      if ((await this.folderOn(segs.slice(0, i).join("/"), op)) === "missing") return false;
    }
    return true;
  }

  /**
   * What stands at `path`, for a write, move, copy or delete (R6, the Global Constraints' case
   * rule): its folders are walked from the top (`foldersOn`; a missing one means nothing below it
   * exists), then the item itself is read (fresh, never kept). "free": nothing there. "file": a
   * file spelt exactly as `path`'s last segment, with its rev. Fatal `name_case_conflict` when the
   * item or a folder on the way is spelt otherwise, `not_a_file` when the item is a folder,
   * `not_a_folder` when a file stands on the way. Nothing is changed.
   */
  private async placedAs(path: string, op: string): Promise<Placed> {
    if (!(await this.foldersOn(path, op))) return { kind: "free" };
    const m = await this.metadata(path, op);
    if (m === null) return { kind: "free" };
    if (m[".tag"] !== "file") throw notAFile(op);
    if (!sameText(nameOf(m, op), baseName(path))) throw caseClash(op);
    return { kind: "file", rev: revOf(m, op), meta: m };
  }

  // ----------------------------------------------------------------------------- writes (Task 5)

  /**
   * R5, R6. At most SIMPLE_UPLOAD_MAX (0 included): the target is looked at (`placedAs`), the body
   * read into memory (a wrong length → Fatal SIZE_CHANGED) and sent with one `files/upload`, which
   * `retryWrite` may send again: `add` when nothing is there, `update` with the file's rev when it
   * is (`mute: true`, `strict_conflict: false`, `autorename: false`, no `client_modified`). A
   * `conflict` (the target changed since it was looked at) gets one more look and one more upload
   * with the new mode; a second is the classified error. The answered `size` must be `size` and
   * the answered `name` the path's, else Fatal (the engine records nothing). Larger files (up to
   * MAX_REQUEST_BODY) go through an upload session of their own: start, one streamed append of
   * exactly `size` bytes, and the finish `commitSession` sends, with the mode the look gave.
   *
   * `opts.expectNew` (the engine has no index entry for the file; plan 2026-12-18, Task 2): a file
   * of at most SIMPLE_UPLOAD_MAX gets the folder walk only (`foldersOn`) and is committed with
   * `add` without its own `get_metadata`. That is the request a look that found nothing leads to,
   * and Dropbox answers every other case itself: `add` replaces nothing (a file of other bytes or
   * a folder there → `conflict`, which takes the path above: one look, then `update` with the
   * file's rev, `not_a_file` or `name_case_conflict`); a file of identical bytes is answered as
   * that file, nothing written (under another case its `name` fails the name check below; assumed,
   * confirmed at the real-account gate). For a file there without an index entry, that expected
   * `conflict` spends the one extra look and commit a write has, so a second change by someone
   * else meanwhile fails the item with the classified conflict instead of replacing anything. A
   * larger file keeps its look: its session's commit mode is fixed before the bytes go.
   */
  async write(path: string, body: ReadableStream<Uint8Array>, size: number, opts?: PlaceOptions): Promise<void> {
    const op = "dropbox write";
    let place: Placed;
    let id = "";
    try {
      checkSize(size, MAX_REQUEST_BODY, op);
      if (opts?.expectNew === true && size <= SIMPLE_UPLOAD_MAX) {
        await this.foldersOn(path, op);
        place = { kind: "free" };
      } else {
        place = await this.placedAs(path, op);
      }
      // R5: a larger file goes up in a session of its own, so a rate-limited commit never costs
      // the upload again: start (empty), one streamed append, finish (empty, retryable).
      if (size > SIMPLE_UPLOAD_MAX) id = await this.startSession(op);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    if (size > SIMPLE_UPLOAD_MAX) {
      await this.appendBytes(id, 0, body, size, op);
      try {
        await this.commitSession(path, id, size, place.kind === "file" ? place.rev : "", op);
      } catch (e) {
        // The session was begun in this call: a session gone at its finish means a finish that
        // landed with its answer lost and a repeat Dropbox no longer answers (R4.3). The file may
        // well be there; "the destination removed it" would be wrong. The next run copies it again.
        if (e instanceof NotFound) throw new Fatal(`${op}: the upload's answer was lost`, { code: "upload_unconfirmed" });
        throw e;
      }
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readExactly(body, size);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    let meta: Obj;
    try {
      meta = await this.upload(path, bytes, place, op);
    } catch (e) {
      if (!isConflict(e)) throw e;
      meta = await this.upload(path, bytes, await this.placedAs(path, op), op);
    }
    if (sizeOf(meta) !== size) throw new Fatal(`${op}: Dropbox answered another size than was sent`, { code: "size_differs" });
    if (!sameText(nameOf(meta, op), baseName(path))) throw caseClash(op);
  }

  /** One `files/upload` of `bytes` at `path`, in the mode `place` calls for, under `retryWrite`. */
  private upload(path: string, bytes: Uint8Array, place: Placed, op: string): Promise<Obj> {
    const mode = place.kind === "free" ? "add" : { ".tag": "update", update: place.rev };
    const args = { path: apiPath(path, op), mode, autorename: false, mute: true, strict_conflict: false };
    const headers = { "dropbox-api-arg": headerJson(args), "content-type": "application/octet-stream" };
    return this.retryWrite(async () => {
      const res = await this.request(op, CONTENT_ORIGIN, "files/upload", headers, bytes);
      const m = record(await boundedJson<unknown>(res, op));
      if (m === null) throw new Fatal(`${op} response is not an object`);
      return m;
    });
  }

  /**
   * Creates `dir` and its missing parents, from the top: each level is looked at (`folderOn`) and
   * a missing one created with `create_folder_v2`. A folder spelt otherwise is Fatal
   * `name_case_conflict`, a file `not_a_folder`.
   */
  async mkdirs(dir: string): Promise<void> {
    const op = "dropbox mkdirs";
    if (dir === "") return;
    apiPath(dir, op);
    const segs = dir.split("/");
    /** A level was missing: the ones below it cannot exist yet, so they are created without a look. */
    let below = false;
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join("/");
      // Below a missing level a folder is looked at only when it is kept already (a concurrent
      // caller made it meanwhile): then it is not created twice.
      if ((!below || this.folders.has(folded(prefix))) && (await this.folderOn(prefix, op)) === "folder") continue;
      below = true;
      await this.createFolder(prefix, op);
      // The folder is kept now; its name is checked against this caller's spelling (a concurrent
      // caller may have created it in another case under the same key).
      await this.folderOn(prefix, op);
    }
  }

  /** `create_folder_v2` of `dir` (its parent exists), shared by concurrent callers. */
  private createFolder(dir: string, op: string): Promise<void> {
    const key = folded(dir);
    const pending = this.creating.get(key);
    if (pending !== undefined) return pending;
    const p = this.createFolderOnce(dir, op);
    this.creating.set(key, p);
    const clear = () => {
      if (this.creating.get(key) === p) this.creating.delete(key);
    };
    p.then(clear, clear);
    return p;
  }

  /**
   * One `create_folder_v2` under `retryWrite`, then the folder's state is kept. `path/conflict/
   * folder` (made meanwhile: another caller, another client, or our own request whose answer was
   * lost) is looked at again; `path/conflict/file` or `file_ancestor` is `not_a_folder`.
   */
  private async createFolderOnce(dir: string, op: string): Promise<void> {
    let name: string;
    try {
      const made = await this.rpcWrite(op, "files/create_folder_v2", { path: apiPath(dir, op), autorename: false });
      const m = record(made["metadata"]);
      if (m === null) throw new Fatal(`${op} response has no metadata`);
      name = nameOf(m, op);
    } catch (e) {
      if (!isConflict(e)) throw e;
      if ((e as Fatal).code !== "path_conflict_folder") throw notAFolder(op);
      const now = await this.metadata(dir, op);
      if (now === null) throw new Transient(`${op}: the folder changed while it was created`);
      if (now[".tag"] !== "folder") throw notAFolder(op);
      name = nameOf(now, op);
    }
    this.folders.set(folded(dir), Promise.resolve({ kind: "folder", name }));
  }

  /**
   * `delete_v2` of the file at `path` with `parent_rev` = the rev read (R6), so a file replaced
   * in between is not deleted. Nothing there (also a file on the way) is success; a folder is
   * Fatal `not_a_file`; another case `name_case_conflict`. The deletion is Dropbox's ordinary one:
   * the file can be restored from the account's deleted files.
   */
  async delete(path: string): Promise<void> {
    const op = "dropbox delete";
    let place: Placed;
    try {
      place = await this.placedAs(path, op);
    } catch (e) {
      if (e instanceof Fatal && e.code === "not_a_folder") return; // a file on the way: nothing at the path
      throw e;
    }
    if (place.kind === "free") return;
    await this.deleteRev(path, place.rev, op);
  }

  /** `delete_v2` while the file's rev is still `rev`: gone already is success; a newer rev is Transient. */
  private async deleteRev(path: string, rev: string, op: string): Promise<void> {
    try {
      await this.rpcWrite(op, "files/delete_v2", { path: apiPath(path, op), parent_rev: rev });
    } catch (e) {
      if (e instanceof NotFound) return; // gone already, or our own delete whose answer was lost
      if (isConflict(e)) {
        const code = (e as Fatal).code;
        throw new Transient(`${op}: the file changed while it was deleted`, code === null ? {} : { code });
      }
      throw e;
    }
  }

  /**
   * Files only. The source must be a file at exactly `from`, the target nothing or a file at
   * exactly `to` (`placedAs`: an item of another case, the source itself under another spelling
   * included, is never moved onto, deleted or replaced). `move_v2` has no overwrite: a file at
   * the target answers `to/conflict`, and then (`afterRefused`) the move is done when that file
   * holds the source's bytes and the source is gone (an earlier request landed), else that file is
   * deleted by its rev and the move sent once more. The source missing is NotFound.
   */
  async move(from: string, to: string): Promise<void> {
    const op = "dropbox move";
    const src = await this.placedAs(from, op);
    if (src.kind === "free") throw new NotFound(`${op} failed: the source does not exist`);
    // The same item for Dropbox (the same path, or another Unicode form of it): nothing to do.
    if (sameText(from, to)) return;
    await this.placedAs(to, op);
    const once = () => this.rpcWrite(op, "files/move_v2", { from_path: apiPath(from, op), to_path: apiPath(to, op), autorename: false });
    try {
      await once();
      return;
    } catch (e) {
      const next = await this.afterRefused(e, from, to, src.meta, true, true, op);
      if (next === "done") return;
      if (next === "throw") throw e;
    }
    // The move once more, after the target was deleted: its own lost answer is read the same way.
    try {
      await once();
    } catch (e2) {
      if ((await this.afterRefused(e2, from, to, src.meta, true, false, op)) === "done") return;
      throw e2;
    }
  }

  /**
   * Like OneDrive's copy (D11) but synchronous: `copy_v2`. A target that already holds the
   * source's size and content hash is done (an earlier copy landed); any other file there is
   * deleted by its rev first (`copy_v2` never replaces). `known` is not used: the source is read
   * anyway, for the case rule and its content hash. A full account is `quota`.
   */
  async copy(from: string, to: string, _known?: { size: number; validator: string | null }): Promise<void> {
    const op = "dropbox copy";
    const src = await this.placedAs(from, op);
    if (src.kind === "free") throw new NotFound(`${op} failed: the source does not exist`);
    // The same item for Dropbox (the same path, or another Unicode form of it): nothing to do.
    if (sameText(from, to)) return;
    const dst = await this.placedAs(to, op);
    if (dst.kind === "file") {
      // Never the source itself, whatever the spelling, and never a file that already holds it.
      if (sameItem(dst.meta, src.meta) || holdsSource(dst.meta, src.meta)) return;
      await this.deleteRev(to, dst.rev, op);
    }
    const once = () => this.rpcWrite(op, "files/copy_v2", { from_path: apiPath(from, op), to_path: apiPath(to, op), autorename: false });
    try {
      await once();
      return;
    } catch (e) {
      const next = await this.afterRefused(e, from, to, src.meta, false, true, op);
      if (next === "done") return;
      if (next === "throw") throw e;
    }
    // The copy once more, after the target was deleted: its own lost answer is read the same way.
    try {
      await once();
    } catch (e2) {
      if ((await this.afterRefused(e2, from, to, src.meta, false, false, op)) === "done") return;
      throw e2;
    }
  }

  /**
   * A move or copy that ended with `e`. "done": an earlier request of this call landed and its
   * answer was lost (the target holds the source's bytes and, for a move, the source is gone:
   * a repeated move answers `from_lookup/not_found`, a repeated copy `to/conflict`). "again": a
   * `to/conflict` with another file there, which is deleted by its rev (or is gone already), so
   * the request may go once more; only when `mayDelete` (the first request of the call: after the
   * second, nothing more is deleted). "throw": `e` stands (another error, the source missing
   * without the target holding it, the source itself at the target under another spelling, an
   * item of another case or a folder at the target).
   */
  private async afterRefused(
    e: unknown,
    from: string,
    to: string,
    src: Obj,
    move: boolean,
    mayDelete: boolean,
    op: string,
  ): Promise<"done" | "again" | "throw"> {
    const sourceGone = e instanceof NotFound && e.code === "from_lookup_not_found";
    const targetTaken = isConflict(e) && (e as Fatal).code?.startsWith("to_") === true;
    if (!sourceGone && !targetTaken) return "throw";
    const there = await this.placedAs(to, op);
    if (there.kind === "file" && holdsSource(there.meta, src)) {
      if (!move || (await this.metadata(from, op)) === null) return "done";
    }
    if (sourceGone || !mayDelete) return "throw";
    // Never delete the source itself (Dropbox may take `to` for `from` under another spelling).
    if (there.kind === "file" && sameItem(there.meta, src)) return "throw";
    if (there.kind === "file") await this.deleteRev(to, there.rev, op);
    return "again";
  }

  // ----------------------------------------------------------------------------- upload sessions (Task 6)

  /**
   * R2, R4.1: one sequential session per file. The hint is required; a file larger than a
   * session can hold is Fatal. The target is looked at first (`placedAs`: a case clash or a folder
   * in the way fails before any byte is sent), and what was there fixes the commit of every finish
   * of this session: `rev` is the file's rev, or "" when nothing was there.
   */
  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    const op = "dropbox beginUpload";
    if (hint === undefined || !posInt(hint.partSize) || !posInt(hint.totalSize)) {
      throw new Fatal(`${op}: the part size and total size are required`);
    }
    if (hint.totalSize > MAX_SESSION_BYTES) throw new Fatal(`${op}: the file is larger than an upload session can hold`);
    const place = await this.placedAs(path, op);
    const id = await this.startSession(op);
    return { kind: "dropbox", path, id, total: hint.totalSize, partSize: hint.partSize, rev: place.kind === "file" ? place.rev : "" };
  }

  /**
   * One engine part is one `append_v2` (R2) at `(n − 1) × partSize`, after the offset probe (R3):
   * an empty `append_v2` at the part's start. The probe answers 200 (the session is there: the
   * part is sent), or `incorrect_offset` with the offset the session holds: the part's end (an
   * earlier attempt landed: the body is read to its end and the part answered done), inside the
   * part (the bytes it holds are read and dropped, the rest sent at that offset), or outside it
   * (Fatal "behind" / "beyond"). The probe is retried for a network error, a timeout or a 5xx, but
   * its answer is read at once, never retried (`DropboxOffsetMismatch` is a Transient). The data
   * append carries the bytes (`sendSized`, exactly `size`; the body-headers timeout) and is not
   * retried here: its body is consumed, and a step retry runs the probe again, which decides
   * (an `incorrect_offset` on it, a race, is a Transient for that reason). The session's top-level
   * errors: `not_found` → NotFound "dropbox upload session expired", `closed` (committed) → Fatal.
   * Time: the probe at most 4 × HEADERS_TIMEOUT_MS + 3 × 30 s of waits (9.5 min), the append its
   * length at 1 Mbit/s, at least BODY_HEADERS_TIMEOUT_MS (96 MiB: 13.4 min), the source's reading
   * included: 22.9 min per call at most, under the one-hour step.
   */
  async uploadPart(s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number, carry?: Uint8Array): Promise<PartResult> {
    const op = "dropbox uploadPart";
    let sess: DropboxSession;
    let start: number;
    try {
      if (carry !== undefined && carry.length > 0) throw new Fatal(`${op}: Dropbox takes no carried bytes`);
      sess = sessionOf(s, op);
      if (!posInt(partNumber)) throw new Fatal(`${op}: the part number is invalid`);
      checkSize(size, MAX_REQUEST_BODY, op);
      start = (partNumber - 1) * sess.partSize;
      const last = start + size;
      if (size === 0 || last > sess.total || (last < sess.total && size !== sess.partSize)) {
        throw new Fatal(`${op}: the part does not fit the upload`);
      }
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const end = start + size;
    let at: number;
    try {
      at = await this.probe(sess.id, start, op);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    if (at === end) {
      await readToEnd(body, size); // an earlier attempt landed
    } else if (at === start) {
      await this.appendBytes(sess.id, start, body, size, op);
    } else if (at > start && at < end) {
      await this.appendBytes(sess.id, at, withoutFirst(body, at - start), end - at, op);
    } else {
      await body.cancel().catch(() => {});
      throw new Fatal(`dropbox upload session is ${at < start ? "behind" : "beyond"} the part`);
    }
    return { partNumber, etag: `dbx-${partNumber}-${size}` };
  }

  /**
   * R4: every finish of a session is the same request: offset `total`, an empty body, the commit
   * fixed by `beginUpload` (`add`, or `update` with the rev it saw; `autorename: false`,
   * `mute: true`); no new look at the path. It goes under `retryWrite` (sent again after a
   * network error, a timeout, a 5xx, `internal_error` or a rate limit: a repeat of a finish that
   * landed answers 200 with the same file, Gate 0 2g). The session's errors come under
   * `lookup_failed`: `not_found` and `closed` → NotFound "dropbox upload session expired" (the
   * engine's UPLOAD_GONE; R4.3), `incorrect_offset` → Fatal (bytes are missing). A `path/conflict`
   * (the file is no longer the one `beginUpload` saw) → one look and one finish with the mode it
   * gives (R4.4, R6); a second is the classified error. The answered size and name are checked.
   */
  async finishUpload(s: UploadSession, parts: PartReceipt[], carry?: Uint8Array): Promise<void> {
    const op = "dropbox finishUpload";
    if (carry !== undefined && carry.length > 0) throw new Fatal(`${op}: Dropbox takes no carried bytes`);
    const sess = sessionOf(s, op);
    let sum = 0;
    for (const [i, r] of parts.entries()) {
      const m = /^dbx-(\d{1,5})-(\d{1,16})$/.exec(r.etag);
      if (r.partNumber !== i + 1 || m === null || Number(m[1]) !== i + 1) throw new Fatal(`${op}: the part receipts are not in order`);
      sum += Number(m[2]);
    }
    if (parts.length === 0 || sum !== sess.total) throw new Fatal(`${op}: the parts do not make the whole file`);
    await this.commitSession(sess.path, sess.id, sess.total, sess.rev, op);
  }

  /** R14: Dropbox has no call that drops a session; it ends by itself after 7 days. */
  async abortUpload(): Promise<void> {
    // Nothing to send (R14); the contract runs with `abortKeepsSession`.
  }

  /** `upload_session/start` with an empty body; retried (a session begun twice only expires). */
  private async startSession(op: string): Promise<string> {
    const headers = { "dropbox-api-arg": headerJson({}), "content-type": "application/octet-stream" };
    const answer = await this.retry(async () => {
      const res = await this.request(op, CONTENT_ORIGIN, "files/upload_session/start", headers, EMPTY);
      return record(await boundedJson<unknown>(res, op));
    });
    const id = answer?.["session_id"];
    if (typeof id !== "string" || !SESSION_ID.test(id)) throw new Fatal(`${op}: Dropbox answered no usable session id`);
    return id;
  }

  /** The offset probe (R3): the offset the session holds, from an empty `append_v2` at `start`. */
  private probe(id: string, start: number, op: string): Promise<number> {
    const headers = this.appendHeaders(id, start);
    return this.retry(async () => {
      try {
        await drain(await this.request(op, CONTENT_ORIGIN, APPEND_ROUTE, headers, EMPTY));
        return start;
      } catch (e) {
        if (e instanceof DropboxOffsetMismatch) return e.correctOffset; // the answer, read at once
        throw e;
      }
    });
  }

  /** One `append_v2` of exactly `size` bytes of `body` at `offset` (`sendSized`); not retried. */
  private async appendBytes(id: string, offset: number, body: ReadableStream<Uint8Array>, size: number, op: string): Promise<void> {
    if (size > MAX_REQUEST_BODY) {
      await body.cancel().catch(() => {});
      throw new Fatal(`${op}: ${size} bytes is over the ${MAX_REQUEST_BODY}-byte limit of one request`);
    }
    const headers = this.appendHeaders(id, offset);
    const res = await sendSized(body, size, (stream) => this.request(op, CONTENT_ORIGIN, APPEND_ROUTE, headers, stream, size));
    await drain(res);
  }

  private appendHeaders(id: string, offset: number): Record<string, string> {
    return { "dropbox-api-arg": headerJson({ cursor: { session_id: id, offset }, close: false }), "content-type": "application/octet-stream" };
  }

  /**
   * The commit of a session holding `total` bytes at `path` (R4, R6): the finish with the mode
   * `rev` fixes, under `retryWrite`; on a `path/conflict` one look and one finish more. The
   * answered size must be `total` and the name the path's.
   */
  private async commitSession(path: string, id: string, total: number, rev: string, op: string): Promise<void> {
    const finish = (r: string) => {
      const mode = r === "" ? "add" : { ".tag": "update", update: r };
      const args = { cursor: { session_id: id, offset: total }, commit: { path: apiPath(path, op), mode, autorename: false, mute: true, strict_conflict: false } };
      const headers = { "dropbox-api-arg": headerJson(args), "content-type": "application/octet-stream" };
      return this.retryWrite(async () => {
        try {
          const res = await this.request(op, CONTENT_ORIGIN, "files/upload_session/finish", headers, EMPTY);
          const m = record(await boundedJson<unknown>(res, op));
          if (m === null) throw new Fatal(`${op} response is not an object`);
          return m;
        } catch (e) {
          // The session does not hold the whole file: retrying the same finish cannot help.
          if (e instanceof DropboxOffsetMismatch) {
            throw new Fatal(`${op}: the upload session does not hold the whole file`, e.code === null ? {} : { code: e.code });
          }
          throw e;
        }
      });
    };
    let meta: Obj;
    try {
      meta = await finish(rev);
    } catch (e) {
      if (!(isConflict(e) && (e as Fatal).code?.startsWith("path_") === true)) throw e;
      const now = await this.placedAs(path, op);
      meta = await finish(now.kind === "file" ? now.rev : "");
    }
    if (sizeOf(meta) !== total) throw new Fatal(`${op}: Dropbox answered another size than was sent`, { code: "size_differs" });
    if (!sameText(nameOf(meta, op), baseName(path))) throw caseClash(op);
  }
}

export function createDropboxProvider(cfg: DropboxConfig, deps: DropboxDeps): Provider {
  return new DropboxProvider(cfg, deps);
}
