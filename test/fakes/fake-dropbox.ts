/**
 * In-memory fake Dropbox (API v2), the oracle for the Dropbox adapter (the Dropbox plan of
 * 2026-11-27, Tasks 3a and 3b). Written from Dropbox's
 * documentation and from what Dropbox answered at Gate 0 (the plan's table "What Gate 0
 * measured"), not from the adapter. The documentation used: the pages listed under the plan's
 * "Facts checked while planning", and the API specification those pages are generated from
 * (github.com/dropbox/dropbox-api-spec: files.stone, auth.stone, users.stone, common.stone) for
 * the exact argument, result and error types. Where Dropbox is silent the fake takes the stricter
 * side, or answers 501, so no test can silently depend on an undocumented behaviour.
 *
 * One instance holds one account and serves both hosts: RPC routes on `https://api.dropboxapi.com`
 * and content routes on `https://content.dropboxapi.com` (`/2/<route>`). Tests create private
 * instances with `createFakeDropbox()` and call `handle` directly (e.g. as an injected fetch);
 * `createRoutedFakeDropbox()` is a guarded instance for routing (vitest.worker.config.ts). The
 * OAuth token endpoint (`/oauth2/token` on the API host) is not served here: it is
 * ./fake-oauth.ts's.
 *
 * Implemented in round 3a. The plan put `/__fault` in round 3b; plain faults are here already,
 * because the adapter's first task needs them (a 401, a 429, a 5xx), and only the "answer lost
 * after it was applied" kind waits for 3b.
 * - Auth: every route needs `Authorization: Bearer <token>` with `isLive(token)` true (default:
 *   any non-empty token), else 401 `{ error_summary: "invalid_access_token/…", error: { ".tag":
 *   "invalid_access_token" } }` (a missing header too). A token named in `/__expire` answers
 *   `expired_access_token` from then on. Each route needs one scope (account_info.read,
 *   files.metadata.read, files.content.read, files.content.write); a scope missing from the
 *   `scopes` option → 401 `missing_scope` with `required_scope` (auth.stone's TokenScopeError).
 * - Hosts and request forms. RPC routes (`users/get_current_account`, `files/get_metadata`,
 *   `files/list_folder`, `files/list_folder/continue`, `files/create_folder_v2`): the arguments
 *   are the JSON body with `Content-Type: application/json` (optionally `; charset=utf-8`), else
 *   400 text. `users/get_current_account` takes the body `null`, or no body and no
 *   `Content-Type` at all (Gate 0 sent `null`). A `Dropbox-API-Arg` header on an RPC route → 400.
 *   Content routes (`files/upload`, `files/download`): the arguments are JSON in the
 *   `Dropbox-API-Arg` header ("Non-ASCII characters and 0x7F must use JSON \uXXXX escape
 *   sequences"): a header that is not JSON, or that holds a character above 0x7E → 400.
 *   `download` also takes the `arg` query parameter instead (both → 400), sends no body, and its
 *   `Content-Type` is absent, `text/plain` or `application/octet-stream` (each optionally with
 *   `; charset=utf-8`, the list Dropbox's own 400 is reported to name; anything else, or any
 *   body → 400); `upload` needs
 *   `Content-Type: application/octet-stream` (`application/json` or anything else → 400). A
 *   content route on the API host, or an RPC route on the content host → 404. Every argument
 *   field is checked against the route's type: an unknown field, a wrong type, or a value outside
 *   the type's pattern → 400 text `Error in call to API function "<route>": …`. Any route not
 *   listed here → 501. Only POST.
 *   A request body over `maxBody` (default MAX_REQUEST_BODY, shared/request-limit.ts) → 413,
 *   Cloudflare's answer, stricter than Dropbox's 150 MiB, so a test proves the cap.
 * - Paths: "" is the root for `list_folder` only (`get_metadata("")`, `download("")` → 400: the
 *   specification's ReadPath pattern refuses it, "Metadata for the root folder is unsupported");
 *   a path not starting with "/" → 400 (pattern); `id:`, `rev:` and `ns:` paths → 501; "/" on
 *   `list_folder` → 400 `request body: path: Specify the root folder as an empty string rather
 *   than as "/".` (Dropbox's own text, quoted in rclone issue 5089, unifile issue 77 and Stack
 *   Overflow 42892053; not measured at Gate 0). Then → 409 `path/malformed_path`: a path ending
 *   in "/" (so "/" itself on the other routes) or in whitespace, an empty, "." or ".." segment, a
 *   name holding "\" or NUL or ending in whitespace, a name longer than `maxNameBytes` UTF-8
 *   bytes (default 255), a path longer than `maxPathChars` characters (default 4000: the longest
 *   Gate 0 tried, 1a and 1c; nothing longer is assumed). The two units differ on purpose. A
 *   name: Gate 0 1b measured 255 accepted and 256 `malformed_path` with ASCII only, so the unit
 *   is unknown and the fake takes the strictest one, bytes (the adapter's `maxNameBytes` too). A
 *   path: Gate 0 1d had about 2,050 characters of "é" (about 4,050 UTF-8 bytes) accepted, so
 *   Dropbox does not cap a path at 4,000 bytes, and the fake counts characters (code points).
 *   On a write, the names `desktop.ini`,
 *   `thumbs.db`, `.ds_store`, `icon\r`, `.dropbox`, `.dropbox.attr` (any case) → `path/
 *   disallowed_name` (the help page on file names; rclone's documentation). `? < > : * " |` are
 *   stored ("not recommended", not refused). There is no limit on the argument header (Gate 0 1d:
 *   about 12 KB accepted).
 * - Names: case-insensitive and case-preserving ("Paths in the Dropbox API are case-
 *   insensitive"): lookups fold NFC, then lower case; a name is stored and answered in NFC
 *   whatever form it was sent in, and found by its composed or decomposed form (Gate 0 1e: a
 *   folder created decomposed came back composed and was found by the composed name; the lookup
 *   by the decomposed form is assumed). An `overwrite` or `update` keeps the existing name's case.
 * - Answers: JSON with every character above 0x7E written `\uXXXX`, as Dropbox's are (Gate 0 1d,
 *   1e), and keys in alphabetical order (as every Gate 0 answer). The download's
 *   `Dropbox-API-Result` header is written the same way.
 * - Metadata: `get_metadata` and `list_folder` entries carry `.tag` (`file` / `folder` /
 *   `deleted`); `upload` and `download` answer a FileMetadata without `.tag`; `create_folder_v2`
 *   answers `{ metadata: FolderMetadata }` without `.tag` (all as files.stone types them and as
 *   Gate 0 saw). A file: `name`, `id` (`id:` + 22 characters), `path_lower`, `path_display`,
 *   `client_modified` (the commit's, else the server time), `server_modified` (whole seconds,
 *   `Z`), `rev` (21 hex characters, as Gate 0's; new on every write), `size`, `content_hash`
 *   (./dropbox-helpers.ts), `is_downloadable`, `property_groups: []`, and when set
 *   `export_info { export_as }` and `symlink_info { target }`. A folder: `name`, `id`,
 *   `path_lower`, `path_display`, `property_groups: []`. `path_display` has every inner component
 *   lower-cased on purpose and only the last one in its real case ("Metadata.path_display usually
 *   will contain the correct case, but sometimes only in the last path component"), so an adapter
 *   that trusts the inner components fails.
 * - `users/get_current_account`: `account_id`, `name`, `email`, `account_type`, `root_info`
 *   (`.tag` `user`; with the `team` account option `.tag` `team`, a different
 *   `root_namespace_id` and `home_path`, and `team`, `team_member_id`).
 * - `files/get_metadata { path, include_media_info?, include_deleted?: false,
 *   include_has_explicit_shared_members?: false }`: `path/not_found` when nothing is there or a
 *   file stands on the way. `include_deleted`, `include_has_explicit_shared_members` true and
 *   `include_property_groups` → 501.
 * - `files/list_folder { path, recursive?: false, limit?, include_deleted?: false,
 *   include_mounted_folders?, include_media_info?, include_non_downloadable_files? }`: entries
 *   ordered by folded name, at most `limit` per page (1 to 2000, else 400; default 500; the
 *   `maxPage` option caps every page lower; the `pageOverrun` option lets a page hold that many
 *   more, as "limit … is an approximate number" allows), `cursor` (opaque, bound to the folder
 *   and the position, reusable; the fake keeps the newest 5,000 and forgets older ones, which
 *   then answer 400 like an unknown cursor) and `has_more`. `recursive`, `include_deleted`,
 *   `include_has_explicit_shared_members` true, `shared_link`, `include_property_groups` → 501.
 *   A file → `path/not_folder`; nothing there → `path/not_found`. `files/list_folder/continue
 *   { cursor }`: the rest of the first listing, then the folder's changes since that listing, as a
 *   change-feed cursor does ("use this to paginate through all files and retrieve updates to the
 *   folder"): a file changed after the listing began is served again on a later page (so the same
 *   path can arrive twice), one created is served, one deleted is served as `{ ".tag": "deleted",
 *   name, path_lower, path_display }`. An unknown cursor → 400; a cursor named in
 *   `/__reset-cursors` → 409 `reset`; its folder gone → `path/not_found` (another folder now at
 *   that path → `reset`). Two identical `list_folder` or `continue` calls in flight at once → 429
 *   `too_many_requests` with `Retry-After: 1` ("RateLimitError may be returned if multiple
 *   list_folder or list_folder/continue calls with same parameters are made simultaneously";
 *   option `listRateLimit`, default on).
 * - `files/download { path }` (`rev` → 501): the bytes, `Content-Type: application/octet-stream`
 *   and `Dropbox-API-Result`. A single `Range` → 206 with `Content-Range` (Gate 0 step 3), an
 *   unsatisfiable one → 416, any other form ignored (200, the whole file); option `ignoreRange`
 *   → 200 with everything ("If the server ignores a range, it returns 200 OK with the full
 *   content"). A folder → `path/not_file`; nothing there → `path/not_found`; a file marked not
 *   downloadable → `unsupported_file`; a file marked with `/__restrict` → `path/
 *   restricted_content`.
 * - `files/upload { path, mode?, autorename?: false, client_modified?, mute?, strict_conflict?,
 *   content_hash?, property_groups?: [] }` (files.stone's CommitInfo and UploadArg; `autorename`
 *   true and property groups → 501). `mode` is `"add"` (default), `"overwrite"`, or `{ ".tag":
 *   "update", "update": <rev> }` (`{ ".tag": "add" }` and `{ ".tag": "overwrite" }` too); the bare
 *   string `"update"`, or an update without a rev of at least 9 hex characters → 400. The commit
 *   follows WriteMode's rules: nothing at the path → written (an `update` too, unless
 *   `strict_conflict`, which "always return[s] a conflict error when … the given rev doesn't match
 *   the existing file's rev, even if the existing file has been deleted"); a folder there →
 *   `conflict/folder`; a file with identical content → that file, nothing written, no new rev
 *   (any mode), unless `strict_conflict`, which "forces a conflict even when the target path
 *   refers to a file with identical contents" (the fake then treats the content as different);
 *   other content: `add` → `conflict/file`, `overwrite` → replaced, `update` → replaced when the
 *   rev is the file's, else `conflict/file`. A replaced file keeps its `id` and its name's case
 *   and gets a new `rev`. The target is found case-insensitively (as every lookup), so a file of
 *   identical content spelt in another case answers as that file, under its existing `name`,
 *   nothing written: **assumed, not documented; confirmed or corrected at G2 step 5** (plan
 *   2026-12-18 Task 2; its adapter test 4's second half rests on it). Missing parent folders are created; a file on the way →
 *   `conflict/file_ancestor`. Over the `quotaBytes` option → `insufficient_space`. A
 *   `content_hash` that is not the body's → `content_hash_mismatch`. Upload's write errors have
 *   files.stone's UploadWriteFailed shape: `{ ".tag": "path", "reason": <WriteError>,
 *   "upload_session_id": "…" }` with `error_summary` `path/<write error tags>/`; the session id
 *   is a real session holding the refused bytes ("this ID may be used to retry the commit with
 *   upload_session/finish"), marked as begun by an upload (see `pendingSessions()` below).
 * - `files/create_folder_v2 { path, autorename?: false }` (true → 501): creates the folder and
 *   any missing parents; an existing folder → `path/conflict/folder`, a file →
 *   `path/conflict/file`, a file on the way → `path/conflict/file_ancestor`.
 * - Errors. 400: `text/plain`. 401: `{ error_summary, error: { ".tag": … } }`. 409 (an endpoint
 *   error): `{ error_summary, error, user_message? }`. `error_summary` is the tags joined by "/",
 *   always ending in "/" (as every one Gate 0 printed), then 0 to 3 dots chosen by a seeded
 *   sequence (the documentation: dots may be appended; option `dotsSeed`); the summaries of a 401
 *   and a 429 get dots the same way. A union member without
 *   a value has no member (`{ ".tag": "closed" }`, Gate 0 2h; `{ ".tag": "not_found" }`); a
 *   nullable member without a value has a null member named like it (`{ ".tag":
 *   "malformed_path", "malformed_path": null }`, Gate 0 1b). `user_message` (`{ locale: "en",
 *   text }`) is absent on `malformed_path` (Gate 0 1b) and present on every other 409 (Gate 0
 *   saw it on the session errors; the fake adds it elsewhere so an adapter must ignore it): text
 *   the leaf tag, as Gate 0's were, or the `userMessage` option (null: never). 429: `{
 *   error_summary, error: { reason: { ".tag": … }, retry_after } }` with a `Retry-After` header
 *   ("Rate limited responses always include a Retry-After header").
 *
 * Fault keys (`/__fault` `pathPrefix` is matched against, first match wins): `/2/<route>:` and,
 * for a request that names a path, the folded path and "/" after it, e.g.
 * `/2/files/upload:/dir/a.txt/`, `/2/files/list_folder:/dir/`, `/2/files/list_folder:/` (the
 * root). `list_folder/continue` is keyed by its cursor's folder. A prefix is folded (NFC, lower
 * case) when it is added. A fault answers before the token is checked: 400 text, 401
 * `invalid_access_token`, 403 `invalid_account_type/endpoint`, 409 an unknown tag
 * `injected_fault` (an adapter's "everything else" rule), 429 `too_many_requests` with
 * `Retry-After` (its `retryAfter`, else 1), other statuses a text body (with `Retry-After` when
 * given); a 2xx on `download` serves it ignoring Range, on another route answers that status
 * with an error-looking body and no effect; 0 rejects like fetch on a network failure.
 *
 * Control endpoints (no auth; on either host):
 * - `POST /__reset` — `{ pathPrefix: "/dir/" }` removes items, cursors and faults under that
 *   path; `{ all: true }` (or, unguarded, no body) everything.
 * - `POST /__fault` — see FaultSpec in ./common.ts and the keys above.
 * - `POST /__seed { path, bytes?: base64, kind?: "file" | "folder", clientModified?: ms }` —
 *   create or replace out of band (parents created; a file keeps its id and gets a new rev; a
 *   folder where a file was, or the reverse, replaces it).
 * - `POST /__mutate { path, downloadable?: boolean, exportAs?: string, contentHash?: boolean,
 *   symlink?: string | null }` — a file's flags: not downloadable (with `export_info`, default
 *   `export_as` "html"), its `content_hash` dropped, a `symlink_info`.
 * - `POST /__restrict { path, restricted?: boolean }` — downloads answer
 *   `path/restricted_content` (default true).
 * - `POST /__delete { path }` — remove out of band (recursive); cursors see it as `deleted`.
 * - `POST /__expire { accessToken }` — that token answers `expired_access_token` from then on.
 * - `POST /__reset-cursors { pathPrefix? }` — cursors of folders under the prefix (unguarded,
 *   without one: every cursor) answer `reset`.
 * - `GET /__dump[?prefix=/dir/]` → `{ items, cursors, sessions }` (with a prefix, only the
 *   sessions committed under it).
 * Guarded instances (`guardControl: true`) refuse an unscoped reset without `{ all: true }`, and
 * resets, faults, seeds, mutations, deletions and cursor resets outside one top-level folder
 * ("/<dir>/…"). A routed instance is one account shared by every test file: a test must not list
 * the root or rely on the quota. Its `isLive` is the OAuth fake's, which only says whether a
 * token is live, so a token that the OAuth fake expired answers `invalid_access_token` here,
 * where Dropbox would say `expired_access_token` (the adapter treats both alike); this fake's
 * own `/__expire` gives `expired_access_token`. `POST https://api.dropboxapi.com/__expire`
 * reaches this fake, not the OAuth fake (only `/oauth2/token` is routed there).
 *
 * Not emulated: recursive listing, `include_deleted`, `id:` / `rev:` / `ns:` paths, autorename,
 * shared links, property groups, media info, the `Dropbox-API-Path-Root` and
 * `Dropbox-API-Select-User` headers (→ 501), team spaces, longpoll, search, revisions, export,
 * batch routes, the 150 MiB limit of a single request (the 413 above is stricter), concurrent
 * upload sessions, `finish_batch`, `permanently_delete`.
 *
 * Added in round 3b. Sources: the current API types as the official Python SDK generates them
 * (dropbox-sdk-python `dropbox/files.py`, read 2026-11-28: UploadSessionStartArg, -AppendArg,
 * -FinishArg, -LookupError, -AppendError, -FinishError, DeleteArg, DeleteError, RelocationArg,
 * RelocationError, RelocationResult, DeleteResult), the plan's "Facts checked" (7 days,
 * 2^41 − 2^22), and Gate 0 steps 2a–2h.
 * - `files/upload_session/start { close?, session_type?, content_hash? }` → `{ session_id }`
 *   (`pid_upload_session:` and 48 characters of `A-Z a-z 0-9 - _`, mixed case like the
 *   specification's example, so an adapter must not change its case). A body is accepted and becomes the
 *   session's first bytes. `session_type` `sequential` (or absent); `concurrent` → 501. A
 *   `content_hash` that is not the body's → 409 `content_hash_mismatch`.
 * - `files/upload_session/append_v2 { cursor: { session_id, offset }, close?, content_hash? }` →
 *   200 with the body `null` (Gate 0 2a). Its errors are UploadSessionAppendError, **at the top
 *   level**: `{ ".tag": "not_found" }` (unknown, expired by `/__expire-session`, or 7 days old by
 *   the clock), `{ ".tag": "closed" }` (committed, Gate 0 2h, or closed with `close`), `{ ".tag":
 *   "incorrect_offset", "correct_offset": n }` when `offset` is not the session's size, behind or
 *   beyond (Gate 0 2c, 2e), `{ ".tag": "too_large" }` past `maxFileBytes` (default 2^41 − 2^22),
 *   `content_hash_mismatch`; each with `user_message` (text = the tag, as Gate 0's). In that
 *   order: not_found, closed, incorrect_offset. An empty body is accepted at the true offset,
 *   also 0 of a new session (Gate 0 2a, 2d); option `emptyAppend: "refused"` makes it 400 (for an
 *   adapter error-path test only). Any length is accepted (no 4 MiB multiple: Gate 0 2b).
 * - `files/upload_session/finish { cursor, commit: CommitInfo, content_hash? }`: the session's
 *   errors **nested** under `lookup_failed` (`{ ".tag": "lookup_failed", "lookup_failed": {
 *   ".tag": "incorrect_offset", "correct_offset": n } }`, summary
 *   `lookup_failed/incorrect_offset/`): not_found, then the offset rule, then too_large; a body
 *   sent to a session closed with `close: true` → `lookup_failed/closed` (not documented; the
 *   tag's text is "attempting to append data to an upload session that has already been
 *   closed"); then a body is appended (kept even if the commit fails), then the commit by
 *   `upload`'s rules. Its
 *   write errors are `{ ".tag": "path", "path": <WriteError> }` (UploadSessionFinishError.path is
 *   a WriteError, not upload's UploadWriteFailed), and they leave the session usable: "Data has
 *   already been appended to the upload session. Please retry with empty data body and updated
 *   offset." Answers FileMetadata without `.tag` (Gate 0 2f).
 * - **A finish of a committed session.** Measured (Gate 0 2g): the same finish again, `add`, the
 *   file untouched → 200 with the first answer (same `id` and `rev`). Everything else is unknown
 *   (plan R4), so the option `finishRepeat` chooses the model and has **no default**: without
 *   it a repeated finish answers 501, so a test that meets one must name the model.
 *   `"remembered"`: the same cursor, `commit` (compared as parsed JSON, keys sorted) and body →
 *   200 with the first answer, writing nothing (also when the file was changed or deleted since);
 *   anything else → `lookup_failed/closed`. `"recommit"`: a body → `lookup_failed/closed`; an
 *   offset that is not the session's size → `lookup_failed/incorrect_offset`; else the commit is
 *   run again on the session's bytes by `upload`'s rules (identical bytes → that file, no new rev;
 *   `add` onto other bytes → `path/conflict/file`; `update` with the file's rev → replaced;
 *   nothing there → written again); `updateOntoIdentical` ("same", default, or "conflict"; not
 *   documented which) decides an `update` whose rev is not the file's onto identical bytes. With
 *   `finishMemory` (ms after the commit; default none: the session's 7 days) a repeat after that
 *   time → `lookup_failed/not_found`; 0 makes every repeat so (with or without a model). A
 *   repeat's `content_hash` is checked against its body first (`content_hash_mismatch`).
 * - `files/delete_v2 { path, parent_rev? }` → `{ metadata: Metadata }` (with `.tag`, the item as
 *   it was). Nothing there → `path_lookup/not_found`; `parent_rev` that is not the file's rev →
 *   `path_write/conflict/file`; `parent_rev` on a folder ("This field does not support deleting a
 *   folder"; the answer is not documented) → `path_write/conflict/folder`; a folder without
 *   `parent_rev` goes with its contents. Deletions show as `deleted` in cursors.
 * - `files/move_v2` / `files/copy_v2 { from_path, to_path, allow_shared_folder?, autorename?,
 *   allow_ownership_transfer? }` → `{ metadata: Metadata }` (with `.tag`). `from` missing →
 *   `from_lookup/not_found`; malformed → `from_lookup/malformed_path`; `to` malformed or a
 *   disallowed name → `to/malformed_path` / `to/disallowed_name`; anything at `to` →
 *   `to/conflict/file|folder` (there is no overwrite argument); a file on the way →
 *   `to/conflict/file_ancestor`; `autorename` true → 501. A case-only rename, a move onto the
 *   item's own path and a move or copy of a folder into itself are refused as the plan orders
 *   (the route text: "we do not currently support case-only renaming"); which error Dropbox
 *   gives for them is not measured (`RelocationError` also has `duplicated_or_nested_paths`).
 *   The fake answers `to/conflict/file|folder` for the first two, the answer hardest on an
 *   adapter that deletes the target on a conflict (the target is the source), and
 *   `cant_move_folder_into_itself` for the third. Missing parents of `to` are created:
 *   `WriteConflictError.file_ancestor` reads "There's a file at an ancestor path, so we
 *   couldn't create the required parent folders", and WriteError has no member for a missing
 *   parent. A
 *   move keeps the `id` and gives a file a new `rev` (not documented; the stricter reading for an
 *   adapter); a copy gets new `id`s and `rev`s and keeps `content_hash` and `client_modified`;
 *   over `quotaBytes` → `insufficient_quota`. Folders go with their contents.
 * - Option `writeLock` (default off): a committing request (`upload`, `finish`,
 *   `create_folder_v2`, `delete_v2`, `move_v2`, `copy_v2`) while another is in flight → 429
 *   `too_many_write_operations` with `Retry-After: 0` ("Write operations on a file within a
 *   namespace first acquire a lock"; the documentation: this kind "returns a Retry-After of
 *   zero").
 * - Faults: `DropboxFault = FaultSpec & { lost?: true; answer?: … }`. `lost: true` ("the answer
 *   lost after it was applied"): the request is served in full, its effect stays, and the caller
 *   gets a network error (`handle` rejects; through Miniflare's outboundService the Worker sees
 *   a 500); `status` is ignored. `answer`: `"locked"` (a LookupError `locked` under the route's
 *   lookup tag: `path` for get_metadata, list_folder, continue and download, `path_lookup` for
 *   delete_v2, `from_lookup` for move_v2 and copy_v2; elsewhere `{ ".tag": "locked" }` at the top
 *   level), `"encryption_not_supported"` (top level), `"closed"` (`lookup_failed/closed` on
 *   finish, `closed` elsewhere), `"too_many_write_operations"` (the 409 form, which the
 *   specification has beside the 429: at the top level on finish and delete_v2
 *   (UploadSessionFinishError, DeleteError), as WriteError under UploadWriteFailed's `reason` on
 *   upload (with a new, empty session id), under `path` on create_folder_v2, under `to` on
 *   move_v2 and copy_v2, at the top level elsewhere), each a 409 answered before the token is
 *   checked. Fault keys:
 *   `move_v2` and `copy_v2` by `from_path`, `delete_v2` by `path`, `finish` by `commit.path`,
 *   `append_v2` by its session id (`/2/files/upload_session/append_v2:<session_id>/`, folded like
 *   every prefix, which a guarded instance accepts too), `start` by none. On `append_v2` and
 *   `finish` a fault's `query` is matched against `;offset=<cursor offset>;bytes=<body length>;`,
 *   so `query: ";bytes=0;"` hits only an empty append (the adapter's probe, R3) and
 *   `query: ";offset=5000;"` only a request at that offset.
 * - Controls: `POST /__expire-session { sessionId }` (answers `not_found` from then on),
 *   `POST /__age-session { sessionId, ms }` (the session is `ms` older), `/__dump` lists
 *   `sessions` (each with `fromUpload`), and `pendingSessions()` counts the sessions begun with
 *   `upload_session/start`, neither committed nor expired (a session that a refused `upload`
 *   left behind is not counted: Dropbox has no call to drop it, and it would skew every count
 *   after a refused small write). A guarded instance accepts both session controls (a session id
 *   is the caller's own). A reset of a folder drops the sessions committed under it. Sessions
 *   are bounded: at most 2,000 and 256 MiB together, the oldest forgotten first (then
 *   `not_found`), so a routed instance, where nothing else drops an unfinished session, stays
 *   small.
 * - Commits look at the target and create the item with no await between, so two requests for
 *   the same new path at once (no `writeLock`) cannot both create it.
 */
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
import {
  badControl,
  callable,
  concat,
  Faults,
  fromBase64,
  jsonResponse,
  networkFailure,
  noContent,
  parseFault,
  readJson,
  serveBytes,
  UNSCOPED_RESET,
  type CallableFake,
  type FakeServer,
  type FaultSpec,
} from "./common.js";
import { dropboxContentHash } from "./dropbox-helpers.js";

export interface FakeDropboxAccount {
  accountId?: string;
  email?: string;
  displayName?: string;
  /** A team member's account: `root_info` names a team root (Q5). */
  team?: boolean;
}

export interface FakeDropboxOptions {
  /** Whether a bearer token is accepted (default: any non-empty token). */
  isLive?: (token: string) => boolean;
  /** The scopes every accepted token holds (default: the four the app asks for, R13). */
  scopes?: readonly string[];
  account?: FakeDropboxAccount;
  /** Longest name, in UTF-8 bytes (default 255: Gate 0 1b, measured with ASCII; bytes is the strictest unit). */
  maxNameBytes?: number;
  /** Longest path, in characters (default 4000, the longest Gate 0 tried). */
  maxPathChars?: number;
  /** Largest request body, in bytes (default MAX_REQUEST_BODY): a larger one is 413. */
  maxBody?: number;
  /** Caps every listing page below the `limit` asked for (default 2000, the largest `limit`). */
  maxPage?: number;
  /**
   * Entries a page may hold beyond its limit (default 0). The specification calls `limit`
   * "an approximate number and there can be slightly more entries returned in some cases".
   */
  pageOverrun?: number;
  /** Two identical list calls in flight at once → 429 (default true). */
  listRateLimit?: boolean;
  /** Downloads ignore Range and answer 200 with everything (default false). */
  ignoreRange?: boolean;
  /** Total bytes the account holds (default null: no limit). */
  quotaBytes?: number | null;
  /** `user_message.text` of the 409s that carry one (default: the leaf tag; null: no user_message). */
  userMessage?: string | null;
  /**
   * How a finish of an already committed session is answered (plan R4). No default: without it
   * such a finish is 501, so every test that meets one names the model.
   */
  finishRepeat?: "remembered" | "recommit";
  /** Under "recommit": an `update` whose rev is not the file's, onto identical bytes (default "same"). */
  updateOntoIdentical?: "same" | "conflict";
  /** Ms after a commit during which a repeated finish is still answered (default null: the session's 7 days). */
  finishMemory?: number | null;
  /** An empty `append_v2` (default "accepted", as measured; "refused" → 400, for an error-path test). */
  emptyAppend?: "accepted" | "refused";
  /** Largest file a session may hold (default 2^41 − 2^22 bytes); past it, `too_large`. */
  maxFileBytes?: number;
  /** A committing request while another is in flight → 429 `too_many_write_operations` (default false). */
  writeLock?: boolean;
  /** Seed of the dots after `error_summary` (default 1). */
  dotsSeed?: number;
  /** Refuse unscoped control requests (default false; the routed instance is guarded). */
  guardControl?: boolean;
  /** The clock, in ms (default Date.now). */
  now?: () => number;
  /** Default api.dropboxapi.com. */
  apiHost?: string;
  /** Default content.dropboxapi.com. */
  contentHost?: string;
}

/** The scopes the app asks for (plan R13); the fake's default. */
export const DROPBOX_SCOPES: readonly string[] = [
  "account_info.read",
  "files.metadata.read",
  "files.content.read",
  "files.content.write",
];

/** Routes this round serves, by host. */
const ROUTE_HOST: Record<string, "api" | "content"> = {
  "users/get_current_account": "api",
  "files/get_metadata": "api",
  "files/list_folder": "api",
  "files/list_folder/continue": "api",
  "files/create_folder_v2": "api",
  "files/delete_v2": "api",
  "files/move_v2": "api",
  "files/copy_v2": "api",
  "files/download": "content",
  "files/upload": "content",
  "files/upload_session/start": "content",
  "files/upload_session/append_v2": "content",
  "files/upload_session/finish": "content",
};
/** The requests that commit a change (the write lock applies to them). */
const COMMITTING: ReadonlySet<string> = new Set([
  "files/upload",
  "files/upload_session/finish",
  "files/create_folder_v2",
  "files/delete_v2",
  "files/move_v2",
  "files/copy_v2",
]);
/** Where a route's LookupError sits, for the `locked` fault answer. */
const LOOKUP_UNDER: Record<string, string> = {
  "files/get_metadata": "path",
  "files/list_folder": "path",
  "files/list_folder/continue": "path",
  "files/download": "path",
  "files/delete_v2": "path_lookup",
  "files/move_v2": "from_lookup",
  "files/copy_v2": "from_lookup",
};
const ROUTE_SCOPE: Record<string, string> = {
  "users/get_current_account": "account_info.read",
  "files/get_metadata": "files.metadata.read",
  "files/list_folder": "files.metadata.read",
  "files/list_folder/continue": "files.metadata.read",
  "files/download": "files.content.read",
  "files/create_folder_v2": "files.content.write",
  "files/delete_v2": "files.content.write",
  "files/move_v2": "files.content.write",
  "files/copy_v2": "files.content.write",
  "files/upload": "files.content.write",
  "files/upload_session/start": "files.content.write",
  "files/upload_session/append_v2": "files.content.write",
  "files/upload_session/finish": "files.content.write",
};
const ALL_ROUTES = Object.keys(ROUTE_HOST);

const CONTROL: ReadonlySet<string> = new Set([
  "/__reset",
  "/__fault",
  "/__seed",
  "/__mutate",
  "/__restrict",
  "/__delete",
  "/__expire",
  "/__reset-cursors",
  "/__expire-session",
  "/__age-session",
  "/__dump",
]);

/** Names Dropbox will not store (the help page on file names; rclone), compared in lower case. */
const DISALLOWED_NAMES: ReadonlySet<string> = new Set(["desktop.ini", "thumbs.db", ".ds_store", "icon\r", ".dropbox", ".dropbox.attr"]);

const DEFAULT_PAGE = 500;
const MAX_LIMIT = 2000;
/** Cursor states kept at most; the oldest is forgotten first (an unknown cursor is 400). */
const MAX_CURSORS = 5000;
/** Upload sessions kept at most; the oldest is forgotten first (then `not_found`). */
const MAX_SESSIONS = 2000;
/** Bytes all sessions may hold together; the oldest is forgotten first. */
const MAX_SESSION_BYTES = 256 * 1024 * 1024;
/** "An upload session can be used for a maximum of 7 days." */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** "The maximum size of a file one can upload to an upload session is 2^41 - 2^22." */
const MAX_FILE_BYTES = 2 ** 41 - 2 ** 22;
const REV_RE = /^[0-9a-f]{9,}$/;
const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

/** Scoped prefixes a guarded instance accepts. */
const SCOPED_PATH = /^\/[^/]+\//;
const SCOPED_FAULT = /^\/2\/([a-z0-9_/]+:\/[^/]+\/|files\/upload_session\/append_v2:pid_upload_session:[a-z0-9_-]+\/)/;

/** The canned answers a fault can give (see the header). */
type FaultAnswer = "locked" | "encryption_not_supported" | "closed" | "too_many_write_operations";
const FAULT_ANSWERS: readonly string[] = ["locked", "encryption_not_supported", "closed", "too_many_write_operations"];

/** The fake's own fault: ./common.ts's FaultSpec, plus the lost answer and the canned answers. */
export type DropboxFault = FaultSpec & { lost?: true; answer?: FaultAnswer };

type Obj = Record<string, unknown>;
type Kind = "root" | "folder" | "file";

interface Item {
  id: string;
  /** NFC. */
  name: string;
  parentId: string | null;
  kind: Kind;
  bytes: Uint8Array;
  rev: string;
  hash: string;
  clientModified: number;
  serverModified: number;
  downloadable: boolean;
  exportAs: string;
  showHash: boolean;
  symlink: string | null;
  restricted: boolean;
  /** The change sequence number of the item's last change (creation, content, flags). */
  changed: number;
}

interface Tombstone {
  parentId: string;
  name: string;
  pathLower: string;
  pathDisplay: string;
  seq: number;
}

interface Cursor {
  folderId: string;
  /** The folder's folded path when it was listed ("" for the root). */
  folderLower: string;
  /** Folded names of the first listing not yet served. */
  pending: string[];
  /** Changes after this sequence number are still to be served. */
  since: number;
  limit: number;
  nonDownloadable: boolean;
  reset: boolean;
}

/** A WriteError of files.stone. */
type WriteFail =
  | { kind: "malformed_path" }
  | { kind: "disallowed_name" }
  | { kind: "insufficient_space" }
  | { kind: "too_many_write_operations" }
  | { kind: "conflict"; conflict: "file" | "folder" | "file_ancestor" };

/** An endpoint error (409): its value, the tags of its summary, whether it carries user_message. */
interface EndpointError {
  error: Obj;
  tags: string[];
  userMessage: boolean;
}

/** WriteMode of files.stone. */
type Mode = { kind: "add" } | { kind: "overwrite" } | { kind: "update"; rev: string };

/** The commit arguments shared by `upload` and `upload_session/finish` (CommitInfo). */
interface CommitArgs {
  segs: string[];
  mode: Mode;
  strictConflict: boolean;
  clientModified: number | null;
}

/** CommitInfo's fields (files.stone). */
const COMMIT_FIELDS: readonly string[] = ["path", "mode", "autorename", "client_modified", "mute", "property_groups", "strict_conflict"];

/** What a successful finish left behind, for a repeated one. */
interface Committed {
  /** The first finish's cursor, commit and body, as compared by the "remembered" model. */
  key: string;
  /** Its answer (FileMetadata). */
  result: Obj;
  at: number;
  pathLower: string;
}

interface Session {
  id: string;
  /** Creation time by the fake's clock (moved back by `/__age-session`). */
  created: number;
  chunks: Uint8Array[];
  size: number;
  /** Closed with `close: true` (no more appends; a finish is still allowed). */
  closed: boolean;
  /** Expired with `/__expire-session`. */
  expired: boolean;
  committed: Committed | null;
  /** Left behind by a refused `upload` (its `upload_session_id`), not begun with `start`. */
  fromUpload: boolean;
}

/** What the gate lets through: whether to ignore Range, whether to lose the answer. */
interface GateOk {
  ignoreRange: boolean;
  lost: boolean;
}

/** A parsed CommitInfo: the commit, or the 409 leaf its path earns. */
type ParsedCommit = { commit: CommitArgs } | { leaf: "malformed_path" | "disallowed_name" };

const fold = (s: string) => s.normalize("NFC").toLowerCase();
const chars = (s: string) => [...s].length;
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const NUL = String.fromCharCode(0);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A tagged union value: `inner` undefined → a void member (no member); null → a nullable member without a value. */
function tag(t: string, inner?: Obj | null): Obj {
  return inner === undefined ? { ".tag": t } : { ".tag": t, [t]: inner };
}

function writeFailValue(w: WriteFail): Obj {
  switch (w.kind) {
    case "malformed_path":
      return tag("malformed_path", null);
    case "conflict":
      return tag("conflict", tag(w.conflict));
    default:
      return tag(w.kind);
  }
}

const writeFailTags = (w: WriteFail) => (w.kind === "conflict" ? ["conflict", w.conflict] : [w.kind]);

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v !== null && typeof v === "object") {
    const o = v as Obj;
    const out: Obj = {};
    for (const k of Object.keys(o).sort()) out[k] = sortKeys(o[k]);
    return out;
  }
  return v;
}

/** The last code unit sent as itself in a header or an answer: "~" (0x7E). */
const LAST_PLAIN = 0x7e;

/** Whether `s` holds a code unit above 0x7E (built without any escape in a regex, see below). */
function hasAboveAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > LAST_PLAIN) return true;
  return false;
}

/**
 * JSON as Dropbox writes it: keys sorted, every UTF-16 code unit above 0x7E as a backslash, "u"
 * and four hex digits (a surrogate pair as two such escapes). A loop over code units rather than
 * a regex, so the source holds no raw noncharacter an editor could mangle.
 */
export function dropboxJson(v: unknown): string {
  const s = JSON.stringify(sortKeys(v));
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += code > LAST_PLAIN ? `\\u${code.toString(16).padStart(4, "0")}` : s.charAt(i);
  }
  return out;
}

function ok(v: unknown): Response {
  return new Response(dropboxJson(v), { status: 200, headers: { "content-type": "application/json" } });
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } });
}

/** 400, as Dropbox answers a malformed call: plain text naming the route. */
const badRequest = (route: string, why: string) => text(400, `Error in call to API function "${route}": ${why}`);
const notEmulated = (what: string) => text(501, `not implemented by the fake Dropbox: ${what}`);

function randomBase64Url(bytes: number): string {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomHex(bytes: number): string {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) s += b.toString(16).padStart(2, "0");
  return s;
}

/** A struct may hold only the fields its type declares: the first other one as an error text, or null. */
function unknownField(args: Obj, allowed: readonly string[]): string | null {
  for (const k of Object.keys(args)) if (!allowed.includes(k)) return `unknown field '${k}'`;
  return null;
}

function optBool(args: Obj, field: string): boolean | null | "bad" {
  const v = args[field];
  if (v === undefined || v === null) return null;
  return typeof v === "boolean" ? v : "bad";
}

const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** `Content-Type: application/json`, optionally with `charset=utf-8`. */
function isJsonType(ct: string | null): boolean {
  return ct !== null && /^application\/json\s*(;\s*charset\s*=\s*"?utf-8"?\s*)?$/i.test(ct.trim());
}

class FakeDropbox implements FakeServer {
  private items = new Map<string, Item>();
  /** parent id → (folded name → child id). */
  private kids = new Map<string, Map<string, string>>();
  private tombstones: Tombstone[] = [];
  private cursors = new Map<string, Cursor>();
  private faults = new Faults();
  private expired = new Set<string>();
  private inFlight = new Set<string>();
  private sessions = new Map<string, Session>();
  private writesInFlight = 0;
  private changeSeq = 0;
  private revSeq = 0;
  private dotState = 0;
  private rootId = "";

  private readonly isLive: (token: string) => boolean;
  private readonly scopes: readonly string[];
  private readonly account: Required<FakeDropboxAccount>;
  private readonly maxNameBytes: number;
  private readonly maxPathChars: number;
  private readonly maxBody: number;
  private readonly maxPage: number;
  private readonly pageOverrun: number;
  private readonly listRateLimit: boolean;
  private readonly ignoreRange: boolean;
  private readonly quotaBytes: number | null;
  private readonly userMessage: string | null | undefined;
  private readonly dotsSeed: number;
  private readonly guard: boolean;
  private readonly now: () => number;
  private readonly apiHost: string;
  private readonly contentHost: string;
  private readonly finishRepeat: "remembered" | "recommit" | null;
  private readonly updateOntoIdentical: "same" | "conflict";
  private readonly finishMemory: number | null;
  private readonly emptyAppend: "accepted" | "refused";
  private readonly maxFileBytes: number;
  private readonly writeLock: boolean;

  constructor(opts: FakeDropboxOptions) {
    this.isLive = opts.isLive ?? ((t) => t !== "");
    this.scopes = opts.scopes ?? DROPBOX_SCOPES;
    this.account = {
      accountId: opts.account?.accountId ?? "dbid:AAFakeDropboxAccountId0123456789abcdefg",
      email: opts.account?.email ?? "dropbox.user@example.com",
      displayName: opts.account?.displayName ?? "Fake Dropbox User",
      team: opts.account?.team ?? false,
    };
    this.maxNameBytes = opts.maxNameBytes ?? 255;
    this.maxPathChars = opts.maxPathChars ?? 4000;
    this.maxBody = opts.maxBody ?? MAX_REQUEST_BODY;
    this.maxPage = Math.max(1, Math.min(MAX_LIMIT, opts.maxPage ?? MAX_LIMIT));
    this.pageOverrun = Math.max(0, opts.pageOverrun ?? 0);
    this.listRateLimit = opts.listRateLimit ?? true;
    this.ignoreRange = opts.ignoreRange ?? false;
    this.quotaBytes = opts.quotaBytes ?? null;
    this.userMessage = opts.userMessage;
    this.dotsSeed = opts.dotsSeed ?? 1;
    this.guard = opts.guardControl ?? false;
    this.now = opts.now ?? (() => Date.now());
    this.apiHost = opts.apiHost ?? "api.dropboxapi.com";
    this.contentHost = opts.contentHost ?? "content.dropboxapi.com";
    this.finishRepeat = opts.finishRepeat ?? null;
    this.updateOntoIdentical = opts.updateOntoIdentical ?? "same";
    this.finishMemory = opts.finishMemory ?? null;
    this.emptyAppend = opts.emptyAppend ?? "accepted";
    this.maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
    this.writeLock = opts.writeLock ?? false;
    this.reset();
  }

  /**
   * Sessions begun with `upload_session/start`, neither committed nor expired (by
   * `/__expire-session` or the 7-day clock). A session a refused `upload` left behind is not
   * counted (see the header).
   */
  pendingSessions(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.committed === null && !s.fromUpload && this.live(s)) n++;
    return n;
  }

  reset(): void {
    this.items.clear();
    this.kids.clear();
    this.tombstones = [];
    this.cursors.clear();
    this.faults.clear();
    this.expired.clear();
    this.inFlight.clear();
    this.sessions.clear();
    this.writesInFlight = 0;
    this.changeSeq = 0;
    this.revSeq = 0;
    this.dotState = this.dotsSeed >>> 0;
    const root = this.newItem(null, "", "root");
    this.rootId = root.id;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (CONTROL.has(p)) return this.control(req, url);
    const host = url.hostname === this.apiHost ? "api" : url.hostname === this.contentHost ? "content" : null;
    if (host === null) return text(404, `the fake Dropbox does not serve ${url.hostname}`);
    if (!p.startsWith("/2/")) return text(404, "Unknown API version or path.");
    const route = p.slice(3);
    const where = ROUTE_HOST[route];
    if (where === undefined) return notEmulated(`the route ${route}`);
    if (where !== host) return text(404, `Unknown API function: "${route}" is not served on ${url.hostname}.`);
    if (req.method !== "POST") return badRequest(route, `expected POST, got ${req.method}`);
    // Cloudflare refuses a body over its limit before anything else sees the request.
    const cl = req.headers.get("content-length");
    if (cl !== null && /^\d+$/.test(cl.trim()) && Number(cl) > this.maxBody) return text(413, "413 Request Entity Too Large");
    for (const h of ["dropbox-api-path-root", "dropbox-api-select-user", "dropbox-api-select-admin"]) {
      if (req.headers.has(h)) return notEmulated(`the ${h} header`);
    }
    return host === "api" ? this.rpc(req, route) : this.content(req, url, route);
  }

  // ------------------------------------------------------------------ items

  private newItem(parent: Item | null, name: string, kind: Kind): Item {
    const now = this.nowSec();
    const item: Item = {
      id: `id:${randomBase64Url(16)}`,
      name,
      parentId: parent?.id ?? null,
      kind,
      bytes: new Uint8Array(0),
      rev: "",
      hash: "",
      clientModified: now,
      serverModified: now,
      downloadable: true,
      exportAs: "html",
      showHash: true,
      symlink: null,
      restricted: false,
      changed: this.tick(),
    };
    this.items.set(item.id, item);
    if (parent) {
      let m = this.kids.get(parent.id);
      if (!m) {
        m = new Map();
        this.kids.set(parent.id, m);
      }
      m.set(fold(name), item.id);
    }
    return item;
  }

  private tick(): number {
    this.changeSeq++;
    return this.changeSeq;
  }

  private nowSec(): number {
    return Math.floor(this.now() / 1000) * 1000;
  }

  /** 21 hex characters, as Gate 0's revs; a counter first, so a rev is new on every write. */
  private newRev(): string {
    this.revSeq++;
    return `${this.revSeq.toString(16).padStart(9, "0")}${randomHex(6)}`;
  }

  private get root(): Item {
    return this.items.get(this.rootId)!;
  }

  private child(parent: Item, name: string): Item | null {
    const id = this.kids.get(parent.id)?.get(fold(name));
    return id === undefined ? null : (this.items.get(id) ?? null);
  }

  private children(item: Item): Item[] {
    const m = this.kids.get(item.id);
    return m ? [...m.values()].map((id) => this.items.get(id)!) : [];
  }

  private segsOf(item: Item): string[] {
    const out: string[] = [];
    for (let it: Item | undefined = item; it && it.parentId !== null; it = this.items.get(it.parentId)) out.unshift(it.name);
    return out;
  }

  private pathLower(item: Item): string {
    return this.segsOf(item)
      .map((s) => `/${fold(s)}`)
      .join("");
  }

  /** Inner components lower-cased, the last one in its real case (see the header). */
  private pathDisplay(item: Item): string {
    if (item.parentId === null) return "";
    return `${this.pathLower(this.items.get(item.parentId)!)}/${item.name}`;
  }

  /** The item at `segs`, whether a file stands on the way, and the deepest existing folder. */
  private walk(segs: string[]): { item: Item | null; fileAncestor: boolean } {
    let cur = this.root;
    for (let i = 0; i < segs.length; i++) {
      const next = this.child(cur, segs[i]!);
      if (!next) return { item: null, fileAncestor: false };
      if (i === segs.length - 1) return { item: next, fileAncestor: false };
      if (next.kind === "file") return { item: null, fileAncestor: true };
      cur = next;
    }
    return { item: cur, fileAncestor: false };
  }

  /** Creates the missing folders of `segs` (no file may stand on the way); the last folder. */
  private ensureFolders(segs: string[]): Item {
    let cur = this.root;
    for (const s of segs) cur = this.child(cur, s) ?? this.newItem(cur, s, "folder");
    return cur;
  }

  private remove(item: Item): void {
    for (const c of this.children(item)) this.remove(c);
    if (item.parentId !== null) {
      this.tombstones.push({
        parentId: item.parentId,
        name: item.name,
        pathLower: this.pathLower(item),
        pathDisplay: this.pathDisplay(item),
        seq: this.tick(),
      });
      this.kids.get(item.parentId)?.delete(fold(item.name));
    }
    this.items.delete(item.id);
    this.kids.delete(item.id);
  }

  private async setContent(item: Item, bytes: Uint8Array, clientModified: number | null): Promise<void> {
    this.applyContent(item, bytes, await dropboxContentHash(bytes), clientModified);
  }

  /** Sets a file's content with its hash already known: synchronous, so no request slips in between. */
  private applyContent(item: Item, bytes: Uint8Array, hash: string, clientModified: number | null): void {
    item.bytes = bytes;
    item.hash = hash;
    item.rev = this.newRev();
    item.serverModified = this.nowSec();
    item.clientModified = clientModified ?? item.serverModified;
    item.downloadable = true;
    item.showHash = true;
    item.symlink = null;
    item.restricted = false;
    item.changed = this.tick();
  }

  private usedBytes(): number {
    let n = 0;
    for (const it of this.items.values()) if (it.kind === "file") n += it.bytes.length;
    return n;
  }

  /** FileMetadata / FolderMetadata of files.stone; `.tag` only where the answer is the Metadata union. */
  private metadata(item: Item, withTag: boolean): Obj {
    const o: Obj = {
      name: item.name,
      id: item.id,
      path_lower: this.pathLower(item),
      path_display: this.pathDisplay(item),
      property_groups: [],
    };
    if (item.kind === "file") {
      o.client_modified = iso(item.clientModified);
      o.server_modified = iso(item.serverModified);
      o.rev = item.rev;
      o.size = item.bytes.length;
      o.is_downloadable = item.downloadable;
      if (item.showHash) o.content_hash = item.hash;
      if (!item.downloadable) o.export_info = { export_as: item.exportAs };
      if (item.symlink !== null) o.symlink_info = { target: item.symlink };
    }
    if (withTag) o[".tag"] = item.kind === "file" ? "file" : "folder";
    return o;
  }

  // ------------------------------------------------------------------ paths

  /**
   * A request path → its NFC segments, or the answer: a Response (400 or 501), or the 409 leaf
   * `malformed_path` / `disallowed_name` (the latter only when `write`).
   */
  private parsePath(route: string, field: string, p: unknown, opts: { root: boolean; write: boolean }): string[] | Response | "malformed_path" | "disallowed_name" {
    if (typeof p !== "string") return badRequest(route, `${field}: expected a string`);
    if (p === "") return opts.root ? [] : badRequest(route, `${field}: '' did not match pattern '/(.|[\\r\\n])*'`);
    if (/^(id|rev|ns):/.test(p)) return notEmulated(`${field} given as an id, a rev or a namespace`);
    if (!p.startsWith("/")) return badRequest(route, `${field}: '${p}' did not match pattern '/(.|[\\r\\n])*'`);
    if (opts.root && p === "/") return badRequest(route, `request body: ${field}: Specify the root folder as an empty string rather than as "/".`);
    const n = p.normalize("NFC");
    if (opts.write && n.split("/").some((s) => DISALLOWED_NAMES.has(s.toLowerCase()))) return "disallowed_name";
    if (n.endsWith("/") || /\s$/.test(n) || chars(n) > this.maxPathChars) return "malformed_path";
    const segs = n.slice(1).split("/");
    for (const s of segs) {
      if (s === "" || s === "." || s === "..") return "malformed_path";
      if (s.includes("\\") || s.includes(NUL) || /\s$/.test(s) || utf8Bytes(s) > this.maxNameBytes) return "malformed_path";
    }
    return segs;
  }

  // ------------------------------------------------------------------ errors

  private dots(): string {
    this.dotState = (Math.imul(this.dotState, 1103515245) + 12345) >>> 0;
    return ".".repeat((this.dotState >>> 16) % 4);
  }

  /** 401 with an AuthError of auth.stone; its summary gets dots like any other. */
  private authError(t: string, extra: Obj = {}): Response {
    const body = { error_summary: `${t}/${this.dots()}`, error: { ".tag": t, ...extra } };
    return new Response(dropboxJson(body), { status: 401, headers: { "content-type": "application/json" } });
  }

  /** 429 with auth.stone's RateLimitError and a `Retry-After` header. */
  private rateLimited(reason: string, retryAfter: number | string): Response {
    const seconds = typeof retryAfter === "number" ? retryAfter : Number(retryAfter) || 0;
    const body = { error_summary: `${reason}/${this.dots()}`, error: { reason: tag(reason), retry_after: seconds } };
    return new Response(dropboxJson(body), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": String(retryAfter) },
    });
  }

  private endpointError(e: EndpointError): Response {
    const body: Obj = { error_summary: `${e.tags.join("/")}/${this.dots()}`, error: e.error };
    if (e.userMessage && this.userMessage !== null) {
      body.user_message = { locale: "en", text: this.userMessage ?? e.tags[e.tags.length - 1]! };
    }
    return new Response(dropboxJson(body), { status: 409, headers: { "content-type": "application/json" } });
  }

  /** `path/<leaf>` of a LookupError. */
  private lookupError(leaf: string): Response {
    return this.lookupAt("path", leaf);
  }

  /** `<under>/<leaf>` of a LookupError held under the tag `under` (path, path_lookup, from_lookup). */
  private lookupAt(under: string, leaf: string): Response {
    const value = leaf === "malformed_path" ? tag(leaf, null) : tag(leaf);
    return this.endpointError({ error: tag(under, value), tags: [under, leaf], userMessage: leaf !== "malformed_path" });
  }

  /** `path/<write error>` of create_folder_v2 (CreateFolderError) and finish (UploadSessionFinishError). */
  private writeError(w: WriteFail): Response {
    return this.writeAt("path", w);
  }

  /** `<under>/<write error>` of a WriteError held under the tag `under` (path, path_write, to). */
  private writeAt(under: string, w: WriteFail): Response {
    return this.endpointError({
      error: tag(under, writeFailValue(w)),
      tags: [under, ...writeFailTags(w)],
      userMessage: w.kind !== "malformed_path",
    });
  }

  /**
   * `path` of upload (UploadError.path is UploadWriteFailed { reason, upload_session_id }): "data
   * has already been uploaded to the corresponding upload session and this ID may be used to
   * retry the commit with upload_session/finish", so the bytes become a real session.
   */
  private uploadWriteFailed(w: WriteFail, bytes: Uint8Array): Response {
    const s = this.newSession(bytes, false, true);
    return this.endpointError({
      error: { ".tag": "path", reason: writeFailValue(w), upload_session_id: s.id },
      tags: ["path", ...writeFailTags(w)],
      userMessage: w.kind !== "malformed_path",
    });
  }

  /**
   * A session error: at the top level (append_v2's UploadSessionAppendError) or nested under
   * `lookup_failed` (finish's UploadSessionFinishError), as documented.
   */
  private sessionError(nested: boolean, leaf: string, extra: Obj = {}): Response {
    const value: Obj = { ".tag": leaf, ...extra };
    if (nested) return this.endpointError({ error: tag("lookup_failed", value), tags: ["lookup_failed", leaf], userMessage: true });
    return this.endpointError({ error: value, tags: [leaf], userMessage: true });
  }

  // ------------------------------------------------------------------ the gate: faults, auth

  private faultKey(route: string, path: string | null): string {
    return `/2/${route}:${path === null ? "" : `${path}/`}`;
  }

  /** Best effort: the folded path a request names, for its fault key (null when none). */
  private faultPath(route: string, args: unknown): string | null {
    if (!isObject(args)) return null;
    switch (route) {
      case "files/list_folder/continue": {
        const c = typeof args.cursor === "string" ? this.cursors.get(args.cursor) : undefined;
        return c ? c.folderLower : null;
      }
      case "files/upload_session/append_v2": {
        // A session id is mixed case (as Dropbox's are): it is lower-cased here, as a fault's
        // prefix is folded when it is added, so the two still match.
        const c = args.cursor;
        return isObject(c) && typeof c.session_id === "string" ? c.session_id.toLowerCase() : null;
      }
      case "files/upload_session/finish": {
        const c = args.commit;
        return isObject(c) && typeof c.path === "string" ? fold(c.path) : null;
      }
      case "files/move_v2":
      case "files/copy_v2":
        return typeof args.from_path === "string" ? fold(args.from_path) : null;
      default:
        return typeof args.path === "string" ? fold(args.path) : null;
    }
  }

  /** The fault for this request (answered, or noted as lost or ignoring Range); then the token and scope. */
  private gate(req: Request, route: string, args: unknown, bodyLength = 0): Response | GateOk {
    const key = this.faultKey(route, this.faultPath(route, args));
    const f = this.faults.take(req.method, key, this.faultSearch(route, args, bodyLength)) as DropboxFault | null;
    let ignore = false;
    let lost = false;
    if (f) {
      if (f.lost === true) lost = true;
      else if (f.answer !== undefined) return this.cannedAnswer(route, f.answer);
      else {
        const r = this.faultResponse(route, f);
        if (r === "ignore-range") ignore = true;
        else return r;
      }
    }
    const auth = req.headers.get("authorization");
    const m = auth === null ? null : /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m === null) return this.authError("invalid_access_token");
    const token = m[1]!;
    if (this.expired.has(token)) return this.authError("expired_access_token");
    if (!this.isLive(token)) return this.authError("invalid_access_token");
    const need = ROUTE_SCOPE[route]!;
    if (!this.scopes.includes(need)) return this.authError("missing_scope", { required_scope: need });
    return { ignoreRange: ignore, lost };
  }

  /**
   * What a fault's `query` is matched against: on `append_v2` and `finish`,
   * `;offset=<cursor offset>;bytes=<body length>;`, so a test can tell the probe (an empty
   * append) from the data append at the same offset; "" elsewhere.
   */
  private faultSearch(route: string, args: unknown, bodyLength: number): string {
    if (route !== "files/upload_session/append_v2" && route !== "files/upload_session/finish") return "";
    const c = isObject(args) ? args.cursor : undefined;
    const offset = isObject(c) && typeof c.offset === "number" ? String(c.offset) : "";
    return `;offset=${offset};bytes=${bodyLength};`;
  }

  /** A fault's canned 409 (see the header). */
  private cannedAnswer(route: string, answer: FaultAnswer): Response {
    switch (answer) {
      case "too_many_write_operations":
        return this.tooManyWrites(route);
      case "locked": {
        const under = LOOKUP_UNDER[route];
        if (under !== undefined) return this.lookupAt(under, "locked");
        return this.endpointError({ error: tag("locked"), tags: ["locked"], userMessage: true });
      }
      case "encryption_not_supported":
        return this.endpointError({ error: tag(answer), tags: [answer], userMessage: true });
      case "closed":
        return this.sessionError(route === "files/upload_session/finish", "closed");
    }
  }

  /** The 409 form of `too_many_write_operations`, where each route's error type holds it. */
  private tooManyWrites(route: string): Response {
    const w: WriteFail = { kind: "too_many_write_operations" };
    switch (route) {
      case "files/upload":
        return this.uploadWriteFailed(w, new Uint8Array(0));
      case "files/create_folder_v2":
        return this.writeAt("path", w);
      case "files/move_v2":
      case "files/copy_v2":
        return this.writeAt("to", w);
      default:
        // Top level on finish (UploadSessionFinishError) and delete_v2 (DeleteError), and elsewhere.
        return this.endpointError({ error: tag(w.kind), tags: [w.kind], userMessage: true });
    }
  }

  /** A served answer, or, when the fault said so, a network error after it took effect. */
  private async deliver(g: GateOk, res: Response): Promise<Response> {
    if (!g.lost) return res;
    await res.body?.cancel();
    return networkFailure();
  }

  /** The write lock (option `writeLock`): a committing request while another is in flight → 429. */
  private async withWriteLock(route: string, run: () => Response | Promise<Response>): Promise<Response> {
    if (!this.writeLock || !COMMITTING.has(route)) return run();
    if (this.writesInFlight > 0) return this.rateLimited("too_many_write_operations", 0);
    this.writesInFlight++;
    try {
      // Stay in flight for a moment, so a second committing request started together sees this one.
      await new Promise((r) => setTimeout(r, 0));
      return await run();
    } finally {
      this.writesInFlight--;
    }
  }

  private faultResponse(route: string, f: FaultSpec): Response | "ignore-range" {
    if (f.status === 0) networkFailure();
    if (f.status >= 200 && f.status < 300) {
      if (route === "files/download") return "ignore-range";
      return new Response(dropboxJson({ error_summary: "injected_fault/", error: tag("injected_fault") }), {
        status: f.status,
        headers: { "content-type": "application/json" },
      });
    }
    const retry: Record<string, string> = f.retryAfter === undefined ? {} : { "retry-after": String(f.retryAfter) };
    switch (f.status) {
      case 400:
        return badRequest(route, "injected fault");
      case 401:
        return this.authError("invalid_access_token");
      case 403:
        return new Response(
          dropboxJson({
            error_summary: "invalid_account_type/endpoint/",
            error: tag("invalid_account_type", tag("endpoint")),
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      case 409:
        return this.endpointError({ error: tag("injected_fault"), tags: ["injected_fault"], userMessage: true });
      case 429:
        return this.rateLimited("too_many_requests", f.retryAfter ?? 1);
      default:
        return text(f.status, "injected fault", retry);
    }
  }

  /** Two identical list calls at once → 429. Registers this one; the caller releases it. */
  private async enterList(key: string): Promise<Response | null> {
    if (!this.listRateLimit) return null;
    if (this.inFlight.has(key)) return this.rateLimited("too_many_requests", 1);
    this.inFlight.add(key);
    // Stay "in flight" for a moment, so a second identical call started together sees this one.
    await new Promise((r) => setTimeout(r, 0));
    return null;
  }

  // ------------------------------------------------------------------ RPC

  private async rpc(req: Request, route: string): Promise<Response> {
    const ct = req.headers.get("content-type");
    const raw = await req.text();
    if (utf8Bytes(raw) > this.maxBody) return text(413, "413 Request Entity Too Large");
    if (req.headers.has("dropbox-api-arg")) return badRequest(route, 'unexpected HTTP header "Dropbox-API-Arg" on an RPC endpoint');
    let args: unknown;
    if (route === "users/get_current_account" && raw === "" && ct === null) args = null;
    else {
      if (!isJsonType(ct)) {
        return badRequest(route, `Bad HTTP "Content-Type" header: "${ct ?? ""}". Expecting one of "application/json", "application/json; charset=utf-8".`);
      }
      try {
        args = JSON.parse(raw) as unknown;
      } catch {
        return badRequest(route, "request body: could not decode input as JSON");
      }
    }
    const g = this.gate(req, route, args);
    if (g instanceof Response) return g;
    return this.deliver(g, await this.withWriteLock(route, () => this.rpcRoute(route, args)));
  }

  private async rpcRoute(route: string, args: unknown): Promise<Response> {
    switch (route) {
      case "users/get_current_account":
        if (args !== null) return badRequest(route, "request body: expected null, got an argument");
        return ok(this.accountJson());
      case "files/get_metadata":
        return this.getMetadata(route, args);
      case "files/list_folder":
        return this.listFolder(route, args);
      case "files/list_folder/continue":
        return this.listContinue(route, args);
      case "files/create_folder_v2":
        return this.createFolder(route, args);
      case "files/delete_v2":
        return this.deleteV2(route, args);
      case "files/move_v2":
        return this.relocate(route, args, true);
      case "files/copy_v2":
        return this.relocate(route, args, false);
      default:
        return notEmulated(route);
    }
  }

  private accountJson(): Obj {
    const a = this.account;
    const [given = a.displayName, ...rest] = a.displayName.split(" ");
    const o: Obj = {
      account_id: a.accountId,
      name: {
        given_name: given,
        surname: rest.join(" "),
        familiar_name: given,
        display_name: a.displayName,
        abbreviated_name: a.displayName
          .split(" ")
          .map((w) => w.charAt(0))
          .join(""),
      },
      email: a.email,
      email_verified: true,
      disabled: false,
      country: "NL",
      locale: "en",
      referral_link: "https://www.dropbox.com/referrals/fake",
      is_paired: false,
      account_type: tag(a.team ? "business" : "basic"),
      root_info: a.team
        ? { ".tag": "team", root_namespace_id: "7000000001", home_namespace_id: "7000000002", home_path: `/${a.displayName}` }
        : { ".tag": "user", root_namespace_id: "3235641", home_namespace_id: "3235641" },
    };
    if (a.team) {
      o.team = { id: "dbtid:AAFakeTeam0123456789", name: "Fake Team" };
      o.team_member_id = "dbmid:AAFakeTeamMember0123456789";
    }
    return o;
  }

  private getMetadata(route: string, args: unknown): Response {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, ["path", "include_media_info", "include_deleted", "include_has_explicit_shared_members", "include_property_groups"]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    for (const f of ["include_media_info", "include_deleted", "include_has_explicit_shared_members"]) {
      if (optBool(args, f) === "bad") return badRequest(route, `request body: ${f}: expected a boolean`);
    }
    if (args.include_deleted === true) return notEmulated("include_deleted");
    if (args.include_has_explicit_shared_members === true) return notEmulated("include_has_explicit_shared_members");
    if (args.include_property_groups !== undefined && args.include_property_groups !== null) return notEmulated("include_property_groups");
    const segs = this.parsePath(route, "path", args.path, { root: false, write: false });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return this.lookupError(segs);
    const { item } = this.walk(segs);
    if (!item) return this.lookupError("not_found");
    return ok(this.metadata(item, true));
  }

  private async listFolder(route: string, args: unknown): Promise<Response> {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, [
      "path",
      "recursive",
      "include_media_info",
      "include_deleted",
      "include_has_explicit_shared_members",
      "include_mounted_folders",
      "limit",
      "shared_link",
      "include_property_groups",
      "include_non_downloadable_files",
    ]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    for (const f of [
      "recursive",
      "include_media_info",
      "include_deleted",
      "include_has_explicit_shared_members",
      "include_mounted_folders",
      "include_non_downloadable_files",
    ]) {
      if (optBool(args, f) === "bad") return badRequest(route, `request body: ${f}: expected a boolean`);
    }
    const limitRaw = args.limit;
    if (limitRaw !== undefined && limitRaw !== null && (typeof limitRaw !== "number" || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_LIMIT)) {
      return badRequest(route, `request body: limit: ${String(limitRaw)} is not an integer from 1 to ${MAX_LIMIT}`);
    }
    if (args.recursive === true) return notEmulated("recursive listing");
    if (args.include_deleted === true) return notEmulated("include_deleted");
    if (args.include_has_explicit_shared_members === true) return notEmulated("include_has_explicit_shared_members");
    if (args.shared_link !== undefined && args.shared_link !== null) return notEmulated("shared_link");
    if (args.include_property_groups !== undefined && args.include_property_groups !== null) return notEmulated("include_property_groups");
    const segs = this.parsePath(route, "path", args.path, { root: true, write: false });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return this.lookupError(segs);
    const { item: folder } = this.walk(segs);
    if (!folder) return this.lookupError("not_found");
    if (folder.kind === "file") return this.lookupError("not_folder");

    const key = `${route}\n${dropboxJson(args)}`;
    const busy = await this.enterList(key);
    if (busy) return busy;
    try {
      const limit = typeof limitRaw === "number" ? limitRaw : DEFAULT_PAGE;
      const cursor: Cursor = {
        folderId: folder.id,
        folderLower: this.pathLower(folder),
        pending: [...(this.kids.get(folder.id)?.keys() ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        since: this.changeSeq,
        limit: Math.min(limit, this.maxPage),
        nonDownloadable: args.include_non_downloadable_files !== false,
        reset: false,
      };
      return ok(this.page(folder, cursor));
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async listContinue(route: string, args: unknown): Promise<Response> {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, ["cursor"]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    if (typeof args.cursor !== "string" || args.cursor === "") return badRequest(route, "request body: cursor: expected a non-empty string");
    const c = this.cursors.get(args.cursor);
    if (!c) return badRequest(route, 'Invalid "cursor" parameter');
    if (c.reset) return this.endpointError({ error: tag("reset"), tags: ["reset"], userMessage: true });
    let folder = this.items.get(c.folderId);
    if (!folder) {
      const now = c.folderLower === "" ? this.root : this.walk(c.folderLower.slice(1).split("/")).item;
      if (now?.kind === "folder" || now?.kind === "root") return this.endpointError({ error: tag("reset"), tags: ["reset"], userMessage: true });
      return this.lookupError("not_found");
    }
    const key = `${route}\n${args.cursor}`;
    const busy = await this.enterList(key);
    if (busy) return busy;
    try {
      folder = this.items.get(c.folderId);
      if (!folder) return this.lookupError("not_found");
      return ok(this.page(folder, c));
    } finally {
      this.inFlight.delete(key);
    }
  }

  private visible(item: Item, c: Cursor): boolean {
    return c.nonDownloadable || item.kind !== "file" || item.downloadable;
  }

  /** The folder's changes after `since`, in order: changed or created items, and deletions. */
  private changesSince(folder: Item, since: number, c: Cursor): { seq: number; entry: Obj }[] {
    const out: { seq: number; entry: Obj }[] = [];
    for (const it of this.children(folder)) {
      if (it.changed > since && this.visible(it, c)) out.push({ seq: it.changed, entry: this.metadata(it, true) });
    }
    for (const t of this.tombstones) {
      if (t.parentId === folder.id && t.seq > since) {
        out.push({ seq: t.seq, entry: { ".tag": "deleted", name: t.name, path_lower: t.pathLower, path_display: t.pathDisplay } });
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  /** One page from cursor state `c`; the next state gets a new cursor string (old ones stay valid). */
  private page(folder: Item, c: Cursor): Obj {
    const entries: Obj[] = [];
    let pending = c.pending;
    let since = c.since;
    // "limit … is an approximate number": the pageOverrun option lets a page hold a few more.
    const cap = c.limit + this.pageOverrun;
    while (entries.length < cap && pending.length > 0) {
      const id = this.kids.get(folder.id)?.get(pending[0]!);
      pending = pending.slice(1);
      const it = id === undefined ? undefined : this.items.get(id);
      // An item deleted since the listing began is not served here: its deletion is a change.
      if (it && this.visible(it, c)) entries.push(this.metadata(it, true));
    }
    if (pending.length === 0 && entries.length < cap) {
      const changes = this.changesSince(folder, since, c);
      const take = changes.slice(0, cap - entries.length);
      for (const ch of take) entries.push(ch.entry);
      if (take.length > 0) since = take[take.length - 1]!.seq;
    }
    const next: Cursor = { ...c, pending, since };
    const hasMore = pending.length > 0 || this.changesSince(folder, since, c).length > 0;
    const token = `AAF${randomBase64Url(45)}`;
    this.cursors.set(token, next);
    // Bounded: the oldest cursor (first in insertion order) is forgotten first.
    while (this.cursors.size > MAX_CURSORS) {
      const oldest = this.cursors.keys().next().value;
      if (oldest === undefined) break;
      this.cursors.delete(oldest);
    }
    return { entries, cursor: token, has_more: hasMore };
  }

  private createFolder(route: string, args: unknown): Response {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, ["path", "autorename"]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    const auto = optBool(args, "autorename");
    if (auto === "bad") return badRequest(route, "request body: autorename: expected a boolean");
    if (auto === true) return notEmulated("autorename");
    const segs = this.parsePath(route, "path", args.path, { root: false, write: true });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return this.writeError({ kind: segs });
    const w = this.walk(segs);
    if (w.fileAncestor) return this.writeError({ kind: "conflict", conflict: "file_ancestor" });
    if (w.item) return this.writeError({ kind: "conflict", conflict: w.item.kind === "file" ? "file" : "folder" });
    const folder = this.ensureFolders(segs);
    return ok({ metadata: this.metadata(folder, false) });
  }

  // ------------------------------------------------------------------ delete, move, copy

  private deleteV2(route: string, args: unknown): Response {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, ["path", "parent_rev"]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    const pr = args.parent_rev;
    if (pr !== undefined && pr !== null && (typeof pr !== "string" || !REV_RE.test(pr))) {
      return badRequest(route, "request body: parent_rev: expected a rev of at least 9 hex characters");
    }
    const segs = this.parsePath(route, "path", args.path, { root: false, write: false });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return this.lookupAt("path_lookup", segs);
    const { item } = this.walk(segs);
    if (!item) return this.lookupAt("path_lookup", "not_found");
    if (typeof pr === "string") {
      // "This field does not support deleting a folder": what Dropbox answers is not documented.
      if (item.kind !== "file") return this.writeAt("path_write", { kind: "conflict", conflict: "folder" });
      if (item.rev !== pr) return this.writeAt("path_write", { kind: "conflict", conflict: "file" });
    }
    const metadata = this.metadata(item, true);
    this.remove(item);
    return ok({ metadata });
  }

  /** `move_v2` (move true) and `copy_v2`: RelocationArg → RelocationResult, see the header. */
  private relocate(route: string, args: unknown, move: boolean): Response {
    if (!isObject(args)) return badRequest(route, "request body: expected an object");
    const bad = unknownField(args, ["from_path", "to_path", "allow_shared_folder", "autorename", "allow_ownership_transfer"]);
    if (bad) return badRequest(route, `request body: ${bad}`);
    for (const f of ["allow_shared_folder", "autorename", "allow_ownership_transfer"]) {
      if (optBool(args, f) === "bad") return badRequest(route, `request body: ${f}: expected a boolean`);
    }
    if (args.autorename === true) return notEmulated("autorename");
    const from = this.parsePath(route, "from_path", args.from_path, { root: false, write: false });
    if (from instanceof Response) return from;
    const to = this.parsePath(route, "to_path", args.to_path, { root: false, write: true });
    if (to instanceof Response) return to;
    if (typeof from === "string") return this.lookupAt("from_lookup", from);
    if (typeof to === "string") return this.writeAt("to", { kind: to });
    const src = this.walk(from).item;
    if (!src) return this.lookupAt("from_lookup", "not_found");
    const srcLower = this.pathLower(src);
    const toLower = to.map((s) => `/${fold(s)}`).join("");
    // The item itself, or a case-only rename ("we do not currently support case-only renaming").
    if (toLower === srcLower) return this.writeAt("to", { kind: "conflict", conflict: src.kind === "file" ? "file" : "folder" });
    if (src.kind !== "file" && toLower.startsWith(`${srcLower}/`)) {
      return this.endpointError({ error: tag("cant_move_folder_into_itself"), tags: ["cant_move_folder_into_itself"], userMessage: true });
    }
    const w = this.walk(to);
    if (w.fileAncestor) return this.writeAt("to", { kind: "conflict", conflict: "file_ancestor" });
    if (w.item) return this.writeAt("to", { kind: "conflict", conflict: w.item.kind === "file" ? "file" : "folder" });
    if (!move && this.quotaBytes !== null && this.usedBytes() + this.treeBytes(src) > this.quotaBytes) {
      return this.endpointError({ error: tag("insufficient_quota"), tags: ["insufficient_quota"], userMessage: true });
    }
    const parent = this.ensureFolders(to.slice(0, -1));
    const name = to[to.length - 1]!;
    const placed = move ? this.moveItem(src, parent, name) : this.copyItem(src, parent, name);
    return ok({ metadata: this.metadata(placed, true) });
  }

  private treeBytes(item: Item): number {
    if (item.kind === "file") return item.bytes.length;
    return this.children(item).reduce((n, c) => n + this.treeBytes(c), 0);
  }

  /** Moves `item` under `parent` as `name`: the id is kept, a file gets a new rev; cursors see a deletion and a change. */
  private moveItem(item: Item, parent: Item, name: string): Item {
    const oldParentId = item.parentId!;
    this.tombstones.push({
      parentId: oldParentId,
      name: item.name,
      pathLower: this.pathLower(item),
      pathDisplay: this.pathDisplay(item),
      seq: this.tick(),
    });
    this.kids.get(oldParentId)?.delete(fold(item.name));
    item.parentId = parent.id;
    item.name = name;
    let m = this.kids.get(parent.id);
    if (!m) {
      m = new Map();
      this.kids.set(parent.id, m);
    }
    m.set(fold(name), item.id);
    if (item.kind === "file") item.rev = this.newRev();
    item.changed = this.tick();
    return item;
  }

  /**
   * Copies `src` under `parent` as `name`, recursively: new ids and revs, the same bytes, hash and
   * client_modified. Synchronous (the hash is the source's), so no request slips in between.
   */
  private copyItem(src: Item, parent: Item, name: string): Item {
    const copy = this.newItem(parent, name, src.kind === "file" ? "file" : "folder");
    if (src.kind === "file") {
      this.applyContent(copy, src.bytes, src.hash, src.clientModified);
      copy.downloadable = src.downloadable;
      copy.exportAs = src.exportAs;
      copy.showHash = src.showHash;
      copy.symlink = src.symlink;
    } else {
      for (const c of this.children(src)) this.copyItem(c, copy, c.name);
    }
    return copy;
  }

  // ------------------------------------------------------------------ content routes

  private async content(req: Request, url: URL, route: string): Promise<Response> {
    const header = req.headers.get("dropbox-api-arg");
    const query = url.searchParams.get("arg");
    if (query !== null && route !== "files/download") return badRequest(route, 'the "arg" URL parameter is not accepted here; use the Dropbox-API-Arg header');
    if (header !== null && query !== null) return badRequest(route, 'both the HTTP header "Dropbox-API-Arg" and the URL parameter "arg" were given');
    const argText = header ?? query;
    if (argText === null) return badRequest(route, 'missing the HTTP header "Dropbox-API-Arg"');
    if (header !== null && hasAboveAscii(header)) {
      return badRequest(route, 'HTTP header "Dropbox-API-Arg": non-ASCII characters and 0x7F must use JSON \\uXXXX escape sequences');
    }
    let args: unknown;
    try {
      args = JSON.parse(argText) as unknown;
    } catch {
      return badRequest(route, 'HTTP header "Dropbox-API-Arg": could not decode input as JSON');
    }
    const ct = req.headers.get("content-type");
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.length > this.maxBody) return text(413, "413 Request Entity Too Large");
    if (route === "files/download") {
      if (body.length > 0) return badRequest(route, "a download takes no request body");
      if (ct !== null && !/^(text\/plain|application\/octet-stream)\s*(;\s*charset\s*=\s*"?utf-8"?\s*)?$/i.test(ct.trim())) {
        return badRequest(
          route,
          `Bad HTTP "Content-Type" header: "${ct}". Expecting one of "text/plain", "text/plain; charset=utf-8", "application/octet-stream", "application/octet-stream; charset=utf-8".`,
        );
      }
    } else if (ct === null || ct.trim().toLowerCase() !== "application/octet-stream") {
      return badRequest(route, `Bad HTTP "Content-Type" header: "${ct ?? ""}". Expecting one of "application/octet-stream".`);
    }
    const g = this.gate(req, route, args, body.length);
    if (g instanceof Response) return g;
    const res = await this.withWriteLock(route, async () => {
      switch (route) {
        case "files/download":
          return this.download(req, route, args, g.ignoreRange || this.ignoreRange);
        case "files/upload":
          return this.upload(route, args, body);
        case "files/upload_session/start":
          return this.sessionStart(route, args, body);
        case "files/upload_session/append_v2":
          return this.sessionAppend(route, args, body);
        case "files/upload_session/finish":
          return this.sessionFinish(route, args, body);
        default:
          return notEmulated(route);
      }
    });
    return this.deliver(g, res);
  }

  private download(req: Request, route: string, args: unknown, ignoreRange: boolean): Response {
    if (!isObject(args)) return badRequest(route, 'HTTP header "Dropbox-API-Arg": expected an object');
    const bad = unknownField(args, ["path", "rev"]);
    if (bad) return badRequest(route, `HTTP header "Dropbox-API-Arg": ${bad}`);
    if (args.rev !== undefined && args.rev !== null) return notEmulated("rev");
    const segs = this.parsePath(route, "path", args.path, { root: false, write: false });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return this.lookupError(segs);
    const { item } = this.walk(segs);
    if (!item) return this.lookupError("not_found");
    if (item.kind !== "file") return this.lookupError("not_file");
    if (!item.downloadable) return this.endpointError({ error: tag("unsupported_file"), tags: ["unsupported_file"], userMessage: true });
    if (item.restricted) return this.lookupError("restricted_content");
    return serveBytes(
      req,
      item.bytes,
      { "content-type": "application/octet-stream", "dropbox-api-result": dropboxJson(this.metadata(item, false)) },
      { ignoreRange, unsatisfiable: () => text(416, "Range Not Satisfiable") },
    );
  }

  /** WriteMode: "add" | "overwrite" | { ".tag": … } (update with its rev), else an error text. */
  private parseMode(v: unknown): Mode | string {
    if (v === undefined || v === null) return { kind: "add" };
    if (v === "add" || v === "overwrite") return { kind: v };
    if (v === "update") return "mode: the update mode needs a rev";
    if (!isObject(v) || typeof v[".tag"] !== "string") return "mode: expected a WriteMode";
    const t = v[".tag"];
    if (t === "add" || t === "overwrite") {
      if (Object.keys(v).length > 1) return `mode: unexpected fields beside "${t}"`;
      return { kind: t };
    }
    if (t === "update") {
      if (Object.keys(v).some((k) => k !== ".tag" && k !== "update")) return "mode: unexpected fields beside update";
      if (typeof v.update !== "string" || !REV_RE.test(v.update)) return "mode: update: expected a rev of at least 9 hex characters";
      return { kind: "update", rev: v.update };
    }
    return `mode: unknown tag '${t}'`;
  }

  /**
   * CommitInfo (files.stone): `upload`'s argument (with `extra` = its `content_hash`) and
   * `finish`'s `commit`. A 400 or 501, or the parsed commit, or the 409 leaf its path earns.
   */
  private parseCommitInfo(route: string, where: string, args: Obj, extra: readonly string[]): ParsedCommit | Response {
    const bad = unknownField(args, [...COMMIT_FIELDS, ...extra]);
    if (bad) return badRequest(route, `${where}: ${bad}`);
    for (const f of ["autorename", "mute", "strict_conflict"]) {
      if (optBool(args, f) === "bad") return badRequest(route, `${where}: ${f}: expected a boolean`);
    }
    const mode = this.parseMode(args.mode);
    if (typeof mode === "string") return badRequest(route, `${where}: ${mode}`);
    let clientModified: number | null = null;
    if (args.client_modified !== undefined && args.client_modified !== null) {
      const m = typeof args.client_modified === "string" ? TIMESTAMP_RE.exec(args.client_modified) : null;
      const ms = m ? Date.parse(args.client_modified as string) : Number.NaN;
      if (Number.isNaN(ms)) return badRequest(route, `${where}: client_modified: expected a timestamp like 2015-05-12T15:50:38Z`);
      clientModified = ms;
    }
    const pg = args.property_groups;
    if (pg !== undefined && pg !== null && !(Array.isArray(pg) && pg.length === 0)) return notEmulated("property_groups");
    if (args.autorename === true) return notEmulated("autorename");
    const segs = this.parsePath(route, "path", args.path, { root: false, write: true });
    if (segs instanceof Response) return segs;
    if (typeof segs === "string") return { leaf: segs };
    return { commit: { segs, mode, strictConflict: args.strict_conflict === true, clientModified } };
  }

  /** An optional `content_hash` argument: null when absent, else 64 characters, else a 400. */
  private contentHashArg(route: string, where: string, v: unknown): string | null | Response {
    if (v === undefined || v === null) return null;
    if (typeof v !== "string" || v.length !== 64) return badRequest(route, `${where}: content_hash: expected 64 characters`);
    return v;
  }

  private async hashMismatch(want: string | null, body: Uint8Array): Promise<Response | null> {
    if (want === null || want === (await dropboxContentHash(body))) return null;
    return this.endpointError({ error: tag("content_hash_mismatch"), tags: ["content_hash_mismatch"], userMessage: true });
  }

  private async upload(route: string, args: unknown, body: Uint8Array): Promise<Response> {
    const where = 'HTTP header "Dropbox-API-Arg"';
    if (!isObject(args)) return badRequest(route, `${where}: expected an object`);
    const want = this.contentHashArg(route, where, args.content_hash);
    if (want instanceof Response) return want;
    const p = this.parseCommitInfo(route, where, args, ["content_hash"]);
    if (p instanceof Response) return p;
    if ("leaf" in p) return this.uploadWriteFailed({ kind: p.leaf }, body);
    const mismatch = await this.hashMismatch(want, body);
    if (mismatch) return mismatch;
    const r = await this.commit(p.commit, body);
    if ("fail" in r) return this.uploadWriteFailed(r.fail, body);
    return ok(this.metadata(r.file, false));
  }

  // ------------------------------------------------------------------ upload sessions

  private newSession(bytes: Uint8Array, closed: boolean, fromUpload = false): Session {
    const s: Session = {
      // Mixed case, "-" and "_", as the specification's example id is.
      id: `pid_upload_session:${randomBase64Url(36)}`,
      created: this.now(),
      chunks: bytes.length > 0 ? [bytes] : [],
      size: bytes.length,
      closed,
      expired: false,
      committed: null,
      fromUpload,
    };
    this.sessions.set(s.id, s);
    this.boundSessions(s);
    return s;
  }

  /** At most MAX_SESSIONS sessions and MAX_SESSION_BYTES bytes: the oldest is forgotten first, never `keep`. */
  private boundSessions(keep: Session): void {
    let bytes = 0;
    for (const s of this.sessions.values()) bytes += s.size;
    for (const [id, s] of this.sessions) {
      if (this.sessions.size <= MAX_SESSIONS && bytes <= MAX_SESSION_BYTES) break;
      if (s === keep) continue;
      this.sessions.delete(id);
      bytes -= s.size;
    }
  }

  /** Not expired by `/__expire-session` nor 7 days old by the fake's clock. */
  private live(s: Session): boolean {
    return !s.expired && this.now() - s.created < SESSION_TTL_MS;
  }

  private session(id: string): Session | null {
    const s = this.sessions.get(id);
    return s && this.live(s) ? s : null;
  }

  /** UploadSessionCursor `{ session_id, offset }`, or a 400. */
  private parseCursor(route: string, where: string, v: unknown): { id: string; offset: number } | Response {
    if (!isObject(v)) return badRequest(route, `${where}: cursor: expected an object`);
    const bad = unknownField(v, ["session_id", "offset"]);
    if (bad) return badRequest(route, `${where}: cursor: ${bad}`);
    if (typeof v.session_id !== "string" || v.session_id === "") return badRequest(route, `${where}: cursor: session_id: expected a string`);
    if (typeof v.offset !== "number" || !Number.isInteger(v.offset) || v.offset < 0) {
      return badRequest(route, `${where}: cursor: offset: expected an unsigned integer`);
    }
    return { id: v.session_id, offset: v.offset };
  }

  private async sessionStart(route: string, args: unknown, body: Uint8Array): Promise<Response> {
    const where = 'HTTP header "Dropbox-API-Arg"';
    if (!isObject(args)) return badRequest(route, `${where}: expected an object`);
    const bad = unknownField(args, ["close", "session_type", "content_hash"]);
    if (bad) return badRequest(route, `${where}: ${bad}`);
    const close = optBool(args, "close");
    if (close === "bad") return badRequest(route, `${where}: close: expected a boolean`);
    const st = args.session_type;
    const stTag = isObject(st) ? st[".tag"] : st;
    if (stTag === "concurrent") return notEmulated("concurrent upload sessions");
    if (stTag !== undefined && stTag !== null && stTag !== "sequential") return badRequest(route, `${where}: session_type: expected sequential or concurrent`);
    const want = this.contentHashArg(route, where, args.content_hash);
    if (want instanceof Response) return want;
    const mismatch = await this.hashMismatch(want, body);
    if (mismatch) return mismatch;
    return ok({ session_id: this.newSession(body, close === true).id });
  }

  private async sessionAppend(route: string, args: unknown, body: Uint8Array): Promise<Response> {
    const where = 'HTTP header "Dropbox-API-Arg"';
    if (!isObject(args)) return badRequest(route, `${where}: expected an object`);
    const bad = unknownField(args, ["cursor", "close", "content_hash"]);
    if (bad) return badRequest(route, `${where}: ${bad}`);
    const close = optBool(args, "close");
    if (close === "bad") return badRequest(route, `${where}: close: expected a boolean`);
    const cur = this.parseCursor(route, where, args.cursor);
    if (cur instanceof Response) return cur;
    const want = this.contentHashArg(route, where, args.content_hash);
    if (want instanceof Response) return want;
    if (body.length === 0 && this.emptyAppend === "refused") return badRequest(route, "an empty append is refused (the emptyAppend option)");
    const s = this.session(cur.id);
    if (!s) return this.sessionError(false, "not_found");
    if (s.committed !== null || s.closed) return this.sessionError(false, "closed");
    if (cur.offset !== s.size) return this.sessionError(false, "incorrect_offset", { correct_offset: s.size });
    if (s.size + body.length > this.maxFileBytes) return this.sessionError(false, "too_large");
    const mismatch = await this.hashMismatch(want, body);
    if (mismatch) return mismatch;
    if (body.length > 0) {
      s.chunks.push(body);
      s.size += body.length;
      this.boundSessions(s);
    }
    if (close === true) s.closed = true;
    return ok(null);
  }

  private async sessionFinish(route: string, args: unknown, body: Uint8Array): Promise<Response> {
    const where = 'HTTP header "Dropbox-API-Arg"';
    if (!isObject(args)) return badRequest(route, `${where}: expected an object`);
    const bad = unknownField(args, ["cursor", "commit", "content_hash"]);
    if (bad) return badRequest(route, `${where}: ${bad}`);
    const cur = this.parseCursor(route, where, args.cursor);
    if (cur instanceof Response) return cur;
    const want = this.contentHashArg(route, where, args.content_hash);
    if (want instanceof Response) return want;
    if (!isObject(args.commit)) return badRequest(route, `${where}: commit: expected an object`);
    const p = this.parseCommitInfo(route, `${where}: commit`, args.commit, []);
    if (p instanceof Response) return p;
    const s = this.session(cur.id);
    if (!s) return this.sessionError(true, "not_found");
    // The first finish's cursor, commit and body: what the "remembered" model compares.
    const key = `${dropboxJson({ cursor: args.cursor, commit: args.commit })}\n${await dropboxContentHash(body)}`;
    if (s.committed !== null) return this.finishAgain(s, s.committed, cur.offset, key, p, body, want);
    if (cur.offset !== s.size) return this.sessionError(true, "incorrect_offset", { correct_offset: s.size });
    if (s.size + body.length > this.maxFileBytes) return this.sessionError(true, "too_large");
    // Data sent to a session closed with `close: true` (not documented for a finish; the tag's
    // text is "attempting to append data to an upload session that has already been closed").
    if (s.closed && body.length > 0) return this.sessionError(true, "closed");
    const mismatch = await this.hashMismatch(want, body);
    if (mismatch) return mismatch;
    // The body is appended before the commit and stays if the commit fails ("Data has already
    // been appended to the upload session. Please retry with empty data body and updated offset").
    if (body.length > 0) {
      s.chunks.push(body);
      s.size += body.length;
      this.boundSessions(s);
    }
    if ("leaf" in p) return this.writeError({ kind: p.leaf });
    const r = await this.commit(p.commit, concat(s.chunks));
    if ("fail" in r) return this.writeError(r.fail);
    const result = this.metadata(r.file, false);
    s.committed = { key, result, at: this.now(), pathLower: this.pathLower(r.file) };
    s.closed = true;
    return ok(result);
  }

  /** A finish of a committed session, by the `finishRepeat` model (see the header). */
  private async finishAgain(
    s: Session,
    c: Committed,
    offset: number,
    key: string,
    p: ParsedCommit,
    body: Uint8Array,
    want: string | null,
  ): Promise<Response> {
    if (this.finishMemory !== null && this.now() - c.at >= this.finishMemory) return this.sessionError(true, "not_found");
    const mismatch = await this.hashMismatch(want, body);
    if (mismatch) return mismatch;
    switch (this.finishRepeat) {
      case null:
        return notEmulated("a finish of a committed session: set the finishRepeat option (plan R4 gives it no default)");
      case "remembered":
        return key === c.key ? ok(c.result) : this.sessionError(true, "closed");
      case "recommit": {
        if (body.length > 0) return this.sessionError(true, "closed");
        if (offset !== s.size) return this.sessionError(true, "incorrect_offset", { correct_offset: s.size });
        if ("leaf" in p) return this.writeError({ kind: p.leaf });
        const r = await this.commit(p.commit, concat(s.chunks), this.updateOntoIdentical);
        if ("fail" in r) return this.writeError(r.fail);
        return ok(this.metadata(r.file, false));
      }
    }
  }

  /**
   * Writes `bytes` at `c.segs` by WriteMode's rules (see the header); the file, or why not.
   * Nothing changes when it fails. Shared by `upload` and `upload_session/finish`.
   * `identicalUpdate` decides an `update` whose rev is not the file's onto identical bytes:
   * "same" (that file, as WriteMode's rule (c) reads) or "conflict" (the recommit model's other
   * reading, option `updateOntoIdentical`).
   */
  private async commit(c: CommitArgs, bytes: Uint8Array, identicalUpdate: "same" | "conflict" = "same"): Promise<{ file: Item } | { fail: WriteFail }> {
    // The only await comes first: from the look at the target to the write nothing else runs.
    const hash = await dropboxContentHash(bytes);
    const w = this.walk(c.segs);
    if (w.fileAncestor) return { fail: { kind: "conflict", conflict: "file_ancestor" } };
    const target = w.item;
    if (target?.kind === "folder" || target?.kind === "root") return { fail: { kind: "conflict", conflict: "folder" } };
    if (target) {
      const staleUpdate = c.mode.kind === "update" && c.mode.rev !== target.rev;
      const identical = target.hash === hash && target.bytes.length === bytes.length;
      if (!c.strictConflict && identical && !(staleUpdate && identicalUpdate === "conflict")) return { file: target };
      const replace = c.mode.kind === "overwrite" || (c.mode.kind === "update" && c.mode.rev === target.rev);
      if (!replace) return { fail: { kind: "conflict", conflict: "file" } };
    } else if (c.mode.kind === "update" && c.strictConflict) {
      return { fail: { kind: "conflict", conflict: "file" } };
    }
    if (this.quotaBytes !== null && this.usedBytes() - (target?.bytes.length ?? 0) + bytes.length > this.quotaBytes) {
      return { fail: { kind: "insufficient_space" } };
    }
    const file = target ?? this.newItem(this.ensureFolders(c.segs.slice(0, -1)), c.segs[c.segs.length - 1]!, "file");
    this.applyContent(file, bytes, hash, c.clientModified);
    return { file };
  }

  // ------------------------------------------------------------------ control

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      return jsonResponse(this.dump(fold(url.searchParams.get("prefix") ?? "")));
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (body === null || typeof body !== "object") return badControl("body must be JSON");
    const b = body as Obj;

    switch (name) {
      case "/__reset": {
        const prefix = b.pathPrefix;
        if (prefix === undefined) {
          if (this.guard && b.all !== true) return badControl(UNSCOPED_RESET);
          this.reset();
        } else if (typeof prefix !== "string") return badControl("pathPrefix must be a string");
        else if (this.guard && !SCOPED_PATH.test(prefix)) return badControl('pathPrefix must start with "/<dir>/"');
        else this.resetUnder(fold(prefix));
        return noContent();
      }
      case "/__fault": {
        const spec = parseFault(body);
        if (!spec) return badControl("expected { method, pathPrefix, status, count, retryAfter?, query? }");
        const fault: DropboxFault = { ...spec, pathPrefix: fold(spec.pathPrefix) };
        if (this.guard && !SCOPED_FAULT.test(fault.pathPrefix)) {
          return badControl('pathPrefix must name a top-level folder ("/2/<route>:/<dir>/…") or a session ("/2/files/upload_session/append_v2:<session_id>/")');
        }
        if (b.lost !== undefined) {
          if (b.lost !== true) return badControl("lost must be true");
          fault.lost = true;
        }
        if (b.answer !== undefined) {
          if (typeof b.answer !== "string" || !FAULT_ANSWERS.includes(b.answer)) return badControl(`answer must be one of ${FAULT_ANSWERS.join(", ")}`);
          fault.answer = b.answer as FaultAnswer;
        }
        if (fault.lost && fault.answer !== undefined) return badControl("a fault is lost or answers, not both");
        this.faults.add(fault);
        return noContent();
      }
      case "/__expire-session":
      case "/__age-session": {
        const s = typeof b.sessionId === "string" ? this.sessions.get(b.sessionId) : undefined;
        if (!s) return badControl("expected { sessionId } of a known session");
        if (name === "/__expire-session") s.expired = true;
        else {
          if (typeof b.ms !== "number" || !Number.isFinite(b.ms) || b.ms < 0) return badControl("expected { sessionId, ms } with ms >= 0");
          s.created -= b.ms;
        }
        return noContent();
      }
      case "/__expire": {
        if (typeof b.accessToken !== "string" || b.accessToken === "") return badControl("expected { accessToken }");
        this.expired.add(b.accessToken);
        return noContent();
      }
      case "/__reset-cursors": {
        const prefix = b.pathPrefix;
        if (prefix !== undefined && typeof prefix !== "string") return badControl("pathPrefix must be a string");
        if (prefix === undefined && this.guard) return badControl("send { pathPrefix }");
        if (typeof prefix === "string" && this.guard && !SCOPED_PATH.test(prefix)) return badControl('pathPrefix must start with "/<dir>/"');
        const p = typeof prefix === "string" ? fold(prefix) : null;
        for (const c of this.cursors.values()) if (p === null || `${c.folderLower}/`.startsWith(p)) c.reset = true;
        return noContent();
      }
      default:
        return this.pathControl(name, b);
    }
  }

  /** The control endpoints that name one path. */
  private async pathControl(name: string, b: Obj): Promise<Response> {
    if (typeof b.path !== "string") return badControl("expected { path, … }");
    if (this.guard && !SCOPED_PATH.test(b.path)) return badControl('path must start with "/<dir>/"');
    const segs = this.parsePath("control", "path", b.path, { root: false, write: true });
    if (segs instanceof Response || typeof segs === "string") return badControl(`not a valid Dropbox path: ${b.path}`);
    const w = this.walk(segs);
    switch (name) {
      case "/__seed":
        return this.seed(segs, b);
      case "/__delete":
        if (!w.item) return badControl("nothing at that path");
        this.remove(w.item);
        return noContent();
      case "/__mutate": {
        if (w.item?.kind !== "file") return badControl("no file at that path");
        const it = w.item;
        if (b.downloadable !== undefined) {
          if (typeof b.downloadable !== "boolean") return badControl("downloadable must be a boolean");
          it.downloadable = b.downloadable;
        }
        if (b.exportAs !== undefined) {
          if (typeof b.exportAs !== "string") return badControl("exportAs must be a string");
          it.exportAs = b.exportAs;
        }
        if (b.contentHash !== undefined) {
          if (typeof b.contentHash !== "boolean") return badControl("contentHash must be a boolean");
          it.showHash = b.contentHash;
        }
        if (b.symlink !== undefined) {
          if (b.symlink !== null && typeof b.symlink !== "string") return badControl("symlink must be a string or null");
          it.symlink = b.symlink;
        }
        it.changed = this.tick();
        return noContent();
      }
      case "/__restrict": {
        if (w.item?.kind !== "file") return badControl("no file at that path");
        if (b.restricted !== undefined && typeof b.restricted !== "boolean") return badControl("restricted must be a boolean");
        w.item.restricted = b.restricted !== false;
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
    if (b.clientModified !== undefined && typeof b.clientModified !== "number") return badControl("clientModified must be a number (ms)");
    let cur = this.root;
    for (const s of segs.slice(0, -1)) {
      const next = this.child(cur, s);
      if (next?.kind === "file") this.remove(next);
      cur = next?.kind === "folder" ? next : this.newItem(cur, s, "folder");
    }
    const name = segs[segs.length - 1]!;
    let existing = this.child(cur, name);
    if (existing !== null && existing.kind !== kind) this.remove(existing);
    if (existing?.kind !== kind) existing = null;
    if (kind === "folder") {
      if (!existing) this.newItem(cur, name, "folder");
      return noContent();
    }
    const file = existing ?? this.newItem(cur, name, "file");
    const cm = typeof b.clientModified === "number" ? Math.floor(b.clientModified / 1000) * 1000 : null;
    await this.setContent(file, fromBase64(b.bytes as string), cm);
    return noContent();
  }

  private resetUnder(prefix: string): void {
    for (const item of [...this.items.values()]) {
      if (!this.items.has(item.id) || item.kind === "root") continue;
      if (`${this.pathLower(item)}/`.startsWith(prefix)) this.remove(item);
    }
    this.tombstones = this.tombstones.filter((t) => !`${t.pathLower}/`.startsWith(prefix));
    for (const [token, c] of this.cursors) if (`${c.folderLower}/`.startsWith(prefix)) this.cursors.delete(token);
    for (const [id, s] of this.sessions) if (s.committed !== null && `${s.committed.pathLower}/`.startsWith(prefix)) this.sessions.delete(id);
    for (const route of ALL_ROUTES) this.faults.clearUnder(`${this.faultKey(route, null)}${prefix}`);
  }

  private dump(prefix: string) {
    const items = [...this.items.values()]
      .filter((it) => it.kind !== "root")
      .map((it) => ({
        path: `/${this.segsOf(it).join("/")}`,
        pathLower: this.pathLower(it),
        kind: it.kind,
        id: it.id,
        rev: it.kind === "file" ? it.rev : null,
        size: it.kind === "file" ? it.bytes.length : null,
        contentHash: it.kind === "file" ? it.hash : null,
        downloadable: it.downloadable,
        restricted: it.restricted,
        symlink: it.symlink,
      }))
      .filter((it) => `${it.pathLower}/`.startsWith(prefix) || prefix === "")
      .sort((a, b) => (a.pathLower < b.pathLower ? -1 : a.pathLower > b.pathLower ? 1 : 0));
    const cursors = [...this.cursors.values()].filter((c) => prefix === "" || `${c.folderLower}/`.startsWith(prefix)).length;
    // A session has a path only once committed: with a prefix, only those committed under it.
    const sessions = [...this.sessions.values()]
      .filter((s) => prefix === "" || (s.committed !== null && `${s.committed.pathLower}/`.startsWith(prefix)))
      .map((s) => ({
        sessionId: s.id,
        size: s.size,
        closed: s.closed,
        fromUpload: s.fromUpload,
        committed: s.committed?.pathLower ?? null,
        live: this.live(s),
      }));
    return { items, cursors, sessions };
  }
}

/** A fake Dropbox server, with the count Task 6's contract run uses. */
export interface FakeDropboxServer extends FakeServer {
  /** Upload sessions neither committed nor expired. */
  pendingSessions(): number;
}

export function createFakeDropbox(opts: FakeDropboxOptions = {}): FakeDropboxServer {
  return new FakeDropbox(opts);
}

/**
 * A guarded, callable instance for routing https://api.dropboxapi.com (every path but the OAuth
 * fake's `/oauth2/token`) and https://content.dropboxapi.com to, as vitest.worker.config.ts does
 * with `createRoutedFakeDropbox({ isLive: fakeOAuth.isLive })`.
 */
export function createRoutedFakeDropbox(opts: Omit<FakeDropboxOptions, "guardControl"> = {}): CallableFake & Pick<FakeDropboxServer, "pendingSessions"> {
  const server = createFakeDropbox({ ...opts, guardControl: true });
  return Object.assign(callable(server), { pendingSessions: () => server.pendingSessions() });
}
