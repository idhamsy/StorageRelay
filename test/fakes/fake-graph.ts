/**
 * In-memory fake Microsoft Graph (OneDrive, v1.0), the oracle for the OneDrive adapter. Written
 * from Microsoft's Graph documentation (driveItem, children, content download, simple upload,
 * createUploadSession, copy and its monitor, update, delete, OData query parameters), not from
 * the adapter. One instance holds one drive and serves both the API (`/v1.0/…`, e.g. at
 * https://graph.microsoft.com) and the pre-authenticated data URLs it hands out (paths under
 * `/__data/…`, at `dataOrigin`, default https://data.graph.fake.test). Tests create private
 * instances with `createFakeGraph()` and call `handle` directly (e.g. as an injected fetch);
 * `createRoutedFakeGraph()` / `fakeGraph` are guarded instances for routing. Where Graph's
 * behaviour is undocumented or unverified the fake takes the stricter side, or answers 501.
 *
 * Implemented:
 * - Auth: `/v1.0/*` needs `Authorization: Bearer <token>` with `isLive(token)` true (default: any
 *   non-empty token), else 401 `InvalidAuthenticationToken` with `WWW-Authenticate`. Data URLs
 *   (download, upload session, copy monitor) take no auth, and a request to one that carries an
 *   `Authorization` header is answered 401, so an adapter that leaks its token there fails.
 *   `If-Match` / `If-None-Match` on the API or a download URL → 501 (not emulated).
 * - Addressing, after `/v1.0/me/drive` or `/v1.0/drives/<driveId>` (another drive id → 404):
 *   `` (the drive), `/root`, `/root:/<path>` (with or without the closing `:`), `/items/<id>`,
 *   `/items/<id>:/<relative path>:`, each optionally followed by `/children`, `/content`,
 *   `/createUploadSession` or `/copy`. Path segments are percent-decoded; `items/root` is the root.
 * - Names are case-insensitive and case-preserving (lookups fold with toLowerCase; a replace keeps
 *   the existing name's case). A name being created that is empty, longer than 255 characters,
 *   contains `" * : < > ? / \ |` or a control character, ends with a dot or a space, starts with a
 *   space, or is a reserved device name (CON, PRN, AUX, NUL, COM0-9, LPT0-9, with or without an
 *   extension) → 400 `invalidRequest`.
 * - Items: `id, name, size, eTag, cTag, createdDateTime, lastModifiedDateTime, fileSystemInfo,
 *   parentReference { driveId, driveType, id, path }` (`path` = `/drives/<id>/root:` plus the
 *   parent folder's path, each segment percent-encoded; no `id` or `path` on the root), `file { mimeType, hashes }`, `folder
 *   { childCount }` (folder size = sum of its files), `root {}` on the root, and
 *   `@microsoft.graph.downloadUrl` on files. Hashes: `quickXorHash` (base64, real QuickXor from
 *   ./graph-helpers.ts) unless `hashes` is "sha256-only" or "none"; `sha256Hash` (upper-case hex)
 *   only when `driveType` is "personal" and `hashes` is not "none"; no `hashes` object when
 *   neither applies. Remote items (shortcuts to another drive's item) carry `remoteItem { id,
 *   name, size, parentReference, file|folder }`, and by default no top-level `file`/`folder` facet
 *   (`/__mutate` `facet: true` adds it beside `remoteItem`); OneNote packages carry `package
 *   { type: "oneNote" }`. Their content is not reachable through the fake (404).
 * - `$select` is honoured on item, children and drive reads: only the selected properties, plus
 *   `id`, are returned. `@microsoft.graph.downloadUrl`: an item read carries it only without
 *   `$select` (with any `$select`, one naming it included, it is left out: what Graph did on a
 *   personal account, plan 2026-11-23 Gate 2); a children page carries it when nothing or it is
 *   selected. Names match case-insensitively; an unknown property → 400. `$expand`, `$filter`,
 *   `$orderby`, `$search` → 501 (not implemented by the fake, so a test cannot silently depend on
 *   them).
 * - Children: ordered by folded name; `$top` (default 200, at most 1000) and an `@odata.nextLink`
 *   on the request's API origin (`…/items/<parentId>/children?$top=…[&$select=…]&$skiptoken=…`)
 *   while more remain. `maxPageSize` caps every page below `$top` (Graph may answer short pages).
 *   A skip token from another folder or a malformed one → 400. Children of a file, remote item
 *   or package → 400.
 * - `GET …/content` → 302 with `Location` = a data URL (no body; a Range on this request is
 *   ignored); the data URL serves the item's current bytes and honours Range (206/416). Folders
 *   → 400. `/__expire-download` makes a download URL answer 401 (or 410). `PUT …/content` =
 *   simple upload: creates (201) or replaces keeping the id (200);
 *   `?@microsoft.graph.conflictBehavior=fail|rename|replace` (default replace); a body over
 *   `simpleLimit` (default 250 MB) → 413. A missing parent folder → 404, unless
 *   `autoCreateParents` (whether Graph creates them is unverified).
 * - Upload sessions: `POST …/createUploadSession` (path- or id-addressed) with optional `{ item: {
 *   "@microsoft.graph.conflictBehavior", fileSystemInfo?, fileSize? } }` → 200 `{ uploadUrl,
 *   expirationDateTime }` (1 hour, extended by each accepted fragment). The conflict behaviour
 *   defaults to `fail` here (stricter than unsure: an adapter must say `replace`). `PUT uploadUrl`
 *   with `Content-Range: bytes a-b/total`: a missing or `*` total, a total differing from the
 *   first fragment's (or from `fileSize`), a body length other than b-a+1 (or other than a
 *   `Content-Length` sent) → 400; a fragment of 60 MiB or more → 413; `a` not the next expected
 *   offset → 416 `invalidRange` (bytes ignored); else 202 `{ expirationDateTime,
 *   nextExpectedRanges }`, written per the `nextExpectedRanges` option ("<n>-<total-1>" by
 *   default; "<n>-" before the total is known). A non-final fragment whose length is not a
 *   multiple of 327,680 is accepted, but the commit then fails 400 (as Graph documents). The
 *   final byte commits: 201 (created) or 200 (replaced; the item id is kept, the old bytes stay
 *   visible until then) with the item; with `fail` and an existing name → 409
 *   `nameAlreadyExists`. A commit that fails ignores the final fragment's bytes and keeps the
 *   session (live until it expires). `GET uploadUrl` → 200 `{ expirationDateTime,
 *   nextExpectedRanges }`, 404 once completed, cancelled or expired. `DELETE uploadUrl` → 204.
 * - Copy: `POST …/copy { parentReference?: { driveId?, id? | path? }, name? }` → 202 with
 *   `Location` = a monitor data URL and no body. `GET` monitor → 202 in every state by default
 *   (as Microsoft's examples; the `monitorStatus` option gives 200 on completion and failure, or
 *   a 303 to the new item once completed, as live Graph is reported to do):
 *   `{ status: "inProgress", percentageComplete }` until the `copyPolls`-th poll
 *   (default 2), at which the copy lands: `{ status: "completed", resourceId, percentageComplete:
 *   100 }`, or `{ status: "failed", error: { code, message } }` when the target name exists
 *   (`nameAlreadyExists`, as OneDrive personal: `conflictBehavior` is ignored there; on business
 *   `?@microsoft.graph.conflictBehavior=replace|rename` is honoured) or the source is gone.
 *   Folders copy recursively; `fileSystemInfo` is kept.
 * - `PATCH` item `{ name?, parentReference?: { id? | path? }, fileSystemInfo? }`: rename / move;
 *   an existing other item with the target name → 409 `nameAlreadyExists`; a folder into itself
 *   or the root → 400. `DELETE` item → 204 (recursive), 404 when missing.
 * - `POST …/children { name, folder: {}, "@microsoft.graph.conflictBehavior"? }` (default fail)
 *   → 201; an existing name → 409 `nameAlreadyExists`; `rename` honoured; `replace` onto an
 *   existing name → 501 (what Graph does to the old folder's contents is not documented).
 * - Errors: `{ error: { code, message, innerError } }`.
 * - Times are whole seconds, ISO 8601 with a `Z`.
 *
 * Fault keys (`/__fault` `pathPrefix` is matched against, first match wins): for API requests the
 * decoded URL path, then the request's path form whatever its addressing (`/v1.0/drives/<id>/
 * root:<item path>:[/<action>]` and the same under `/v1.0/me/drive`), so a fault on
 * `…/root:/dir/` also hits `items/<id>` requests and nextLink pages for items under /dir; for data
 * URLs `/__data/download<item path>`, `/__data/upload<target path>`, `/__data/monitor<target
 * path>`. A 429 or 503 fault carries `Retry-After`: its `retryAfter`, else `defaultRetryAfter`
 * (1; null for none). A 401 fault carries `WWW-Authenticate`. A 2xx fault on a GET of a download
 * URL serves it ignoring Range.
 *
 * Control endpoints (no auth):
 * - `POST /__reset` — `{ pathPrefix: "/dir/" }` removes items, sessions, copies and faults under
 *   that drive path; `{ all: true }` (or, unguarded, no body) everything.
 * - `POST /__fault` — see FaultSpec in ./common.ts.
 * - `POST /__mutate { path: "/dir/a.txt", bytes?: base64, mtime?: ms, kind?: "file" | "folder" |
 *   "remoteItem" | "package", facet?: boolean, downloadTag?: string }` — create or replace out of
 *   band (parents created; a file keeps its id, gets new tags and hashes, and lastModifiedDateTime
 *   moves on by at least a second; `mtime` sets fileSystemInfo.lastModifiedDateTime). A
 *   remoteItem with `bytes` points at a file of that size, without at a folder. `downloadTag` (a
 *   file; 1 to 16 letters or digits): from now on every download URL of the file (the
 *   `…/content` redirect's and `@microsoft.graph.downloadUrl`) starts its token with the tag and
 *   carries it in a query (`?tempauth=<tag>.<token>`), so a test can look for the URL anywhere
 *   it must not be; the URL then handed out is a new one.
 * - `POST /__expire-session { uploadUrl? , pathPrefix? }` — expire that session, or those whose
 *   target path starts with `pathPrefix`, or (unguarded, neither) all.
 * - `POST /__expire-download { url? | path?, status?: 401 | 410 }` — see above.
 * - `GET /__dump[?prefix=/dir/]` → `{ items, sessions, copies }`.
 * Guarded instances (`guardControl: true`) refuse an unscoped reset without `{ all: true }`, and
 * resets, faults, mutations and expiries outside one top-level folder ("/<dir>/…"). A guarded
 * fault may also target the top-level folder's own requests (`…/root:/<dir>:/children`); a
 * reset of "/<dir>/" clears those too.
 *
 * Not emulated (unverified or out of scope): `sha1Hash`, versions, `deferCommit`, out-of-order
 * fragments, the 400-character path limit of business drives, file names OneDrive blocks beyond
 * the list above (`.lock`, `desktop.ini`, `~$…`, `_vti_`), `/delta`, search.
 */
import {
  afterSec,
  badControl,
  callable,
  concat,
  decodePath,
  Faults,
  fromBase64,
  jsonResponse,
  networkFailure,
  noContent,
  nowSec,
  parseFault,
  readJson,
  serveBytes,
  sha256Hex,
  UNSCOPED_RESET,
  type CallableFake,
  type FakeServer,
  type FaultSpec,
} from "./common.js";
import { quickXorBase64 } from "./graph-helpers.js";

export type GraphDriveType = "personal" | "business";
export type GraphHashes = "quickxor" | "sha256-only" | "none";

export interface FakeGraphOptions {
  /** Whether a bearer token is accepted (default: any non-empty token). */
  isLive?: (token: string) => boolean;
  /** Default "personal". Business drives report no sha256Hash. */
  driveType?: GraphDriveType;
  /** Origin of the data URLs (download, upload session, copy monitor). Default https://data.graph.fake.test. */
  dataOrigin?: string;
  /** Which hashes files report (default "quickxor": quickXorHash, plus sha256Hash on personal). */
  hashes?: GraphHashes;
  /** Largest simple upload (`PUT …/content`), in bytes (default 250 MB). */
  simpleLimit?: number;
  /** The poll of a copy monitor at which the copy lands (default 2). */
  copyPolls?: number;
  /**
   * How the copy monitor answers (default "202"): "202" in every state (Microsoft's examples);
   * "200" 202 while in progress, 200 once completed or failed; "303-on-complete" 202 while in
   * progress or failed, and once completed 303 with no body and `Location` = the new item's API
   * URL (`https://graph.microsoft.com/v1.0/drives/<id>/items/<resourceId>`), as live Graph is
   * reported to do.
   */
  monitorStatus?: "202" | "200" | "303-on-complete";
  /** Refuse unscoped control requests (default false; the routed singleton is guarded). */
  guardControl?: boolean;
  /** The drive id (default: a fixed personal- or business-style id). */
  driveId?: string;
  /**
   * Largest children page the server returns, whatever `$top` asks (default 1000). Graph may
   * answer a short page with a nextLink; set this low to make every listing do so.
   */
  maxPageSize?: number;
  /**
   * How `nextExpectedRanges` is written once the total size is known (before that it is "<n>-"):
   * "closed" (default) `["<n>-<total-1>"]`; "open" `["<n>-"]`; "split" the missing tail as two
   * ranges `["<n>-<m>", "<m+1>-<total-1>"]` (as Graph does when ranges are missing).
   */
  nextExpectedRanges?: "closed" | "open" | "split";
  /**
   * Whether a path-addressed upload (`PUT …/content`, an upload session) creates missing parent
   * folders (default false: answered 404; whether Graph creates them is not verified, so the fake
   * takes the stricter side).
   */
  autoCreateParents?: boolean;
  /** Retry-After seconds on a 429/503 fault without its own `retryAfter` (default 1; null: no header). */
  defaultRetryAfter?: number | null;
}

/** Upload-session fragments must be multiples of this, except the last (320 KiB). */
export const GRAPH_FRAGMENT_ALIGN = 327_680;
/** Upload-session fragments must be smaller than this (60 MiB; a fragment of exactly 60 MiB is refused). */
export const GRAPH_MAX_FRAGMENT = 60 * 1024 * 1024;

const SESSION_TTL_MS = 60 * 60 * 1000;
const DEFAULT_PAGE = 200;
const MAX_PAGE = 1000;
const DEFAULT_SIMPLE_LIMIT = 250 * 1000 * 1000;

type Kind = "root" | "folder" | "file" | "remoteItem" | "package";
type Conflict = "fail" | "replace" | "rename";
type Action = "" | "children" | "content" | "createUploadSession" | "copy";
const ACTIONS: readonly string[] = ["", "children", "content", "createUploadSession", "copy"];
const MUTATE_KINDS: readonly string[] = ["file", "folder", "remoteItem", "package"];

interface Item {
  id: string;
  name: string;
  parentId: string | null;
  kind: Kind;
  bytes: Uint8Array;
  created: number;
  modified: number;
  fsCreated: number;
  fsModified: number;
  guid: string;
  eVer: number;
  cVer: number;
  quickXor: string;
  sha256: string;
  /** Token of this item's download URL. */
  dl: string;
  /** `/__mutate`'s `downloadTag`: every download URL of the item carries it ("" for none). */
  tag: string;
  /** `facet`: the item also carries the top-level `folder`/`file` facet beside `remoteItem`. */
  remote: { id: string; driveId: string; folder: boolean; facet: boolean } | null;
}

interface Session {
  token: string;
  /** Absolute target path (path-addressed), or null when `itemId` names an existing file. */
  segs: string[] | null;
  itemId: string | null;
  path: string;
  conflict: Conflict;
  total: number | null;
  received: number;
  chunks: Uint8Array[];
  misaligned: boolean;
  expires: number;
  fs: { created?: number; modified?: number };
}

interface Copy {
  token: string;
  sourceId: string;
  parentId: string;
  name: string;
  conflict: Conflict | null;
  polls: number;
  status: "inProgress" | "completed" | "failed";
  resourceId: string | null;
  error: { code: string; message: string } | null;
  from: string;
  to: string;
}

type ItemRoute = { kind: "item"; base: string | null; segs: string[]; action: Action };
type Route = { kind: "drive" } | ItemRoute;

const DRIVE_ITEM_PROPS = [
  "id", "name", "size", "eTag", "cTag", "createdDateTime", "lastModifiedDateTime", "description",
  "webUrl", "webDavUrl", "createdBy", "lastModifiedBy", "parentReference", "file", "folder",
  "fileSystemInfo", "image", "photo", "audio", "video", "location", "package", "remoteItem", "root",
  "searchResult", "shared", "sharepointIds", "specialFolder", "deleted", "malware", "publication",
  "bundle", "content", "children", "thumbnails", "permissions", "versions", "listItem", "analytics",
  "workbook", "subscriptions", "activities", "createdByUser", "lastModifiedByUser", "pendingOperations",
  "retentionLabel", "@microsoft.graph.downloadUrl",
];
const DRIVE_PROPS = [
  "id", "driveType", "name", "owner", "quota", "createdDateTime", "lastModifiedDateTime",
  "description", "webUrl", "createdBy", "lastModifiedBy", "root", "items", "special",
  "sharePointIds", "system", "following", "bundles", "list",
];
const DOWNLOAD_URL = "@microsoft.graph.downloadUrl";
const UNSUPPORTED_QUERY = ["$expand", "$filter", "$orderby", "$search"];

const FAULT_CODES: Record<number, string> = {
  400: "invalidRequest",
  401: "InvalidAuthenticationToken",
  403: "accessDenied",
  404: "itemNotFound",
  409: "conflict",
  412: "preconditionFailed",
  416: "invalidRange",
  423: "resourceLocked",
  429: "activityLimitReached",
  500: "generalException",
  502: "badGateway",
  503: "serviceNotAvailable",
  504: "gatewayTimeout",
  507: "quotaLimitReached",
  509: "bandwidthLimitExceeded",
};

/** Scoped prefixes a guarded instance accepts. */
const SCOPED_PATH = /^\/[^/]+\//;
// A top-level folder's own requests (`…/root:/<dir>:/children`, `…/root:/<dir>:`) are scoped too.
const SCOPED_FAULT = /^(\/v1\.0\/(me\/drive|drives\/[^/]+)\/root:\/[^/:]+[/:]|\/__data\/(download|upload|monitor)\/[^/]+\/)/;

const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const BAD_NAME_CHARS = /["*:<>?/\\|\u0000-\u001f]/;

/** Why `name` cannot be created on OneDrive, or null when it can. */
export function invalidGraphName(name: string): string | null {
  if (name === "") return "the name is empty";
  if (name.length > 255) return "the name is longer than 255 characters";
  if (BAD_NAME_CHARS.test(name)) return "the name contains a character that is not allowed";
  if (/[. ]$/.test(name)) return "the name ends with a dot or a space";
  if (name.startsWith(" ")) return "the name starts with a space";
  if (RESERVED_NAME.test(name)) return "the name is reserved";
  return null;
}

const fold = (name: string) => name.toLowerCase();
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const pathOf = (segs: string[]) => (segs.length === 0 ? "" : `/${segs.join("/")}`);

function randomHex(bytes: number): string {
  let s = "";
  for (const b of crypto.getRandomValues(new Uint8Array(bytes))) s += b.toString(16).padStart(2, "0");
  return s;
}

function graphError(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  const body = { error: { code, message, innerError: { date: iso(Date.now()), "request-id": "fake-graph" } } };
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const notFound = () => graphError(404, "itemNotFound", "The resource could not be found.");
const invalid = (message: string) => graphError(400, "invalidRequest", message);
const nameExists = () => graphError(409, "nameAlreadyExists", "The specified item name already exists.");

function parseConflict(v: unknown, fallback: Conflict): Conflict | null {
  if (v === undefined || v === null) return fallback;
  return v === "fail" || v === "replace" || v === "rename" ? v : null;
}

/** Splits a raw (still percent-encoded) path "/a/b" into decoded segments; null if malformed. */
function splitRawPath(raw: string): string[] | null {
  if (raw === "" || raw === "/") return [];
  if (!raw.startsWith("/")) return null;
  const parts = raw.slice(1).split("/");
  if (parts[parts.length - 1] === "") parts.pop();
  const out: string[] = [];
  for (const p of parts) {
    if (p === "") return null;
    const d = decodePath(p);
    if (d === null) return null;
    out.push(d);
  }
  return out;
}

/** Parses what follows the drive prefix: "", "/root…", "/items/<id>…". */
function parseRoute(rest: string): Route | null {
  if (rest === "" || rest === "/") return { kind: "drive" };
  let base: string | null;
  let r: string;
  if (rest === "/root" || rest.startsWith("/root/") || rest.startsWith("/root:")) {
    base = null;
    r = rest.slice(5);
  } else if (rest.startsWith("/items/")) {
    const t = rest.slice(7);
    const m = /^[^/:]+/.exec(t);
    if (!m) return null;
    const id = decodePath(m[0]);
    if (id === null) return null;
    base = id === "root" ? null : id;
    r = t.slice(m[0].length);
  } else return null;
  let segs: string[] = [];
  if (r.startsWith(":")) {
    const body = r.slice(1);
    const end = body.indexOf(":");
    const parsed = splitRawPath(end < 0 ? body : body.slice(0, end));
    if (parsed === null) return null;
    segs = parsed;
    r = end < 0 ? "" : body.slice(end + 1);
  }
  const action = r === "" ? "" : r.startsWith("/") ? r.slice(1) : null;
  if (action === null || !ACTIONS.includes(action)) return null;
  return { kind: "item", base, segs, action: action as Action };
}

/** `$select` → canonical property names, or the unknown name. */
function parseSelect(raw: string | null, known: readonly string[]): { props: string[] | null } | { unknown: string } {
  if (raw === null) return { props: null };
  const props: string[] = [];
  for (const part of raw.split(",")) {
    const p = part.trim();
    if (p === "") continue;
    const canon = known.find((k) => k.toLowerCase() === p.toLowerCase());
    if (canon === undefined) return { unknown: p };
    props.push(canon);
  }
  return { props };
}

function project(full: Record<string, unknown>, props: string[] | null): Record<string, unknown> {
  if (props === null) return full;
  const out: Record<string, unknown> = { id: full.id };
  for (const p of props) if (p in full) out[p] = full[p];
  return out;
}

type FsTimes = { created?: number; modified?: number };

/** `fileSystemInfo { createdDateTime?, lastModifiedDateTime? }` → whole-second ms, or an error message. */
function parseFileSystemInfo(v: unknown): FsTimes | string {
  const out: FsTimes = {};
  if (v === undefined) return out;
  if (typeof v !== "object" || v === null) return "Invalid fileSystemInfo.";
  const f = v as Record<string, unknown>;
  const at = (key: string): number | null | undefined => {
    const raw = f[key];
    if (raw === undefined) return undefined;
    const ms = typeof raw === "string" ? Date.parse(raw) : NaN;
    return Number.isNaN(ms) ? null : Math.floor(ms / 1000) * 1000;
  };
  const modified = at("lastModifiedDateTime");
  const created = at("createdDateTime");
  if (modified === null) return "Invalid fileSystemInfo.lastModifiedDateTime.";
  if (created === null) return "Invalid fileSystemInfo.createdDateTime.";
  if (modified !== undefined) out.modified = modified;
  if (created !== undefined) out.created = created;
  return out;
}

function b64url(s: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unb64url(s: string): string | null {
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
}

class FakeGraph implements FakeServer {
  private items = new Map<string, Item>();
  /** parent id → (folded name → child id). */
  private kids = new Map<string, Map<string, string>>();
  /** download token → item id. */
  private downloads = new Map<string, string>();
  private sessions = new Map<string, Session>();
  private copies = new Map<string, Copy>();
  private faults = new Faults();
  private seq = 0;
  private rootId = "";

  private readonly isLive: (token: string) => boolean;
  private readonly driveType: GraphDriveType;
  private readonly dataOrigin: string;
  private readonly hashMode: GraphHashes;
  private readonly simpleLimit: number;
  private readonly copyPolls: number;
  private readonly monitorStatus: "202" | "200" | "303-on-complete";
  private readonly guard: boolean;
  private readonly driveId: string;
  private readonly maxPageSize: number;
  private readonly rangeStyle: "closed" | "open" | "split";
  private readonly autoCreateParents: boolean;
  private readonly defaultRetryAfter: number | null;
  /** Expired download tokens → the status they now answer. */
  private expiredDownloads = new Map<string, { status: number; itemId: string }>();

  constructor(opts: FakeGraphOptions) {
    this.isLive = opts.isLive ?? ((t) => t !== "");
    this.driveType = opts.driveType ?? "personal";
    this.dataOrigin = (opts.dataOrigin ?? "https://data.graph.fake.test").replace(/\/+$/, "");
    this.hashMode = opts.hashes ?? "quickxor";
    this.simpleLimit = opts.simpleLimit ?? DEFAULT_SIMPLE_LIMIT;
    this.copyPolls = opts.copyPolls ?? 2;
    this.monitorStatus = opts.monitorStatus ?? "202";
    this.guard = opts.guardControl ?? false;
    this.maxPageSize = Math.max(1, Math.min(MAX_PAGE, opts.maxPageSize ?? MAX_PAGE));
    this.rangeStyle = opts.nextExpectedRanges ?? "closed";
    this.autoCreateParents = opts.autoCreateParents ?? false;
    this.defaultRetryAfter = opts.defaultRetryAfter === undefined ? 1 : opts.defaultRetryAfter;
    this.driveId =
      opts.driveId ?? (this.driveType === "personal" ? "f00dfacade123456" : "b!FakeBusinessDrive0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ");
    this.reset();
  }

  reset(): void {
    this.items.clear();
    this.kids.clear();
    this.downloads.clear();
    this.expiredDownloads.clear();
    this.sessions.clear();
    this.copies.clear();
    this.faults.clear();
    this.seq = 0;
    const now = nowSec();
    const root = this.newItem(null, "root", "root", now);
    this.rootId = root.id;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/__reset" || p === "/__fault" || p === "/__mutate" || p === "/__expire-session" || p === "/__expire-download" || p === "/__dump") {
      return this.control(req, url);
    }
    if (p.startsWith("/__data/")) return this.data(req, url);
    if (p === "/v1.0" || p.startsWith("/v1.0/")) return this.api(req, url);
    return invalid("Invalid version: the fake serves /v1.0 only.");
  }

  // ------------------------------------------------------------------ items

  private newId(): string {
    this.seq++;
    if (this.driveType === "personal") return `${this.driveId.toUpperCase()}!${100 + this.seq}`;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let s = "01";
    for (const b of crypto.getRandomValues(new Uint8Array(32))) s += alphabet[b & 31];
    return s;
  }

  private newItem(parent: Item | null, name: string, kind: Kind, now: number): Item {
    const item: Item = {
      id: this.newId(),
      name,
      parentId: parent?.id ?? null,
      kind,
      bytes: new Uint8Array(0),
      created: now,
      modified: now,
      fsCreated: now,
      fsModified: now,
      guid: crypto.randomUUID().toUpperCase(),
      eVer: 1,
      cVer: 1,
      quickXor: quickXorBase64(new Uint8Array(0)),
      sha256: "",
      dl: randomHex(16),
      tag: "",
      remote: null,
    };
    this.attach(item);
    this.downloads.set(item.dl, item.id);
    return item;
  }

  private attach(item: Item): void {
    this.items.set(item.id, item);
    if (item.parentId === null) return;
    let m = this.kids.get(item.parentId);
    if (!m) {
      m = new Map();
      this.kids.set(item.parentId, m);
    }
    m.set(fold(item.name), item.id);
  }

  private detach(item: Item): void {
    if (item.parentId !== null) this.kids.get(item.parentId)?.delete(fold(item.name));
  }

  private remove(item: Item): void {
    for (const child of this.children(item)) this.remove(child);
    this.detach(item);
    this.items.delete(item.id);
    this.kids.delete(item.id);
    this.downloads.delete(item.dl);
    for (const [token, e] of this.expiredDownloads) if (e.itemId === item.id) this.expiredDownloads.delete(token);
  }

  private children(item: Item): Item[] {
    const m = this.kids.get(item.id);
    if (!m) return [];
    return [...m.values()].map((id) => this.items.get(id)!);
  }

  private child(parent: Item, name: string): Item | null {
    const id = this.kids.get(parent.id)?.get(fold(name));
    return id === undefined ? null : this.items.get(id) ?? null;
  }

  private get root(): Item {
    return this.items.get(this.rootId)!;
  }

  private isFolder(item: Item): boolean {
    return item.kind === "folder" || item.kind === "root";
  }

  private segsOf(item: Item): string[] {
    const out: string[] = [];
    for (let it: Item | undefined = item; it && it.parentId !== null; it = this.items.get(it.parentId)) out.unshift(it.name);
    return out;
  }

  private lookup(segs: string[]): Item | null {
    let cur = this.root;
    for (const s of segs) {
      if (!this.isFolder(cur)) return null;
      const next = this.child(cur, s);
      if (!next) return null;
      cur = next;
    }
    return cur;
  }

  private sizeOf(item: Item): number {
    if (this.isFolder(item)) return this.children(item).reduce((n, c) => n + this.sizeOf(c), 0);
    return item.bytes.length;
  }

  private async setContent(item: Item, bytes: Uint8Array, fsModified?: number, modified?: number): Promise<void> {
    item.bytes = bytes;
    item.quickXor = quickXorBase64(bytes);
    item.sha256 = (await sha256Hex(bytes)).toUpperCase();
    item.eVer++;
    item.cVer++;
    item.modified = modified ?? nowSec();
    item.fsModified = fsModified ?? item.modified;
  }

  private async newFile(parent: Item, name: string, bytes: Uint8Array, fs: { created?: number; modified?: number } = {}): Promise<Item> {
    const now = nowSec();
    const item = this.newItem(parent, name, "file", now);
    await this.setContent(item, bytes, fs.modified, now);
    item.eVer = 1;
    item.cVer = 1;
    item.fsCreated = fs.created ?? now;
    return item;
  }

  /** Creates the missing folders of `segs` (each name validated); the last folder, or an error. */
  private ensureFolders(segs: string[]): Item | Response {
    let cur = this.root;
    for (const s of segs) {
      const next = this.child(cur, s);
      if (next) {
        if (!this.isFolder(next)) return graphError(409, "nameAlreadyExists", "An item in the path is not a folder.");
        cur = next;
        continue;
      }
      const why = invalidGraphName(s);
      if (why) return invalid(why);
      cur = this.newItem(cur, s, "folder", nowSec());
    }
    return cur;
  }

  /** The folder an upload to `segs` lands in: created when `autoCreateParents`, else it must exist (404). */
  private uploadParent(segs: string[]): Item | Response {
    const parentSegs = segs.slice(0, -1);
    if (this.autoCreateParents) return this.ensureFolders(parentSegs);
    const parent = this.lookup(parentSegs);
    if (!parent || !this.isFolder(parent)) return graphError(404, "itemNotFound", "The parent folder does not exist.");
    return parent;
  }

  /** "name 1.ext", "name 2.ext", … — the first free one in `parent`. */
  private freeName(parent: Item, name: string): string {
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 1; ; i++) {
      const candidate = `${stem} ${i}${ext}`;
      if (!this.child(parent, candidate)) return candidate;
    }
  }

  /** With a tag, the token starts with it and the URL carries it in a query too (`tempauth`, as Graph's do). */
  private downloadUrl(item: Item): string {
    const url = `${this.dataOrigin}/__data/download/${item.dl}`;
    return item.tag === "" ? url : `${url}?tempauth=${item.tag}.${item.dl}`;
  }

  /** A new download token for `item` (its tag first); the old one is no longer served. */
  private retoken(item: Item): void {
    this.downloads.delete(item.dl);
    item.dl = `${item.tag}${randomHex(16)}`;
    this.downloads.set(item.dl, item.id);
  }

  private itemJson(item: Item): Record<string, unknown> {
    const o: Record<string, unknown> = {
      id: item.id,
      name: item.name,
      size: this.sizeOf(item),
      eTag: `"{${item.guid}},${item.eVer}"`,
      cTag: `"c:{${item.guid}},${item.cVer}"`,
      createdDateTime: iso(item.created),
      lastModifiedDateTime: iso(item.modified),
      fileSystemInfo: { createdDateTime: iso(item.fsCreated), lastModifiedDateTime: iso(item.fsModified) },
      parentReference: this.parentReference(item),
    };
    switch (item.kind) {
      case "root":
        o.root = {};
        o.folder = { childCount: this.kids.get(item.id)?.size ?? 0 };
        break;
      case "folder":
        o.folder = { childCount: this.kids.get(item.id)?.size ?? 0 };
        break;
      case "file": {
        const file: Record<string, unknown> = { mimeType: "application/octet-stream" };
        const hashes: Record<string, string> = {};
        if (this.hashMode === "quickxor") hashes.quickXorHash = item.quickXor;
        if (this.hashMode !== "none" && this.driveType === "personal") hashes.sha256Hash = item.sha256;
        if (Object.keys(hashes).length > 0) file.hashes = hashes;
        o.file = file;
        o[DOWNLOAD_URL] = this.downloadUrl(item);
        break;
      }
      case "package":
        o.package = { type: "oneNote" };
        break;
      case "remoteItem": {
        const r = item.remote!;
        o.remoteItem = {
          id: r.id,
          name: item.name,
          size: item.bytes.length,
          parentReference: { driveId: r.driveId, driveType: this.driveType },
          ...(r.folder ? { folder: { childCount: 0 } } : { file: { mimeType: "application/octet-stream" } }),
        };
        if (r.facet) {
          if (r.folder) o.folder = { childCount: 0 };
          else o.file = { mimeType: "application/octet-stream" };
        }
        break;
      }
    }
    return o;
  }

  private parentReference(item: Item): Record<string, unknown> {
    const ref: Record<string, unknown> = { driveId: this.driveId, driveType: this.driveType };
    if (item.parentId === null) return ref;
    const parent = this.items.get(item.parentId)!;
    ref.id = parent.id;
    // As Graph documents it: `/drives/<id>/root:` and the parent's path, each segment percent-encoded.
    ref.path = `/drives/${this.driveId}/root:${pathOf(this.segsOf(parent).map(encodeURIComponent))}`;
    return ref;
  }

  private driveJson(): Record<string, unknown> {
    return {
      id: this.driveId,
      driveType: this.driveType,
      name: "OneDrive",
      owner: { user: { id: "fake-user-id", displayName: "Fake User" } },
      quota: { total: 1024 ** 4, used: this.sizeOf(this.root), remaining: 1024 ** 4 - this.sizeOf(this.root), state: "normal" },
    };
  }

  // ------------------------------------------------------------------ API

  private async api(req: Request, url: URL): Promise<Response> {
    const decoded = decodePath(url.pathname);
    if (decoded === null) return invalid("The URL could not be parsed.");
    const parsed = this.parseApiPath(url);
    let fault: FaultSpec | null = null;
    for (const key of [decoded, ...(typeof parsed === "string" ? [] : this.canonicalKeys(parsed))]) {
      fault = this.faults.take(req.method, key, url.search);
      if (fault) break;
    }
    if (fault) {
      const r = this.faultResponse(req, fault);
      if (r !== "ignore-range") return r;
    }

    const auth = req.headers.get("authorization");
    const m = auth === null ? null : /^Bearer\s+(\S+)\s*$/i.exec(auth);
    if (m === null) {
      return graphError(401, "InvalidAuthenticationToken", "Access token is empty.", { "www-authenticate": 'Bearer realm=""' });
    }
    if (!this.isLive(m[1]!)) {
      return graphError(401, "InvalidAuthenticationToken", "Lifetime validation failed, the token is expired.", {
        "www-authenticate": 'Bearer realm="", error="invalid_token"',
      });
    }

    for (const q of UNSUPPORTED_QUERY) {
      if (url.searchParams.has(q)) return graphError(501, "notSupported", `${q} is not implemented by the fake.`);
    }
    const conditional = this.conditionalRefusal(req);
    if (conditional) return conditional;

    if (parsed === "other-drive") return notFound();
    if (parsed === "unsupported") return invalid("Unsupported resource: the fake serves /me/drive and /drives/<id>.");
    if (parsed === "malformed") return invalid("Unsupported or malformed segment in the URL.");
    const route = parsed;
    if (route.kind === "drive") {
      if (req.method !== "GET") return this.methodNotAllowed();
      const sel = parseSelect(url.searchParams.get("$select"), DRIVE_PROPS);
      if ("unknown" in sel) return invalid(`Could not find a property named '${sel.unknown}' on type 'microsoft.graph.drive'.`);
      return jsonResponse(project(this.driveJson(), sel.props));
    }
    return this.itemRoute(req, url, route);
  }

  /** The route of an API URL (after /v1.0), or why there is none. No side effects. */
  private parseApiPath(url: URL): Route | "other-drive" | "unsupported" | "malformed" {
    const raw = url.pathname.slice("/v1.0".length);
    let rest: string;
    if (raw === "/me/drive" || raw.startsWith("/me/drive/")) rest = raw.slice("/me/drive".length);
    else if (raw.startsWith("/drives/")) {
      const r = raw.slice("/drives/".length);
      const i = r.indexOf("/");
      const id = decodePath(i < 0 ? r : r.slice(0, i));
      if (id !== this.driveId) return "other-drive";
      rest = i < 0 ? "" : r.slice(i);
    } else return "unsupported";
    return parseRoute(rest) ?? "malformed";
  }

  /**
   * Path-form fault keys of an item request, whatever its addressing: `/v1.0/drives/<id>/root:<path>:`
   * (+ `/<action>`) and the same under `/v1.0/me/drive`, so a fault aimed at a folder's path also
   * hits `items/<id>` requests and nextLink pages inside it. None when the item cannot be resolved.
   */
  private canonicalKeys(route: Route): string[] {
    if (route.kind !== "item") return [];
    const base = route.base === null ? this.root : this.items.get(route.base);
    if (!base) return [];
    const path = pathOf([...this.segsOf(base), ...route.segs]);
    const tail = `${path}:${route.action === "" ? "" : `/${route.action}`}`;
    return [`/v1.0/drives/${this.driveId}/root:${tail}`, `/v1.0/me/drive/root:${tail}`];
  }

  /** Conditional request headers are not emulated: refused so no test can rely on them silently. */
  private conditionalRefusal(req: Request): Response | null {
    for (const h of ["if-match", "if-none-match"]) {
      if (req.headers.has(h)) return graphError(501, "notSupported", `${h} is not implemented by the fake.`);
    }
    return null;
  }

  private methodNotAllowed(): Response {
    return graphError(405, "invalidRequest", "The method is not allowed on this resource.");
  }

  private async itemRoute(req: Request, url: URL, route: ItemRoute): Promise<Response> {
    const base = route.base === null ? this.root : this.items.get(route.base);
    if (!base) return notFound();
    const segs = [...this.segsOf(base), ...route.segs];
    const target = route.segs.length === 0 ? base : this.lookup(segs);
    const method = req.method;

    switch (route.action) {
      case "":
        if (method === "GET") return target ? this.itemResponse(url, target) : notFound();
        if (method === "PATCH") return target ? this.update(req, url, target) : notFound();
        if (method === "DELETE") {
          if (!target) return notFound();
          if (target.kind === "root") return invalid("The root cannot be deleted.");
          this.remove(target);
          return noContent();
        }
        return this.methodNotAllowed();
      case "children":
        if (method === "GET") return target ? this.listChildren(url, target) : notFound();
        if (method === "POST") return target ? this.createFolder(req, url, target) : notFound();
        return this.methodNotAllowed();
      case "content":
        if (method === "GET") {
          if (!target) return notFound();
          if (target.kind !== "file") return target.kind === "folder" || target.kind === "root" ? invalid("A folder has no content.") : notFound();
          return new Response(null, { status: 302, headers: { location: this.downloadUrl(target) } });
        }
        if (method === "PUT") return this.simpleUpload(req, url, segs, target);
        return this.methodNotAllowed();
      case "createUploadSession":
        if (method === "POST") return this.createSession(req, segs, target, route.segs.length === 0);
        return this.methodNotAllowed();
      case "copy":
        if (method === "POST") return target ? this.startCopy(req, url, target) : notFound();
        return this.methodNotAllowed();
    }
  }

  private itemResponse(url: URL, item: Item, status = 200): Response {
    const sel = parseSelect(url.searchParams.get("$select"), DRIVE_ITEM_PROPS);
    if ("unknown" in sel) return invalid(`Could not find a property named '${sel.unknown}' on type 'microsoft.graph.driveItem'.`);
    const out = project(this.itemJson(item), sel.props);
    // As observed on a personal account (plan 2026-11-23, Gate 2): an item request with any
    // `$select`, one naming the address included, is answered without it.
    if (sel.props !== null) delete out[DOWNLOAD_URL];
    return jsonResponse(out, status);
  }

  private listChildren(url: URL, folder: Item): Response {
    if (!this.isFolder(folder)) return invalid("Only folders have children.");
    const sel = parseSelect(url.searchParams.get("$select"), DRIVE_ITEM_PROPS);
    if ("unknown" in sel) return invalid(`Could not find a property named '${sel.unknown}' on type 'microsoft.graph.driveItem'.`);
    const topRaw = url.searchParams.get("$top");
    if (topRaw !== null && !/^[1-9]\d*$/.test(topRaw)) return invalid("Invalid $top value.");
    const asked = Math.min(MAX_PAGE, topRaw === null ? DEFAULT_PAGE : Number(topRaw));
    const top = Math.min(asked, this.maxPageSize);

    let after: string | null = null;
    const token = url.searchParams.get("$skiptoken");
    if (token !== null) {
      const decoded = unb64url(token);
      let t: { p?: unknown; a?: unknown } | null = null;
      try {
        t = decoded === null ? null : (JSON.parse(decoded) as { p?: unknown; a?: unknown });
      } catch {
        t = null;
      }
      if (t === null || t.p !== folder.id || typeof t.a !== "string") return invalid("Invalid $skiptoken.");
      after = t.a;
    }

    const all = this.children(folder).sort((a, b) => (fold(a.name) < fold(b.name) ? -1 : fold(a.name) > fold(b.name) ? 1 : 0));
    const rest = after === null ? all : all.filter((c) => fold(c.name) > after!);
    const page = rest.slice(0, top);
    const body: Record<string, unknown> = { value: page.map((c) => project(this.itemJson(c), sel.props)) };
    if (rest.length > top) {
      const last = page[page.length - 1]!;
      const skip = b64url(JSON.stringify({ p: folder.id, a: fold(last.name) }));
      const select = url.searchParams.get("$select");
      body["@odata.nextLink"] =
        `${url.origin}/v1.0/drives/${encodeURIComponent(this.driveId)}/items/${encodeURIComponent(folder.id)}/children` +
        `?$top=${asked}${select === null ? "" : `&$select=${encodeURIComponent(select)}`}&$skiptoken=${skip}`;
    }
    return jsonResponse(body);
  }

  private async createFolder(req: Request, url: URL, parent: Item): Promise<Response> {
    if (!this.isFolder(parent)) return invalid("The parent is not a folder.");
    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object") return invalid("The request body is not valid JSON.");
    if (typeof body.name !== "string") return invalid("A name is required.");
    if (typeof body.folder !== "object" || body.folder === null) return invalid("Only folders can be created with POST children.");
    const conflict = parseConflict(body["@microsoft.graph.conflictBehavior"], "fail");
    if (conflict === null) return invalid("Invalid conflict behavior.");
    const why = invalidGraphName(body.name);
    if (why) return invalid(why);
    let name = body.name;
    const existing = this.child(parent, name);
    if (existing) {
      if (conflict === "fail") return nameExists();
      if (conflict === "replace") {
        // What Graph does to an existing folder's contents here is not documented: not emulated.
        return graphError(501, "notSupported", "conflictBehavior replace onto an existing item is not implemented by the fake.");
      }
      name = this.freeName(parent, name);
    }
    return this.itemResponse(url, this.newItem(parent, name, "folder", nowSec()), 201);
  }

  private async update(req: Request, url: URL, item: Item): Promise<Response> {
    if (item.kind === "root") return invalid("The root cannot be changed.");
    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object") return invalid("The request body is not valid JSON.");
    let parent = this.items.get(item.parentId!)!;
    if (body.parentReference !== undefined) {
      const p = this.resolveParentRef(body.parentReference);
      if (p instanceof Response) return p;
      parent = p;
    }
    let name = item.name;
    if (body.name !== undefined) {
      if (typeof body.name !== "string") return invalid("The name must be a string.");
      const why = invalidGraphName(body.name);
      if (why) return invalid(why);
      name = body.name;
    }
    for (let p: Item | undefined = parent; p; p = p.parentId === null ? undefined : this.items.get(p.parentId)) {
      if (p.id === item.id) return invalid("A folder cannot be moved into itself.");
    }
    const clash = this.child(parent, name);
    if (clash && clash.id !== item.id) return nameExists();
    const fs = parseFileSystemInfo(body.fileSystemInfo);
    if (typeof fs === "string") return invalid(fs);
    this.detach(item);
    item.parentId = parent.id;
    item.name = name;
    this.attach(item);
    if (fs.modified !== undefined) item.fsModified = fs.modified;
    if (fs.created !== undefined) item.fsCreated = fs.created;
    item.eVer++;
    item.modified = nowSec();
    return this.itemResponse(url, item);
  }

  /** `parentReference: { driveId?, id? | path? }` → the folder, or an error. */
  private resolveParentRef(ref: unknown): Item | Response {
    if (typeof ref !== "object" || ref === null) return invalid("Invalid parentReference.");
    const r = ref as Record<string, unknown>;
    if (r.driveId !== undefined && r.driveId !== this.driveId) return invalid("Moving or copying to another drive is not supported by the fake.");
    let parent: Item | null;
    if (typeof r.id === "string") parent = r.id === "root" ? this.root : this.items.get(r.id) ?? null;
    else if (typeof r.path === "string") {
      const m = /^\/(?:drive|drives\/[^/]+)\/root:(.*)$/.exec(r.path);
      if (!m) return invalid("Invalid parentReference.path.");
      const segs = splitRawPath(m[1]!);
      if (segs === null) return invalid("Invalid parentReference.path.");
      parent = this.lookup(segs);
    } else return invalid("parentReference needs an id or a path.");
    if (!parent) return notFound();
    if (!this.isFolder(parent)) return invalid("The parent is not a folder.");
    return parent;
  }

  private async simpleUpload(req: Request, url: URL, segs: string[], target: Item | null): Promise<Response> {
    const conflict = parseConflict(url.searchParams.get("@microsoft.graph.conflictBehavior") ?? undefined, "replace");
    if (conflict === null) return invalid("Invalid conflict behavior.");
    if (target && target.kind !== "file") {
      return target.kind === "root" ? invalid("The root has no content.") : nameExists();
    }
    if (!target) {
      for (const s of segs) {
        const why = invalidGraphName(s);
        if (why) return invalid(why);
      }
    }
    const declared = req.headers.get("content-length");
    if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > this.simpleLimit) {
      return graphError(413, "requestTooLarge", "The request is larger than a simple upload allows; use an upload session.");
    }
    const body = new Uint8Array(await req.arrayBuffer());
    if (declared !== null && Number(declared) !== body.length) return invalid("The body does not match Content-Length.");
    if (body.length > this.simpleLimit) {
      return graphError(413, "requestTooLarge", "The request is larger than a simple upload allows; use an upload session.");
    }
    if (target) {
      if (conflict === "fail") return nameExists();
      if (conflict === "replace") {
        await this.setContent(target, body);
        return this.itemResponse(new URL(url.origin), target, 200);
      }
      const parent = this.items.get(target.parentId!)!;
      const created = await this.newFile(parent, this.freeName(parent, target.name), body);
      return this.itemResponse(new URL(url.origin), created, 201);
    }
    const parent = this.uploadParent(segs);
    if (parent instanceof Response) return parent;
    const created = await this.newFile(parent, segs[segs.length - 1]!, body);
    return this.itemResponse(new URL(url.origin), created, 201);
  }

  // ------------------------------------------------------------------ upload sessions

  private async createSession(req: Request, segs: string[], target: Item | null, byId: boolean): Promise<Response> {
    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object") return invalid("The request body is not valid JSON.");
    const item = (body.item ?? {}) as Record<string, unknown>;
    if (typeof item !== "object" || item === null) return invalid("Invalid item.");
    const conflict = parseConflict(item["@microsoft.graph.conflictBehavior"], "fail");
    if (conflict === null) return invalid("Invalid conflict behavior.");
    const fs = parseFileSystemInfo(item.fileSystemInfo);
    if (typeof fs === "string") return invalid(fs);
    let total: number | null = null;
    if (item.fileSize !== undefined) {
      if (typeof item.fileSize !== "number" || !Number.isInteger(item.fileSize) || item.fileSize < 0) return invalid("Invalid fileSize.");
      total = item.fileSize;
    }

    let sessionSegs: string[] | null = segs;
    let itemId: string | null = null;
    if (byId) {
      if (!target) return notFound();
      if (target.kind !== "file") return invalid("An upload session needs a file or a path.");
      sessionSegs = null;
      itemId = target.id;
    } else {
      if (segs.length === 0) return invalid("An upload session needs a file name.");
      if (target && target.kind !== "file") return nameExists();
      for (const s of segs) {
        const why = invalidGraphName(s);
        if (why) return invalid(why);
      }
      if (!this.autoCreateParents) {
        const parent = this.uploadParent(segs);
        if (parent instanceof Response) return parent;
      }
    }
    const token = randomHex(24);
    const session: Session = {
      token,
      segs: sessionSegs,
      itemId,
      path: pathOf(segs),
      conflict,
      total,
      received: 0,
      chunks: [],
      misaligned: false,
      expires: Date.now() + SESSION_TTL_MS,
      fs,
    };
    this.sessions.set(token, session);
    return jsonResponse({ uploadUrl: this.uploadUrl(session), expirationDateTime: new Date(session.expires).toISOString() });
  }

  private uploadUrl(s: Session): string {
    return `${this.dataOrigin}/__data/upload/${s.token}`;
  }

  /** The live session for `token`, dropping it when expired. */
  private liveSession(token: string): Session | null {
    const s = this.sessions.get(token);
    if (!s) return null;
    if (Date.now() >= s.expires) {
      this.sessions.delete(token);
      return null;
    }
    return s;
  }

  private sessionStatus(s: Session): Record<string, unknown> {
    return { expirationDateTime: new Date(s.expires).toISOString(), nextExpectedRanges: this.missingRanges(s) };
  }

  /** The bytes still missing (always the tail here: fragments are accepted in order only). */
  private missingRanges(s: Session): string[] {
    const n = s.received;
    if (s.total === null || this.rangeStyle === "open") return [`${n}-`];
    const last = s.total - 1;
    if (this.rangeStyle === "split" && last - n >= 1) {
      const mid = n + Math.floor((last - n) / 2);
      return [`${n}-${mid}`, `${mid + 1}-${last}`];
    }
    return [`${n}-${last}`];
  }

  private async uploadFragment(req: Request, s: Session): Promise<Response> {
    const cr = req.headers.get("content-range");
    const m = cr === null ? null : /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(cr);
    if (m === null) return invalid("A Content-Range header of the form 'bytes a-b/total' is required.");
    if (m[3] === "*") return invalid("The Content-Range header must carry the total size.");
    const start = Number(m[1]);
    const end = Number(m[2]);
    const total = Number(m[3]);
    if (start > end || end >= total) return invalid("The Content-Range is not valid.");
    if (s.total !== null && total !== s.total) return invalid("The total size differs from the one declared earlier in this session.");
    const length = end - start + 1;
    if (length >= GRAPH_MAX_FRAGMENT) return graphError(413, "requestTooLarge", "A fragment must be smaller than 60 MiB.");
    const body = new Uint8Array(await req.arrayBuffer());
    const declared = req.headers.get("content-length");
    if (declared !== null && Number(declared) !== body.length) return invalid("The body does not match Content-Length.");
    if (body.length !== length) return invalid("The body length does not match the Content-Range.");
    if (start !== s.received) {
      return graphError(416, "invalidRange", "The uploaded fragment does not start at the next expected byte.");
    }
    s.total = total;
    s.expires = Date.now() + SESSION_TTL_MS;
    const final = end === total - 1;
    if (!final) {
      if (length % GRAPH_FRAGMENT_ALIGN !== 0) s.misaligned = true;
      s.chunks.push(body);
      s.received = end + 1;
      return jsonResponse(this.sessionStatus(s), 202);
    }
    return this.commit(s, body);
  }

  /**
   * The final fragment: commits, then ends the session. A commit that fails leaves the session
   * as it was before this fragment (its bytes are ignored), live until it expires.
   */
  private async commit(s: Session, last: Uint8Array): Promise<Response> {
    if (s.misaligned) {
      return invalid("The upload could not be committed: fragment sizes must be multiples of 320 KiB.");
    }
    const bytes = concat([...s.chunks, last]);
    const plain = new URL("https://graph.microsoft.com");
    let target: Item;
    let status: number;
    if (s.itemId !== null) {
      const item = this.items.get(s.itemId);
      if (!item) return notFound();
      await this.setContent(item, bytes, s.fs.modified);
      target = item;
      status = 200;
    } else {
      const segs = s.segs!;
      const existing = this.lookup(segs);
      if (existing) {
        if (existing.kind !== "file" || s.conflict === "fail") return nameExists();
        if (s.conflict === "replace") {
          await this.setContent(existing, bytes, s.fs.modified);
          target = existing;
          status = 200;
        } else {
          const parent = this.items.get(existing.parentId!)!;
          target = await this.newFile(parent, this.freeName(parent, existing.name), bytes, s.fs);
          status = 201;
        }
      } else {
        const parent = this.uploadParent(segs);
        if (parent instanceof Response) return parent;
        target = await this.newFile(parent, segs[segs.length - 1]!, bytes, s.fs);
        status = 201;
      }
    }
    this.sessions.delete(s.token);
    return this.itemResponse(plain, target, status);
  }

  // ------------------------------------------------------------------ copy

  private async startCopy(req: Request, url: URL, source: Item): Promise<Response> {
    if (source.kind === "root") return invalid("The root cannot be copied.");
    const body = (await readJson(req)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object") return invalid("The request body is not valid JSON.");
    let parent = this.items.get(source.parentId!)!;
    if (body.parentReference !== undefined) {
      const p = this.resolveParentRef(body.parentReference);
      if (p instanceof Response) return p;
      parent = p;
    }
    let name = source.name;
    if (body.name !== undefined) {
      if (typeof body.name !== "string") return invalid("The name must be a string.");
      const why = invalidGraphName(body.name);
      if (why) return invalid(why);
      name = body.name;
    }
    let conflict: Conflict | null = null;
    if (this.driveType === "business") {
      const c = parseConflict(url.searchParams.get("@microsoft.graph.conflictBehavior") ?? undefined, "fail");
      if (c === null) return invalid("Invalid conflict behavior.");
      conflict = c;
    }
    const token = randomHex(16);
    this.copies.set(token, {
      token,
      sourceId: source.id,
      parentId: parent.id,
      name,
      conflict,
      polls: 0,
      status: "inProgress",
      resourceId: null,
      error: null,
      from: pathOf(this.segsOf(source)),
      to: pathOf([...this.segsOf(parent), name]),
    });
    return new Response(null, { status: 202, headers: { location: `${this.dataOrigin}/__data/monitor/${token}` } });
  }

  private monitor(c: Copy): Response {
    c.polls++;
    if (c.status === "inProgress" && c.polls >= this.copyPolls) this.land(c);
    // By default 202 in every state, as Microsoft's examples: only the body's `status` tells them apart.
    if (c.status === "inProgress") return jsonResponse({ status: "inProgress", percentageComplete: 50 }, 202);
    if (c.status === "completed") {
      if (this.monitorStatus === "303-on-complete") {
        const location = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(this.driveId)}/items/${encodeURIComponent(c.resourceId!)}`;
        return new Response(null, { status: 303, headers: { location } });
      }
      const status = this.monitorStatus === "200" ? 200 : 202;
      return jsonResponse({ status: "completed", resourceId: c.resourceId, percentageComplete: 100 }, status);
    }
    return jsonResponse({ status: "failed", error: c.error }, this.monitorStatus === "200" ? 200 : 202);
  }

  private land(c: Copy): void {
    const fail = (code: string, message: string) => {
      c.status = "failed";
      c.error = { code, message };
    };
    const source = this.items.get(c.sourceId);
    const parent = this.items.get(c.parentId);
    if (!source || !parent) {
      fail("itemNotFound", "The source or the destination folder no longer exists.");
      return;
    }
    for (let p: Item | undefined = parent; p; p = p.parentId === null ? undefined : this.items.get(p.parentId)) {
      if (p.id === source.id) {
        fail("invalidRequest", "A folder cannot be copied into itself.");
        return;
      }
    }
    let name = c.name;
    const existing = this.child(parent, name);
    if (existing) {
      if (c.conflict === "replace") this.remove(existing);
      else if (c.conflict === "rename") name = this.freeName(parent, name);
      else {
        fail("nameAlreadyExists", "The specified item name already exists.");
        return;
      }
    }
    c.status = "completed";
    c.resourceId = this.clone(source, parent, name).id;
  }

  private clone(source: Item, parent: Item, name: string): Item {
    const now = nowSec();
    const copy = this.newItem(parent, name, source.kind, now);
    copy.bytes = source.bytes;
    copy.quickXor = source.quickXor;
    copy.sha256 = source.sha256;
    copy.fsCreated = source.fsCreated;
    copy.fsModified = source.fsModified;
    copy.remote = source.remote === null ? null : { ...source.remote };
    for (const child of this.children(source)) this.clone(child, copy, child.name);
    return copy;
  }

  // ------------------------------------------------------------------ data URLs

  private async data(req: Request, url: URL): Promise<Response> {
    const decoded = decodePath(url.pathname) ?? url.pathname;
    const m = /^\/__data\/(download|upload|monitor)\/([^/]+)$/.exec(url.pathname);
    let key = decoded;
    let item: Item | null = null;
    let session: Session | null = null;
    let copy: Copy | null = null;
    let expiredStatus: number | null = null;
    if (m) {
      const [, kind, token] = m as unknown as [string, string, string];
      if (kind === "download") {
        const id = this.downloads.get(token);
        expiredStatus = this.expiredDownloads.get(token)?.status ?? null;
        item = id === undefined ? null : this.items.get(id) ?? null;
        if (item) key = `/__data/download${pathOf(this.segsOf(item))}`;
      } else if (kind === "upload") {
        session = this.liveSession(token);
        if (session) key = `/__data/upload${session.path}`;
      } else {
        copy = this.copies.get(token) ?? null;
        if (copy) key = `/__data/monitor${copy.to}`;
      }
    }

    let ignoreRange = false;
    const fault = this.faults.take(req.method, key, url.search);
    if (fault) {
      const r = this.faultResponse(req, fault);
      if (r === "ignore-range") ignoreRange = true;
      else return r;
    }
    if (req.headers.has("authorization")) {
      return graphError(401, "unauthenticated", "Pre-authenticated URLs must be requested without an Authorization header.");
    }
    if (!m) return notFound();

    if (m[1] === "download") {
      if (req.method !== "GET" && req.method !== "HEAD") return this.methodNotAllowed();
      if (expiredStatus !== null) {
        return graphError(expiredStatus, expiredStatus === 401 ? "unauthenticated" : "gone", "The download URL has expired.");
      }
      const conditional = this.conditionalRefusal(req);
      if (conditional) return conditional;
      if (!item) return notFound();
      return serveBytes(req, item.bytes, { "content-type": "application/octet-stream", etag: `"{${item.guid}},${item.eVer}"` }, {
        ignoreRange,
        unsatisfiable: () => graphError(416, "invalidRange", "The requested range is not satisfiable."),
      });
    }
    if (m[1] === "upload") {
      if (!session) return graphError(404, "itemNotFound", "The upload session was not found or has expired.");
      if (req.method === "GET") return jsonResponse(this.sessionStatus(session));
      if (req.method === "PUT") return this.uploadFragment(req, session);
      if (req.method === "DELETE") {
        this.sessions.delete(session.token);
        return noContent();
      }
      return this.methodNotAllowed();
    }
    if (!copy) return notFound();
    if (req.method !== "GET") return this.methodNotAllowed();
    return this.monitor(copy);
  }

  // ------------------------------------------------------------------ faults and control

  private faultResponse(req: Request, f: FaultSpec): Response | "ignore-range" {
    if (f.status === 0) networkFailure();
    if (f.status >= 200 && f.status < 300) {
      if (req.method === "GET") return "ignore-range";
      return graphError(f.status, "generalException", "Injected fault.");
    }
    const headers: Record<string, string> = {};
    if (f.retryAfter !== undefined) headers["retry-after"] = String(f.retryAfter);
    else if ((f.status === 429 || f.status === 503) && this.defaultRetryAfter !== null) headers["retry-after"] = String(this.defaultRetryAfter);
    if (f.status === 401) headers["www-authenticate"] = 'Bearer realm="", error="invalid_token"';
    return graphError(f.status, FAULT_CODES[f.status] ?? "injectedFault", "Injected fault.", headers);
  }

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      return jsonResponse(this.dump(url.searchParams.get("prefix") ?? ""));
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (body === null || typeof body !== "object") return badControl("body must be JSON");
    const b = body as Record<string, unknown>;

    if (name === "/__reset") {
      const prefix = b.pathPrefix;
      if (prefix === undefined) {
        if (this.guard && b.all !== true) return badControl(UNSCOPED_RESET);
        this.reset();
      } else if (typeof prefix !== "string") return badControl("pathPrefix must be a string");
      else if (this.guard && !SCOPED_PATH.test(prefix)) return badControl('pathPrefix must start with "/<dir>/"');
      else this.resetUnder(prefix);
      return noContent();
    }
    if (name === "/__fault") {
      const spec = parseFault(body);
      if (!spec) return badControl("expected { method, pathPrefix, status, count, retryAfter?, query? }");
      if (this.guard && !SCOPED_FAULT.test(spec.pathPrefix)) {
        return badControl('pathPrefix must name a top-level folder: "/v1.0/drives/<id>/root:/<dir>/…", "…/root:/<dir>:…" or "/__data/<kind>/<dir>/…"');
      }
      this.faults.add(spec);
      return noContent();
    }
    if (name === "/__mutate") return this.mutate(b);
    if (name === "/__expire-session") {
      const { uploadUrl, pathPrefix } = b;
      if (typeof uploadUrl === "string") {
        const token = /\/__data\/upload\/([^/?#]+)/.exec(uploadUrl)?.[1];
        const s = token === undefined ? undefined : this.sessions.get(token);
        if (!s) return badControl("no such upload session");
        s.expires = 0;
        return noContent();
      }
      if (pathPrefix !== undefined && typeof pathPrefix !== "string") return badControl("pathPrefix must be a string");
      if (pathPrefix === undefined && this.guard) return badControl("send { uploadUrl } or { pathPrefix }");
      if (typeof pathPrefix === "string" && this.guard && !SCOPED_PATH.test(pathPrefix)) return badControl('pathPrefix must start with "/<dir>/"');
      for (const s of this.sessions.values()) if (pathPrefix === undefined || s.path.startsWith(pathPrefix)) s.expires = 0;
      return noContent();
    }
    if (name === "/__expire-download") return this.expireDownload(b);
    return badControl(`unknown control endpoint ${name}`);
  }

  /**
   * `{ url?: <download URL>, path?: "/dir/f", status?: 401 | 410 }`: that download URL (or the
   * current one of the item at `path`) now answers `status` (default 401); the item gets a new one.
   */
  private expireDownload(b: Record<string, unknown>): Response {
    const status = b.status ?? 401;
    if (status !== 401 && status !== 410) return badControl("status must be 401 or 410");
    let item: Item | null = null;
    if (typeof b.url === "string") {
      const token = /\/__data\/download\/([^/?#]+)/.exec(b.url)?.[1];
      const id = token === undefined ? undefined : this.downloads.get(token);
      item = id === undefined ? null : this.items.get(id) ?? null;
    } else if (typeof b.path === "string") {
      if (this.guard && !SCOPED_PATH.test(b.path)) return badControl('path must start with "/<dir>/"');
      const segs = splitRawPath(b.path.split("/").map(encodeURIComponent).join("/"));
      item = segs === null || segs.length === 0 ? null : this.lookup(segs);
    } else return badControl("send { url } or { path }");
    if (item?.kind !== "file") return badControl("no such download URL or file");
    this.expiredDownloads.set(item.dl, { status: status === 410 ? 410 : 401, itemId: item.id });
    this.retoken(item);
    return noContent();
  }

  private async mutate(b: Record<string, unknown>): Promise<Response> {
    if (typeof b.path !== "string") return badControl("expected { path, bytes?, mtime?, kind? }");
    const kindRaw = b.kind ?? "file";
    if (typeof kindRaw !== "string" || !MUTATE_KINDS.includes(kindRaw)) return badControl("kind must be file, folder, remoteItem or package");
    const kind = kindRaw as Kind;
    if (b.bytes !== undefined && typeof b.bytes !== "string") return badControl("bytes must be base64");
    if (kind === "file" && typeof b.bytes !== "string") return badControl("a file needs bytes");
    if (b.mtime !== undefined && typeof b.mtime !== "number") return badControl("mtime must be a number (ms)");
    const tag = b.downloadTag;
    if (tag !== undefined && (kind !== "file" || typeof tag !== "string" || !/^[A-Za-z0-9]{1,16}$/.test(tag))) {
      return badControl("downloadTag must be 1 to 16 letters or digits, on a file");
    }
    const segs = splitRawPath(b.path.split("/").map(encodeURIComponent).join("/"));
    if (segs === null || segs.length === 0) return badControl("path must be /<name>[/<name>…]");
    if (this.guard && !SCOPED_PATH.test(b.path)) return badControl('path must start with "/<dir>/"');
    for (const s of segs) if (invalidGraphName(s)) return badControl(`invalid name: ${s}`);

    const parent = this.ensureFolders(segs.slice(0, -1));
    if (parent instanceof Response) return badControl("a parent in the path is not a folder");
    const name = segs[segs.length - 1]!;
    const bytes = typeof b.bytes === "string" ? fromBase64(b.bytes) : new Uint8Array(0);
    const mtime = typeof b.mtime === "number" ? Math.floor(b.mtime / 1000) * 1000 : undefined;
    let existing = this.child(parent, name);
    if (existing && (existing.kind !== kind || kind !== "file")) {
      if (kind === "folder" && existing.kind === "folder") return noContent();
      this.remove(existing);
      existing = null;
    }
    if (kind === "file") {
      let file = existing;
      if (file) await this.setContent(file, bytes, mtime, afterSec(file.modified));
      else {
        file = await this.newFile(parent, name, bytes);
        if (mtime !== undefined) file.fsModified = mtime;
      }
      if (typeof tag === "string") {
        file.tag = tag;
        this.retoken(file);
      }
      return noContent();
    }
    const item = this.newItem(parent, name, kind, nowSec());
    if (mtime !== undefined) item.fsModified = mtime;
    if (kind === "package") item.bytes = bytes;
    if (kind === "remoteItem") {
      item.bytes = bytes;
      item.remote = {
        id: `REMOTE!${randomHex(4)}`,
        driveId: "remote0drive0123",
        folder: typeof b.bytes !== "string",
        facet: b.facet === true,
      };
    }
    return noContent();
  }

  private resetUnder(prefix: string): void {
    for (const item of [...this.items.values()]) {
      if (!this.items.has(item.id) || item.kind === "root") continue;
      if (`${pathOf(this.segsOf(item))}/`.startsWith(prefix)) this.remove(item);
    }
    for (const [token, s] of this.sessions) if (s.path.startsWith(prefix)) this.sessions.delete(token);
    for (const [token, c] of this.copies) if (c.to.startsWith(prefix) || c.from.startsWith(prefix)) this.copies.delete(token);
    for (const form of [
      `/__data/download${prefix}`,
      `/__data/upload${prefix}`,
      `/__data/monitor${prefix}`,
      `/v1.0/me/drive/root:${prefix}`,
      `/v1.0/drives/${this.driveId}/root:${prefix}`,
      // Faults on the top-level folder itself ("…/root:/dir:…") when the prefix is "/dir/".
      ...(/^\/[^/]+\/$/.test(prefix)
        ? [`/v1.0/me/drive/root:${prefix.slice(0, -1)}:`, `/v1.0/drives/${this.driveId}/root:${prefix.slice(0, -1)}:`]
        : []),
    ]) {
      this.faults.clearUnder(form);
    }
  }

  private dump(prefix: string) {
    const items = [...this.items.values()]
      .filter((it) => it.kind !== "root")
      .map((it) => {
        const json = this.itemJson(it);
        const file = json.file as { hashes?: Record<string, string> } | undefined;
        return {
          path: pathOf(this.segsOf(it)),
          id: it.id,
          kind: it.kind,
          size: this.sizeOf(it),
          eTag: json.eTag as string,
          cTag: json.cTag as string,
          lastModifiedDateTime: iso(it.modified),
          fsLastModifiedDateTime: iso(it.fsModified),
          hashes: file?.hashes ?? null,
        };
      })
      .filter((it) => it.path.startsWith(prefix))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const sessions = [...this.sessions.values()]
      .filter((s) => s.path.startsWith(prefix))
      .map((s) => ({
        path: s.path,
        uploadUrl: this.uploadUrl(s),
        total: s.total,
        received: s.received,
        misaligned: s.misaligned,
        conflictBehavior: s.conflict,
        expirationDateTime: new Date(s.expires).toISOString(),
        expired: Date.now() >= s.expires,
      }));
    const copies = [...this.copies.values()]
      .filter((c) => c.to.startsWith(prefix) || c.from.startsWith(prefix))
      .map((c) => ({
        monitorUrl: `${this.dataOrigin}/__data/monitor/${c.token}`,
        from: c.from,
        to: c.to,
        status: c.status,
        polls: c.polls,
        resourceId: c.resourceId,
      }));
    return { items, sessions, copies };
  }
}

export function createFakeGraph(opts: FakeGraphOptions = {}): FakeServer {
  return new FakeGraph(opts);
}

/**
 * A guarded, callable instance for routing https://graph.microsoft.com and the data origin to
 * (as vitest.worker.config.ts uses the fakes). Task 9 builds its routed singleton with
 * `createRoutedFakeGraph({ isLive: fakeOAuth.isLive })` without editing this file.
 *
 * A routed instance is one drive shared by every test file: control requests are scoped to one
 * top-level folder, but drive-wide values are shared, so a test must not assert on the drive's
 * `quota`, the root's `size` or `folder.childCount`, or the root's children list.
 */
export function createRoutedFakeGraph(opts: Omit<FakeGraphOptions, "guardControl"> = {}): CallableFake {
  return callable(createFakeGraph({ ...opts, guardControl: true }));
}

/** The routed instance with the default token check (any non-empty bearer token). */
export const fakeGraph = createRoutedFakeGraph();
