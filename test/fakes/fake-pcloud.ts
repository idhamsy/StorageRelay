/**
 * In-memory fake pCloud API, the oracle for the pCloud adapter (the pCloud plan of 2026-11-29,
 * Tasks 3a and 3b). Written from pCloud's documentation (the pages listed under the plan's
 * "Facts checked while planning"), from what pCloud answered at Gate 0 (the plan's G1 to G19)
 * and from pCloud support's written answer of 2026-12-08, not from the adapter. Where pCloud is
 * silent the fake takes the stricter side, or answers "not built", so no test can silently
 * depend on an undocumented behaviour.
 *
 * One instance holds one account in one region (`region`, default "us") and is reached at
 * `https://api.pcloud.com` (US) and `https://eapi.pcloud.com` (EU); the method is the path
 * (`/<method>`). Tests create private instances with `createFakePcloud()` and call `handle`
 * directly (e.g. as an injected fetch); `createRoutedFakePcloud()` is two guarded instances, a US
 * account behind api.pcloud.com and an EU account behind eapi.pcloud.com, for routing
 * (vitest.worker.config.ts). The OAuth token endpoint (`/oauth2_token`) is not served here: it is
 * ./fake-oauth.ts's. No other host is served (a download link's content host included).
 *
 * Implemented in round 3a:
 * - Auth (G4, G19): every method needs `Authorization: Bearer <token>` with `isLive(token,
 *   region)` true (default: any non-empty token). No header (or one that is not exactly
 *   `Bearer <x>`: one space, the scheme as written, nothing after the token) →
 *   `result` 1000 "Log in required."; a token that is not live → 2094 "Invalid 'access_token'
 *   provided."; any token on the other region's host → 2094 (G4: a real token at the other
 *   host answered 2094). `/__revoke` stands for "the user removed the app in Linked Apps": that
 *   token answers `revokedResult` (default 2095, G19) from then on; pCloud's text for it was not
 *   recorded, so the fake's text is its own and nothing may read it. A token that `isEnded`
 *   reports (the routing: the OAuth fake's `pcloudEnded`, a token that a later sign-in of the
 *   same app and account ended; the pCloud plan's R22, measured at Gate A step 3, 2026-12-10,
 *   and step 11 (b) and (c), 2026-12-17) answers ENDED_RESULT, 2095, as a removed app's token
 *   does (G19); measured, 10.R, 2026-12-18: a Test of a token ended that way logged
 *   "pcloud: token refused 2095" (the plan's 10.R point 7). **An `access_token` or
 *   `auth` parameter, in the query or in the form, answers HTTP 400, `readfile` included**
 *   (stricter than pCloud, which takes `access_token`, G16: a token in a URL or a form fails the
 *   suite). A `Cookie` header → 400 (pCloud reads parameters from cookies; the app sends none).
 *   Option `writeAccess: false` (support, 2026-12-08: an app granted no write access): every
 *   write answers 2003 while reads work, checked right after the token and before anything
 *   else of the call (the order is not measured: the strict side), so `createfolderifnotexists`
 *   of `/` and of a folder that is there is 2003 too, never `created: false`. The writes:
 *   `createfolderifnotexists`, `uploadfile`, `upload_create`, `upload_write`, `upload_save`,
 *   `upload_delete`, `renamefile`, `copyfile`, `deletefile`, `deletefolder`,
 *   `deletefolderrecursive`, and `upload_info` (support lists it among the calls that need
 *   write access; whether pCloud refuses that read of a session was not said).
 * - Requests (R5, G5, support): the method is the path. Parameters come from the query and, for a
 *   POST, from an `application/x-www-form-urlencoded` body (a POST body of another type → 400);
 *   a parameter named twice (in one place or across both) → 400. `uploadfile` is a PUT with its
 *   parameters in the query (a form body → 400; a POST, i.e. the multipart form, → not built; any
 *   other method → 400); every other method takes GET or POST (else 400). A parameter the method
 *   does not take → "not built" (below), so `recursive`, `showdeleted` and `noshares` on
 *   `listfolder` are 1999 everywhere (the recorded answers: pCloud answered 0 for the root, rclone
 *   saw 1101; nothing in the app uses them). Globals: `timeformat=timestamp` (times as whole
 *   seconds; without it RFC 2822 text such as "Thu, 03 Dec 2026 09:19:00 +0000", so an adapter
 *   that forgets the parameter fails; another value → 400) and `filtermeta` (a comma list: every
 *   metadata object holds only its own fields that are named; a folder's `contents` is kept
 *   whatever the list says, as pCloud listed contents under `filtermeta=name,isfolder` at Gate 0,
 *   and each entry is filtered the same way). A URL longer than
 *   `maxUrlBytes` (default 4,000) gets no answer: `handle` rejects like fetch on a network
 *   failure (G5: no HTTP answer at 4,057 bytes). A request body over `maxBody` (default
 *   MAX_REQUEST_BODY) → 413, Cloudflare's answer, so a test proves the cap. A method name pCloud
 *   does not have → HTTP 404 with an HTML page and no `X-Error` (support, 2026-12-08); a pCloud
 *   method the fake does not build (`getfilelink` and every link method, `logout`,
 *   `listtokens`, `createfolder`, `renamefolder`, `copyfolder`, `upload_list`,
 *   `upload_writefromfile`, the `file_*` calls, the trash and revision calls, …) → HTTP 501
 *   `{ result: 1999, error: "not built: …" }` with `X-Error: 1999`, so an adapter that calls one
 *   fails the suite.
 *   (`logout` and `listtokens` are pCloud methods, measured at G4, and stay "not built" on
 *   purpose: the stricter side, since the app calls neither, R20.)
 * - Answers: HTTP 200, `Content-Type: application/json; charset=utf-8`, pretty-printed with tabs,
 *   `result` first. A refusal is `{ result, error }` with `X-Error: <result>` (G3, G4, G17;
 *   support: "For API calls, key on the result field"). **`hash`, `fileid`, `folderid`,
 *   `parentfolderid`, `userid`, `uploadid` and `deletedfileid` are written as bare digits of 19
 *   or 20 places** (from BigInt; the root's `folderid` is 0, as documented), so a reader that
 *   goes through `JSON.parse` loses digits. Strings are written by `JSON.stringify`, so a name holding `"hash": 5` is
 *   escaped like any other text.
 * - Names and paths (G5, G8): UTF-8, case-sensitive, never normalised (a composed and a
 *   decomposed name are two names); a name of at most `maxNameBytes` (default 1,024, G8) bytes;
 *   NUL, `/`, an empty name, `.` and `..` → 2001; **a backslash and a control character are
 *   accepted and kept** (the adapter must never send a backslash, R17: that is its own test).
 *   A file and a folder may share a name. A path starts with `/` and does not end with one
 *   (the root is `/`), and has no empty, `.` or `..` segment (2010 otherwise); a missing parent
 *   folder → 2002, a missing folder → 2005, a missing file → 2009; a `path` longer than
 *   `maxPathBytes` (default 4,057 bytes) → 2002, as pCloud answered a form of 8,077 bytes (G5),
 *   not 2010. Paths are compared as given.
 * - Metadata: `path` (top-level objects only: entries of `contents` carry none, the stricter
 *   reading of "Recursive listings do not have path provided"), `name`, `created`, `modified`,
 *   `isfolder`, `ismine`, `isshared`, `icon`, `id` (`d…` / `f…`), `folderid` or `fileid`,
 *   `parentfolderid` (not on the root), and for a file `size`, `hash`, `contenttype`,
 *   `category`; `encrypted: true` on a seeded Crypto folder; on a seeded share (`ismine:
 *   false`) `canread`, `canmodify`, `candelete`, `cancreate`, inherited by what it holds.
 *   `hash` is a function of the content (G10: equal bytes, equal hashes; 19 or 20 digits).
 * - `userinfo`: `userid`, `email`, `emailverified`, `premium`, `quota`, `usedquota`,
 *   `language`, `registered`. `userid` is `useridOf(token)` when that option knows the token
 *   (round 3b: the routing wires it to the OAuth fake's `pcloudUseridOf`, the userid the code
 *   was registered with), else the account's own; an answer of `useridOf` that is neither null
 *   nor decimal digits throws, as an `account.userid` that is not digits does.
 * - `listfolder` (`path` or `folderid`; `nofiles`): the folder's metadata with `contents`, **in
 *   no particular order** (a seeded shuffle that changes on every listing, option
 *   `shuffleSeed`), one answer, no paging. A missing folder and a file's path → 2005 (G9); of a
 *   name a file and a folder share → the folder. A Crypto folder → 2003 (not measured).
 * - `stat` (`path` or `fileid`): `{ metadata }`; a file → `isfolder: false`, a folder → true, a
 *   missing name → 2055 "File or folder not found." (G9), a missing parent → 2002, an unknown
 *   `fileid` → 2009; of a name a file and a folder share → the file (G9); `/` → the root.
 * - `createfolderifnotexists` (`path`, or `folderid` + `name`): `{ created, metadata }`;
 *   `created: false` and the same id when the folder is there (G6); a missing parent → 2002; an
 *   unknown `folderid` → 2005. A file of the name does not stop it (a file and a folder may
 *   share a name).
 * - `uploadfile` (G7): PUT, query `folderid` or `path`, `filename`, `nopartial` (taken, no
 *   effect, G7); the body is the file. **No `Content-Length` → HTTP 501 with an HTML body, no
 *   JSON**; an empty body with `Content-Length: 0` → a file of size 0 (`emptyPut` default
 *   "accepted"; "refused" answers the same 501); over `quotaBytes` → 2008. The same name
 *   replaces the file, **keeps its `fileid`** and records a revision; the same bytes again
 *   change nothing but `modified`. Answer `{ fileids: [id], metadata: [meta] }`. Fault `kept:
 *   n`: the first `n` bytes of the body are saved under the name, replacing a file already
 *   there, whatever `nopartial` says, and the caller gets a network error (G7).
 * - `readfile` (G16, G17, support): GET with the parameters in the query, or a POST form; the
 *   file by `fileid` or `path`; **no `count` (also when `offset` is missing as well, or only a
 *   `Range` header was sent) → 1011 "Please provide 'count'."; `count` and no `offset` → 1009
 *   "Please provide 'offset'."**; a `count` or `offset` that is not decimal digits → 1011 /
 *   1009 (not measured: the strict side); a path that is not there, a folder's path and an
 *   unknown or deleted `fileid` → 2009 "File not found.". Success: **HTTP 200, `Content-Type:
 *   application/octet-stream`, `Content-Length`, the bytes `[offset, min(offset + count,
 *   size))`, and no `X-Error`, `Content-Range` or `ETag`**; `count=0`, and an offset at or past
 *   the end → 0 bytes, HTTP 200 (support: no largest `count`). A `Range` header is not acted
 *   on; `/__dump` keeps it. The calls in flight are counted per token, from the request until
 *   its body has ended, been cancelled or broken (`maxReadsInFlight`).
 * - `checksumfile` (`fileid` or `path`; a folder or nothing → 2009): `sha1` always, `md5` in
 *   the US region only, `sha256` in the EU only (the docs; G10), real digests, and `metadata`.
 *
 * Implemented in round 3b:
 * - Upload sessions (G12; rclone's pull request; support, 2026-12-08). A session belongs to the
 *   token that made it; a missing, deleted, expired or foreign one (another token's, or an id
 *   nobody made: 9t) answers **2067 "Could not find 'uploadid'."** to every call. A missing
 *   `uploadid`, `filesize` or `uploadoffset`, or one that is not decimal digits → HTTP 400 (the
 *   fake's own: pCloud's answer was not measured, and the adapter always sends them).
 *   - `upload_create` (`filesize`; not enforced, 9p and 9q) → `{ uploadid }`.
 *   - `upload_info` (`uploadid`) → `{ size }`, the bytes the session holds.
 *   - `upload_write`: PUT, query `uploadid` and `uploadoffset`, the body the bytes (no
 *     `Content-Length` → HTTP 501 with an HTML body, as `uploadfile`; over `maxBody` → 413;
 *     another length than declared → 400). An offset other than the session's size (behind or
 *     beyond) → **2068 "Error writing to upload."** and nothing is written; so is a write while
 *     another write to that session is still being received (9w). Success `{ result: 0 }`. A
 *     write to a saved session (`saveRepeat` "again") gets no answer (9m: no HTTP answer):
 *     `handle` rejects and nothing is written.
 *   - `upload_save` (`uploadid`, `folderid`, `name`): makes or replaces the file as
 *     `uploadfile` does (the same name keeps its `fileid` and records a revision, G12 9r; the
 *     same bytes change only `modified`; 2001, 2005, 2003 and 2008 as there) → `{ metadata }`.
 *     The session's bytes are saved as they are, short, long or empty (9p, 9q, 9u). A save
 *     while a write to the session is still being received → 2068 (not measured: the strict
 *     side; the adapter never sends one). Option
 *     `saveRepeat` (default "again", as measured, 9k to 9n): the session stays after a save,
 *     `upload_info` still answers, a second save answers 0 again (onto the same name: the same
 *     `fileid` and `hash`; under another name: a second file). "gone": the save ends the
 *     session and every later call is 2067. Option `staleSizeAfterSave: n` (default 0; rclone:
 *     "pcloud can report a stale size straight after upload_save"): the save's own answer and
 *     the next `n` `stat` answers of that file carry the size it had before the save (0 for a
 *     file the save made).
 *   - `upload_delete` (`uploadid`) → `{ result: 0 }`; the session is gone (2067 from then on).
 *   - A session lives `sessionIdleMs` (default 10 days; support: "10 days from its last use")
 *     from its last use, by the `now` clock: a use is a session call that took effect
 *     (`upload_create`, `upload_write`, `upload_info`, `upload_save` answering 0, and an
 *     `upload_write` under the fault `lost` or `kept`, whose bytes landed although its answer
 *     did not); a refused call is not one. Idle for longer than that, it is removed with its
 *     bytes (2067 from then on).
 *     `/__expire-session` removes one at once. `pendingSessions()` counts the sessions neither
 *     saved, deleted nor expired.
 * - `renamefile` (`path` or `fileid`; `topath`, or `tofolderid` and `toname`; G13, R16): the
 *   file moves and keeps its `fileid` → `{ metadata }`; a file already at the target is replaced
 *   (it goes to the trash) and the answer adds **`deletedfileid`** (10b). A missing source →
 *   2009 (10c); a missing target folder → 2005 (10d; a missing folder above it → 2002); a name
 *   the fake refuses → 2001; onto itself → 0, nothing changes (measured: result 0, the same
 *   `fileid`, nothing deleted; the pCloud plan's 10.14). Strict (not measured; pCloud
 *   takes them): `tofolderid` without `toname`, a `topath` that ends in `/`, and both target
 *   forms at once → HTTP 400 (the adapter always names the target in full).
 * - `copyfile` (the same parameters and `noover`): a new file with a new `fileid`, the source's
 *   bytes and `hash` → `{ metadata }`; onto a file that is there (10f) the old file goes to the
 *   trash, as a deletion would, and the copy is a new file with a new `fileid` (the strict side,
 *   the default: an adapter must never rely on an id surviving a copy). **Measured before Gate A
 *   step 4 (2026-12-10): onto a file that is there, the target keeps its `fileid`, its content is
 *   the source's, and no deleted item is listed (the old content is a revision).** The option
 *   `copyOntoKeepsFileId: true` answers so (the same `fileid`, the content replaced, nothing in
 *   the trash); the adapter must rely on neither (the pCloud plan's 10.14, M7). Unless `noover=1`
 *   → **2004 "File or folder already exists."** (10g, the text as measured; the docs spell it
 *   "alredy"); over the quota → 2008. Onto itself → 0, the file keeps its id (not measured).
 * - `deletefile` (`path` or `fileid`) → `{ metadata }` with `isdeleted: true`; again → 2009
 *   (10i, 10j). `deletefolder` (`path` or `folderid`): a folder that holds anything → 2006
 *   (10k), else `{ metadata }` with `isdeleted: true`. `deletefolderrecursive` (`path` or
 *   `folderid`): the folder and all it holds → `{ deletedfiles, deletedfolders }` (the docs;
 *   the fake's `deletedfolders` counts the folder itself, and the docs do not say whether
 *   pCloud's does, so nothing may read the two counts).
 *   The root → HTTP 400 (the fake's own). Deleted items go to the trash, which `/__dump`
 *   lists (`trash`); their ids answer as unknown. A file replaced by a rename goes there too.
 * - Moves, copies and deletions inside a Crypto folder → 2003; in a share: taking a file out
 *   of a folder (a move's source, a deletion) needs `candelete`, putting one in needs
 *   `cancreate`, replacing one `canmodify` (else 2003).
 *
 * Faults: `POST /__fault { method, pathPrefix, count, nth?, query?, retryAfter?, accessToken?, <one kind> }`.
 * `method` is the HTTP method ("*" any); `pathPrefix` is matched against the request's key:
 * `/<method>:<path>/` (the root `/<method>:/`), where the path is the one the call names, or the
 * path of the id it names, and for `uploadfile` and `upload_save` the folder's path and the file
 * name (`/uploadfile:/dir/a.bin/`); for `renamefile`, `copyfile` and `deletefile` the source
 * file's path, for `deletefolder` and `deletefolderrecursive` the folder's; a call that names
 * nothing resolvable is `/<method>:` (`userinfo`, `upload_create`, `upload_info`,
 * `upload_write`, `upload_delete`: they name no path, so on a guarded instance, the routed pair,
 * they cannot be faulted, and a prefixed `/__dump` does not show their requests; a test that
 * needs either uses a private fake). `query` (optional) must occur in the raw query string;
 * `accessToken` (optional) must be the call's bearer token (a token-scoped fault). A fault
 * skips the first `nth - 1` calls it matches (default `nth` 1, counted from when it was armed)
 * and then answers the next `count`. It answers before the token is checked. The kinds:
 * - `status: 0`: a network failure (`handle` rejects; through Miniflare's outboundService the
 *   Worker sees a 500); `status: <n>`: that HTTP status with an HTML body and no `X-Error`
 *   (`Retry-After: retryAfter` if given);
 * - `result: <code>`: pCloud's refusal for that code (HTTP 200, JSON, `X-Error`);
 * - `noXError: <code>`: the same JSON, HTTP 200, without `X-Error`; `xErrorOnBytes: <code>`:
 *   `X-Error` on an answer typed `application/octet-stream` whose body is the refusal's JSON;
 *   `bigRefusal: <code>`: `X-Error` and a JSON body of more than 64 KiB;
 * - on `readfile` only (the bytes the call would have answered, as kinds of a broken answer):
 *   `cut: n` (the headers promise the whole length; the body breaks after `n` bytes), `short: n`
 *   (a clean answer of the first `n` bytes, `Content-Length: n`), `long: n` (`n` bytes more than
 *   the right answer; `length`: "match" (default; `Content-Length` of what is sent), "range" (the
 *   right answer's length) or "none"), `asType: <type>` (another `Content-Type`), `noLength: true`
 *   (no `Content-Length`), `encoding: <value>` (a `Content-Encoding`), `badLength: <value>` (that
 *   `Content-Length` text, where the runtime keeps it). Such a fault is spent on the call it
 *   matched even when that call is refused (2009, 1011, …);
 * - on `uploadfile` and `upload_write` only: `kept: n` (`uploadfile`: see there; `upload_write`:
 *   the first `n` bytes of the body are appended to the session, the caller gets a network
 *   error: G12 9f2);
 * - on any method: `lost: true`, "the answer was lost after the call was applied": the call
 *   takes effect as it would have (or is refused as it would have been), then the caller gets a
 *   network error instead of the answer.
 * Option `rateLimit: n` answers every n-th call that passed the token check with 4000. It is a
 * test fault only: support wrote (2026-12-08) that no rate, concurrency or daily limit is imposed
 * on app tokens.
 *
 * Control endpoints (no auth; on either host of an instance):
 * - `POST /__reset` — `{ pathPrefix: "/dir/" }` removes the items, the trash, faults, answer
 *   mutations, pending replacements and recorded requests under that folder; `{ accessToken }`
 *   removes that token's faults and mutations (the token-scoped ones) and its upload sessions,
 *   saved or not (so a test on the routed pair leaves none behind); `{ all: true }` (or,
 *   unguarded, no body) everything, the upload sessions included.
 * - `POST /__fault` — above.
 * - `POST /__seed { path, kind?: "file" | "folder", bytes?: base64, encrypted?: true, share?: {
 *   canread, canmodify, candelete, cancreate }, modified?: ms }` — create or update out of band
 *   (missing parent folders are created beside any file of their name; a file onto a file keeps
 *   its id and gets the new content; a folder onto a folder takes the new flags).
 * - `POST /__delete { path, kind?: "file" | "folder" }` — remove out of band (a folder with what
 *   it holds; not to the trash); its ids answer as unknown from then on.
 * - `POST /__revoke { accessToken }` — above.
 * - `POST /__replace { path, bytes: base64, afterReads: n }` — after the n-th `readfile` call of
 *   that file (0: now) its content is replaced in place: the same `fileid`, another `hash`
 *   (what an upload onto the name does, G7). `POST /__rename-over { path, bytes, afterReads }` —
 *   the same through a rename: the old `fileid` is gone (2009) and the path holds a file with
 *   another id. Both act after that call's answer was built, so its bytes are the old ones.
 * - `POST /__mutate { pathPrefix, accessToken?, add: { … } }` — adds the fields of `add` to
 *   every JSON answer (refusals included) of the calls whose key starts with `pathPrefix` (and,
 *   with `accessToken`, whose bearer token is that one; e.g. a `hosts` array and a `path`, as a
 *   link answer has them): the adapter must not read them.
 * - `POST /__expire-session { uploadid }` — that upload session is removed with its bytes, as
 *   if it had been idle for `sessionIdleMs` (2067 from then on); 400 if there is none.
 * - `GET /__dump[?prefix=/dir/]` → `{ items, trash, requests, maxReadsInFlight, readCalls }`:
 *   every item (path, kind, id, size, hash, revisions, encrypted, share), every deleted one
 *   (path, kind, id, size, hash), and every request (bounded to the newest 20,000): `method`,
 *   `url`, `key`, the sorted header names, the `Authorization` and `Range` values,
 *   `contentType`, `contentLength`, the form's pairs and the body's length; with a prefix, only
 *   those under it. `maxReadsInFlight` is per token.
 * Guarded instances (`guardControl: true`) refuse an unscoped reset without `{ all: true }`,
 * and resets, faults, mutations, seeds, deletions and replacements outside one top-level folder
 * (`/<dir>/…`, a fault `/<method>:/<dir>/…`), with one exception: a fault or a mutation with
 * `pathPrefix: "/userinfo:"` and an `accessToken` (it touches that token's calls only; Task 7
 * needs a `userinfo` that fails and one whose `userid` differs). A reset by `accessToken`, a
 * revocation and `/__expire-session` touch one token or one session and are accepted.
 *
 * The routed pair (`createRoutedFakePcloud`) is one account per region shared by every test
 * file. **A test on it must not** list the root, rely on the quota or count the root's items;
 * assert `readCalls`, an unscoped `/__dump` or `pendingSessions()` (other files' calls are in
 * them); rely on `maxReadsInFlight`; or use the faults `cut`, `long` with `length: "range"` and
 * `badLength` (through the Worker's outbound service a broken or mislabelled body does not
 * arrive as the fake sent it). Those belong to a private fake (`createFakePcloud`).
 *
 * Not measured at Gate A, and so the fake's own (the strict side, or as written above): which code a
 * rename by paths answers when the source's or the target's folder is missing (2002 or 2005);
 * `filtermeta` and `timeformat` in the `uploadfile` query; whether `deletefolder` and a replaced
 * rename target go to the Trash; what a repeated `upload_save` answers and the name it answers;
 * 2003 on `createfolderifnotexists` for a folder that is there; the code a token gets after a later
 * sign-in of the same app and account ended it (ENDED_RESULT, above).
 *
 * Not emulated: links of any kind and the content hosts, the multipart upload, recursive
 * listing, revisions as files, restoring from the trash, shares beyond their four flags,
 * Crypto contents, `renameifexists`, `mtime`, `revisionid`, cookies, folders' rename and copy.
 */
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
import {
  badControl,
  callable,
  fromBase64,
  hex,
  jsonResponse,
  md5Hex,
  networkFailure,
  noContent,
  readJson,
  sha256Hex,
  UNSCOPED_RESET,
  type CallableFake,
  type FakeServer,
} from "./common.js";

export type PcloudRegion = "us" | "eu";

/** pCloud's two API hosts, by region (the docs; R1). */
export const PCLOUD_API_HOSTS: Readonly<Record<PcloudRegion, string>> = Object.freeze({ us: "api.pcloud.com", eu: "eapi.pcloud.com" });
const REGION_OF_HOST: ReadonlyMap<string, PcloudRegion> = new Map([
  ["api.pcloud.com", "us"],
  ["eapi.pcloud.com", "eu"],
]);

/** The account ids the fake answers by default (and the routed instances' accounts): 20 digits, over 2^53. */
export const PCLOUD_FAKE_USERID: Readonly<Record<PcloudRegion, string>> = Object.freeze({
  us: "10000000000000012345",
  eu: "10000000000000067891",
});

/** The exact bytes of a pCloud refusal, as a file's content (R10: such a file is read like any other). */
export const REFUSAL_LOOKALIKE = '{ "result": 2009, "error": "File not found." }';

/** Valid JSON of exactly 56 bytes, shaped like an answer, as a file's content. */
export const JSON_56 = (() => {
  const head = '{"result": 0, "pad": "';
  const tail = '"}';
  return `${head}${"x".repeat(56 - head.length - tail.length)}${tail}`;
})();

export interface FakePcloudAccount {
  /** Decimal digits (default PCLOUD_FAKE_USERID of the region). */
  userid?: string;
  email?: string;
}

export interface FakePcloudOptions {
  /** The account's region (default "us"): its host answers, the other host answers 2094. */
  region?: PcloudRegion;
  /** Whether a bearer token is accepted in this region (default: any non-empty token). */
  isLive?: (token: string, region: PcloudRegion) => boolean;
  /**
   * Whether a later sign-in of the same app and account ended the token (R22; default: none is).
   * Such a token answers ENDED_RESULT. The routing wires it to the OAuth fake's `pcloudEnded`.
   */
  isEnded?: (token: string) => boolean;
  /**
   * The account id `userinfo` answers for a token (decimal digits), or null for the account's
   * own (default: always the account's). The routing wires it to the OAuth fake's
   * `pcloudUseridOf`, the userid the token's code was registered with.
   */
  useridOf?: (token: string) => string | null;
  account?: FakePcloudAccount;
  /** Longest name, in UTF-8 bytes (default 1,024: G8 saw 1,024 accepted; 1,025 was not tried). */
  maxNameBytes?: number;
  /** Longest `path`, in UTF-8 bytes (default 4,057: the longest G5 saw work in a form); longer → 2002. */
  maxPathBytes?: number;
  /** Longest URL, in bytes (default 4,000); longer → no answer (G5). */
  maxUrlBytes?: number;
  /** Largest request body, in bytes (default MAX_REQUEST_BODY): a larger one is 413. */
  maxBody?: number;
  /** An empty `uploadfile` body with `Content-Length: 0` (default "accepted", G7; "refused" → 501). */
  emptyPut?: "accepted" | "refused";
  /** The account's quota in bytes (default 10 TiB); an upload past it → 2008. */
  quotaBytes?: number;
  /** Whether the token may write (default true; false: every write → 2003, support 2026-12-08). */
  writeAccess?: boolean;
  /** What a revoked token answers (default 2095, G19). */
  revokedResult?: number;
  /** How long an upload session lives after its last use, in ms (default 10 days; support, 2026-12-08). */
  sessionIdleMs?: number;
  /** A second `upload_save` of a saved session (default "again", G12 9k: 0, the same file); "gone": 2067. */
  saveRepeat?: "again" | "gone";
  /** The save's answer and the next n `stat` answers of the saved file carry its old size (default 0; rclone). */
  staleSizeAfterSave?: number;
  /** A test fault: every n-th call that passed the token check answers 4000 (default none). */
  rateLimit?: number | null;
  /** Seed of the shuffle of `contents` (default 1). */
  shuffleSeed?: number;
  /** Refuse unscoped control requests (default false; the routed instances are guarded). */
  guardControl?: boolean;
  /** The clock, in ms (default Date.now). */
  now?: () => number;
  /**
   * A `copyfile` onto a file that is there keeps the target's `fileid`, replaces its content and
   * trashes nothing (default false, the strict side: a new `fileid`, the old file to the trash).
   * True is what pCloud answered when measured before Gate A step 4 (2026-12-10).
   */
  copyOntoKeepsFileId?: boolean;
}

/** The methods rounds 3a and 3b build, and the parameters each takes besides the globals. */
const BUILT: Readonly<Record<string, readonly string[]>> = {
  userinfo: [],
  listfolder: ["path", "folderid", "nofiles"],
  stat: ["path", "fileid"],
  createfolderifnotexists: ["path", "folderid", "name"],
  uploadfile: ["path", "folderid", "filename", "nopartial"],
  readfile: ["path", "fileid", "offset", "count"],
  checksumfile: ["path", "fileid"],
  upload_create: ["filesize"],
  upload_info: ["uploadid"],
  upload_write: ["uploadid", "uploadoffset"],
  upload_save: ["uploadid", "folderid", "name"],
  upload_delete: ["uploadid"],
  renamefile: ["path", "fileid", "topath", "tofolderid", "toname"],
  copyfile: ["path", "fileid", "topath", "tofolderid", "toname", "noover"],
  deletefile: ["path", "fileid"],
  deletefolder: ["path", "folderid"],
  deletefolderrecursive: ["path", "folderid"],
};
const GLOBAL_PARAMS: readonly string[] = ["timeformat", "filtermeta"];

/** The calls refused with 2003 first when the app has no write access (`writeAccess: false`). */
const WRITES: ReadonlySet<string> = new Set([
  "createfolderifnotexists",
  "uploadfile",
  "upload_create",
  "upload_info",
  "upload_write",
  "upload_save",
  "upload_delete",
  "renamefile",
  "copyfile",
  "deletefile",
  "deletefolder",
  "deletefolderrecursive",
]);
/** The PUT methods (their parameters in the query, the body the bytes). */
const PUTS: ReadonlySet<string> = new Set(["uploadfile", "upload_write"]);

/** pCloud methods (its documentation, rclone, Gate 0) the fake does not build: 501 "not built". */
const KNOWN_NOT_BUILT: ReadonlySet<string> = new Set([
  "getfilelink",
  "getvideolink",
  "getvideolinks",
  "getaudiolink",
  "gethlslink",
  "getziplink",
  "getzip",
  "savezip",
  "gettextfile",
  "getthumblink",
  "getthumbslinks",
  "getthumb",
  "savethumb",
  "downloadfile",
  "downloadfileasync",
  "getpublinkdownload",
  "getfilepublink",
  "getfolderpublink",
  "listpublinks",
  "deletepublink",
  "logout",
  "listtokens",
  "deletetoken",
  "getapiserver",
  "getip",
  "currentserver",
  "diff",
  "createfolder",
  "renamefolder",
  "copyfolder",
  "uploadprogress",
  "upload_writefromfile",
  "upload_list",
  "file_open",
  "file_read",
  "file_pread",
  "file_pread_ifmod",
  "file_write",
  "file_pwrite",
  "file_seek",
  "file_close",
  "file_size",
  "file_truncate",
  "file_checksum",
  "file_lock",
  "listrevisions",
  "revertrevision",
  "trash_list",
  "trash_restore",
  "trash_clear",
  "sharefolder",
  "listshares",
  "oauth2_token",
]);

/** pCloud's error texts (the docs, Gate 0's recorded answers); others are the fake's own. */
const ERROR_TEXT: Readonly<Record<number, string>> = {
  1000: "Log in required.",
  1001: "No full path or name/folderid provided.",
  1002: "No full path or folderid provided.",
  1004: "No fileid or path provided.",
  1009: "Please provide 'offset'.",
  1011: "Please provide 'count'.",
  2000: "Log in failed.",
  2001: "Invalid file/folder name.",
  2002: "A component of parent directory does not exist.",
  2003: "Access denied. You do not have permissions to preform this operation.",
  // G13 10g as measured (the docs spell it "alredy").
  2004: "File or folder already exists.",
  2005: "Directory does not exist.",
  2006: "Folder is not empty.",
  2008: "User is over quota.",
  2009: "File not found.",
  2010: "Invalid path.",
  2041: "Connection broken.",
  2055: "File or folder not found.",
  2067: "Could not find 'uploadid'.",
  2068: "Error writing to upload.",
  2094: "Invalid 'access_token' provided.",
  4000: "Too many login tries from this IP address.",
  5000: "Internal error. Try again later.",
};
const errorText = (code: number) => ERROR_TEXT[code] ?? `fake: error ${code} (pCloud's text was not recorded)`;

/**
 * What a token answers once a later sign-in of the same app and account ended it (R22): 2095,
 * the code of a removed app's token too (G19). Measured, 10.R, 2026-12-18 (a Test of such a token
 * logged "pcloud: token refused 2095").
 */
export const ENDED_RESULT = 2095;

const CONTROL: ReadonlySet<string> = new Set([
  "/__reset",
  "/__fault",
  "/__seed",
  "/__delete",
  "/__revoke",
  "/__replace",
  "/__rename-over",
  "/__mutate",
  "/__expire-session",
  "/__dump",
]);

/** Scoped paths and keys a guarded instance accepts. */
const SCOPED_PATH = /^\/[^/]+\//;
const SCOPED_KEY = /^\/[a-z0-9_]+:\/[^/]+\//;
const GUARDED_KEY = 'pathPrefix must name a top-level folder ("/<method>:/<dir>/…"), or be "/userinfo:" with an accessToken';

const DEFAULT_QUOTA = 10 * 1024 ** 4;
const MAX_RECORDED = 20_000;
/** Pieces a `readfile` body is sent in. */
const PIECE = 64 * 1024;
/** More than READFILE_REFUSAL_BYTES (64 KiB, R10): a `bigRefusal` body. */
const BIG_REFUSAL_BYTES = 64 * 1024 + 1024;

const utf8 = (s: string) => new TextEncoder().encode(s);
const utf8Len = (s: string) => utf8(s).length;
const NUL = String.fromCharCode(0);
const DIGITS = /^\d+$/;
const ID = /^(0|[1-9]\d*)$/;

type Obj = Record<string, unknown>;

// ------------------------------------------------------------------ JSON as pCloud writes it

/** A number written as bare digits (ids, hashes): never through a JavaScript number. */
class Digits {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type JV = string | number | boolean | null | Digits | JV[] | { [k: string]: JV };

/** Pretty-printed with tabs, keys in insertion order (so `result` first), ids as bare digits. */
function writeJson(v: JV, indent = ""): string {
  if (v instanceof Digits) return v.text;
  if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") return JSON.stringify(v);
  const inner = `${indent}\t`;
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]";
    return `[\n${v.map((x) => inner + writeJson(x, inner)).join(",\n")}\n${indent}]`;
  }
  const keys = Object.keys(v);
  if (keys.length === 0) return "{}";
  return `{\n${keys.map((k) => `${inner}${JSON.stringify(k)}: ${writeJson(v[k]!, inner)}`).join(",\n")}\n${indent}}`;
}

/**
 * The bytes of the fake's own 2009 refusal, as `readfile` answers it (pretty-printed with tabs),
 * as a file's content: like REFUSAL_LOOKALIKE, read like any other file.
 */
export const REFUSAL_AS_ANSWERED = writeJson({ result: 2009, error: "File not found." });

/** A plain JSON value from a control body (for `/__mutate`). */
function toJv(v: unknown): JV {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (Array.isArray(v)) return v.map(toJv);
  if (typeof v === "object") {
    const out: { [k: string]: JV } = {};
    for (const [k, x] of Object.entries(v as Obj)) out[k] = toJv(x);
    return out;
  }
  return null;
}

const JSON_TYPE = "application/json; charset=utf-8";

function htmlPage(status: number, what: string, extra: Record<string, string> = {}): Response {
  return new Response(`<html>\n<head><title>${status}</title></head>\n<body>\n<center><h1>${status}</h1></center>\n<p>${what}</p>\n</body>\n</html>\n`, {
    status,
    headers: { "content-type": "text/html", ...extra },
  });
}

/** The fake's own refusals, stricter than pCloud: plain text, HTTP 400. */
function strict(why: string): Response {
  return new Response(`fake pCloud: ${why}`, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/** RFC 2822, as pCloud writes a time without `timeformat=timestamp`. */
function rfc2822(ms: number): string {
  return new Date(ms).toUTCString().replace(/GMT$/, "+0000");
}

/** A 64-bit id of 19 or 20 digits (alternating), unique per module (the counter); written from BigInt. */
let idCounter = 0;
function newId(): string {
  idCounter++;
  const base = idCounter % 2 === 1 ? 10_000_000_000_000_000_000n : 1_000_000_000_000_000_000n;
  // The low digits are not zero, so a reader that goes through a JavaScript number loses them.
  return (base + BigInt(idCounter) * 1_000_000n + 123_457n).toString();
}

/** `hash`: a function of the content (G10), 19 or 20 digits, an unsigned 64-bit number. */
async function hashOf(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(d[i]!);
  const e18 = 1_000_000_000_000_000_000n;
  const e19 = 10_000_000_000_000_000_000n;
  if ((v & 1n) === 1n) return (e19 + (v % (18_446_744_073_709_551_615n - e19))).toString();
  return (e18 + (v % (9n * e18))).toString();
}

async function sha1Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes)));
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// ------------------------------------------------------------------ the model

interface Share {
  canread: boolean;
  canmodify: boolean;
  candelete: boolean;
  cancreate: boolean;
}

interface Item {
  id: string;
  kind: "folder" | "file";
  name: string;
  parentId: string | null;
  bytes: Uint8Array;
  hash: string;
  created: number;
  modified: number;
  revisions: number;
  encrypted: boolean;
  share: Share | null;
}

type FaultAct =
  | { kind: "status"; status: number }
  | { kind: "result"; result: number }
  | { kind: "noXError"; result: number }
  | { kind: "xErrorOnBytes"; result: number }
  | { kind: "bigRefusal"; result: number }
  | { kind: "cut"; n: number }
  | { kind: "short"; n: number }
  | { kind: "long"; n: number; length: "match" | "range" | "none" }
  | { kind: "asType"; type: string }
  | { kind: "noLength" }
  | { kind: "encoding"; value: string }
  | { kind: "badLength"; value: string }
  | { kind: "kept"; n: number }
  | { kind: "lost" };

/** Every fault kind, one of which a `/__fault` body names. */
const FAULT_KINDS = [
  "status",
  "result",
  "noXError",
  "xErrorOnBytes",
  "bigRefusal",
  "cut",
  "short",
  "long",
  "asType",
  "noLength",
  "encoding",
  "badLength",
  "kept",
  "lost",
] as const;

/** The kinds that shape a `readfile` answer's bytes (taken at the gate, used by `readfile`). */
const READFILE_KINDS: ReadonlySet<string> = new Set(["cut", "short", "long", "asType", "noLength", "encoding", "badLength"]);

interface PcloudFault {
  method: string;
  pathPrefix: string;
  count: number;
  nth: number;
  seen: number;
  query?: string;
  retryAfter?: number | string;
  /** Only the calls whose bearer token is this one (a token-scoped fault). */
  accessToken?: string;
  act: FaultAct;
}

interface Mutation {
  pathPrefix: string;
  accessToken?: string;
  add: { [k: string]: JV };
}

/** An upload session (round 3b). */
interface Session {
  id: string;
  /** The token that made it: any other token's call answers 2067. */
  token: string;
  chunks: Uint8Array[];
  size: number;
  /** The `now` of its last use (a call that took effect). */
  lastUse: number;
  saved: boolean;
  /** A write is being received (a second one meanwhile → 2068). */
  writing: boolean;
}

/** An item in the trash (deleted by a call, or replaced by a rename). */
interface Trashed {
  path: string;
  kind: "folder" | "file";
  id: string;
  size: number | null;
  hash: string | null;
}

interface Pending {
  kind: "replace" | "rename-over";
  bytes: Uint8Array;
  /** The new content's hash, computed when the replacement was armed (applying it never awaits). */
  hash: string;
  afterReads: number;
  seen: number;
}

interface RequestRecord {
  method: string;
  url: string;
  key: string;
  headers: string[];
  authorization: string | null;
  range: string | null;
  contentType: string | null;
  contentLength: string | null;
  form: [string, string][] | null;
  bodyBytes: number | null;
}

/** What one call carries once its parameters are read. */
interface Call {
  name: string;
  params: Map<string, string>;
  ts: boolean;
  filter: Set<string> | null;
  key: string;
  record: RequestRecord;
  /** The token of a well-formed `Authorization: Bearer <token>` header, or null. */
  bearer: string | null;
}

/** A refusal code, as the resolvers answer it. */
interface Refused {
  code: number;
}
const refused = (code: number): Refused => ({ code });
const isRefused = (v: unknown): v is Refused => typeof v === "object" && v !== null && "code" in v && !("kind" in v);

class FakePcloud implements FakeServer {
  private items = new Map<string, Item>();
  /** parent id → (`<kind>:<name>` → child id). */
  private kids = new Map<string, Map<string, string>>();
  private faults: PcloudFault[] = [];
  private mutations: Mutation[] = [];
  private pending = new Map<string, Pending>();
  private revoked = new Set<string>();
  private requests: RequestRecord[] = [];
  private reads = new Map<string, { now: number; max: number }>();
  private readCalls = 0;
  private authedCalls = 0;
  private shuffleState = 1;
  private sessions = new Map<string, Session>();
  private trash: Trashed[] = [];
  /** fileid → the size its next `stat` answers carry, and how many more (`staleSizeAfterSave`). */
  private stale = new Map<string, { size: number; left: number }>();

  private readonly region: PcloudRegion;
  private readonly isLive: (token: string, region: PcloudRegion) => boolean;
  private readonly isEnded: (token: string) => boolean;
  private readonly useridOf: ((token: string) => string | null) | null;
  private readonly userid: string;
  private readonly email: string;
  private readonly maxNameBytes: number;
  private readonly maxPathBytes: number;
  private readonly maxUrlBytes: number;
  private readonly maxBody: number;
  private readonly emptyPut: "accepted" | "refused";
  private readonly quotaBytes: number;
  private readonly writeAccess: boolean;
  private readonly revokedResult: number;
  private readonly sessionIdleMs: number;
  private readonly saveRepeat: "again" | "gone";
  private readonly staleSizeAfterSave: number;
  private readonly rateLimit: number | null;
  private readonly shuffleSeed: number;
  private readonly guard: boolean;
  private readonly now: () => number;
  private readonly copyOntoKeepsFileId: boolean;

  constructor(opts: FakePcloudOptions) {
    this.region = opts.region ?? "us";
    this.isLive = opts.isLive ?? ((t) => t !== "");
    this.isEnded = opts.isEnded ?? (() => false);
    this.useridOf = opts.useridOf ?? null;
    this.userid = opts.account?.userid ?? PCLOUD_FAKE_USERID[this.region];
    this.email = opts.account?.email ?? `pcloud.user.${this.region}@example.com`;
    this.maxNameBytes = opts.maxNameBytes ?? 1024;
    this.maxPathBytes = opts.maxPathBytes ?? 4057;
    this.maxUrlBytes = opts.maxUrlBytes ?? 4000;
    this.maxBody = opts.maxBody ?? MAX_REQUEST_BODY;
    this.emptyPut = opts.emptyPut ?? "accepted";
    this.quotaBytes = opts.quotaBytes ?? DEFAULT_QUOTA;
    this.writeAccess = opts.writeAccess ?? true;
    this.revokedResult = opts.revokedResult ?? 2095;
    this.sessionIdleMs = opts.sessionIdleMs ?? 10 * 24 * 60 * 60 * 1000;
    this.saveRepeat = opts.saveRepeat ?? "again";
    this.staleSizeAfterSave = opts.staleSizeAfterSave ?? 0;
    this.rateLimit = opts.rateLimit ?? null;
    this.shuffleSeed = opts.shuffleSeed ?? 1;
    this.guard = opts.guardControl ?? false;
    this.copyOntoKeepsFileId = opts.copyOntoKeepsFileId ?? false;
    this.now = opts.now ?? (() => Date.now());
    if (!DIGITS.test(this.userid)) throw new Error("fake pCloud: account.userid must be decimal digits");
    this.reset();
  }

  reset(): void {
    this.items.clear();
    this.kids.clear();
    this.faults = [];
    this.mutations = [];
    this.pending.clear();
    this.revoked.clear();
    this.requests = [];
    this.reads.clear();
    this.readCalls = 0;
    this.authedCalls = 0;
    this.sessions.clear();
    this.trash = [];
    this.stale.clear();
    this.shuffleState = this.shuffleSeed >>> 0 || 1;
    const t = this.nowMs();
    this.items.set("0", {
      id: "0",
      kind: "folder",
      name: "/",
      parentId: null,
      bytes: new Uint8Array(0),
      hash: "",
      created: t,
      modified: t,
      revisions: 0,
      encrypted: false,
      share: null,
    });
  }

  /** The most `readfile` calls of `token` that were in flight at once since the last reset. */
  maxReadsInFlight(token: string): number {
    return this.reads.get(token)?.max ?? 0;
  }

  /** The upload sessions neither saved, deleted nor expired. */
  pendingSessions(): number {
    this.sweepSessions();
    let n = 0;
    for (const s of this.sessions.values()) if (!s.saved) n++;
    return n;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (CONTROL.has(url.pathname)) return this.control(req, url);
    const hostRegion = REGION_OF_HOST.get(url.hostname);
    if (hostRegion === undefined) return new Response(`the fake pCloud does not serve ${url.hostname}`, { status: 404 });
    const record = this.record(req, url);
    // G5: a URL of about 4 KB got no HTTP answer at all.
    if (utf8Len(req.url) > this.maxUrlBytes) networkFailure();
    const name = url.pathname.slice(1);
    const takes = Object.hasOwn(BUILT, name) ? BUILT[name] : undefined;
    if (takes === undefined) {
      if (KNOWN_NOT_BUILT.has(name)) return this.notBuilt(`the method ${name}`);
      // Support (2026-12-08): an unknown method name answers HTTP 404 with an HTML page, no X-Error.
      return htmlPage(404, "Not Found");
    }
    if (req.headers.has("cookie")) return strict("no cookies: parameters go in the query or the form");
    if (name === "uploadfile" && req.method === "POST") return this.notBuilt("the multipart upload");
    if (PUTS.has(name)) {
      if (req.method !== "PUT") return strict(`${name} is a PUT`);
    } else if (req.method !== "GET" && req.method !== "POST") return strict(`${name} takes GET or POST`);
    // Cloudflare refuses a body over its limit before anything else sees the request.
    const cl = req.headers.get("content-length");
    if (cl !== null && DIGITS.test(cl.trim()) && Number(cl) > this.maxBody) return new Response("413 Request Entity Too Large", { status: 413 });

    const params = await this.paramsOf(req, url, record);
    if (params instanceof Response) return params;
    for (const k of ["access_token", "auth"]) {
      if (params.has(k)) return strict(`the token goes in the Authorization header, never in a parameter (${k})`);
    }
    const tf = params.get("timeformat");
    if (tf !== undefined && tf !== "timestamp") return strict("timeformat takes only timestamp");
    const fm = params.get("filtermeta");
    const filter = fm === undefined ? null : new Set(fm.split(",").map((s) => s.trim()));
    for (const k of params.keys()) {
      if (!GLOBAL_PARAMS.includes(k) && !takes.includes(k)) return this.notBuilt(`the parameter ${k} of ${name}`);
    }
    const auth = req.headers.get("authorization");
    const m = auth === null ? null : /^Bearer (\S+)$/.exec(auth);
    const call: Call = { name, params, ts: tf === "timestamp", filter, key: this.keyOf(name, params), record, bearer: m === null ? null : m[1]! };
    record.key = call.key;

    // Faults answer before the token is checked.
    const f = this.takeFault(req.method, call.key, url.search, call.bearer);
    let deferred: FaultAct | null = null;
    if (f) {
      const r = this.faultAnswer(f, call);
      if (r === null) deferred = f.act;
      else return r;
    }
    const res = await this.served(req, call, hostRegion, deferred);
    // "The answer was lost after the call was applied": the call took effect, the caller gets a network error.
    if (deferred?.kind === "lost") {
      await res.body?.cancel();
      networkFailure();
    }
    return res;
  }

  /** The call after the faults: the token check, write access, then the method. */
  private async served(req: Request, call: Call, hostRegion: PcloudRegion, deferred: FaultAct | null): Promise<Response> {
    const token = call.bearer;
    if (token === null) return this.refusal(call, 1000);
    if (hostRegion !== this.region) return this.refusal(call, 2094);
    if (this.revoked.has(token)) return this.refusal(call, this.revokedResult);
    if (this.isEnded(token)) return this.refusal(call, ENDED_RESULT);
    if (!this.isLive(token, this.region)) return this.refusal(call, 2094);
    this.authedCalls++;
    if (this.rateLimit !== null && this.rateLimit > 0 && this.authedCalls % this.rateLimit === 0) return this.refusal(call, 4000);
    // Support (2026-12-08): without write access every write is 2003; checked before anything else of the call.
    if (!this.writeAccess && WRITES.has(call.name)) return this.refusal(call, 2003);

    switch (call.name) {
      case "userinfo":
        return this.userinfo(call, token);
      case "listfolder":
        return this.listfolder(call);
      case "stat":
        return this.stat(call);
      case "createfolderifnotexists":
        return this.createfolder(call);
      case "uploadfile":
        return this.uploadfile(req, call, deferred);
      case "readfile":
        return this.readfile(call, token, deferred);
      case "checksumfile":
        return this.checksumfile(call);
      case "upload_create":
        return this.uploadCreate(call, token);
      case "upload_info":
        return this.uploadInfo(call, token);
      case "upload_write":
        return this.uploadWrite(req, call, token, deferred);
      case "upload_save":
        return this.uploadSave(call, token);
      case "upload_delete":
        return this.uploadDelete(call, token);
      case "renamefile":
        return this.renamefile(call);
      case "copyfile":
        return this.copyfile(call);
      case "deletefile":
        return this.deletefile(call);
      case "deletefolder":
      case "deletefolderrecursive":
        return this.deletefolder(call, call.name === "deletefolderrecursive");
      default:
        return this.notBuilt(`the method ${call.name}`);
    }
  }

  // ------------------------------------------------------------------ requests

  private record(req: Request, url: URL): RequestRecord {
    const r: RequestRecord = {
      method: req.method,
      url: req.url,
      key: `/${url.pathname.slice(1)}:`,
      headers: [...req.headers.keys()].map((k) => k.toLowerCase()).sort(),
      authorization: req.headers.get("authorization"),
      range: req.headers.get("range"),
      contentType: req.headers.get("content-type"),
      contentLength: req.headers.get("content-length"),
      form: null,
      bodyBytes: null,
    };
    this.requests.push(r);
    if (this.requests.length > MAX_RECORDED) this.requests.splice(0, this.requests.length - MAX_RECORDED);
    return r;
  }

  /** The query's and the form's parameters, each named once (else 400). */
  private async paramsOf(req: Request, url: URL, record: RequestRecord): Promise<Map<string, string> | Response> {
    const params = new Map<string, string>();
    const add = (k: string, v: string): Response | null => {
      if (params.has(k)) return strict(`the parameter ${k} is named twice`);
      params.set(k, v);
      return null;
    };
    for (const [k, v] of url.searchParams) {
      const r = add(k, v);
      if (r) return r;
    }
    const type = (req.headers.get("content-type") ?? "").toLowerCase();
    const isForm = type.startsWith("application/x-www-form-urlencoded");
    if (req.method === "PUT") {
      if (isForm) return strict("a PUT carries the file as its body: its parameters go in the query");
      return params;
    }
    if (req.method !== "POST") return params;
    const text = await req.text();
    record.bodyBytes = utf8Len(text);
    if (text === "") return params;
    if (!isForm) return strict("a POST body must be a form (application/x-www-form-urlencoded)");
    const form = new URLSearchParams(text);
    record.form = [...form];
    for (const [k, v] of form) {
      const r = add(k, v);
      if (r) return r;
    }
    return params;
  }

  /** The fault key of a call: `/<method>:<path>/`, or `/<method>:` when it names nothing resolvable. */
  private keyOf(name: string, p: Map<string, string>): string {
    const at = (path: string | null) => (path === null ? `/${name}:` : `/${name}:${path === "/" ? "/" : `${path}/`}`);
    const byPath = (k: string) => {
      const v = p.get(k);
      return v?.startsWith("/") ? v : null;
    };
    const byId = (k: string) => {
      const v = p.get(k);
      if (v === undefined || !ID.test(v)) return null;
      const it = this.items.get(v);
      return it ? this.pathOf(it) : null;
    };
    const join = (dir: string | null, leaf: string | undefined) => (dir === null || leaf === undefined ? dir : dir === "/" ? `/${leaf}` : `${dir}/${leaf}`);
    switch (name) {
      case "uploadfile":
        return at(join(byPath("path") ?? byId("folderid"), p.get("filename")));
      case "upload_save":
        return at(join(byId("folderid"), p.get("name")));
      case "renamefile":
      case "copyfile":
      case "deletefile":
        return at(byPath("path") ?? byId("fileid"));
      case "deletefolder":
      case "deletefolderrecursive":
        return at(byPath("path") ?? byId("folderid"));
      case "createfolderifnotexists":
        return at(byPath("path") ?? join(byId("folderid"), p.get("name")));
      case "listfolder":
        return at(byPath("path") ?? byId("folderid"));
      case "stat":
      case "readfile":
      case "checksumfile":
        return at(byPath("path") ?? byId("fileid"));
      default:
        return at(null);
    }
  }

  private takeFault(method: string, key: string, search: string, bearer: string | null): PcloudFault | null {
    for (const f of this.faults) {
      if (f.count <= 0) continue;
      if (f.method !== "*" && f.method.toUpperCase() !== method) continue;
      if (!key.startsWith(f.pathPrefix)) continue;
      if (f.query !== undefined && !search.includes(f.query)) continue;
      if (f.accessToken !== undefined && f.accessToken !== bearer) continue;
      f.seen++;
      if (f.seen < f.nth) continue;
      f.count--;
      this.faults = this.faults.filter((x) => x.count > 0);
      return f;
    }
    return null;
  }

  /** A fault's answer, or null for a kind the method applies itself (a readfile kind, `kept`). */
  private faultAnswer(f: PcloudFault, call: Call): Response | null {
    const a = f.act;
    switch (a.kind) {
      case "status": {
        if (a.status === 0) networkFailure();
        return htmlPage(a.status, "injected fault", f.retryAfter === undefined ? {} : { "retry-after": String(f.retryAfter) });
      }
      case "result":
        return this.refusal(call, a.result);
      case "noXError":
        return new Response(this.refusalText(call, a.result), { status: 200, headers: { "content-type": JSON_TYPE } });
      case "xErrorOnBytes":
        return new Response(this.refusalText(call, a.result), {
          status: 200,
          headers: { "content-type": "application/octet-stream", "x-error": String(a.result) },
        });
      case "bigRefusal": {
        const body = writeJson({ result: a.result, error: `${errorText(a.result)} ${"x".repeat(BIG_REFUSAL_BYTES)}` });
        return new Response(body, { status: 200, headers: { "content-type": JSON_TYPE, "x-error": String(a.result) } });
      }
      default:
        return null;
    }
  }

  // ------------------------------------------------------------------ answers

  private answer(call: Call, body: { [k: string]: JV }): Response {
    return new Response(writeJson(this.mutated(call, { result: 0, ...body })), { status: 200, headers: { "content-type": JSON_TYPE } });
  }

  private refusalText(call: Call, code: number): string {
    return writeJson(this.mutated(call, { result: code, error: code === 2095 ? "fake: the app was removed (pCloud's text was not recorded)" : errorText(code) }));
  }

  private refusal(call: Call, code: number): Response {
    return new Response(this.refusalText(call, code), { status: 200, headers: { "content-type": JSON_TYPE, "x-error": String(code) } });
  }

  private mutated(call: Call, body: { [k: string]: JV }): { [k: string]: JV } {
    for (const m of this.mutations) {
      if (call.key.startsWith(m.pathPrefix) && (m.accessToken === undefined || m.accessToken === call.bearer)) Object.assign(body, m.add);
    }
    return body;
  }

  private notBuilt(what: string): Response {
    return new Response(writeJson({ result: 1999, error: `not built: ${what}` }), {
      status: 501,
      headers: { "content-type": JSON_TYPE, "x-error": "1999" },
    });
  }

  // ------------------------------------------------------------------ items

  private nowMs(): number {
    return Math.floor(this.now() / 1000) * 1000;
  }

  private get root(): Item {
    return this.items.get("0")!;
  }

  private child(parent: Item, name: string, kind: Item["kind"]): Item | null {
    const id = this.kids.get(parent.id)?.get(`${kind}:${name}`);
    return id === undefined ? null : (this.items.get(id) ?? null);
  }

  private children(item: Item): Item[] {
    const m = this.kids.get(item.id);
    return m ? [...m.values()].map((id) => this.items.get(id)!) : [];
  }

  private newItem(parent: Item, name: string, kind: Item["kind"]): Item {
    const t = this.nowMs();
    const item: Item = {
      id: newId(),
      kind,
      name,
      parentId: parent.id,
      bytes: new Uint8Array(0),
      hash: "",
      created: t,
      modified: t,
      revisions: 0,
      encrypted: false,
      share: null,
    };
    this.items.set(item.id, item);
    let m = this.kids.get(parent.id);
    if (!m) {
      m = new Map();
      this.kids.set(parent.id, m);
    }
    m.set(`${kind}:${name}`, item.id);
    parent.modified = t;
    return item;
  }

  private remove(item: Item): void {
    for (const c of this.children(item)) this.remove(c);
    if (item.parentId !== null) this.kids.get(item.parentId)?.delete(`${item.kind}:${item.name}`);
    this.items.delete(item.id);
    this.kids.delete(item.id);
    this.pending.delete(item.id);
    this.stale.delete(item.id);
  }

  private pathOf(item: Item): string {
    const segs: string[] = [];
    for (let it: Item | undefined = item; it && it.parentId !== null; it = this.items.get(it.parentId)) segs.unshift(it.name);
    return `/${segs.join("/")}`;
  }

  /** The item and its folders up to the root. */
  private lineage(item: Item): Item[] {
    const out: Item[] = [];
    for (let it: Item | undefined = item; it; it = it.parentId === null ? undefined : this.items.get(it.parentId)) out.push(it);
    return out;
  }

  /** Inside a Crypto folder (the folder itself excluded): not served (not measured). */
  private insideCrypto(item: Item): boolean {
    return this.lineage(item)
      .slice(1)
      .some((it) => it.encrypted);
  }

  private shareOf(item: Item): Share | null {
    for (const it of this.lineage(item)) if (it.share) return it.share;
    return null;
  }

  private readDenied(item: Item): boolean {
    return this.insideCrypto(item) || (item.kind === "folder" && item.encrypted) || this.shareOf(item)?.canread === false;
  }

  /** Whether a write into `folder` is refused (2003): no write access, a Crypto folder, or a share's flag. */
  private writeDenied(folder: Item, replacing: boolean): boolean {
    if (!this.writeAccess) return true;
    if (folder.encrypted || this.insideCrypto(folder)) return true;
    const s = this.shareOf(folder);
    if (s === null) return false;
    return replacing ? !s.canmodify : !s.cancreate;
  }

  private usedBytes(): number {
    let n = 0;
    for (const it of this.items.values()) if (it.kind === "file") n += it.bytes.length;
    return n;
  }

  /** A name the fake stores (G8): UTF-8, at most maxNameBytes, no NUL or `/`, not empty, `.` or `..`. */
  private nameOk(name: string): boolean {
    if (name === "" || name === "." || name === "..") return false;
    if (name.includes("/") || name.includes(NUL)) return false;
    return utf8Len(name) <= this.maxNameBytes;
  }

  /** A pCloud path's segments ([] for the root), or the refusal its form earns (the length unless `anyLength`). */
  private segsOf(path: string, anyLength = false): string[] | Refused {
    if (!anyLength && utf8Len(path) > this.maxPathBytes) return refused(2002);
    if (path === "/") return [];
    if (!path.startsWith("/") || path.endsWith("/")) return refused(2010);
    const segs = path.slice(1).split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) return refused(2010);
    return segs;
  }

  /** The folder at `segs`: a missing folder on the way → 2002, the last one missing → `lastMissing`. */
  private folderAt(segs: string[], lastMissing: number): Item | Refused {
    let cur = this.root;
    for (let i = 0; i < segs.length; i++) {
      const next = this.child(cur, segs[i]!, "folder");
      if (!next) return refused(i === segs.length - 1 ? lastMissing : 2002);
      cur = next;
    }
    return cur;
  }

  /** The folder a call names by `path` or `folderid` (`missing`: the code when neither is given). */
  private folderOf(call: Call, missing: number): Item | Refused | Response {
    const path = call.params.get("path");
    const fid = call.params.get("folderid");
    if (path !== undefined && fid !== undefined) return strict("path or folderid, not both");
    if (path !== undefined) {
      const segs = this.segsOf(path);
      return isRefused(segs) ? segs : this.folderAt(segs, 2005);
    }
    if (fid === undefined) return refused(missing);
    if (!ID.test(fid)) return strict("folderid must be decimal digits");
    const it = this.items.get(fid);
    return it?.kind === "folder" ? it : refused(2005);
  }

  /** The file a call names by `path` or `fileid` (a folder, nothing there, an unknown id → 2009). */
  private fileOf(call: Call): Item | Refused | Response {
    const path = call.params.get("path");
    const fid = call.params.get("fileid");
    if (path !== undefined && fid !== undefined) return strict("path or fileid, not both");
    if (path !== undefined) {
      const segs = this.segsOf(path);
      if (isRefused(segs)) return segs;
      if (segs.length === 0) return refused(2009);
      const dir = this.folderAt(segs.slice(0, -1), 2002);
      if (isRefused(dir)) return dir;
      return this.child(dir, segs[segs.length - 1]!, "file") ?? refused(2009);
    }
    if (fid === undefined) return refused(1004);
    if (!ID.test(fid)) return strict("fileid must be decimal digits");
    const it = this.items.get(fid);
    return it?.kind === "file" ? it : refused(2009);
  }

  private flag(call: Call, k: string): boolean | Response {
    const v = call.params.get(k);
    if (v === undefined || v === "0") return false;
    if (v === "1") return true;
    return strict(`${k} takes 1 or 0`);
  }

  // ------------------------------------------------------------------ metadata

  private time(call: Call, ms: number): JV {
    return call.ts ? Math.floor(ms / 1000) : rfc2822(ms);
  }

  private meta(call: Call, it: Item, opts: { top: boolean; contents?: Item[]; size?: number; isdeleted?: boolean }): { [k: string]: JV } {
    const m: { [k: string]: JV } = {};
    if (opts.top) m.path = this.pathOf(it);
    m.name = it.name;
    m.created = this.time(call, it.created);
    m.modified = this.time(call, it.modified);
    m.isfolder = it.kind === "folder";
    const share = this.shareOf(it);
    m.ismine = share === null;
    m.isshared = false;
    if (share !== null) {
      m.canread = share.canread;
      m.canmodify = share.canmodify;
      m.candelete = share.candelete;
      m.cancreate = share.cancreate;
    }
    m.thumb = false;
    if (it.kind === "folder") {
      m.icon = "folder";
      m.id = `d${it.id}`;
      m.folderid = new Digits(it.id);
      if (it.encrypted) m.encrypted = true;
    } else {
      m.icon = "file";
      m.id = `f${it.id}`;
      m.fileid = new Digits(it.id);
      m.size = opts.size ?? it.bytes.length;
      m.hash = new Digits(it.hash);
      m.contenttype = "application/octet-stream";
      m.category = 0;
    }
    if (it.parentId !== null) m.parentfolderid = new Digits(it.parentId);
    if (opts.isdeleted) m.isdeleted = true;
    let out = m;
    if (call.filter !== null) {
      out = {};
      for (const [k, v] of Object.entries(m)) if (call.filter.has(k)) out[k] = v;
    }
    // `contents` is kept whatever filtermeta says (Gate 0: listed under filtermeta=name,isfolder).
    if (opts.contents) out.contents = opts.contents.map((c) => this.meta(call, c, { top: false }));
    return out;
  }

  /** A seeded Fisher-Yates shuffle that moves on with every listing: no order can be relied on. */
  private shuffled<T>(xs: T[]): T[] {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      this.shuffleState = (Math.imul(this.shuffleState, 1103515245) + 12345) >>> 0;
      const j = (this.shuffleState >>> 16) % (i + 1);
      [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
  }

  // ------------------------------------------------------------------ methods

  private userinfo(call: Call, token: string): Response {
    const given = this.useridOf?.(token) ?? null;
    if (given !== null && !DIGITS.test(given)) throw new Error("fake pCloud: useridOf must answer decimal digits or null");
    return this.answer(call, {
      userid: new Digits(given ?? this.userid),
      email: this.email,
      emailverified: true,
      premium: false,
      quota: this.quotaBytes,
      usedquota: this.usedBytes(),
      language: "en",
      registered: this.time(call, Date.UTC(2020, 0, 2, 3, 4, 5)),
    });
  }

  private listfolder(call: Call): Response {
    const nofiles = this.flag(call, "nofiles");
    if (nofiles instanceof Response) return nofiles;
    const folder = this.folderOf(call, 1002);
    if (folder instanceof Response) return folder;
    if (isRefused(folder)) return this.refusal(call, folder.code);
    if (this.readDenied(folder)) return this.refusal(call, 2003);
    const kids = this.children(folder).filter((c) => !nofiles || c.kind === "folder");
    return this.answer(call, { metadata: this.meta(call, folder, { top: true, contents: this.shuffled(kids) }) });
  }

  private stat(call: Call): Response {
    const path = call.params.get("path");
    const fid = call.params.get("fileid");
    if (path !== undefined && fid !== undefined) return strict("path or fileid, not both");
    let it: Item | Refused;
    if (path !== undefined) {
      const segs = this.segsOf(path);
      if (isRefused(segs)) return this.refusal(call, segs.code);
      if (segs.length === 0) it = this.root;
      else {
        const dir = this.folderAt(segs.slice(0, -1), 2002);
        if (isRefused(dir)) return this.refusal(call, dir.code);
        const last = segs[segs.length - 1]!;
        // G9: of a name a file and a folder share, stat answers the file.
        it = this.child(dir, last, "file") ?? this.child(dir, last, "folder") ?? refused(2055);
      }
    } else if (fid === undefined) it = refused(1004);
    else if (!ID.test(fid)) return strict("fileid must be decimal digits");
    else {
      const found = this.items.get(fid);
      it = found?.kind === "file" ? found : refused(2009);
    }
    if (isRefused(it)) return this.refusal(call, it.code);
    if (this.insideCrypto(it) || this.shareOf(it)?.canread === false) return this.refusal(call, 2003);
    // `staleSizeAfterSave`: the size before the last save, for the next n answers (rclone).
    const st = it.kind === "file" ? this.stale.get(it.id) : undefined;
    let size: number | undefined;
    if (st !== undefined) {
      size = st.size;
      st.left--;
      if (st.left <= 0) this.stale.delete(it.id);
    }
    return this.answer(call, { metadata: this.meta(call, it, size === undefined ? { top: true } : { top: true, size }) });
  }

  private createfolder(call: Call): Response {
    const path = call.params.get("path");
    const fid = call.params.get("folderid");
    const nameParam = call.params.get("name");
    let parent: Item | Refused;
    let name: string;
    if (path !== undefined) {
      if (fid !== undefined || nameParam !== undefined) return strict("path, or folderid and name");
      const segs = this.segsOf(path);
      if (isRefused(segs)) return this.refusal(call, segs.code);
      if (segs.length === 0) return this.answer(call, { created: false, metadata: this.meta(call, this.root, { top: true }) });
      parent = this.folderAt(segs.slice(0, -1), 2002);
      name = segs[segs.length - 1]!;
    } else {
      if (fid === undefined || nameParam === undefined) return this.refusal(call, 1001);
      if (!ID.test(fid)) return strict("folderid must be decimal digits");
      const p = this.items.get(fid);
      parent = p?.kind === "folder" ? p : refused(2005);
      name = nameParam;
    }
    if (isRefused(parent)) return this.refusal(call, parent.code);
    const existing = this.child(parent, name, "folder");
    if (existing) return this.answer(call, { created: false, metadata: this.meta(call, existing, { top: true }) });
    if (!this.nameOk(name)) return this.refusal(call, 2001);
    if (this.writeDenied(parent, false)) return this.refusal(call, 2003);
    const folder = this.newItem(parent, name, "folder");
    return this.answer(call, { created: true, metadata: this.meta(call, folder, { top: true }) });
  }

  private async uploadfile(req: Request, call: Call, deferred: FaultAct | null): Promise<Response> {
    const folder = this.folderOf(call, 1002);
    if (folder instanceof Response) return folder;
    if (isRefused(folder)) return this.refusal(call, folder.code);
    const name = call.params.get("filename");
    if (name === undefined) return this.refusal(call, 2001);
    const nopartial = this.flag(call, "nopartial");
    if (nopartial instanceof Response) return nopartial;
    // G7: a body without Content-Length (chunked) answered HTTP 501 with no JSON.
    const cl = req.headers.get("content-length");
    if (cl === null || !DIGITS.test(cl.trim())) return htmlPage(501, "Not Implemented");
    if (Number(cl) === 0 && this.emptyPut === "refused") return htmlPage(501, "Not Implemented");
    if (!this.nameOk(name)) return this.refusal(call, 2001);
    if (this.writeDenied(folder, this.child(folder, name, "file") !== null)) return this.refusal(call, 2003);
    let bytes = new Uint8Array(await req.arrayBuffer());
    call.record.bodyBytes = bytes.length;
    // The body's real length, not only the header's: over the cap → 413; another length than declared → 400.
    if (bytes.length > this.maxBody) return new Response("413 Request Entity Too Large", { status: 413 });
    if (bytes.length !== Number(cl)) return strict(`the body has ${bytes.length} bytes, Content-Length says ${cl}`);
    const kept = deferred?.kind === "kept" ? deferred.n : null;
    if (kept !== null) bytes = bytes.slice(0, Math.min(kept, bytes.length));
    const hash = await hashOf(bytes);
    // From here on nothing awaits: the target is looked at and written in one go.
    if (!this.items.has(folder.id)) return this.refusal(call, 2005);
    const existing = this.child(folder, name, "file");
    if (this.usedBytes() - (existing?.bytes.length ?? 0) + bytes.length > this.quotaBytes) return this.refusal(call, 2008);
    const file = existing ?? this.newItem(folder, name, "file");
    this.applyContent(file, bytes, hash, existing !== null);
    // G7: a cut-off body leaves the part that arrived, whatever nopartial says.
    if (kept !== null) networkFailure();
    return this.answer(call, { fileids: [new Digits(file.id)], metadata: [this.meta(call, file, { top: true })] });
  }

  /** New content: the same bytes change only `modified`; other bytes a new hash and, onto a file, a revision. */
  private applyContent(file: Item, bytes: Uint8Array, hash: string, replacing: boolean): void {
    const t = this.nowMs();
    if (replacing && equalBytes(file.bytes, bytes)) {
      file.modified = t;
      return;
    }
    if (replacing) file.revisions++;
    file.bytes = bytes.slice();
    file.hash = hash;
    file.modified = t;
  }

  private readfile(call: Call, token: string, deferred: FaultAct | null): Response {
    this.readCalls++;
    // G16: count first (also when offset is missing too), then offset.
    const count = call.params.get("count");
    if (count === undefined || !DIGITS.test(count)) return this.refusal(call, 1011);
    const offset = call.params.get("offset");
    if (offset === undefined || !DIGITS.test(offset)) return this.refusal(call, 1009);
    const file = this.fileOf(call);
    if (file instanceof Response) return file;
    if (isRefused(file)) return this.refusal(call, file.code);
    if (this.readDenied(file)) return this.refusal(call, 2003);
    const size = BigInt(file.bytes.length);
    const start = BigInt(offset) < size ? Number(BigInt(offset)) : file.bytes.length;
    const end = BigInt(offset) + BigInt(count) < size ? Number(BigInt(offset) + BigInt(count)) : file.bytes.length;
    const right = file.bytes.slice(start, Math.max(start, end));
    let body = right;
    const headers = new Headers({ "content-type": "application/octet-stream", "content-length": String(right.length) });
    let breakAfter: number | null = null;
    // A byte fault (taken at the gate) shapes this answer.
    if (deferred !== null) {
      switch (deferred.kind) {
        case "cut":
          breakAfter = Math.min(deferred.n, right.length);
          break;
        case "short":
          body = right.slice(0, Math.min(deferred.n, right.length));
          headers.set("content-length", String(body.length));
          break;
        case "long": {
          // The bytes after the range where the file has them, else "Z".
          const extra = new Uint8Array(deferred.n).fill(0x5a);
          extra.set(file.bytes.slice(start + right.length, start + right.length + deferred.n));
          body = new Uint8Array(right.length + deferred.n);
          body.set(right);
          body.set(extra, right.length);
          if (deferred.length === "match") headers.set("content-length", String(body.length));
          else if (deferred.length === "none") headers.delete("content-length");
          break;
        }
        case "asType":
          headers.set("content-type", deferred.type);
          break;
        case "noLength":
          headers.delete("content-length");
          break;
        case "encoding":
          headers.set("content-encoding", deferred.value);
          break;
        case "badLength":
          headers.set("content-length", deferred.value);
          break;
      }
    }
    this.afterRead(file);
    return new Response(this.tracked(token, body, breakAfter), { status: 200, headers });
  }

  /** A pending `/__replace` or `/__rename-over` of the file read, once its call count is reached. */
  private afterRead(file: Item): void {
    const p = this.pending.get(file.id);
    if (!p) return;
    p.seen++;
    if (p.seen >= p.afterReads) this.applyPending(file, p);
  }

  /** Synchronous (the hash was computed when it was armed), so the very next call sees it. */
  private applyPending(file: Item, p: Pending): void {
    this.pending.delete(file.id);
    if (!this.items.has(file.id)) return;
    if (p.kind === "replace") {
      file.bytes = p.bytes.slice();
      file.hash = p.hash;
      file.revisions++;
      file.modified = this.nowMs();
      return;
    }
    const parent = this.items.get(file.parentId!)!;
    this.remove(file);
    const fresh = this.newItem(parent, file.name, "file");
    fresh.bytes = p.bytes.slice();
    fresh.hash = p.hash;
  }

  /** A body sent in pieces, counted in flight for `token` until it ends, is cancelled or breaks. */
  private tracked(token: string, bytes: Uint8Array, breakAfter: number | null): ReadableStream<Uint8Array> {
    const r = this.reads.get(token) ?? { now: 0, max: 0 };
    this.reads.set(token, r);
    r.now++;
    r.max = Math.max(r.max, r.now);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      r.now--;
    };
    const limit = breakAfter ?? bytes.length;
    let pos = 0;
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (pos >= limit) {
          finish();
          if (breakAfter !== null) c.error(new TypeError("fake pCloud: the connection broke (injected)"));
          else c.close();
          return;
        }
        const end = Math.min(limit, pos + PIECE);
        c.enqueue(bytes.slice(pos, end));
        pos = end;
      },
      cancel() {
        finish();
      },
    });
  }

  private async checksumfile(call: Call): Promise<Response> {
    const file = this.fileOf(call);
    if (file instanceof Response) return file;
    if (isRefused(file)) return this.refusal(call, file.code);
    if (this.readDenied(file)) return this.refusal(call, 2003);
    const body: { [k: string]: JV } = { sha1: await sha1Hex(file.bytes) };
    if (this.region === "us") body.md5 = md5Hex(file.bytes);
    else body.sha256 = await sha256Hex(file.bytes);
    body.metadata = this.meta(call, file, { top: true });
    return this.answer(call, body);
  }

  // ------------------------------------------------------------------ upload sessions (round 3b)

  /** Sessions idle for longer than `sessionIdleMs` are removed with their bytes (support, 2026-12-08). */
  private sweepSessions(): void {
    const t = this.now();
    for (const [id, s] of this.sessions) if (t - s.lastUse > this.sessionIdleMs) this.sessions.delete(id);
  }

  /** A whole-number parameter the session calls need: missing or not decimal digits → 400 (the fake's own). */
  private digitsParam(call: Call, k: string): string | Response {
    const v = call.params.get(k);
    if (v === undefined) return strict(`${k} is required`);
    if (!DIGITS.test(v)) return strict(`${k} must be decimal digits`);
    return v;
  }

  /** The session a call names: there, not idle too long, and the token's own; else 2067 (G12 9s, 9t). */
  private sessionOf(call: Call, token: string): Session | Refused | Response {
    const id = this.digitsParam(call, "uploadid");
    if (id instanceof Response) return id;
    this.sweepSessions();
    const s = this.sessions.get(id);
    return s !== undefined && s.token === token ? s : refused(2067);
  }

  private uploadCreate(call: Call, token: string): Response {
    // The declared size is not enforced (G12 9p, 9q).
    const filesize = this.digitsParam(call, "filesize");
    if (filesize instanceof Response) return filesize;
    const s: Session = { id: newId(), token, chunks: [], size: 0, lastUse: this.now(), saved: false, writing: false };
    this.sessions.set(s.id, s);
    return this.answer(call, { uploadid: new Digits(s.id) });
  }

  private uploadInfo(call: Call, token: string): Response {
    const s = this.sessionOf(call, token);
    if (s instanceof Response) return s;
    if (isRefused(s)) return this.refusal(call, s.code);
    s.lastUse = this.now();
    return this.answer(call, { size: s.size });
  }

  private async uploadWrite(req: Request, call: Call, token: string, deferred: FaultAct | null): Promise<Response> {
    const s = this.sessionOf(call, token);
    if (s instanceof Response) return s;
    const offset = this.digitsParam(call, "uploadoffset");
    if (offset instanceof Response) return offset;
    if (isRefused(s)) return this.refusal(call, s.code);
    // As uploadfile (G7): a body without Content-Length is HTTP 501 with no JSON.
    const cl = req.headers.get("content-length");
    if (cl === null || !DIGITS.test(cl.trim())) return htmlPage(501, "Not Implemented");
    // G12 9m: a write to a saved session got no HTTP answer.
    if (s.saved) networkFailure();
    // G12: behind or beyond the session's size → 2068, nothing written; 9w: so is a second write while one is received.
    if (s.writing || BigInt(offset) !== BigInt(s.size)) return this.refusal(call, 2068);
    s.writing = true;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await req.arrayBuffer());
    } finally {
      s.writing = false;
    }
    call.record.bodyBytes = bytes.length;
    if (bytes.length > this.maxBody) return new Response("413 Request Entity Too Large", { status: 413 });
    if (bytes.length !== Number(cl)) return strict(`the body has ${bytes.length} bytes, Content-Length says ${cl}`);
    // Deleted or expired while the body was received.
    if (this.sessions.get(s.id) !== s) return this.refusal(call, 2067);
    // G12 9f2: a write cut off after a part of its body arrived keeps that part.
    const kept = deferred?.kind === "kept" ? Math.min(deferred.n, bytes.length) : null;
    const landed = kept === null ? bytes : bytes.slice(0, kept);
    s.chunks.push(landed.slice());
    s.size += landed.length;
    // Bytes landed: a use, even when the answer is lost (`kept`, `lost`).
    s.lastUse = this.now();
    if (kept !== null) networkFailure();
    return this.answer(call, {});
  }

  private async uploadSave(call: Call, token: string): Promise<Response> {
    const s = this.sessionOf(call, token);
    if (s instanceof Response) return s;
    if (isRefused(s)) return this.refusal(call, s.code);
    // A save while a write to the session is still being received: 2068 (not measured; the strict side).
    if (s.writing) return this.refusal(call, 2068);
    const folder = this.folderOf(call, 1002);
    if (folder instanceof Response) return folder;
    if (isRefused(folder)) return this.refusal(call, folder.code);
    const name = call.params.get("name");
    if (name === undefined || !this.nameOk(name)) return this.refusal(call, 2001);
    if (this.writeDenied(folder, this.child(folder, name, "file") !== null)) return this.refusal(call, 2003);
    // The bytes as they are: a short, a long and an empty session are saved (G12 9p, 9q, 9u).
    const bytes = new Uint8Array(s.size);
    let at = 0;
    for (const c of s.chunks) {
      bytes.set(c, at);
      at += c.length;
    }
    const hash = await hashOf(bytes);
    // From here on nothing awaits: the target is looked at and written in one go.
    if (this.sessions.get(s.id) !== s) return this.refusal(call, 2067);
    if (!this.items.has(folder.id)) return this.refusal(call, 2005);
    const existing = this.child(folder, name, "file");
    if (this.usedBytes() - (existing?.bytes.length ?? 0) + bytes.length > this.quotaBytes) return this.refusal(call, 2008);
    const before = existing?.bytes.length ?? 0;
    // G12 9r: a save onto an existing name keeps its fileid.
    const file = existing ?? this.newItem(folder, name, "file");
    this.applyContent(file, bytes, hash, existing !== null);
    s.lastUse = this.now();
    // G12 9k to 9n ("again", measured): the session stays and can be saved again; "gone": it ends here.
    if (this.saveRepeat === "gone") this.sessions.delete(s.id);
    else s.saved = true;
    if (this.staleSizeAfterSave > 0) {
      this.stale.set(file.id, { size: before, left: this.staleSizeAfterSave });
      return this.answer(call, { metadata: this.meta(call, file, { top: true, size: before }) });
    }
    return this.answer(call, { metadata: this.meta(call, file, { top: true }) });
  }

  private uploadDelete(call: Call, token: string): Response {
    const s = this.sessionOf(call, token);
    if (s instanceof Response) return s;
    if (isRefused(s)) return this.refusal(call, s.code);
    this.sessions.delete(s.id);
    return this.answer(call, {});
  }

  // ------------------------------------------------------------------ move, copy, delete (round 3b)

  /** Whether taking an item out of `folder` (a move's source, a deletion) is refused: Crypto, or a share without candelete. */
  private takeOutDenied(folder: Item): boolean {
    return folder.encrypted || this.insideCrypto(folder) || this.shareOf(folder)?.candelete === false;
  }

  /** The target of a rename or a copy: `topath`, or `tofolderid` and `toname` (strict: the target named in full). */
  private targetOf(call: Call): { folder: Item; name: string } | Refused | Response {
    const topath = call.params.get("topath");
    const tofid = call.params.get("tofolderid");
    const toname = call.params.get("toname");
    if (topath !== undefined) {
      if (tofid !== undefined || toname !== undefined) return strict("topath, or tofolderid and toname, not both");
      if (topath === "/" || (topath.length > 1 && topath.endsWith("/"))) return strict("topath names the file in full (not a folder ending in /)");
      const segs = this.segsOf(topath);
      if (isRefused(segs)) return segs;
      // G13 10d: a missing target folder → 2005 (a missing folder above it → 2002).
      const folder = this.folderAt(segs.slice(0, -1), 2005);
      return isRefused(folder) ? folder : { folder, name: segs[segs.length - 1]! };
    }
    if (tofid === undefined || toname === undefined) return strict("topath, or tofolderid and toname together (the target named in full)");
    if (!ID.test(tofid)) return strict("tofolderid must be decimal digits");
    const f = this.items.get(tofid);
    return f?.kind === "folder" ? { folder: f, name: toname } : refused(2005);
  }

  private link(parent: Item, item: Item): void {
    let m = this.kids.get(parent.id);
    if (!m) {
      m = new Map();
      this.kids.set(parent.id, m);
    }
    m.set(`${item.kind}:${item.name}`, item.id);
  }

  /** An item and all it holds go to the trash (`/__dump` lists it); its ids answer as unknown from then on. */
  private toTrash(item: Item): void {
    const walk = (it: Item) => {
      const file = it.kind === "file";
      this.trash.push({ path: this.pathOf(it), kind: it.kind, id: it.id, size: file ? it.bytes.length : null, hash: file ? it.hash : null });
      for (const c of this.children(it)) walk(c);
    };
    walk(item);
    this.remove(item);
  }

  private renamefile(call: Call): Response {
    const src = this.fileOf(call);
    if (src instanceof Response) return src;
    const to = this.targetOf(call);
    if (to instanceof Response) return to;
    // G13 10c: a missing source → 2009.
    if (isRefused(src)) return this.refusal(call, src.code);
    if (isRefused(to)) return this.refusal(call, to.code);
    if (!this.nameOk(to.name)) return this.refusal(call, 2001);
    const existing = this.child(to.folder, to.name, "file");
    if (existing === src) return this.answer(call, { metadata: this.meta(call, src, { top: true }) });
    const from = this.items.get(src.parentId!)!;
    if (this.takeOutDenied(from) || this.writeDenied(to.folder, existing !== null)) return this.refusal(call, 2003);
    // G13 10b: a file at the target is replaced, atomically, and its id answered as deletedfileid.
    const deleted = existing?.id ?? null;
    if (existing) this.toTrash(existing);
    this.kids.get(from.id)?.delete(`file:${src.name}`);
    src.name = to.name;
    src.parentId = to.folder.id;
    this.link(to.folder, src);
    const t = this.nowMs();
    from.modified = t;
    to.folder.modified = t;
    const body: { [k: string]: JV } = { metadata: this.meta(call, src, { top: true }) };
    if (deleted !== null) body.deletedfileid = new Digits(deleted);
    return this.answer(call, body);
  }

  private copyfile(call: Call): Response {
    const src = this.fileOf(call);
    if (src instanceof Response) return src;
    const to = this.targetOf(call);
    if (to instanceof Response) return to;
    const noover = this.flag(call, "noover");
    if (noover instanceof Response) return noover;
    if (isRefused(src)) return this.refusal(call, src.code);
    if (isRefused(to)) return this.refusal(call, to.code);
    if (!this.nameOk(to.name)) return this.refusal(call, 2001);
    const existing = this.child(to.folder, to.name, "file");
    // G13 10g: noover=1 onto a file → 2004.
    if (existing && noover) return this.refusal(call, 2004);
    if (this.readDenied(src) || this.writeDenied(to.folder, existing !== null)) return this.refusal(call, 2003);
    // Onto itself (not measured): 0, the file keeps its id and its bytes; only `modified` moves.
    if (existing === src) {
      src.modified = this.nowMs();
      return this.answer(call, { metadata: this.meta(call, src, { top: true }) });
    }
    if (this.usedBytes() - (existing?.bytes.length ?? 0) + src.bytes.length > this.quotaBytes) return this.refusal(call, 2008);
    // Measured before Gate A step 4 (2026-12-10), behind the option: the target keeps its fileid,
    // its content is the source's, nothing goes to the trash (the old content is a revision).
    if (existing && this.copyOntoKeepsFileId) {
      existing.bytes = src.bytes.slice();
      existing.hash = src.hash;
      existing.modified = this.nowMs();
      existing.revisions++;
      return this.answer(call, { metadata: this.meta(call, existing, { top: true }) });
    }
    // G13 10f: replaces. Not measured, so the strict side: the old file goes to the trash and the
    // copy is a new file with a new fileid (no adapter may rely on an id surviving a copy).
    const bytes = src.bytes.slice();
    const hash = src.hash;
    if (existing) this.toTrash(existing);
    const file = this.newItem(to.folder, to.name, "file");
    file.bytes = bytes;
    file.hash = hash;
    return this.answer(call, { metadata: this.meta(call, file, { top: true }) });
  }

  private deletefile(call: Call): Response {
    const f = this.fileOf(call);
    if (f instanceof Response) return f;
    // G13 10j: a second deletion → 2009.
    if (isRefused(f)) return this.refusal(call, f.code);
    const parent = this.items.get(f.parentId!)!;
    if (this.takeOutDenied(parent)) return this.refusal(call, 2003);
    const metadata = this.meta(call, f, { top: true, isdeleted: true });
    this.toTrash(f);
    parent.modified = this.nowMs();
    return this.answer(call, { metadata });
  }

  private deletefolder(call: Call, recursive: boolean): Response {
    const folder = this.folderOf(call, 1002);
    if (folder instanceof Response) return folder;
    if (isRefused(folder)) return this.refusal(call, folder.code);
    if (folder.parentId === null) return strict("the root folder is never deleted");
    if (this.takeOutDenied(folder)) return this.refusal(call, 2003);
    const parent = this.items.get(folder.parentId)!;
    if (!recursive) {
      // G13 10k: a folder that holds anything → 2006.
      if (this.children(folder).length > 0) return this.refusal(call, 2006);
      const metadata = this.meta(call, folder, { top: true, isdeleted: true });
      this.toTrash(folder);
      parent.modified = this.nowMs();
      return this.answer(call, { metadata });
    }
    let deletedfiles = 0;
    let deletedfolders = 0;
    const count = (it: Item) => {
      if (it.kind === "file") deletedfiles++;
      else deletedfolders++;
      for (const c of this.children(it)) count(c);
    };
    count(folder);
    this.toTrash(folder);
    parent.modified = this.nowMs();
    return this.answer(call, { deletedfiles, deletedfolders });
  }

  // ------------------------------------------------------------------ control

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      return jsonResponse(this.dump(url.searchParams.get("prefix") ?? ""));
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (body === null || typeof body !== "object" || Array.isArray(body)) return badControl("body must be a JSON object");
    const b = body as Obj;
    switch (name) {
      case "/__reset": {
        if (b.accessToken !== undefined) {
          // A token's own faults and mutations (a scoped reset by pathPrefix never reaches "/userinfo:").
          if (typeof b.accessToken !== "string" || b.accessToken === "" || b.pathPrefix !== undefined) return badControl("expected { accessToken } alone");
          const token = b.accessToken;
          this.faults = this.faults.filter((f) => f.accessToken !== token);
          this.mutations = this.mutations.filter((m) => m.accessToken !== token);
          // And its upload sessions, saved or not: none is left behind on the shared routed pair.
          for (const [id, s] of this.sessions) if (s.token === token) this.sessions.delete(id);
          return noContent();
        }
        const prefix = b.pathPrefix;
        if (prefix === undefined) {
          if (this.guard && b.all !== true) return badControl(UNSCOPED_RESET);
          this.reset();
        } else if (typeof prefix !== "string") return badControl("pathPrefix must be a string");
        else if (this.guard && !SCOPED_PATH.test(prefix)) return badControl('pathPrefix must start with "/<dir>/"');
        else this.resetUnder(prefix);
        return noContent();
      }
      case "/__fault":
        return this.addFault(b);
      case "/__mutate": {
        if (typeof b.pathPrefix !== "string") return badControl("expected { pathPrefix, accessToken?, add }");
        const token = this.tokenScope(b);
        if (token instanceof Response) return token;
        if (this.guard && !this.guardAccepts(b.pathPrefix, token)) return badControl(GUARDED_KEY);
        if (typeof b.add !== "object" || b.add === null || Array.isArray(b.add)) return badControl("add must be an object");
        const add = toJv(b.add) as { [k: string]: JV };
        if ("result" in add) return badControl("add may not replace result");
        const m: Mutation = { pathPrefix: b.pathPrefix, add };
        if (token !== null) m.accessToken = token;
        this.mutations.push(m);
        return noContent();
      }
      case "/__expire-session": {
        if (typeof b.uploadid !== "string" || !DIGITS.test(b.uploadid)) return badControl("expected { uploadid } (decimal digits, as text)");
        if (!this.sessions.delete(b.uploadid)) return badControl("no such upload session");
        return noContent();
      }
      case "/__revoke": {
        if (typeof b.accessToken !== "string" || b.accessToken === "") return badControl("expected { accessToken }");
        this.revoked.add(b.accessToken);
        return noContent();
      }
      default:
        return this.pathControl(name, b);
    }
  }

  /** The optional `accessToken` of a fault or a mutation (a non-empty string), or null. */
  private tokenScope(b: Obj): string | null | Response {
    if (b.accessToken === undefined) return null;
    if (typeof b.accessToken !== "string" || b.accessToken === "") return badControl("accessToken must be a non-empty string");
    return b.accessToken;
  }

  /** A guarded instance: a key under one top-level folder, or `userinfo` scoped to one token (Task 7). */
  private guardAccepts(pathPrefix: string, token: string | null): boolean {
    return SCOPED_KEY.test(pathPrefix) || (token !== null && pathPrefix === "/userinfo:");
  }

  private addFault(b: Obj): Response {
    if (typeof b.method !== "string" || typeof b.pathPrefix !== "string" || typeof b.count !== "number" || !Number.isSafeInteger(b.count) || b.count < 1) {
      return badControl("expected { method, pathPrefix, count >= 1, nth?, query?, retryAfter?, accessToken?, and one of status, result, noXError, xErrorOnBytes, bigRefusal, cut, short, long, asType, noLength, encoding, badLength, kept, lost }");
    }
    const token = this.tokenScope(b);
    if (token instanceof Response) return token;
    if (this.guard && !this.guardAccepts(b.pathPrefix, token)) return badControl(GUARDED_KEY);
    const nth = b.nth ?? 1;
    if (typeof nth !== "number" || !Number.isSafeInteger(nth) || nth < 1) return badControl("nth must be a whole number >= 1");
    const kinds = FAULT_KINDS.filter((k) => b[k] !== undefined);
    if (kinds.length !== 1) return badControl("a fault has exactly one kind");
    const kind = kinds[0]!;
    const whole = (v: unknown, min: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
    const text = (v: unknown): v is string => typeof v === "string";
    let act: FaultAct;
    switch (kind) {
      case "status":
        if (!whole(b.status, 0) || (b.status !== 0 && (b.status < 200 || b.status > 599))) return badControl("status: 0 or an HTTP status");
        // An HTML body cannot ride on these.
        if (b.status === 204 || b.status === 205 || b.status === 304) return badControl("status: 204, 205 and 304 carry no body");
        act = { kind, status: b.status };
        break;
      case "result":
      case "noXError":
      case "xErrorOnBytes":
      case "bigRefusal": {
        const code = b[kind];
        if (!whole(code, 1)) return badControl(`${kind}: a result code`);
        act = { kind, result: code };
        break;
      }
      case "cut":
      case "short":
      case "kept":
        if (!whole(b[kind], 0)) return badControl(`${kind}: a byte count`);
        act = { kind, n: b[kind] as number };
        break;
      case "lost":
        if (b.lost !== true) return badControl("lost: true");
        act = { kind };
        break;
      case "long": {
        if (!whole(b.long, 1)) return badControl("long: a byte count >= 1");
        const length = b.length ?? "match";
        if (length !== "match" && length !== "range" && length !== "none") return badControl('length: "match", "range" or "none"');
        act = { kind, n: b.long, length };
        break;
      }
      case "asType":
        if (!text(b.asType)) return badControl("asType: a media type");
        act = { kind, type: b.asType };
        break;
      case "noLength":
        if (b.noLength !== true) return badControl("noLength: true");
        act = { kind };
        break;
      case "encoding":
      case "badLength":
        if (!text(b[kind])) return badControl(`${kind}: a header value`);
        act = { kind, value: b[kind] as string };
        break;
      default:
        return badControl(`unknown fault kind ${kind}`);
    }
    if (READFILE_KINDS.has(act.kind) && !b.pathPrefix.startsWith("/readfile:")) return badControl(`${act.kind} is a readfile fault: pathPrefix "/readfile:…"`);
    if (act.kind === "kept" && !b.pathPrefix.startsWith("/uploadfile:") && !b.pathPrefix.startsWith("/upload_write:")) {
      return badControl('kept is an uploadfile or upload_write fault: pathPrefix "/uploadfile:…" or "/upload_write:…"');
    }
    const fault: PcloudFault = { method: b.method, pathPrefix: b.pathPrefix, count: b.count, nth, seen: 0, act };
    if (token !== null) fault.accessToken = token;
    if (typeof b.query === "string") fault.query = b.query;
    if (typeof b.retryAfter === "number" || typeof b.retryAfter === "string") fault.retryAfter = b.retryAfter;
    this.faults.push(fault);
    return noContent();
  }

  /** The control endpoints that name one path. */
  private async pathControl(name: string, b: Obj): Promise<Response> {
    if (typeof b.path !== "string") return badControl("expected { path, … }");
    if (this.guard && !SCOPED_PATH.test(b.path)) return badControl('path must start with "/<dir>/"');
    // A control path may be longer than maxPathBytes (a test seeds what a call cannot reach).
    const segs = b.path === "/" ? null : this.segsOf(b.path, true);
    if (segs === null || isRefused(segs) || segs.length === 0) return badControl(`not a path the fake can hold: ${b.path}`);
    switch (name) {
      case "/__seed":
        return this.seed(segs, b);
      case "/__delete": {
        const kind = b.kind;
        if (kind !== undefined && kind !== "file" && kind !== "folder") return badControl("kind must be file or folder");
        const dir = this.folderAt(segs.slice(0, -1), 2005);
        const last = segs[segs.length - 1]!;
        const it = isRefused(dir) ? null : kind === "folder" ? this.child(dir, last, "folder") : kind === "file" ? this.child(dir, last, "file") : (this.child(dir, last, "file") ?? this.child(dir, last, "folder"));
        if (!it) return badControl("nothing at that path");
        this.remove(it);
        return noContent();
      }
      case "/__replace":
      case "/__rename-over": {
        if (typeof b.bytes !== "string") return badControl("bytes must be base64");
        if (typeof b.afterReads !== "number" || !Number.isSafeInteger(b.afterReads) || b.afterReads < 0) return badControl("afterReads must be a whole number >= 0");
        const dir = this.folderAt(segs.slice(0, -1), 2005);
        const file = isRefused(dir) ? null : this.child(dir, segs[segs.length - 1]!, "file");
        if (!file) return badControl("no file at that path");
        const bytes = fromBase64(b.bytes);
        const p: Pending = { kind: name === "/__replace" ? "replace" : "rename-over", bytes, hash: await hashOf(bytes), afterReads: b.afterReads, seen: 0 };
        if (!this.items.has(file.id)) return badControl("the file went meanwhile");
        if (p.afterReads === 0) this.applyPending(file, p);
        else this.pending.set(file.id, p);
        return noContent();
      }
      default:
        return badControl(`unknown control endpoint ${name}`);
    }
  }

  private async seed(segs: string[], b: Obj): Promise<Response> {
    const kind = b.kind ?? "file";
    if (kind !== "file" && kind !== "folder") return badControl("kind must be file or folder");
    if (b.bytes !== undefined && typeof b.bytes !== "string") return badControl("bytes must be base64");
    if (kind === "file" && typeof b.bytes !== "string") return badControl("a file needs bytes");
    if (b.encrypted !== undefined && (b.encrypted !== true || kind !== "folder")) return badControl("encrypted: true, on a folder");
    let share: Share | null = null;
    if (b.share !== undefined) {
      const s = b.share as Obj;
      const flags = ["canread", "canmodify", "candelete", "cancreate"] as const;
      if (kind !== "folder" || typeof s !== "object" || s === null || flags.some((f) => typeof s[f] !== "boolean")) {
        return badControl("share: { canread, canmodify, candelete, cancreate } booleans, on a folder");
      }
      share = { canread: s.canread as boolean, canmodify: s.canmodify as boolean, candelete: s.candelete as boolean, cancreate: s.cancreate as boolean };
    }
    if (b.modified !== undefined && typeof b.modified !== "number") return badControl("modified must be a number (ms)");
    if (!segs.every((s) => this.nameOk(s))) return badControl("a name the fake would refuse (2001)");
    const bytes = kind === "file" ? fromBase64(b.bytes as string) : new Uint8Array(0);
    const hash = await hashOf(bytes);
    // From here on nothing awaits.
    let cur = this.root;
    for (const s of segs.slice(0, -1)) cur = this.child(cur, s, "folder") ?? this.newItem(cur, s, "folder");
    const name = segs[segs.length - 1]!;
    if (kind === "folder") {
      const f = this.child(cur, name, "folder") ?? this.newItem(cur, name, "folder");
      if (b.encrypted === true) f.encrypted = true;
      if (share) f.share = share;
      if (typeof b.modified === "number") f.modified = Math.floor(b.modified / 1000) * 1000;
      return noContent();
    }
    const existing = this.child(cur, name, "file");
    const file = existing ?? this.newItem(cur, name, "file");
    this.applyContent(file, bytes, hash, existing !== null);
    if (typeof b.modified === "number") file.modified = Math.floor(b.modified / 1000) * 1000;
    return noContent();
  }

  private resetUnder(prefix: string): void {
    for (const item of [...this.items.values()]) {
      if (!this.items.has(item.id) || item.parentId === null) continue;
      if (`${this.pathOf(item)}/`.startsWith(prefix)) this.remove(item);
    }
    this.trash = this.trash.filter((t) => !`${t.path}/`.startsWith(prefix));
    const under = (key: string) => key.slice(key.indexOf(":") + 1).startsWith(prefix);
    this.faults = this.faults.filter((f) => !under(f.pathPrefix));
    this.mutations = this.mutations.filter((m) => !under(m.pathPrefix));
    this.requests = this.requests.filter((r) => !under(r.key));
  }

  private dump(prefix: string) {
    const under = (path: string) => prefix === "" || `${path}/`.startsWith(prefix);
    const items = [...this.items.values()]
      .filter((it) => it.parentId !== null)
      .map((it) => ({
        path: this.pathOf(it),
        kind: it.kind,
        id: it.id,
        size: it.kind === "file" ? it.bytes.length : null,
        hash: it.kind === "file" ? it.hash : null,
        revisions: it.revisions,
        encrypted: it.encrypted,
        share: it.share,
      }))
      .filter((it) => under(it.path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.kind < b.kind ? -1 : 1));
    const trash = this.trash.filter((t) => under(t.path));
    const requests = this.requests.filter((r) => prefix === "" || r.key.slice(r.key.indexOf(":") + 1).startsWith(prefix));
    const maxReadsInFlight: Record<string, number> = {};
    for (const [token, r] of this.reads) maxReadsInFlight[token] = r.max;
    return { items, trash, requests, maxReadsInFlight, readCalls: this.readCalls };
  }
}

/** A fake pCloud server, with the count of `readfile` calls in flight per token. */
export interface FakePcloudServer extends FakeServer {
  /** The most `readfile` calls of `token` in flight at once since the last reset. */
  maxReadsInFlight(token: string): number;
  /** The upload sessions neither saved, deleted nor expired (never asserted on a routed instance). */
  pendingSessions(): number;
}

export function createFakePcloud(opts: FakePcloudOptions = {}): FakePcloudServer {
  return new FakePcloud(opts);
}

/**
 * Two guarded instances for routing, as vitest.worker.config.ts does with
 * `createRoutedFakePcloud({ isLive: (t, region) => fakeOAuth.pcloudRegionOf(t) === region,
 * useridOf: (t) => fakeOAuth.pcloudUseridOf(t), isEnded: (t) => fakeOAuth.pcloudEnded(t) })` (so
 * `userinfo` answers the userid the token's code was registered with, two pCloud accounts can be
 * connected, and a later sign-in of the same app and account ends the earlier token, R22):
 * https://api.pcloud.com (every path but the OAuth fake's `/oauth2_token`) reaches a US account
 * (`PCLOUD_FAKE_USERID.us`), https://eapi.pcloud.com an EU account (`PCLOUD_FAKE_USERID.eu`).
 * A token of one region is not live in the other, as at pCloud (G4: 2094). Control endpoints
 * reach the instance of the host they are sent to.
 */
export function createRoutedFakePcloud(
  opts: Omit<FakePcloudOptions, "guardControl" | "region" | "account"> = {},
): CallableFake & { us: FakePcloudServer; eu: FakePcloudServer } {
  const us = createFakePcloud({ ...opts, region: "us", guardControl: true });
  const eu = createFakePcloud({ ...opts, region: "eu", guardControl: true });
  const handle = (req: Request) => (new URL(req.url).hostname === PCLOUD_API_HOSTS.eu ? eu.handle(req) : us.handle(req));
  const server: FakeServer = {
    handle,
    reset: () => {
      us.reset();
      eu.reset();
    },
  };
  return Object.assign(callable(server), { us, eu });
}
