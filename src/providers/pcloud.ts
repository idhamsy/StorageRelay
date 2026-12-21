/**
 * pCloud adapter (its own API, plain fetch, no SDK), connected through OAuth with a fixed token
 * (src/oauth/pcloud.ts, src/oauth/fixed-token.ts; the pCloud plan of 2026-11-29). Everything the
 * engine sees goes through the Provider interface. Written from pCloud's documentation, what Gate 0
 * measured on a real account (the plan's G1 to G19) and pCloud support's written answer of
 * 2026-12-08; the fake (test/fakes/fake-pcloud.ts) is only the test server.
 *
 * Task 4: requests, errors, paths, listing, stat, reads through `readfile`, the connection test.
 * Task 5: whole-file writes, folders, delete, move, copy. Task 6: upload sessions (a large file in
 * parts).
 *
 * Why reads go through `readfile`: a download link is tied to the address that asked for it, and
 * a Worker's next request may leave from another one (Gate 0 part C; support, 2026-12-06), so the
 * bytes come from the API origin itself, with the token. What the app rests on: pCloud's support
 * confirmed in writing on 2026-12-08 that apps may rely on `readfile` with an app's token, pCloud
 * has no stability policy for its API, and the read rule below fails closed if the call changes.
 *
 * - Two origins, both constants (`PCLOUD_API_ORIGIN`, R1), and nothing else: the remote's
 *   `region` picks one, and a region that is not an own key of that table is Fatal when the
 *   provider is built, before any request. No answer of pCloud names a host the adapter fetches:
 *   no link method is called, and a `hosts` or `path` field in an answer is never read. One fetch
 *   for the whole adapter, `uncachedFetch(deps.fetch)`, built once: every request goes through it
 *   (the `readfile` GET with `cache: "no-store"`, every POST as given). The token is only ever in
 *   the `Authorization` header: never in a URL or a form, and there is no fallback that puts it
 *   there.
 * - API calls (`api`, R5): `POST <origin>/<method>` (the method a literal at every call site),
 *   the parameters as a form with `timeformat=timestamp` and, where metadata comes back,
 *   `filtermeta` naming the fields this file reads (never `contents`: pCloud keeps it whatever the
 *   list says). A form whose encoded body is over MAX_FORM_BYTES is Fatal `path_too_long` before
 *   any request (G5: pCloud answered 2002, "not there", to a path of 8,077 bytes; E1: it counts
 *   the path's own bytes, so MAX_FORM_BYTES holds every path of `maxPathBytes`, and the check is a
 *   second line of defence behind the engine's, `maxPathFormBytes`); so is a path over
 *   `maxPathBytes`. Each method is sent only the parameters it takes. `redirect: "manual"`, the
 *   answer's headers within HEADERS_TIMEOUT_MS (`headersWithin`), the body read bounded
 *   (`boundedText`) and parsed by `parsePcloudJson` (ids and hashes as decimal text, R5), under
 *   `withRetry`. A refused token (R4: `result` 1000, 2000, 2094, 2095, or HTTP 401) is rejected
 *   at the token source and the call is made once more; a second refusal is what the token
 *   source's `get()` then throws (R3: the reconnect error), or the AuthExpired itself.
 * - Errors (`classifyPcloud`, R6): see its comment. Messages name the provider, the operation, the
 *   HTTP status and a code (`r<result>`, or the mapped name) only: never a path, a name, an id,
 *   the token or pCloud's `error` text, which is never read. A refused token writes one log line
 *   per refused call, "pcloud: token refused <result>" (or "http401"), and nothing else (10.14).
 * - Paths (R7): an engine path "a/b" is "/a/b" for pCloud, the root "" is "/"; an empty, "." or
 *   ".." segment is Fatal before any request. Names are compared as they are (case-sensitive, not
 *   normalised, R17).
 * - Listing (R7, R8): one `listfolder` by path, not recursive, one answer of at most
 *   PCLOUD_MAX_LISTING_BYTES (8 MiB), pCloud's own cap (10.16; held so that `scanConcurrency` (2)
 *   listings at once fit the isolate: test/measure/pcloud-listing-memory.test.ts), never above http.ts's
 *   MAX_LISTING_BYTES (a larger one is Fatal `folder_too_large`, never retried: the scan fails the
 *   run on it, which is fail-safe: nothing is silently left out and mirror deletes nothing), no
 *   cursor ever (a cursor passed in is Fatal). Nothing is assumed about the order of `contents`. A
 *   file and a folder of one name are both `unsupported` with reason `duplicate` (nothing is
 *   picked); a Crypto folder (`encrypted: true`) is `unsupported` with reason `native`.
 *   A missing folder and a file's path both answer 2005, so both are NotFound. An entry: `size`,
 *   `mtime` = `modified` × 1000, `validator` = `pc:<hash>` for a file.
 * - `stat` (R9): one `stat` by path; the root answers a directory entry without a request; 2055
 *   (and 2002, 2005, 2009) is null. Where a file and a folder share a name it answers the file.
 * - Reads (R10, `read`): one `stat` (its `fileid`, `size` and `hash`, each required; a folder is
 *   Fatal), or (R25, 10.6) the note the public `stat` of this instance left for that path at most
 *   STAT_NOTE_MS ago when `ifMatch` is that note's `pc:<hash>` (taken once; this instance's own
 *   write, move, copy, delete and finishUpload of the path drop it; a noted `fileid` pCloud no
 *   longer has falls back to the full way once); `ifMatch` against `pc:<hash>`; the range from the size (no call for an empty range,
 *   a range at or past the end, or an empty file: an empty stream); then `readfile` calls of at
 *   most READ_CALL_BYTES, by `fileid`, each a GET whose query is exactly `fileid`, `offset` and
 *   `count` (three numbers the adapter checked), at the offset where the last one ended, never two
 *   in flight, the next one only when the stream is pulled after the last one's body ended. The
 *   first call is made before `read` resolves. Each answer is judged by `readfileAnswerKind` (its
 *   comment) and only then read; pieces are passed on as they arrive and counted, no call's body
 *   is held in memory. A read of more than one call withholds its last piece until a closing
 *   `stat` shows the same `hash` (a file replaced in place keeps its `fileid`, G7), else the
 *   stream errors (PreconditionFailed under `ifMatch`, Transient without; a failing closing `stat`
 *   errors it too); a read of one call makes no second `stat`. None of this is atomic, so
 *   `atomicConditionalRead` is not declared (as for Drive and OneDrive). Retries (point 8): a call
 *   is asked again inside the adapter (withRetry, same offset and count) only for a network error
 *   before its headers, or a refusal or status R6 makes Transient or RateLimited; the verdicts
 *   `read_short`, `read_type` and a body that ends early (`read_cut`) are returned out of the
 *   retried function and thrown after it, so they are never asked again here: the engine retries
 *   its step, which starts with a new `stat`. No idle timeout for a body: the step's hour bounds it
 *   (50 minutes for a file alone in its step), as for every adapter.
 * - testConnection (R19): `userinfo`'s `userid` must be the config's, then the root is listed with
 *   `nofiles=1`. `checkAccess` is that first call alone.
 * - Folders (R13, `folderIdOf`, `mkdirs`): per instance, a map from a folder path to the promise of
 *   its id, shared by concurrent callers; the root is id 0 without a request. One
 *   `createfolderifnotexists` by path; on 2002 (a folder above is missing) the parent first, then
 *   once more. A promise that rejects leaves the map. When the answer says `created: true` (or the
 *   call was sent more than once, so an earlier attempt may have made it, or an earlier look at this
 *   folder in this instance did not pass), one `stat` of the path
 *   follows, inside the promise the map holds: if a file of that name is there, every waiting
 *   caller fails Fatal `not_a_folder`, so the app never writes into a folder beside a file of its
 *   name (R7). The owner's ruling: the app removes only a folder this call made (its answer said
 *   `created: true`), never one that was already there. So a folder just made beside a file is
 *   removed again with `deletefolder` (its failure swallowed), and a look that itself fails
 *   (Transient, RateLimited) removes it before it throws, so a retried step makes it anew and
 *   looks; a folder answered `created: false` (after a lost answer, or one left unchecked earlier)
 *   is left where it is, beside the file, and the write still fails `not_a_folder`. That narrows
 *   the gap without closing it: a look that fails for good, a `deletefolder` pCloud does not
 *   answer, a create whose `created: true` answer was lost, and an isolate that dies between the
 *   create and the look leave the folder, and a later instance then gets `created: false` and
 *   does not look. The other way round (`noFolderAt`): before
 *   anything lands on a final name (`write` of a name that is not a temp name, `beginUpload` and
 *   `finishUpload` of such a name, `move`, `copy`) one `stat` of that name; a folder there is
 *   Fatal `not_a_file` (IN_THE_WAY), with no request when this instance holds that folder with a
 *   resolved id (a create still pending is waited for). So the app never puts a file beside a
 *   folder either. A cached id that pCloud no longer knows (2005) is evicted.
 * - Whole files (R11, `write`): `checkSize` against MAX_REQUEST_BODY, the folder's id, then one
 *   `uploadfile` PUT, its parameters in the query (`folderid`, `filename`, `nopartial`; ids and a
 *   temp name of 34 ASCII characters, never a name of the user's), `Content-Length` always (0 for an
 *   empty file), the body through `sendSized` under a header timeout scaled by its length, never
 *   retried here (the body is a stream: the engine sends the file again). **Only ever under a temp
 *   name** (`isTempName`; a cut-off PUT leaves a part of its body under the name, G7): the engine's
 *   temp name as it is, any other name under the adapter's own temp name, then `renamefile` onto
 *   the path (the temp deleted, best effort, when the upload or the rename fails). The answered
 *   `size` and `name` must be what was sent, else Fatal and the uploaded file is deleted: pCloud
 *   keeps a cut-off body, so this is what proves the whole body arrived. A 2005 (the folder went
 *   after its id was cached) evicts the id and is Transient `folder_gone`: the body is spent, so the
 *   step's next try sends the file again and resolves the folder afresh. The `fileid` of a temp name
 *   just uploaded is kept (`uploads`) for `move`, and dropped when that name is moved or deleted; no
 *   other id is ever kept for a file (a copy or an upload onto a name may change it).
 * - Move, copy, delete (R16): `move` by `fileid`, `tofolderid` and `toname` when the adapter has the
 *   id (its own upload), else by `path` and `topath` when the two fit one form, else after one
 *   `stat` of `from` by ids. `copy` by paths when they fit, else the same `stat` and ids. Every id
 *   form names the target in full (`toname` with `tofolderid`). A single path whose own form is over
 *   MAX_FORM_BYTES is `path_too_long` before any request. A missing target folder (2005, or 2002 by
 *   paths) makes the folder again (R13's map) and the call goes once more. These calls run under
 *   `withRetry`: a repeat after a lost answer meets its own result (a move by id lands onto
 *   itself, a copy replaces again, a delete finds nothing); a move whose repeat answers 2009 is
 *   done only when the target holds the size and hash the source had (known for an id move), else
 *   Transient `move_unconfirmed`. `delete` is one
 *   `deletefile` by path; "not there" (2009, and 2002 for a missing folder above) is success. From
 *   a delete only `result` is read. 2003 (no write access, or a folder that cannot be written to) is
 *   Fatal `access_denied` at the first write call, never retried (R6, R14).
 * - Upload sessions (Task 6; R14, R15). One session per file, `{ kind: "pcloud", path, id, total,
 *   partSize }` (`id`: `uploadid` as the decimal text pCloud wrote). `beginUpload` needs the hint,
 *   resolves the parent's folder id first (a missing or refused folder fails before any byte is
 *   sent; an app without write access may already get 2003 there) and sends `upload_create` with
 *   `filesize` (retried: a session begun twice leaves one unused, which pCloud removes after 10 idle
 *   days). `uploadPart`: a carry is a misuse, a part over the request cap or one that does not fit
 *   `[start, total]` (every part but the last exactly `partSize`) is Fatal before any request; then
 *   the probe, `upload_info`: the session's size is the part's start (the part is sent), its end (an
 *   earlier attempt landed: the body is read to its end and the part answered done), strictly inside
 *   it (a write that broke kept a part of its body, G12: the first bytes are dropped and the rest is
 *   sent at that offset), or anything else (Fatal "behind" / "beyond"). The write is one
 *   `upload_write` PUT (`uploadid` and `uploadoffset` in the query, `Content-Length` always, the
 *   body through `sendSized`), its headers awaited for as long as the body takes at 1 Mbit/s
 *   (`uploadHeadersMs`), never retried here: the step goes again and the probe decides. That
 *   deadline aborts the request before anyone asks `upload_info` again, so two attempts of one part
 *   are never in flight together (and pCloud refuses a second write at one offset with 2068, G12,
 *   which is Transient). Time per part: the probe 4 × 2 min + 3 × 30 s, the write 13.4 min for a
 *   part of MAX_REQUEST_BODY: 22.9 min, under the one-hour step. `finishUpload`: receipts 1…k in
 *   order adding up to `total`; `upload_info` must answer exactly `total` (pCloud does not enforce
 *   the declared size, G12: a short or a long session would be saved; this check and the answered
 *   size are the only ones), the folder id again (R13), `upload_save` (`uploadid`, `folderid`,
 *   `name`: a form, never a path) under `withRetry` (R15: sent again after a network error, a
 *   timeout, a 5xx or a rate limit; a repeat of a save that landed answers 0 with the same file, or
 *   2067 when pCloud ended the session with the save: either is taken as it comes, nothing is
 *   guessed); a 2005 (the folder went after its id was cached) evicts the id, and the save goes once
 *   more (a second 2005, or the folder not found again, is Transient `folder_gone`, as for
 *   `uploadfile`). The answered `name` must be the path's and the `size` `total`, after up to 3
 *   `stat` calls a second apart when the save's answer is stale (rclone). The session is not deleted
 *   after a save (R14). Worst case: the probe, the folder, the save and three stats, each up to its
 *   retries and timeouts, can run past the one-hour step; the step then goes again, and a repeated
 *   save is safe (R15). A save onto a temp name registers that name in `uploads` (its `fileid` and
 *   `hash`) so the engine's `move` goes by ids. `abortUpload`: `upload_delete`; 2067 is success.
 *   Every session call answers 2067 for a session pCloud no longer has: deleted, ended, or idle for
 *   10 days since its last use (pCloud support, 2026-12-08; not measured):
 *   `NotFound(PCLOUD_SESSION_GONE)` without a status, at a part and at the save alike (what the item
 *   then shows is the engine's). The adapter counts no days. 2003 on a session call is Fatal
 *   `access_denied` like any write (R6, R14): never retried, nothing special built for it.
 */
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
import { PCLOUD_API_ORIGIN, type PcloudRegion } from "../oauth/pcloud.js";
import type { AccessTokens } from "../oauth/tokens.js";
import { isTempName, TEMP_PREFIX } from "../engine/streams.js";
import {
  BODY_HEADERS_TIMEOUT_MS,
  boundedText,
  emptyStream,
  HEADERS_TIMEOUT_MS,
  headersWithin,
  parseRetryAfter,
  uncachedFetch,
  UPLOAD_MIN_BYTES_PER_SECOND,
  uploadDeadlineMs,
  withRetry,
  type RetryOptions,
} from "./http.js";
import { MAX_JSON_BYTES } from "./json-http.js";
import { parsePcloudJson } from "./pcloud-json.js";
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
  type Provider,
  type ReadOptions,
  type UnsupportedName,
  type UploadHint,
  type UploadSession,
} from "./types.js";

export { parsePcloudJson };

export interface PcloudConfig {
  clientId: string;
  /** secret */
  clientSecret: string;
  /** secret: the OAuth access token; it does not expire (R3). */
  accessToken: string;
  /** Which of the two API origins the token belongs to (R1). */
  region: PcloudRegion;
  /** `userid` from userinfo at connect, as decimal text; a reconnect must match it. */
  userId: string;
  /** The account's email, for the UI only. */
  account: string;
}

export interface PcloudDeps {
  fetch?: typeof fetch;
  retry?: RetryOptions;
  tokens: AccessTokens;
  /** The response-header timeouts (default HEADERS_TIMEOUT_MS; an upload's BODY_HEADERS_TIMEOUT_MS at least); tests only. */
  timeouts?: { headersMs?: number; bodyHeadersMs?: number };
  /** Test seam only: the largest `count` of one readfile call; the default is READ_CALL_BYTES. Never above it. */
  readCallBytes?: number;
  /** Test seam only: the most bytes of one listing answer; the default is PCLOUD_MAX_LISTING_BYTES. Never above it. */
  maxListingBytes?: number;
  /** Test seam only: the largest body `write` sends; the default is MAX_REQUEST_BODY. Never above it (capabilities keep MAX_REQUEST_BODY). */
  maxRequestBody?: number;
  /** Test seam only: the adapter's clock, for the age of a stat note (10.6, R25); default Date.now. */
  now?: () => number;
}

/**
 * The most bytes one readfile call asks for (R10): the size 33 runs from Cloudflare read with
 * (Gate 0 part E). The app's own choice: pCloud imposes no largest `count` (support, 2026-12-08;
 * R18). Raised only after Gate A step 6 reads with larger calls from Cloudflare (Task 10).
 */
export const READ_CALL_BYTES = 8 * 1024 * 1024;
/** `capabilities.maxNameBytes` of every pCloud provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts; R17). */
export const PCLOUD_MAX_NAME_BYTES = 1000;
/** `capabilities.caseSensitiveNames`; also read without a provider through `staticCapabilitiesOf`. */
export const PCLOUD_CASE_SENSITIVE_NAMES = true; // R17: measured at Gate 0 (A.txt and a.txt; not normalised)
/**
 * The longest encoded form body the adapter sends (R5); a longer one fails before any request.
 * Gate A, E1, 2026-12-17: with 12,000 pCloud took paths of 1,508 and 2,954 non-ASCII bytes (forms
 * of about 4,500 and 9,000) and an ASCII path of 3,966 bytes in 16 folders; it counts the path's
 * own bytes (4,000, G5), not the form. 12,288 holds every path of 4,000 bytes whatever its
 * characters. One sample each, one account, US region.
 */
export const MAX_FORM_BYTES = 12_288;
/** The most bytes of a readfile refusal's body that are read (R10 step 5); pCloud's refusals are under 200. */
export const READFILE_REFUSAL_BYTES = 64 * 1024;
/** The message of an upload session pCloud no longer has (2067; R15, Task 6). */
export const PCLOUD_SESSION_GONE = "pcloud upload session gone";

/**
 * How long a note of the public `stat` may stand in for `read`'s own `stat` (10.6, R25): verify and
 * the parts lane read within this time of their `stat`; a file replaced under the same `fileid` by
 * anything but this instance in that window is read as it now is, for a read of one call.
 */
export const STAT_NOTE_MS = 5000;
/** The most stat notes one instance keeps; a new one past it drops the oldest. */
export const STAT_NOTES_MAX = 256;

/**
 * The most bytes of one `listfolder` answer (10.16, security audit 2 B L3): one answer is held as
 * its text, a second copy of it (`parsePcloudJson`'s `replace`) and the parsed tree, and a scan
 * lists `scanConcurrency` folders at once in an isolate of 128 MB. A larger answer is Fatal
 * `folder_too_large` before it can end the isolate. Never above MAX_LISTING_BYTES (32 MiB).
 * Measured 2026-12-17 in Node (test/measure/pcloud-listing-memory.test.ts; heap limit 79 MiB, a
 * baseline of about 12 MiB and a budget of 64 MB over it): with names holding a non-Latin letter
 * (the larger case), two listings of 8 MiB at once fit (62,676 files in each), two of 16 MiB did
 * not, and at four at once only 4 MiB fit (ASCII names: four fit only at 4 MiB too). The owner's
 * decision (OQ-12): 8 MiB and two folders at once (`scanConcurrency` 2), so a folder of about
 * 62,000 files with such names (more with shorter ASCII names, fewer with longer or more non-Latin
 * names) is the largest pCloud folder a run can list; a larger one fails the run with
 * `folder_too_large` (security audit 2, B L3).
 */
export const PCLOUD_MAX_LISTING_BYTES = 8 * 1024 * 1024;

/** `capabilities.maxPathBytes` (R17, G5: a path of 4,057 bytes worked in a form, one of 8,077 did not). */
const PCLOUD_MAX_PATH_BYTES = 4000;
/** The metadata fields `stat` and `read` read (never `contents`). */
const STAT_FIELDS = "name,isfolder,fileid,size,hash,modified";
/** The metadata fields `list` reads, of the folder and of each entry (never `contents`). */
const LIST_FIELDS = "name,isfolder,size,hash,modified,encrypted";
/** The metadata fields of an `uploadfile` answer the adapter reads. */
const UPLOAD_FIELDS = "name,size,fileid,hash";
/** The metadata field of a `createfolderifnotexists` answer the adapter reads (`created` is beside it). */
const FOLDER_FIELDS = "folderid";
/** The metadata fields of a by-ids `renamefile` answer `moveWithEntry` reads (10.5, R24; never `path`). */
const RENAME_FIELDS = "name,size,fileid,parentfolderid,isfolder,hash,modified";
/** The metadata fields of an `upload_save` answer the adapter reads (R14; never `path`). */
const SAVE_FIELDS = "name,size,fileid,hash";
/** The `stat` calls, a second apart, that may follow a save whose answer carries a stale size (R14; rclone). */
const STALE_STATS = 3;
const STALE_WAIT_MS = 1000;
/** The longest id pCloud writes (20 digits), for the length of a save's form before the session exists. */
const LONGEST_ID = "9".repeat(20);
const FORM_TYPE = "application/x-www-form-urlencoded";
/** Decimal digits as pCloud writes an id or a hash, without a sign or a leading zero. */
const DIGITS = /^(?:0|[1-9][0-9]*)$/;

/**
 * `capabilities.maxPathFormBytes` (10.1, R21): MAX_FORM_BYTES less the longest fixed part of a
 * form that carries one path (`stat`, `listfolder`, `createfolderifnotexists`, `deletefile`), so
 * a path whose `pathFormBytes` is at most this fits every such form. Computed, never typed in.
 */
export const PCLOUD_PATH_FORM_BYTES =
  MAX_FORM_BYTES -
  Math.max(
    ...[STAT_FIELDS, LIST_FIELDS, FOLDER_FIELDS, undefined].map((fields) => formOf({ path: "" }, fields).length),
  );

/**
 * How long the response headers of an upload of `size` bytes may take (R14, R18; Dropbox's rule):
 * its body at 1 Mbit/s end to end (the source's reading included), never less than `floor`
 * (BODY_HEADERS_TIMEOUT_MS; a test seam lowers it). A part of MAX_REQUEST_BODY: about 13.4
 * minutes, far below the Workflow step's hour (a test pins it). The capability `uploadDeadline`
 * declares the same numbers, through the same function (`uploadDeadlineMs`, http.ts; 10.7, R26).
 */
export function uploadHeadersMs(size: number, floor: number = BODY_HEADERS_TIMEOUT_MS): number {
  return uploadDeadlineMs({ bytesPerSecond: UPLOAD_MIN_BYTES_PER_SECOND, floorMs: floor }, size);
}

const CAPABILITIES: Capabilities = {
  // readfile takes an offset and a count (R10).
  rangeRead: true,
  // upload_create, upload_write, upload_save (R14; Gate 0 row 11, and pCloud support's word of 2026-12-08).
  multipartUpload: true,
  // upload_write takes a part of any length at the session's offset (R14).
  fixedPartSize: false,
  minPartSize: 1,
  maxParts: 10_000,
  // One upload's limit is the request's (maxRequestBody), declared as WebDAV declares it: the engine
  // then answers OVER_REQUEST_LIMIT for a file that cannot go in parts, never the SFTP text (revision 7.2).
  maxSingleUpload: Number.MAX_SAFE_INTEGER,
  // Every request body is one whole file or one part, at most the app's cap (R5, Global Constraints).
  maxRequestBody: MAX_REQUEST_BODY,
  // 1,000 bytes, the owner's decision of 2026-12-08 (R17, O3): pCloud documents 1,023 and took 1,024 (G8).
  maxNameBytes: PCLOUD_MAX_NAME_BYTES,
  // G5: a path of 4,057 bytes worked in a form, one of 8,077 did not; MAX_FORM_BYTES stands behind it (R17).
  maxPathBytes: PCLOUD_MAX_PATH_BYTES,
  // 10.1, R21: the engine measures a path (and its temp's) as sent, so a path the plan lets through
  // can be sent by every call; with MAX_FORM_BYTES at 12,288 no path of 4,000 bytes is over it.
  maxPathFormBytes: PCLOUD_PATH_FORM_BYTES,
  // renamefile replaces its target and a cut-off upload leaves a part of its body (G7, G13; R11, R12):
  // a temp name, then a rename.
  atomicMove: true,
  // pCloud's docs forbid a backslash in a name (R17; Gate A step 7 looks at what it does with one).
  backslashInNames: false,
  // R17: measured at Gate 0 (A.txt and a.txt are two files; names are not normalised).
  caseSensitiveNames: PCLOUD_CASE_SENSITIVE_NAMES,
  // Nothing is ever held back from a part.
  uploadCarryBytes: 0,
  // An upload id is useless without the token (G12, R14).
  secretSession: false,
  // A trailing space or dot, ":", "?", "*", '"', "<", "|", "con" and a control character were all accepted (R17).
  restrictedNames: false,
  // The app's own choice, not a pCloud limit (R18): a folder is one listfolder answer of up to
  // PCLOUD_MAX_LISTING_BYTES, and this many of them are held at once. 2 (10.16, OQ-12, 2026-12-17):
  // two listings of 8 MiB with non-Latin names fit 64 MB over the baseline, four fit only at 4 MiB.
  // The plan's DstView reads it too: <= 2 keeps one listing below the root at a time (src/engine/dst-view.ts).
  scanConcurrency: 2,
  // The app's own choice, not a pCloud limit (R18: support wrote that none is imposed). Measured clean
  // at Gate A step 8 (about 90 files a minute).
  smallReads: 4,
  // Gate A, E2, 2026-12-17 (10.4b): 2,000 small files from R2, Parallel transfers 3, on the gate
  // build (4 calls a file): 55.0 files a minute at 3, 78.4 at 4 (+43 %), 112.6 at 6 (+44 %); every
  // run 2,000 of 2,000, 0 failed, 0 retries, 0 rate-limit waits; one run a width. Width 3 was
  // measured clean at Gate A step 8 (33 a minute against 22 at 2). The app's choice; pCloud imposes
  // no limit (support, 2026-12-08). (R23)
  smallWrites: 6,
  // atomicConditionalRead is not declared: the hash is checked by a stat, a separate request (R10 step 7).
  // An upload's answer is waited for as long as its body takes at 1 Mbit/s, never under 5 minutes
  // (`uploadHeadersMs`): the engine's part watch holds a part to the same deadline (10.7, R26).
  uploadDeadline: { bytesPerSecond: UPLOAD_MIN_BYTES_PER_SECOND, floorMs: BODY_HEADERS_TIMEOUT_MS },
};

// ------------------------------------------------------------------------------- JSON

type Obj = Record<string, unknown>;

const record = (v: unknown): Obj | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : null);

/** A `result` as a whole number of at least 0, or null when the answer has none. */
const wholeResult = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

const utf8Length = (s: string) => new TextEncoder().encode(s).length;

async function drain(res: Response): Promise<void> {
  if (res.body !== null) await res.body.cancel().catch(() => {});
}

// ------------------------------------------------------------------------------- errors

/** R4: the `result` codes of a refused token (2095: the app was removed in Linked Apps, G19). */
const REFUSED_TOKEN: ReadonlySet<number> = new Set([1000, 2000, 2094, 2095]);
/**
 * R6, R9: "not there" (2055 from stat, 2009 from readfile and checksumfile, 2005 from listfolder; 2002
 * a missing parent). Each is NotFound here; what it means on a write is its caller's (Task 5):
 * `createfolderifnotexists` 2002 = a folder above is missing (made first, then once more);
 * `uploadfile` 2005 = the folder went after its id was cached (evicted, Transient `folder_gone`);
 * `renamefile` and `copyfile` 2009 = the source is gone (NotFound); 2005 = the target folder is
 * missing, 2002 = a folder above it (by ids: the cached id evicted; by paths: a cached id dropped;
 * either way the folder is made again and the call goes once more, and a NotFound after that passes
 * on); `deletefile` 2009 and 2002 = gone, which is success.
 */
const NOT_THERE: ReadonlySet<number> = new Set([2002, 2005, 2009, 2055]);

/**
 * One log line for each call pCloud answered with a refused token (10.14; R4): a fixed text and
 * pCloud's result number (1000, 2000, 2094, 2095), or "http401" for an HTTP 401. Nothing else:
 * never the token, a path, an id, the account, the user id, the client ID, the host, the operation
 * or pCloud's own text. Written where the adapter rejects the token (`resultError` stays pure), so
 * that the code of a token a later sign-in ended can be read in the tail (the plan's 10.R point 7).
 */
function logRefusedToken(err: AuthExpired): void {
  // An AuthExpired here comes from resultError (code r<result>) or from statusError's HTTP 401.
  const code = typeof err.code === "string" && /^r[0-9]{1,6}$/.test(err.code) ? err.code.slice(1) : "http401";
  console.warn(`pcloud: token refused ${code}`);
}

/** R6's row for a non-zero `result` (the body's word). */
function resultError(result: number, op: string): ProviderError {
  const code = `r${result}`;
  const named = `${op} failed: ${code}`;
  if (REFUSED_TOKEN.has(result)) return new AuthExpired(named, { code });
  if (NOT_THERE.has(result)) return new NotFound(named, { code });
  // A missing, deleted or expired upload session (G12; support: 10 idle days), R15.
  if (result === 2067) return new NotFound(PCLOUD_SESSION_GONE, { code });
  if (result === 2008) return new Fatal(`${op} failed: quota (${code})`, { code: "quota" });
  if (result === 2001) return new Fatal(`${op} failed: name_refused (${code})`, { code: "name_refused" });
  if (result === 2003) return new Fatal(`${op} failed: access_denied (${code})`, { code: "access_denied" });
  // The one true conflict (only `copyfile` with `noover`, which the app never sends).
  if (result === 2004) return new Fatal(`${op} failed: HTTP 409 (${code})`, { status: 409, code });
  // A write at the wrong offset: retried, and the session code's probe decides (R14, Task 6).
  if (result === 2068) return new Transient(named, { code });
  // No delay is given; 4000 is "too many login tries from this IP address", and Cloudflare's addresses are shared (R4).
  if (result >= 4000 && result <= 4999) return new RateLimited(named, null, { code });
  if ((result >= 5000 && result <= 5999) || result === 2041) return new Transient(named, { code });
  // 1009, 1011 (readfile without offset or count: a mistake of the app), 2093, 2074 and anything not seen.
  return new Fatal(named, { code });
}

/** R6's rows for an HTTP status that is not 2xx, whatever the body says. */
function statusError(status: number, op: string, retryAfterMs: number | null): ProviderError {
  const message = `${op} failed: HTTP ${status}`;
  if (status === 429 || status === 509) return new RateLimited(message, retryAfterMs, { status });
  // pCloud's answer to an upload without Content-Length (G7): a mistake of the app that no retry mends.
  if (status === 501) return new Fatal(message, { status });
  if (status === 408 || (status >= 500 && status <= 599)) return new Transient(message, { status, retryAfterMs });
  // R4 (not seen: every refusal measured was HTTP 200 with X-Error).
  if (status === 401) return new AuthExpired(message, { status });
  // A 3xx (`redirect: "manual"`), any other 4xx (pCloud's HTML 404 for an unknown method, support
  // 2026-12-08), anything else.
  return new Fatal(message, { status });
}

/**
 * Maps an API answer to a typed error, or null for success (R6, with its revision 7.3 and 7.3.1
 * notes). `result` is the body's `result` as a whole number, or null when the body is not a JSON
 * object with one (the caller never reads the body of a non-2xx answer and passes null).
 * - The HTTP status first: a non-2xx is never success, whatever its body. 429 and 509 →
 *   RateLimited (`retryAfterMs`, the Retry-After the caller read); 408 and 5xx → Transient, except
 *   501 → Fatal; 401 → AuthExpired (a refused token, R4); a 3xx and every other status → Fatal with
 *   the status. So pCloud's HTML 404 for an unknown method is Fatal, never Transient and never
 *   NotFound, and a `result` of 0 under a 4xx is Fatal with the status. A non-zero `result` under a
 *   non-2xx (never seen: every refusal measured was HTTP 200) gets the status's row too: the body
 *   of a non-2xx answer is not read.
 * - HTTP 2xx: `result` 0 → null; no `result` (an edge's page, not JSON) → Transient; otherwise by
 *   `result`: R4's codes → AuthExpired (the caller rejects the token); 2002, 2005, 2009, 2055 →
 *   NotFound; 2067 → NotFound PCLOUD_SESSION_GONE; 2008 → Fatal `quota`; 2001 → Fatal
 *   `name_refused`; 2003 → Fatal `access_denied`; 2004 → Fatal `r2004` with status 409; 2068 →
 *   Transient; 4xxx → RateLimited; 5xxx and 2041 → Transient; anything else → Fatal `r<result>`.
 *   None of these carries a status but 2004's: HTTP 200 says nothing about them.
 * Why an API call keeps its status where a readfile answer's `read_status_<n>` drops it: on an
 * ordinary API call a status means what it means for every other adapter, and the engine's message
 * table may act on it (a 413 is real, a 403 or 409 reads as access refused or a conflict), while a
 * readfile answer without X-Error under an unknown status is not known to be pCloud's word at all.
 */
export function classifyPcloud(status: number, result: number | null, op: string, retryAfterMs: number | null = null): ProviderError | null {
  if (status < 200 || status > 299) return statusError(status, op, retryAfterMs);
  if (result === 0) return null;
  if (result === null) return new Transient(`${op} failed: the answer is not pCloud's`);
  return resultError(result, op);
}

/** A readfile answer of the kind "other" whose status R6 has no row for (R10 step 5, amendment I2). */
function readStatusError(status: number, op: string, retryAfterMs: number | null): ProviderError {
  const rowed = status === 429 || status === 509 || status === 408 || (status >= 300 && status <= 399) || (status >= 500 && status <= 599);
  if (rowed) return statusError(status, op, retryAfterMs);
  // No `status` field: the engine's message table (mappedItemError, src/engine/provider-errors.ts)
  // reads an error's status, and would turn a 403 into "access refused", a 409 into a conflict, a
  // 413 into "too large" and a 507 into "the destination is full", none of which this answer says
  // (without X-Error it is not known to be pCloud's word). The number is in the code and the message.
  return new Fatal(`${op} failed: HTTP ${status} without X-Error (read_status_${status})`, { code: `read_status_${status}` });
}

/** An answer where bytes were asked for that is not bytes (R10 step 5): never asked again here. */
const readType = (op: string) => new Transient(`${op} failed: the answer is not the file's bytes (read_type)`, { code: "read_type" });
const readLength = (op: string) => new Fatal(`${op} failed: the answer is longer than asked (read_length)`, { code: "read_length" });
const readCut = (op: string) => new Transient(`${op} failed: the answer ended before the count asked (read_cut)`, { code: "read_cut" });
const pathTooLong = (op: string) => new Fatal(`${op}: the path is too long for pCloud`, { code: "path_too_long" });

/** The media type of a Content-Type: without its parameters, trimmed, in lower case; "" when absent. */
function mediaType(v: string | null): string {
  return v === null ? "" : (v.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * What a readfile answer is, from its status, its headers and the count asked (R10 step 5).
 * It never looks at a body. In this order:
 * "refusal": an X-Error header is present (any status, any type), or HTTP 200 with the media type
 *            application/json. The only kind whose body is read (at most READFILE_REFUSAL_BYTES). The
 *            caller's verdict: a JSON object whose `result` is a whole number other than 0, and equal to
 *            X-Error when that header is there → classifyPcloud(result); without X-Error, R4's codes do
 *            not reject the token (Transient read_type); anything else → Transient read_type.
 * "other":   none of the above, and not all of: HTTP 200, media type application/octet-stream, no
 *            Content-Encoding, a Content-Length that is absent or decimal digits. The body is never read.
 *            The caller's verdict: HTTP 200 → Transient read_type; else R6's row for the status (429, 509,
 *            408, 5xx, 501, 3xx); a status R6 has no row for → Fatal read_status_<status>, with no
 *            `status` field on the error, never asked again.
 * "bytes":   Content-Length absent or equal to `count`.
 * "short":   Content-Length smaller than `count`.
 * "long":    Content-Length larger than `count` (Fatal read_length before the body is read).
 */
export function readfileAnswerKind(status: number, headers: Headers, count: number): "bytes" | "short" | "long" | "refusal" | "other" {
  if (headers.has("x-error")) return "refusal";
  const type = mediaType(headers.get("content-type"));
  if (status === 200 && type === "application/json") return "refusal";
  const length = headers.get("content-length");
  // Any Content-Encoding, `identity` included, fails closed: the bytes may have been changed on the way.
  if (status !== 200 || type !== "application/octet-stream" || headers.has("content-encoding") || (length !== null && !/^[0-9]+$/.test(length))) {
    return "other";
  }
  if (length === null) return "bytes";
  const n = Number(length);
  if (n === count) return "bytes";
  return n < count ? "short" : "long";
}

// ------------------------------------------------------------------------------- paths and entries

/** The pCloud path of an engine path: "/" for the root, else "/" + path; Fatal for an empty, "." or ".." segment or a path too long. */
function pcloudPath(path: string, op: string): string {
  if (path === "") return "/";
  for (const s of path.split("/")) {
    if (s === "" || s === "." || s === "..") throw new Fatal(`${op}: the path is not valid`);
  }
  if (utf8Length(path) > PCLOUD_MAX_PATH_BYTES) throw pathTooLong(op);
  return `/${path}`;
}

/** R8: `pc:<hash>` (decimal digits as pCloud wrote them), or null. */
function validatorOf(m: Obj): string | null {
  const h = m["hash"];
  return typeof h === "string" && DIGITS.test(h) ? `pc:${h}` : null;
}

/** R8: `modified` (whole seconds, `timeformat=timestamp`) × 1000, or null. */
function mtimeOf(m: Obj): number | null {
  const t = m["modified"];
  return typeof t === "number" && Number.isSafeInteger(t) && t >= 0 && Number.isSafeInteger(t * 1000) ? t * 1000 : null;
}

function sizeOf(m: Obj): number | null {
  const n = m["size"];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

const dirEntry = (path: string): Entry => ({ path, size: 0, mtime: null, isDir: true, validator: null });

/** A listed name the engine can address: not empty, ".", "..", and without "/". */
const usableName = (name: string) => name !== "" && name !== "." && name !== ".." && !name.includes("/");

// ------------------------------------------------------------------------------- reads

/** One readfile call whose answer was taken for bytes: its body and the bytes still expected. */
interface OpenCall {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  left: number;
}

/** What one try of a readfile call ends with, out of `withRetry`: an open call, or a verdict never asked again here. */
type CallOutcome = { kind: "call"; call: OpenCall } | { kind: "fail"; error: ProviderError };

/** The next piece of a call's body, null at its end; a body that breaks is `read_cut`, never asked again here (point 8). */
async function nextPiece(reader: ReadableStreamDefaultReader<Uint8Array>, op: string): Promise<Uint8Array | null> {
  try {
    const r = await reader.read();
    return r.done ? null : r.value;
  } catch {
    throw readCut(op);
  }
}

// ------------------------------------------------------------------------------- provider

/**
 * The methods `api` sends (Tasks 4, 5 and 6): a literal at every call site. `uploadfile` and
 * `upload_write` are PUTs, not sent here.
 */
type ApiMethod =
  | "userinfo"
  | "listfolder"
  | "stat"
  | "createfolderifnotexists"
  | "renamefile"
  | "copyfile"
  | "deletefile"
  | "deletefolder"
  | "upload_create"
  | "upload_info"
  | "upload_save"
  | "upload_delete";

interface ApiOptions {
  /** The fields `filtermeta` names; absent for a call that answers no metadata. */
  filtermeta?: string;
  /** Most bytes of the answer (default MAX_JSON_BYTES). */
  max?: number;
  /** The code of the Fatal for an answer over `max` (default: boundedText's own Fatal). */
  tooLargeCode?: string;
  /** Called before every try `withRetry` makes: a write's caller learns whether its call went more than once (a lost answer). */
  onTry?: () => void;
}

/** A file's id, size and hash: a temp name the adapter has just uploaded, or what one `stat` answered. */
interface KnownFile {
  fileid: string;
  size: number;
  hash: string;
}

/** One entry of the folder map (R13): the promise of the id, and the id once it resolved. */
interface FolderEntry {
  promise: Promise<string>;
  id?: string;
}

/** The form `api` sends: the parameters, `timeformat=timestamp` and `filtermeta` when given (R5). */
function formOf(params: Record<string, string>, filtermeta?: string): string {
  const form = new URLSearchParams(params);
  form.set("timeformat", "timestamp");
  if (filtermeta !== undefined) form.set("filtermeta", filtermeta);
  return form.toString();
}

/** The folder of an engine path ("" for the root) and its last segment. */
const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const joined = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);
const hexOf = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/**
 * The adapter's own temp name for a write of `path` (R11): `.ecs-tmp-<8 random hex>-<first 16 hex of
 * SHA-256(path)>`, the SFTP adapter's form, a name `isTempName` accepts, so the scan never takes it
 * for a file. Random per call.
 */
async function ownTempName(path: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path)));
  return `${TEMP_PREFIX}${hexOf(crypto.getRandomValues(new Uint8Array(4)))}-${hexOf(digest.subarray(0, 8))}`;
}

/** A folder or an upload target that went during the write: the step goes again and resolves it afresh. */
const folderGone = (op: string) => new Transient(`${op} failed: the folder was removed during the write (folder_gone)`, { code: "folder_gone" });
/** R7: a folder stands at the name a file goes to; the engine reads `not_a_file` as IN_THE_WAY. */
const folderInTheWay = (op: string) => new Fatal(`${op}: a folder is where the file goes (not_a_file)`, { code: "not_a_file" });

type Send = (input: string, init: RequestInit) => Promise<Response>;
type ByteRange = { start: number; end: number };

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;

/** The persisted upload session (strings and numbers only; R14). */
interface PcloudSession {
  path: string;
  /** `uploadid` as the decimal text pCloud wrote (R5), never a JavaScript number. */
  id: string;
  total: number;
  partSize: number;
}

/** The session the engine persisted; Fatal (nothing sent) when it is not one of ours. */
function sessionOf(s: UploadSession, op: string): PcloudSession {
  const { path, id, total, partSize } = s as Record<string, unknown>;
  if (
    s.kind !== "pcloud" ||
    typeof path !== "string" ||
    path === "" ||
    typeof id !== "string" ||
    !DIGITS.test(id) ||
    !posInt(total) ||
    !posInt(partSize)
  ) {
    throw new Fatal(`${op}: the upload session is not valid`);
  }
  return { path, id, total, partSize };
}

/** Reads `body` to its end (a part an earlier attempt sent); Fatal(SIZE_CHANGED) when it is not exactly `size` bytes. */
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

/** `body` without its first `n` bytes (a part whose start the session holds already, R14). */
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

class PcloudProvider implements Provider {
  readonly capabilities: Capabilities = CAPABILITIES;
  private readonly cfg: PcloudConfig;
  private readonly origin: string;
  private readonly send: Send;
  private readonly retryOpts: RetryOptions;
  private readonly tokens: AccessTokens;
  private readonly headersMs: number;
  private readonly bodyHeadersMs: number;
  private readonly readCallBytes: number;
  private readonly maxListingBytes: number;
  private readonly maxBody: number;
  /** R13: a folder path to the promise of its id, shared by concurrent callers. */
  private readonly folders = new Map<string, FolderEntry>();
  /** R13: folders whose pair check (`noPair`) was started and has not passed: checked again even when a later call answers `created: false`. */
  private readonly unchecked = new Set<string>();
  /** R11, R16: the temp names this instance has just uploaded, by engine path; dropped when the name is moved or deleted. */
  private readonly uploads = new Map<string, KnownFile>();
  /** R25 (10.6): what the public `stat` last answered for a file, by engine path, and when; bounded by STAT_NOTES_MAX. */
  private readonly notes = new Map<string, KnownFile & { at: number }>();
  /** R25: how many times this instance dropped a note for a change of its own; a stat that saw it move notes nothing. */
  private changes = 0;
  private readonly now: () => number;

  constructor(cfg: PcloudConfig, deps: PcloudDeps) {
    // The value comes from the database: only an own key of the table is a region (R1, Review Focus 1).
    if (typeof cfg.region !== "string" || !Object.hasOwn(PCLOUD_API_ORIGIN, cfg.region)) throw new Fatal("pcloud: the region is not valid");
    const readCallBytes = deps.readCallBytes ?? READ_CALL_BYTES;
    if (!posInt(readCallBytes) || readCallBytes > READ_CALL_BYTES) throw new Fatal("pcloud: readCallBytes must be a whole number from 1 to READ_CALL_BYTES");
    const maxListingBytes = deps.maxListingBytes ?? PCLOUD_MAX_LISTING_BYTES;
    if (!posInt(maxListingBytes) || maxListingBytes > PCLOUD_MAX_LISTING_BYTES) {
      throw new Fatal("pcloud: maxListingBytes must be a whole number from 1 to PCLOUD_MAX_LISTING_BYTES");
    }
    const maxBody = deps.maxRequestBody ?? MAX_REQUEST_BODY;
    if (!posInt(maxBody) || maxBody > MAX_REQUEST_BODY) throw new Fatal("pcloud: maxRequestBody must be a whole number from 1 to MAX_REQUEST_BODY");
    this.cfg = cfg;
    this.origin = PCLOUD_API_ORIGIN[cfg.region];
    // The one fetch of the adapter: every GET (readfile) goes with cache: "no-store"; a POST as given.
    this.send = uncachedFetch(deps.fetch);
    this.retryOpts = deps.retry ?? {};
    this.tokens = deps.tokens;
    this.headersMs = deps.timeouts?.headersMs ?? HEADERS_TIMEOUT_MS;
    this.bodyHeadersMs = deps.timeouts?.bodyHeadersMs ?? BODY_HEADERS_TIMEOUT_MS;
    this.readCallBytes = readCallBytes;
    this.maxListingBytes = maxListingBytes;
    this.maxBody = maxBody;
    this.now = deps.now ?? Date.now;
  }

  /** Notes what the public `stat` answered for the file at `path` (R25): the newest last, the oldest dropped past STAT_NOTES_MAX. */
  private note(path: string, file: KnownFile): void {
    this.notes.delete(path);
    this.notes.set(path, { ...file, at: this.now() });
    if (this.notes.size > STAT_NOTES_MAX) {
      const oldest = this.notes.keys().next();
      if (oldest.done !== true) this.notes.delete(oldest.value);
    }
  }

  /** Drops the note of `path`: this instance changes it (R25). Also keeps a stat in flight from noting it. */
  private dropNote(path: string): void {
    this.notes.delete(path);
    this.changes++;
  }

  /**
   * Runs `change` of `paths` with their notes dropped before it and again after it, whether it
   * succeeded or failed (R25; security audit of brief A, L1): a stat that started before the change
   * (the counter moved under it) and one that started during it (its note dropped at the end) both
   * leave no note of the file as it was.
   */
  private async changing<T>(paths: readonly string[], change: () => Promise<T>): Promise<T> {
    for (const p of paths) this.dropNote(p);
    try {
      return await change();
    } finally {
      for (const p of paths) this.dropNote(p);
    }
  }

  /** The note for `path` when `ifMatch` is its validator and it is at most STAT_NOTE_MS old, taken (removed); else null. */
  private takeNote(path: string, ifMatch: string | undefined): KnownFile | null {
    if (ifMatch === undefined) return null;
    const n = this.notes.get(path);
    if (n === undefined || `pc:${n.hash}` !== ifMatch || this.now() - n.at > STAT_NOTE_MS) return null;
    this.notes.delete(path);
    return { fileid: n.fileid, size: n.size, hash: n.hash };
  }

  // ----------------------------------------------------------------------------- requests

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /**
   * One API call (R5): `POST <origin>/<method>`, the form, retried. A form over MAX_FORM_BYTES is
   * Fatal `path_too_long` before any request. Answers the body as a JSON object (`result` 0).
   */
  private api(method: ApiMethod, params: Record<string, string>, op: string, opts: ApiOptions = {}): Promise<Obj> {
    const body = formOf(params, opts.filtermeta);
    if (body.length > MAX_FORM_BYTES) return Promise.reject(pathTooLong(op));
    const url = `${this.origin}/${method}`;
    return this.retry(() => {
      opts.onTry?.();
      return this.apiOnce(url, body, op, opts);
    });
  }

  /** One try of an API call; a refused token (R4) is rejected and the call made once more (R3 decides the rest). */
  private async apiOnce(url: string, body: string, op: string, opts: ApiOptions): Promise<Obj> {
    for (let attempt = 1; ; attempt++) {
      const token = await this.tokens.get();
      const init: RequestInit = { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": FORM_TYPE }, body, redirect: "manual" };
      const res = await headersWithin(op, this.headersMs, undefined, (signal) => this.send(url, { ...init, signal }));
      let err: ProviderError | null;
      let answer: Obj | null = null;
      if (res.status < 200 || res.status > 299) {
        // Never read: an edge's page, pCloud's HTML 404, a redirect. The status decides (R6).
        await drain(res);
        err = classifyPcloud(res.status, null, op, parseRetryAfter(res.headers.get("retry-after")));
      } else {
        answer = await this.answerOf(res, op, opts);
        err = classifyPcloud(res.status, wholeResult(answer?.["result"]), op);
      }
      if (err === null && answer !== null) return answer;
      if (err === null) throw new Transient(`${op} failed: the answer is not pCloud's`); // not reached: result 0 needs an object
      if (err instanceof AuthExpired) {
        logRefusedToken(err);
        this.tokens.reject(token);
        if (attempt < 2) continue;
        // A second refusal: the fixed token source (R3) marks the remote and throws the reconnect error here.
        await this.tokens.get();
      }
      throw err;
    }
  }

  /** The body of a 2xx answer as a JSON object, read bounded; null when it is not one. */
  private async answerOf(res: Response, op: string, opts: ApiOptions): Promise<Obj | null> {
    let text: string;
    try {
      text = await boundedText(res, op, opts.max ?? MAX_JSON_BYTES);
    } catch (e) {
      // boundedText's only Fatal is "too large"; anything else is a body that broke off.
      if (e instanceof Fatal) {
        throw opts.tooLargeCode === undefined ? e : new Fatal(`${op} failed: the folder is too large for one answer (${opts.tooLargeCode})`, { code: opts.tooLargeCode });
      }
      throw new Transient(`${op} failed: the answer broke off`);
    }
    try {
      return record(parsePcloudJson(text));
    } catch {
      return null; // not JSON: an edge's page (classifyPcloud: Transient)
    }
  }

  /** The `metadata` of one `stat` by path (R9). */
  private async statMeta(path: string, op: string): Promise<Obj> {
    const answer = await this.api("stat", { path: pcloudPath(path, op) }, op, { filtermeta: STAT_FIELDS });
    const m = record(answer["metadata"]);
    if (m === null) throw new Fatal(`${op} response has no metadata`);
    return m;
  }

  // ----------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true; note?: string } | { ok: false; detail: string }> {
    try {
      const who = await this.api("userinfo", {}, "pcloud account");
      const userid = who["userid"];
      if (typeof userid !== "string" || userid !== this.cfg.userId) {
        return { ok: false, detail: "pCloud answered with another account than the one this remote was connected to — reconnect" };
      }
      await this.api("listfolder", { path: "/", nofiles: "1" }, "pcloud list", { filtermeta: "name,isfolder", max: this.maxListingBytes });
      return { ok: true };
    } catch (e) {
      if (e instanceof AuthExpired) return { ok: false, detail: "pCloud refused this remote's access — reconnect" };
      if (e instanceof ProviderError) return { ok: false, detail: e.message };
      return { ok: false, detail: "pcloud connection test failed" };
    }
  }

  /** `userinfo`, the identity call of `testConnection`: one small API call. */
  async checkAccess(): Promise<void> {
    await this.api("userinfo", {}, "pcloud account");
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    const op = "pcloud list";
    // pCloud lists a folder in one answer; the adapter never hands out a cursor.
    if (cursor !== undefined) throw new Fatal(`${op}: pCloud lists a folder in one answer, without a cursor`);
    const answer = await this.api("listfolder", { path: pcloudPath(dir, op) }, op, {
      filtermeta: LIST_FIELDS,
      max: this.maxListingBytes,
      tooLargeCode: "folder_too_large",
    });
    const folder = record(answer["metadata"]);
    if (folder === null) throw new Fatal(`${op} response has no folder`);
    const raw = folder["contents"];
    if (!Array.isArray(raw)) throw new Fatal(`${op} response has no contents`);
    const items: { m: Obj; name: string; isDir: boolean }[] = [];
    const count = new Map<string, number>();
    for (const item of raw) {
      const m = record(item);
      const name = m?.["name"];
      const isfolder = m?.["isfolder"];
      if (m === null || typeof name !== "string") throw new Fatal(`${op}: an entry has no name`);
      if (typeof isfolder !== "boolean") throw new Fatal(`${op}: an entry is neither a file nor a folder`);
      items.push({ m, name, isDir: isfolder });
      count.set(name, (count.get(name) ?? 0) + 1);
    }
    const prefix = dir === "" ? "" : `${dir}/`;
    const entries: Entry[] = [];
    const unsupported: UnsupportedName[] = [];
    for (const { m, name, isDir } of items) {
      const path = prefix + name;
      if (!usableName(name)) {
        unsupported.push({ path, isDir, reason: "name" });
      } else if ((count.get(name) ?? 0) > 1) {
        // A file and a folder of one name (R7): both reported, neither picked.
        unsupported.push({ path, isDir, reason: "duplicate" });
      } else if (isDir) {
        // A Crypto folder: its contents cannot be read with an app's token (Q6).
        if (m["encrypted"] === true) unsupported.push({ path, isDir: true, reason: "native" });
        else entries.push(dirEntry(path));
      } else {
        const size = sizeOf(m);
        if (size === null) unsupported.push({ path, isDir: false, reason: "size" });
        else entries.push({ path, size, mtime: mtimeOf(m), isDir: false, validator: validatorOf(m) });
      }
    }
    const out: ListPage = { entries };
    if (unsupported.length > 0) out.unsupported = unsupported;
    return out;
  }

  async stat(path: string): Promise<Entry | null> {
    const op = "pcloud stat";
    if (path === "") return dirEntry(""); // the root, without a request (R9)
    // R25: only an answer of this call may stand for the path; a failed or other answer leaves no note.
    this.notes.delete(path);
    // A change of this instance's own while the stat is in flight may come after pCloud answered it:
    // then the answer is not noted (any path's change counts; only the saving is lost).
    const changes = this.changes;
    let m: Obj;
    try {
      m = await this.statMeta(path, op);
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
    if (m["isfolder"] === true) return dirEntry(path);
    if (m["isfolder"] !== false) throw new Fatal(`${op}: the item is neither a file nor a folder`);
    const size = sizeOf(m);
    if (size === null) throw new Fatal(`${op}: the file has no valid size`);
    const fileid = m["fileid"];
    const hash = m["hash"];
    // R25: a read with this validator soon after may take this answer for its own stat.
    if (typeof fileid === "string" && DIGITS.test(fileid) && typeof hash === "string" && DIGITS.test(hash) && this.changes === changes) {
      this.note(path, { fileid, size, hash });
    }
    return { path, size, mtime: mtimeOf(m), isDir: false, validator: validatorOf(m) };
  }

  /** R10, points 1 to 3 here, the calls in `readCalls`. */
  async read(path: string, range?: ByteRange, opts: ReadOptions = {}): Promise<ReadableStream<Uint8Array>> {
    const op = "pcloud read";
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new Fatal(`${op}: the range is invalid`);
    }
    // R25: the public stat's note, when `ifMatch` is its validator and it is fresh. A noted fileid
    // pCloud no longer has (the file was replaced by a new one) falls back to the full way once. A
    // noted read that asks for nothing (an empty file, an empty range, or one at or past the end)
    // answers an empty stream with no request, so a file that went since is not NotFound there:
    // inside the same 5 seconds R25 allows.
    const noted = this.takeNote(path, opts.ifMatch);
    if (noted !== null) {
      try {
        return await this.readFile(path, noted, range, opts.ifMatch, op);
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
      }
    }
    // 1. One stat (NotFound passes on as it is); what it must hold, each never guessed.
    const m = await this.statMeta(path, op);
    if (m["isfolder"] !== false) throw new Fatal(`${op}: the path is not a file`);
    const fileid = m["fileid"];
    const size = sizeOf(m);
    const hash = m["hash"];
    if (typeof fileid !== "string" || !DIGITS.test(fileid)) throw new Fatal(`${op}: the stat answer has no file id`);
    if (size === null) throw new Fatal(`${op}: the stat answer has no valid size`);
    if (typeof hash !== "string" || !DIGITS.test(hash)) throw new Fatal(`${op}: the stat answer has no hash`);
    return this.readFile(path, { fileid, size, hash }, range, opts.ifMatch, op);
  }

  /** R10 points 2 and 3, then the calls: `file` is what the opening stat (or its note, R25) answered. */
  private async readFile(path: string, file: KnownFile, range: ByteRange | undefined, ifMatch: string | undefined, op: string): Promise<ReadableStream<Uint8Array>> {
    const { fileid, size, hash } = file;
    // 2. ifMatch, before any byte is asked for.
    if (ifMatch !== undefined && ifMatch !== `pc:${hash}`) throw new PreconditionFailed(`${op}: the file changed (its hash is not the one required)`);
    // 3. The range from the size: nothing to ask for at or past the end, for an empty range or an empty file.
    const start = range?.start ?? 0;
    const end = Math.min(range?.end ?? size, size);
    if (start >= end) return emptyStream();
    return this.readCalls(path, fileid, hash, start, end, ifMatch, op);
  }

  /**
   * R10 points 4 to 8: the readfile calls of [start, end) as one stream (the header's rules). The
   * first call is made before this resolves; each next one when the stream is pulled after the last
   * one's body ended (highWaterMark 0: nothing is asked for ahead of the reader). A read of more
   * than one call passes each piece on when the next one arrives, and the last one only after the
   * closing stat.
   */
  private async readCalls(
    path: string,
    fileid: string,
    hash: string,
    start: number,
    end: number,
    ifMatch: string | undefined,
    op: string,
  ): Promise<ReadableStream<Uint8Array>> {
    const callMax = this.readCallBytes;
    const multi = end - start > callMax;
    const stop = new AbortController();
    /** The offset of the next byte to arrive (the next call's offset once a call's body ended). */
    let pos = start;
    let first = true;
    const open = async (): Promise<OpenCall> => {
      const isFirst = first;
      first = false;
      try {
        return await this.readfileCall(fileid, pos, Math.min(callMax, end - pos), stop.signal, op);
      } catch (e) {
        // 2009 at a later call: the file went, or was replaced through a rename (R10 point 6).
        if (e instanceof NotFound && !isFirst) throw changed(ifMatch, op);
        throw e;
      }
    };
    let call: OpenCall | null = await open();
    /** A read of several calls withholds one piece: the last one waits for the closing stat (point 7). */
    let held: Uint8Array | null = null;
    const dropCall = async () => {
      const c = call;
      call = null;
      if (c !== null) await c.reader.cancel().catch(() => {});
    };
    return new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          try {
            for (;;) {
              let c = call;
              if (c === null) {
                if (pos >= end) {
                  // A cancel while the last call ended (or during the closing stat) makes no request and enqueues nothing.
                  if (stop.signal.aborted) return;
                  if (multi) await this.closingStat(path, hash, ifMatch, op);
                  if (stop.signal.aborted) return;
                  if (held !== null) controller.enqueue(held);
                  held = null;
                  controller.close();
                  return;
                }
                c = await open();
                if (stop.signal.aborted) {
                  await c.reader.cancel().catch(() => {});
                  return;
                }
                call = c;
              }
              const piece = await nextPiece(c.reader, op);
              if (piece === null) {
                if (c.left > 0) throw readCut(op);
                call = null;
                continue;
              }
              if (piece.length === 0) continue;
              // More than asked (possible only without a Content-Length): no byte of it is passed on.
              if (piece.length > c.left) throw readLength(op);
              c.left -= piece.length;
              pos += piece.length;
              if (!multi) {
                controller.enqueue(piece);
                return;
              }
              const out = held;
              held = piece;
              if (out !== null) {
                controller.enqueue(out);
                return;
              }
            }
          } catch (e) {
            held = null;
            await dropCall();
            throw e; // errors the stream: it never closes with fewer or other bytes than the range
          }
        },
        cancel: async () => {
          // Aborts the call in flight and makes no further one.
          stop.abort();
          held = null;
          await dropCall();
        },
      },
      { highWaterMark: 0 },
    );
  }

  /**
   * The closing stat of a read of more than one call (R10 point 7): the hash must still be the
   * first stat's. NotFound (the path is empty now) and a folder there are a moved hash; a refused
   * token is the reconnect error and a Transient or RateLimited after the retries that error (both
   * as `api` throws them); an answer without a hash is Fatal.
   */
  private async closingStat(path: string, hash: string, ifMatch: string | undefined, op: string): Promise<void> {
    let m: Obj;
    try {
      m = await this.statMeta(path, op);
    } catch (e) {
      if (e instanceof NotFound) throw changed(ifMatch, op);
      throw e;
    }
    if (m["isfolder"] !== false) throw changed(ifMatch, op);
    const now = m["hash"];
    if (typeof now !== "string" || !DIGITS.test(now)) throw new Fatal(`${op}: the stat answer has no hash`);
    if (now !== hash) throw changed(ifMatch, op);
  }

  /**
   * One readfile call (R10 points 4, 5, 6, 8): `GET <origin>/readfile?fileid=&offset=&count=`,
   * retried only as point 8 allows. The verdicts that are never asked again here come back out of
   * the retried function and are thrown after it.
   */
  private async readfileCall(fileid: string, offset: number, count: number, signal: AbortSignal, op: string): Promise<OpenCall> {
    if (!DIGITS.test(fileid) || !Number.isSafeInteger(offset) || offset < 0 || !posInt(count)) {
      throw new Fatal(`${op}: the call's numbers are not valid`);
    }
    // Three numbers the adapter checked, and nothing else: no path, no name, no token.
    const url = `${this.origin}/readfile?${new URLSearchParams({ fileid, offset: String(offset), count: String(count) }).toString()}`;
    const outcome = await this.retry(() => this.readfileOnce(url, count, signal, op));
    if (outcome.kind === "fail") throw outcome.error;
    return outcome.call;
  }

  /** One try of a readfile call: the answer's kind decides (`readfileAnswerKind`). */
  private async readfileOnce(url: string, count: number, signal: AbortSignal, op: string): Promise<CallOutcome> {
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) throw new Fatal(`${op}: the read was cancelled`);
      const token = await this.tokens.get();
      const init: RequestInit = { method: "GET", headers: { authorization: `Bearer ${token}` }, redirect: "manual" };
      const res = await headersWithin(op, this.headersMs, signal, (s) => this.send(url, { ...init, signal: s }));
      switch (readfileAnswerKind(res.status, res.headers, count)) {
        case "bytes":
          return { kind: "call", call: { reader: (res.body ?? emptyStream()).getReader(), left: count } };
        case "short":
          // The file became shorter: the next read's stat tells (point 8).
          await drain(res);
          return { kind: "fail", error: new Transient(`${op} failed: the answer is shorter than asked (read_short)`, { code: "read_short" }) };
        case "long":
          await drain(res);
          throw readLength(op);
        case "other": {
          await drain(res);
          if (res.status === 200) return { kind: "fail", error: readType(op) };
          // A retryable row is asked again by withRetry; a Fatal is not.
          throw readStatusError(res.status, op, parseRetryAfter(res.headers.get("retry-after")));
        }
        case "refusal": {
          const result = await this.refusalOf(res, op);
          if (result === null) return { kind: "fail", error: readType(op) };
          const err = resultError(result.code, op);
          if (err instanceof AuthExpired) {
            // Without X-Error such an answer rejects no token (point 5's guard): the opening stat
            // meets a dead token on pCloud's word.
            if (!result.xError) return { kind: "fail", error: readType(op) };
            logRefusedToken(err);
            this.tokens.reject(token);
            if (attempt < 2) continue;
            await this.tokens.get();
          }
          throw err;
        }
      }
    }
  }

  /**
   * The `result` of a readfile answer of the kind "refusal" (R10 step 5), or null when it is not
   * pCloud's word: a body over READFILE_REFUSAL_BYTES or that broke off, not JSON, not an object,
   * no `result`, a `result` of 0 or not a whole number, or an X-Error that names another code.
   * pCloud's `error` text is not read.
   */
  private async refusalOf(res: Response, op: string): Promise<{ code: number; xError: boolean } | null> {
    const xError = res.headers.get("x-error");
    let text: string;
    try {
      text = await boundedText(res, op, READFILE_REFUSAL_BYTES);
    } catch {
      return null;
    }
    let body: Obj | null;
    try {
      body = record(parsePcloudJson(text));
    } catch {
      return null;
    }
    const result = wholeResult(body?.["result"]);
    if (result === null || result === 0) return null;
    if (xError !== null && xError !== String(result)) return null;
    return { code: result, xError: xError !== null };
  }

  // ----------------------------------------------------------------------------- folders (R13)

  /** The id of the folder `dir` ("" is the root, id 0, without a request), made when missing; shared by concurrent callers. */
  private folderIdOf(dir: string, op: string): Promise<string> {
    if (dir === "") return Promise.resolve("0");
    const had = this.folders.get(dir);
    if (had !== undefined) return had.promise;
    const entry: FolderEntry = { promise: this.makeFolder(dir, op) };
    this.folders.set(dir, entry);
    entry.promise.then(
      (id) => {
        entry.id = id;
      },
      () => {
        // A promise that rejects leaves the map: the next caller asks again.
        if (this.folders.get(dir) === entry) this.folders.delete(dir);
      },
    );
    return entry.promise;
  }

  /** Drops the cached id `id` of `dir` (pCloud answered 2005 for it); an entry of another id, or still pending, stays. */
  private evict(dir: string, id: string): void {
    const e = this.folders.get(dir);
    if (e !== undefined && e.id === id) this.folders.delete(dir);
  }

  /**
   * One `createfolderifnotexists` by path; on 2002 (a folder above is missing: the length checks came
   * first, so it is not a path too long) the parent first, then once more. A folder just made (or
   * one an earlier attempt of a call sent more than once may have made) is looked at by `noPair`
   * before its id is handed to anyone.
   */
  private async makeFolder(dir: string, op: string): Promise<string> {
    const path = pcloudPath(dir, op);
    let tries = 0;
    const create = () => this.api("createfolderifnotexists", { path }, op, { filtermeta: FOLDER_FIELDS, onTry: () => tries++ });
    let answer: Obj;
    try {
      answer = await create();
    } catch (e) {
      if (!(e instanceof NotFound) || e.code !== "r2002" || !dir.includes("/")) throw e;
      const parent = dirOf(dir);
      // A resolved id of the parent is stale (pCloud says a folder above is missing): asked afresh.
      const cached = this.folders.get(parent);
      if (cached?.id !== undefined) this.folders.delete(parent);
      await this.folderIdOf(parent, op);
      tries = 0;
      answer = await create();
    }
    const id = record(answer["metadata"])?.["folderid"];
    if (typeof id !== "string" || !DIGITS.test(id)) throw new Fatal(`${op} response has no folder id`);
    const created = answer["created"] === true;
    if (created || tries > 1 || this.unchecked.has(dir)) await this.noPair(dir, id, created, op);
    return id;
  }

  /**
   * R13: one `stat` of a folder just made (or of one whose earlier look did not pass: `unchecked`,
   * or a create sent more than once). pCloud answers the file where a file and a folder share a
   * name (G9), so a file there is found by it, and the write fails Fatal `not_a_folder` (the
   * engine's IN_THE_WAY). Only a folder this call made (`created`: its answer said `created: true`)
   * is removed again (`deletefolder` by id; it removes only an empty folder, and its failure is
   * swallowed), here and when the look itself fails retryably: the owner's ruling, the app never
   * removes a folder that was already there. An answer that is neither a file nor a folder is
   * Fatal and deletes nothing. The folder gone meanwhile is Transient `folder_gone`.
   */
  private async noPair(dir: string, folderid: string, created: boolean, op: string): Promise<void> {
    // Until the look has passed, every later lookup of this folder in this instance looks again.
    this.unchecked.add(dir);
    let m: Obj;
    try {
      m = await this.statMeta(dir, op);
    } catch (e) {
      if (e instanceof NotFound) throw folderGone(op);
      // The look did not happen: a folder this call made (created: true) is removed again (best
      // effort), so that another instance (a retried step) makes it anew and looks, instead of
      // answering created: false and writing into a folder that may stand beside a file of its
      // name (Task 9 review, I-2). A folder that was already there is never removed (the owner's
      // ruling, re-review M-c).
      if (created && e instanceof ProviderError && e.retryable) await this.api("deletefolder", { folderid }, op).catch(() => {});
      throw e;
    }
    if (m["isfolder"] === true) {
      this.unchecked.delete(dir);
      return;
    }
    if (m["isfolder"] !== false) throw new Fatal(`${op}: the item is neither a file nor a folder`);
    // Only a folder this call made; one that was already there stays (the owner's ruling).
    if (created) await this.api("deletefolder", { folderid }, op).catch(() => {});
    throw new Fatal(`${op}: a file is where a folder is needed (not_a_folder)`, { code: "not_a_folder" });
  }

  /**
   * R7 (Task 9 review, I-1): no file is put at a name a folder holds. pCloud lets a file and a
   * folder share a name (a rename, a copy or a save onto a folder's name makes the pair), so
   * before anything lands on a final name one `stat` of it: pCloud answers the file where both
   * exist (G9), so a folder answer means a folder and no file. Fatal `not_a_file` (IN_THE_WAY)
   * then; nothing there, or a file (it is replaced), goes on; an answer that is neither is Fatal
   * (as `stat` and `noPair` treat it). No request when this instance holds a folder of that path
   * with a resolved id; a create of it still pending is waited for first (it may end not_a_folder,
   * a file being there: re-review M-a); checked again after the stat for one made meanwhile.
   */
  private async noFolderAt(path: string, op: string): Promise<void> {
    if (await this.holdsFolder(path)) throw folderInTheWay(op);
    let m: Obj;
    try {
      m = await this.statMeta(path, op);
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
    if (m["isfolder"] === true) throw folderInTheWay(op);
    if (m["isfolder"] !== false) throw new Fatal(`${op}: the item is neither a file nor a folder`);
    if (await this.holdsFolder(path)) throw folderInTheWay(op);
  }

  /** Whether this instance holds a folder at `dir` with a resolved id; a pending create is waited for (a rejection: no folder). */
  private async holdsFolder(dir: string): Promise<boolean> {
    const e = this.folders.get(dir);
    if (e === undefined) return false;
    if (e.id === undefined) await e.promise.catch(() => {});
    return this.folders.get(dir)?.id !== undefined;
  }

  async mkdirs(dir: string): Promise<void> {
    if (dir === "") return;
    await this.folderIdOf(dir, "pcloud mkdirs");
  }

  // ----------------------------------------------------------------------------- whole files (R11)

  /**
   * R11: the file goes up under a temp name only. The engine's temp name (`isTempName`) is uploaded
   * as it is and its id kept for `move`; any other name is uploaded under the adapter's own temp name
   * and renamed onto `path` by id, the temp deleted by its path (best effort) when the rename fails.
   */
  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    return this.changing([path], () => this.writeNow(path, body, size));
  }

  private async writeNow(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    const op = "pcloud write";
    let dir: string;
    let folderid: string;
    try {
      // The cap of every request body (Global Constraints): a larger file fails before any request.
      checkSize(size, this.maxBody, op);
      if (path === "") throw new Fatal(`${op}: the path is not valid`);
      pcloudPath(path, op);
      dir = dirOf(path);
      folderid = await this.folderIdOf(dir, op);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const name = nameOf(path);
    if (isTempName(name)) {
      // A new upload of the name: an id kept for it before may be another file's now.
      this.uploads.delete(path);
      this.uploads.set(path, await this.upload(folderid, dir, name, body, size, op, false));
      return;
    }
    try {
      await this.noFolderAt(path, op);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const temp = await ownTempName(path);
    const file = await this.upload(folderid, dir, temp, body, size, op, true);
    try {
      // A folder of the name made by this instance during the upload (re-review, optional 5).
      if (await this.holdsFolder(path)) throw folderInTheWay(op);
      await this.byIds("renamefile", file, dir, name, op);
    } catch (e) {
      // By the temp's path, never by its id: a rename that landed with its answer lost has put that
      // id at the final name, which a delete by id would remove. A temp already gone answers 2009.
      await this.dropPath(joined(dir, temp));
      throw e;
    }
  }

  /**
   * One `uploadfile` PUT of exactly `size` bytes of `body` as `name` (always a temp name) in the
   * folder `folderid` (R5, R11): the parameters in the query, `Content-Length` always (0 for an empty
   * file), the body through `sendSized`, the headers awaited for as long as the body takes at 1 Mbit/s
   * (at least BODY_HEADERS_TIMEOUT_MS). Never retried here: the body is a stream. `own`: the name is
   * the adapter's own temp, deleted (best effort) when the request failed in a way that may have left
   * a part of the body under it (G7: anything but pCloud's own refusal, which saves nothing).
   */
  private async upload(
    folderid: string,
    dir: string,
    name: string,
    body: ReadableStream<Uint8Array>,
    size: number,
    op: string,
    own: boolean,
  ): Promise<KnownFile> {
    // G7, R11: never a PUT onto a name that is not a temp name.
    if (!isTempName(name) || !DIGITS.test(folderid)) {
      await body.cancel().catch(() => {});
      throw new Fatal(`${op}: an upload goes under a temporary name only`);
    }
    const query = new URLSearchParams({ folderid, filename: name, nopartial: "1", timeformat: "timestamp", filtermeta: UPLOAD_FIELDS });
    const url = `${this.origin}/uploadfile?${query.toString()}`;
    const ms = uploadHeadersMs(size, this.bodyHeadersMs);
    const drop = () => (own ? this.dropPath(joined(dir, name)) : Promise.resolve());
    const token = await this.tokens.get().catch(async (e: unknown) => {
      await body.cancel().catch(() => {});
      throw e;
    });
    let res: Response;
    try {
      res = await sendSized(body, size, (stream) =>
        headersWithin(op, ms, undefined, (signal) =>
          this.send(url, {
            method: "PUT",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": String(size) },
            body: stream,
            redirect: "manual",
            signal,
          }),
        ),
      );
    } catch (e) {
      // A network error, a timeout or a body that ended early (SIZE_CHANGED): a part may be under the name.
      await drop();
      throw e;
    }
    let err: ProviderError | null = null;
    let answer: Obj | null = null;
    let refused = false;
    try {
      if (res.status < 200 || res.status > 299) {
        await drain(res);
        err = classifyPcloud(res.status, null, op, parseRetryAfter(res.headers.get("retry-after")));
      } else {
        answer = await this.answerOf(res, op, {});
        const result = wholeResult(answer?.["result"]);
        refused = result !== null && result !== 0;
        err = classifyPcloud(res.status, result, op);
      }
    } catch (e) {
      await drop();
      throw e;
    }
    if (err !== null) {
      // A refusal saved nothing; a retryable result (5xx, 4xxx, 2041) may come after bytes landed.
      if (!refused || err.retryable) await drop();
      if (err instanceof AuthExpired) {
        // The body is spent: the token is rejected (R3 decides), and the step sends the file again.
        logRefusedToken(err);
        this.tokens.reject(token);
        if ((await this.tokens.get()) === token) throw err;
        throw new Transient(`${op}: the access token was refused; the file is sent again`);
      }
      // The folder went after its id was cached (R13): evicted; the next try resolves it afresh.
      if (err instanceof NotFound) {
        this.evict(dir, folderid);
        throw folderGone(op);
      }
      throw err;
    }
    const list = answer?.["metadata"];
    const m = Array.isArray(list) && list.length === 1 ? record(list[0]) : null;
    const fileid = m?.["fileid"];
    const hash = m?.["hash"];
    if (m === null || typeof fileid !== "string" || !DIGITS.test(fileid) || typeof hash !== "string" || !DIGITS.test(hash)) {
      await this.dropPath(joined(dir, name));
      throw new Fatal(`${op} response has no file`);
    }
    // pCloud keeps a cut-off body (G7): only the answered size proves that the whole body arrived.
    if (sizeOf(m) !== size) {
      await this.dropFile(fileid);
      throw new Fatal(`${op}: pCloud answered another size than was sent (size_differs)`, { code: "size_differs" });
    }
    if (m["name"] !== name) {
      await this.dropFile(fileid);
      throw new Fatal(`${op}: pCloud answered another name than was sent (name_differs)`, { code: "name_differs" });
    }
    return { fileid, size, hash };
  }

  /** Deletes the file `fileid` (an upload of this call), best effort. Only `result` is read. */
  private async dropFile(fileid: string): Promise<void> {
    await this.api("deletefile", { fileid }, "pcloud write").catch(() => {});
  }

  /** Deletes the file at `path` (an upload of this call whose id is not known), best effort. */
  private async dropPath(path: string): Promise<void> {
    try {
      await this.api("deletefile", { path: pcloudPath(path, "pcloud write") }, "pcloud write");
    } catch {
      // Best effort: a temp name left behind is never taken for a file by the scan (isTempName).
    }
  }

  // ----------------------------------------------------------------------------- move, copy, delete (R16)

  /**
   * `from` and `to` as pCloud paths, each a file path whose own form (a `stat` of it) fits
   * MAX_FORM_BYTES: else Fatal (`path_too_long` for a path too long), before any request.
   */
  private pairOf(from: string, to: string, op: string): { path: string; topath: string } {
    if (from === "" || to === "") throw new Fatal(`${op}: the path is not valid`);
    const path = pcloudPath(from, op);
    const topath = pcloudPath(to, op);
    for (const p of [path, topath]) if (formOf({ path: p }, STAT_FIELDS).length > MAX_FORM_BYTES) throw pathTooLong(op);
    return { path, topath };
  }

  /** The file at `path` by one `stat` (R16): its id, size and hash, each required. NotFound passes on. */
  private async knownFile(path: string, op: string): Promise<KnownFile> {
    const m = await this.statMeta(path, op);
    if (m["isfolder"] !== false) throw new Fatal(`${op}: the source is not a file (not_a_file)`, { code: "not_a_file" });
    const fileid = m["fileid"];
    const size = sizeOf(m);
    const hash = m["hash"];
    if (typeof fileid !== "string" || !DIGITS.test(fileid) || size === null || typeof hash !== "string" || !DIGITS.test(hash)) {
      throw new Fatal(`${op}: the stat answer has no file id, size or hash`);
    }
    return { fileid, size, hash };
  }

  /**
   * `renamefile` or `copyfile` by ids (R16): `fileid`, `tofolderid` (R13's map) and `toname`, the
   * target named in full. A 2005 (the target folder went after its id was cached) evicts the id and
   * the call goes once more. A move whose repeat (after a lost answer) answers 2009 is done when the
   * target holds the size and hash the source had. Answers the call's own answer, with the folder id
   * it was sent to and `once`: whether `withRetry` made one try of it (it counts tries, not requests
   * that left: a try that failed before sending counts too, which only makes `once` false more
   * often, never true after a lost answer) (`filtermeta` when given, for `moveWithEntry`), or null
   * when the move was proved by `holds()` (no answer of the rename itself was read).
   */
  private async byIds(
    method: "renamefile" | "copyfile",
    file: KnownFile,
    toDir: string,
    toName: string,
    op: string,
    filtermeta?: string,
  ): Promise<{ answer: Obj; tofolderid: string; once: boolean } | null> {
    for (let round = 1; ; round++) {
      const tofolderid = await this.folderIdOf(toDir, op);
      let tries = 0;
      try {
        const answer = await this.api(method, { fileid: file.fileid, tofolderid, toname: toName }, op, {
          onTry: () => tries++,
          ...(filtermeta === undefined ? {} : { filtermeta }),
        });
        return { answer, tofolderid, once: tries === 1 };
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
        if (e.code === "r2005" && round === 1 && toDir !== "") {
          this.evict(toDir, tofolderid);
          continue;
        }
        if (method === "renamefile" && tries > 1 && (await this.holds(joined(toDir, toName), file, op))) return null;
        throw e;
      }
    }
  }

  /** Whether `path` holds a file of `file`'s size and hash (R16: a move that landed with its answer lost). */
  private async holds(path: string, file: KnownFile, op: string): Promise<boolean> {
    let m: Obj;
    try {
      m = await this.statMeta(path, op);
    } catch (e) {
      if (e instanceof NotFound) return false;
      throw e;
    }
    return m["isfolder"] === false && sizeOf(m) === file.size && m["hash"] === file.hash;
  }

  /**
   * `renamefile` or `copyfile` by paths (R16). A NotFound other than 2009 (the source gone) is the
   * target's folder, or one above it, missing (2005, 2002): a resolved id of that folder is dropped,
   * the folder is made again (R13, with its pair check) and the call goes once more; a NotFound after
   * that is the source's and passes on. A move whose call went more than once and ends NotFound may
   * be the first attempt's own success with its answer lost; without the source's size and hash from
   * before it nothing proves that (R16), so it is Transient `move_unconfirmed` and the step goes
   * again. A copy's repeat replaces the target again: harmless.
   */
  private async byPaths(method: "renamefile" | "copyfile", pair: { path: string; topath: string }, toDir: string, op: string): Promise<void> {
    for (let round = 1; ; round++) {
      let tries = 0;
      try {
        await this.api(method, pair, op, { onTry: () => tries++ });
        return;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
        if (round === 1 && e.code !== "r2009" && toDir !== "") {
          const cached = this.folders.get(toDir);
          if (cached?.id !== undefined) this.folders.delete(toDir);
          await this.folderIdOf(toDir, op);
          continue;
        }
        if (method === "renamefile" && tries > 1) {
          throw new Transient(`${op} failed: the move's answer was lost (move_unconfirmed)`, { code: "move_unconfirmed" });
        }
        throw e;
      }
    }
  }

  async move(from: string, to: string): Promise<void> {
    await this.moved(from, to, false);
  }

  /**
   * `move`, and the entry `stat(to)` would answer when the rename's own answer proves it (10.5, R24):
   * only for a temp this instance uploaded (moved by ids), when the rename was sent once and its
   * answer names that upload's `fileid`, `size` and `hash`, the name and folder id sent, `isfolder`
   * false and a readable `modified`. Anything else, a move by paths, by a stat's ids or proved by
   * `holds()`, answers null and the engine asks `stat` (never an error). Throws what `move` throws.
   */
  async moveWithEntry(from: string, to: string): Promise<Entry | null> {
    return this.moved(from, to, true);
  }

  private moved(from: string, to: string, wantEntry: boolean): Promise<Entry | null> {
    // R25: this instance changes both paths.
    return this.changing([from, to], () => this.movedNow(from, to, wantEntry));
  }

  private async movedNow(from: string, to: string, wantEntry: boolean): Promise<Entry | null> {
    const op = "pcloud move";
    const pair = this.pairOf(from, to, op);
    await this.noFolderAt(to, op);
    const own = this.uploads.get(from);
    let entry: Entry | null = null;
    if (own !== undefined) {
      const done = await this.byIds("renamefile", own, dirOf(to), nameOf(to), op, wantEntry ? RENAME_FIELDS : undefined);
      if (wantEntry && done?.once) entry = renamedEntry(done.answer, own, to, done.tofolderid);
    } else if (formOf(pair).length <= MAX_FORM_BYTES) {
      await this.byPaths("renamefile", pair, dirOf(to), op);
    } else {
      // Two paths that fit a form each but not together (revision 7.1): the ids first, then by ids.
      await this.byIds("renamefile", await this.knownFile(from, op), dirOf(to), nameOf(to), op);
    }
    this.uploads.delete(from);
    this.uploads.delete(to);
    return entry;
  }

  async copy(from: string, to: string): Promise<void> {
    // R25: a copy onto a file keeps its fileid (measured before step 4), so a note of `to` would hand out the new bytes.
    return this.changing([to], () => this.copyNow(from, to));
  }

  private async copyNow(from: string, to: string): Promise<void> {
    const op = "pcloud copy";
    const pair = this.pairOf(from, to, op);
    await this.noFolderAt(to, op);
    if (formOf(pair).length <= MAX_FORM_BYTES) await this.byPaths("copyfile", pair, dirOf(to), op);
    else await this.byIds("copyfile", await this.knownFile(from, op), dirOf(to), nameOf(to), op);
    // pCloud may give the target another id (Gate A step 4): no id is kept for it.
    this.uploads.delete(to);
  }

  async delete(path: string): Promise<void> {
    return this.changing([path], () => this.deleteNow(path)); // R25
  }

  private async deleteNow(path: string): Promise<void> {
    const op = "pcloud delete";
    if (path === "") throw new Fatal(`${op}: the path is not valid`);
    try {
      await this.api("deletefile", { path: pcloudPath(path, op) }, op);
    } catch (e) {
      // 2009, and 2002 for a folder above that is missing: nothing is there, which is what was asked.
      if (!(e instanceof NotFound)) throw e;
    }
    this.uploads.delete(path);
  }

  // ----------------------------------------------------------------------------- upload sessions (Task 6)
  //
  // R14, R15. Where the session rules come from: G12 (Gate 0, measured: behind and beyond are 2068
  // and change nothing; of two writes at one offset the second is refused; a cut-off write keeps a
  // part of its body; the declared size is not enforced; a saved session still answers and a second
  // save answers the same file) and pCloud support's written answer of 2026-12-08 (not measured):
  // the calls are meant for apps; an app without write access gets 2003 on them; a session lives 10
  // days from its last use, any upload call on it counting, and then answers 2067. The adapter
  // counts no days and keeps no clock: a 2067 is NotFound(PCLOUD_SESSION_GONE) wherever it comes.

  /**
   * R14: one session per file. The hint is required; the path's save form must fit MAX_FORM_BYTES;
   * the parent's folder id is resolved (R13) before `upload_create`, so a missing or refused folder
   * fails before any byte is sent.
   */
  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    const op = "pcloud beginUpload";
    if (hint === undefined || !posInt(hint.partSize) || !posInt(hint.totalSize)) {
      throw new Fatal(`${op}: the part size and total size are required`);
    }
    if (path === "") throw new Fatal(`${op}: the path is not valid`);
    pcloudPath(path, op);
    // The save's own form (R5), with the longest ids: a name it cannot carry fails now, not after the parts.
    if (formOf({ uploadid: LONGEST_ID, folderid: LONGEST_ID, name: nameOf(path) }, SAVE_FIELDS).length > MAX_FORM_BYTES) throw pathTooLong(op);
    // A final name (not a temp name) is looked at before any part is sent (R7; re-review M-b): its
    // stat's form must fit, and no folder may stand there. finishUpload looks again before the save.
    const finalName = !isTempName(nameOf(path));
    if (finalName && formOf({ path: pcloudPath(path, op) }, STAT_FIELDS).length > MAX_FORM_BYTES) throw pathTooLong(op);
    await this.folderIdOf(dirOf(path), op);
    if (finalName) await this.noFolderAt(path, op);
    // Retried like any call: a lost answer leaves an unused session, which pCloud removes after 10 idle days.
    const answer = await this.api("upload_create", { filesize: String(hint.totalSize) }, op);
    const id = answer["uploadid"];
    if (typeof id !== "string" || !DIGITS.test(id)) throw new Fatal(`${op}: pCloud answered no upload id`);
    return { kind: "pcloud", path, id, total: hint.totalSize, partSize: hint.partSize };
  }

  /**
   * Part n (1-based) is `[(n − 1) × partSize, + size)`. The probe (`upload_info`) decides what is
   * sent: the whole part (the session is at its start), nothing (at its end: the body is read to
   * its end), the rest (strictly inside: what a broken write kept), or Fatal (behind or beyond).
   * The write is not retried here (its body is spent): the step goes again and the probe decides.
   */
  async uploadPart(s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number, carry?: Uint8Array): Promise<PartResult> {
    const op = "pcloud uploadPart";
    let sess: PcloudSession;
    let start: number;
    try {
      if (carry !== undefined && carry.length > 0) throw new Fatal(`${op}: pCloud takes no carried bytes`);
      sess = sessionOf(s, op);
      if (!posInt(partNumber)) throw new Fatal(`${op}: the part number is invalid`);
      // The cap of every request body (Global Constraints): a larger part fails before any request.
      checkSize(size, this.maxBody, op);
      start = (partNumber - 1) * sess.partSize;
      const last = start + size;
      if (size === 0 || !Number.isSafeInteger(last) || last > sess.total || (last < sess.total && size !== sess.partSize)) {
        throw new Fatal(`${op}: the part does not fit the upload`);
      }
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    const end = start + size;
    let at: number;
    try {
      at = await this.sessionSize(sess.id, op);
    } catch (e) {
      await body.cancel().catch(() => {});
      throw e;
    }
    if (at === end) {
      await readToEnd(body, size); // an earlier attempt landed
    } else if (at === start) {
      await this.writeAt(sess.id, start, body, size, op);
    } else if (at > start && at < end) {
      // A write that broke kept a part of its body (G12): only the rest is sent.
      await this.writeAt(sess.id, at, withoutFirst(body, at - start), end - at, op);
    } else {
      await body.cancel().catch(() => {});
      throw new Fatal(`${op}: the upload session is ${at < start ? "behind" : "beyond"} the part`);
    }
    return { partNumber, etag: `pc-${partNumber}-${size}` };
  }

  /**
   * R14, R15: receipts 1…k in order adding up to `total`; the session must hold exactly `total`
   * bytes; then the save, by the folder's id and the name. The answered name must be the path's
   * and the size `total` (after up to STALE_STATS `stat` calls a second apart when it is stale).
   * The session is not deleted after the save.
   */
  async finishUpload(s: UploadSession, parts: PartReceipt[], carry?: Uint8Array): Promise<void> {
    const op = "pcloud finishUpload";
    if (carry !== undefined && carry.length > 0) throw new Fatal(`${op}: pCloud takes no carried bytes`);
    const sess = sessionOf(s, op);
    // R25: the save replaces the path.
    return this.changing([sess.path], () => this.finishNow(sess, parts, op));
  }

  private async finishNow(sess: PcloudSession, parts: PartReceipt[], op: string): Promise<void> {
    let sum = 0;
    for (const [i, r] of parts.entries()) {
      const m = /^pc-(\d{1,5})-(\d{1,16})$/.exec(r.etag);
      if (r.partNumber !== i + 1 || m === null || Number(m[1]) !== i + 1) throw new Fatal(`${op}: the part receipts are not in order`);
      sum += Number(m[2]);
    }
    if (parts.length === 0 || sum !== sess.total) throw new Fatal(`${op}: the parts do not make the whole file`);
    // pCloud saves a short or a long session as it is (G12): this is what keeps either from being saved.
    const held = await this.sessionSize(sess.id, op);
    if (held !== sess.total) {
      throw new Fatal(`${op}: the upload session holds another size than the file (session_size)`, { code: "session_size" });
    }
    const dir = dirOf(sess.path);
    const name = nameOf(sess.path);
    // R7: never saved onto a folder's name (a temp name is the engine's own: moved, and checked, later).
    if (!isTempName(name)) await this.noFolderAt(sess.path, op);
    const meta = await this.save(sess.id, dir, name, op);
    // A save under another name is left where pCloud put it, on purpose (the safe side): a delete by
    // that name could remove a file that is not this upload's. The item fails; nothing else is done.
    if (meta["name"] !== name) throw new Fatal(`${op}: pCloud answered another name than was sent (name_differs)`, { code: "name_differs" });
    const fresh = sizeOf(meta) === sess.total;
    if (!fresh && !(await this.settles(sess.path, sess.total, op))) {
      throw new Fatal(`${op}: pCloud answered another size than was sent (size_differs)`, { code: "size_differs" });
    }
    // The name holds another file now: an id kept for it before is no longer its own.
    this.uploads.delete(sess.path);
    const fileid = meta["fileid"];
    const hash = meta["hash"];
    // A temp name just saved is moved by the engine next: by ids (R16), with what the save answered.
    // A stale answer's hash is not trusted: such a name is moved by paths.
    if (fresh && isTempName(name) && typeof fileid === "string" && DIGITS.test(fileid) && typeof hash === "string" && DIGITS.test(hash)) {
      this.uploads.set(sess.path, { fileid, size: sess.total, hash });
    }
  }

  /** `upload_delete`; a session pCloud no longer has (2067) is success. */
  async abortUpload(s: UploadSession): Promise<void> {
    const op = "pcloud abortUpload";
    const sess = sessionOf(s, op);
    try {
      await this.api("upload_delete", { uploadid: sess.id }, op);
    } catch (e) {
      if (e instanceof NotFound && e.code === "r2067") return;
      throw e;
    }
  }

  /** The probe (R14): the bytes the session holds, from `upload_info`'s `size`. */
  private async sessionSize(id: string, op: string): Promise<number> {
    const answer = await this.api("upload_info", { uploadid: id }, op);
    const n = sizeOf(answer);
    if (n === null) throw new Fatal(`${op}: pCloud answered no session size`);
    return n;
  }

  /**
   * One `upload_write` PUT of exactly `size` bytes of `body` at `offset` (R5, R14): `uploadid` and
   * `uploadoffset` in the query, `Content-Length` always, the body through `sendSized`, the headers
   * awaited for `uploadHeadersMs`, whose timer aborts the request. Not retried here.
   */
  private async writeAt(id: string, offset: number, body: ReadableStream<Uint8Array>, size: number, op: string): Promise<void> {
    if (!DIGITS.test(id) || !Number.isSafeInteger(offset) || offset < 0 || !posInt(size) || size > MAX_REQUEST_BODY) {
      await body.cancel().catch(() => {});
      throw new Fatal(`${op}: the write's numbers are not valid`);
    }
    const query = new URLSearchParams({ uploadid: id, uploadoffset: String(offset) });
    const url = `${this.origin}/upload_write?${query.toString()}`;
    const ms = uploadHeadersMs(size, this.bodyHeadersMs);
    const token = await this.tokens.get().catch(async (e: unknown) => {
      await body.cancel().catch(() => {});
      throw e;
    });
    const res = await sendSized(body, size, (stream) =>
      headersWithin(op, ms, undefined, (signal) =>
        this.send(url, {
          method: "PUT",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": String(size) },
          body: stream,
          redirect: "manual",
          signal,
        }),
      ),
    );
    let err: ProviderError | null;
    if (res.status < 200 || res.status > 299) {
      await drain(res);
      err = classifyPcloud(res.status, null, op, parseRetryAfter(res.headers.get("retry-after")));
    } else {
      const answer = await this.answerOf(res, op, {});
      err = classifyPcloud(res.status, wholeResult(answer?.["result"]), op);
    }
    if (err === null) return;
    if (err instanceof AuthExpired) {
      // The body is spent: the token is rejected (R3 decides), and the step sends the part again.
      logRefusedToken(err);
      this.tokens.reject(token);
      if ((await this.tokens.get()) === token) throw err;
      throw new Transient(`${op}: the access token was refused; the part is sent again`);
    }
    throw err;
  }

  /**
   * `upload_save` (R14, R15) of the session `id` as `name` in the folder `dir`, by the folder's id
   * (R13), under `withRetry`. A 2005 (the folder went after its id was cached) evicts the id; the
   * folder is resolved afresh and the save goes once more. A second 2005 (its id evicted too), or a
   * NotFound while the folder is resolved, is Transient `folder_gone`; only 2067 passes on as
   * NotFound. Answers the saved file's metadata.
   */
  private async save(id: string, dir: string, name: string, op: string): Promise<Obj> {
    for (let round = 1; ; round++) {
      let folderid: string;
      try {
        folderid = await this.folderIdOf(dir, op);
      } catch (e) {
        if (e instanceof NotFound) throw folderGone(op);
        throw e;
      }
      try {
        const answer = await this.api("upload_save", { uploadid: id, folderid, name }, op, { filtermeta: SAVE_FIELDS });
        const m = record(answer["metadata"]);
        if (m === null) throw new Fatal(`${op} response has no metadata`);
        return m;
      } catch (e) {
        if (!(e instanceof NotFound) || e.code === "r2067") throw e;
        if (e.code === "r2005" && round === 1 && dir !== "") {
          this.evict(dir, folderid);
          continue;
        }
        // Only a session pCloud no longer has (2067) reaches the engine as NotFound (UPLOAD_GONE): a
        // folder that went again is Transient `folder_gone`, as for `uploadfile`, and the step goes
        // again with the session intact. The id that was refused is evicted first (as `uploadfile`
        // does on any NotFound), so that step resolves the folder afresh.
        if (dir !== "") this.evict(dir, folderid);
        throw folderGone(op);
      }
    }
  }

  /** Whether one of up to STALE_STATS `stat` calls, a second apart, shows `path` holding `total` bytes (R14: a stale save answer). */
  private async settles(path: string, total: number, op: string): Promise<boolean> {
    const sleep = this.retryOpts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let i = 0; i < STALE_STATS; i++) {
      await sleep(STALE_WAIT_MS);
      try {
        const m = await this.statMeta(path, op);
        if (m["isfolder"] === false && sizeOf(m) === total) return true;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
      }
    }
    return false;
  }
}

/**
 * The entry a by-ids rename of `file` onto `to` (in the folder `tofolderid`) answered (10.5, R24),
 * or null unless every field is the one expected: the upload's `fileid`, `size` and `hash`, the
 * name and folder id sent, `isfolder` false, and a `modified` to make the entry's time from.
 */
function renamedEntry(answer: Obj, file: KnownFile, to: string, tofolderid: string): Entry | null {
  const m = record(answer["metadata"]);
  if (m === null) return null;
  const mtime = mtimeOf(m);
  const ok =
    m["fileid"] === file.fileid &&
    sizeOf(m) === file.size &&
    m["hash"] === file.hash &&
    m["name"] === nameOf(to) &&
    m["parentfolderid"] === tofolderid &&
    m["isfolder"] === false &&
    mtime !== null;
  return ok ? { path: to, size: file.size, mtime, isDir: false, validator: `pc:${file.hash}` } : null;
}

/** The file changed while it was read (R10 points 6, 7): PreconditionFailed under `ifMatch`, else Transient. */
function changed(ifMatch: string | undefined, op: string): ProviderError {
  return ifMatch !== undefined
    ? new PreconditionFailed(`${op}: the file changed while it was read`)
    : new Transient(`${op} failed: the file changed while it was read (read_changed)`, { code: "read_changed" });
}

/** Builds the adapter; a `region` that is not one of the two, or a seam out of range, is Fatal here (before any request). */
export function createPcloudProvider(cfg: PcloudConfig, deps: PcloudDeps): Provider {
  return new PcloudProvider(cfg, deps);
}
