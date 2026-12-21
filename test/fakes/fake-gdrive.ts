/**
 * In-memory fake Google Drive (API v3, My Drive only), the oracle for the Drive adapter and
 * the Google Docs export code. Written from Google's Drive v3 documentation, not from the
 * adapter. Reached from the Worker under test as https://www.googleapis.com once
 * vitest.worker.config.ts routes that host to the `fakeGdrive` singleton; tests may also create
 * private instances with `createFakeGdrive()` and call `handle` directly (e.g. as an injected
 * fetch).
 *
 * Implemented:
 * - Auth: `Authorization: Bearer <token>` on every API request, upload session URIs included;
 *   missing, or not accepted by `isLive` → 401 `authError` (with `WWW-Authenticate`).
 * - Errors: Drive's JSON `{ error: { code, message, errors: [{ domain, reason, message }] } }`;
 *   the domain is `usageLimits` for rate-limit reasons (`rateLimitExceeded`,
 *   `userRateLimitExceeded`, …), else `global`. Errors on an upload session URI (400, 404, 411)
 *   are plain text, not JSON.
 * - Files: opaque random ids; `root` is an alias of the My Drive root (whose real id is
 *   returned in `parents`); exactly one parent per file; duplicate names allowed; trash is
 *   inherited (`trashed` is true for the contents of a trashed folder, `explicitlyTrashed`
 *   only for the item trashed itself).
 * - Resource fields: kind, id, name, mimeType, parents, createdTime, modifiedTime (RFC 3339 with
 *   ms; moves on content changes and renames, not on moves or trash), version (a string, +1 on
 *   every change), size (a string; none for folders and
 *   shortcuts; for Google-native files the length of their stored bytes, which is NOT the export
 *   size), md5Checksum (real MD5, binary files only), trashed, explicitlyTrashed, description,
 *   shortcutDetails(targetId, targetMimeType). Folders are
 *   `application/vnd.google-apps.folder`, shortcuts `application/vnd.google-apps.shortcut`.
 * - `fields` is honoured everywhere, as partial responses are on Drive: only the selected
 *   fields are returned (`a,b`, `a(b,c)`, `a/b`, `*`); an unknown field → 400. Without `fields`
 *   only Drive's defaults: `kind,id,name,mimeType` for a file, and `kind,incompleteSearch,
 *   nextPageToken,files(kind,id,name,mimeType)` for a list. `nextPageToken` is returned only
 *   when selected. `about.get` without `fields` → 400 `required`.
 * - files.list `GET /drive/v3/files`: `q` with exactly these terms joined by `and`:
 *   `'<id>' in parents` (an unknown id → 404), `name = '<s>'` (case-insensitive, as Drive),
 *   `mimeType = '<s>'` / `!=`, `trashed = true|false`; string escapes `\'` and `\\` only;
 *   anything else → 400 `invalid`. Without a `trashed` term trashed items are listed (Drive's
 *   default). `pageSize` 1–1000 (default 100; capped by the `pageSize` option, as Drive may
 *   return fewer), `pageToken` (bound to its `q` and `orderBy`; an offset, so a change between
 *   pages can shift items), `orderBy` (`folder`, `name`, `name_natural`, `createdTime`,
 *   `modifiedTime`, each optionally `desc`; without it the order is unspecified, as on Drive:
 *   creation order, or newest first with the option `listOrder: "reverse"`), `spaces=drive`,
 *   `corpora=user` (other values → 400: shared drives are not implemented).
 * - files.get `GET /drive/v3/files/<id>`; `?alt=media` serves the bytes (single Range → 206,
 *   unsatisfiable → 416); folders, shortcuts and Google-native files → 403
 *   `fileNotDownloadable`.
 * - files.create `POST /drive/v3/files` (JSON metadata only: a folder, a shortcut, or an empty
 *   file). files.update `PATCH /drive/v3/files/<id>` (name, mimeType, trashed, modifiedTime,
 *   description; `addParents`/`removeParents` query parameters; `parents` or another read-only
 *   field in the body → 403 `fieldNotWritable`; a result with more than one parent → 403
 *   `cannotAddParent`, with none → 403 `cannotRemoveParent`). files.delete
 *   `DELETE /drive/v3/files/<id>` (permanent, 204, folders with their contents). files.copy
 *   `POST /drive/v3/files/<id>/copy` (`name`, `parents`; default: "Copy of <name>" in the same
 *   folder;
 *   folders → 403 `cannotCopyFile`). The root cannot be trashed, moved, renamed or deleted.
 * - files.export `GET /drive/v3/files/<id>/export?mimeType=…` for Docs, Sheets, Slides and
 *   Drawings: returns the bytes set through `/__mutate` `exportBytes`; over `exportLimit`
 *   (default 10 MiB) → 403 `exportSizeLimitExceeded`; not a Docs Editors file → 403
 *   `fileNotExportable`; an unsupported target → 400. (Task 10 owns the export details.)
 * - about.get `GET /drive/v3/about` (user, storageQuota).
 * - Resumable uploads: `POST /upload/drive/v3/files?uploadType=resumable` (create; JSON
 *   metadata) and `PATCH /upload/drive/v3/files/<id>?uploadType=resumable` (content update) →
 *   200 with `Location` = the same URL plus `upload_id` (the initiation's query, `fields`
 *   included, carries over). `X-Upload-Content-Length` fixes the total. `PUT` on the session
 *   URI with `Content-Length` and `Content-Range: bytes a-b/total` (`total` may be `*` before the
 *   final chunk): a non-final chunk whose length is not a multiple of 262,144 → 400; a total
 *   different from an earlier one → 400; a chunk not starting at the stored length (out of
 *   order or a resend) → 308 with the current `Range`, nothing stored; otherwise 308 with
 *   `Range: bytes=0-<n-1>` (no `Range` while nothing is stored), or, for the final chunk, the
 *   file: 200 for a create (201 with the option `createStatus: 201`; Drive documents either),
 *   200 for an update. A `PUT` without `Content-Range` uploads the
 *   whole file. `Content-Range: bytes *` + `/total` (empty body) is a status query: 308, or 200 with
 *   the file once complete (a total of 0 completes an empty file). `DELETE` on the session URI
 *   → 499 and the session is gone. An unknown session, or one older than `sessionLifetimeMs`
 *   (default one week) → 404. An update session commits onto its file id (404 if the file was
 *   deleted meanwhile); a create session always creates a new file, even when the name exists.
 *   Only `uploadType=resumable` is implemented.
 *
 * Control endpoints (no auth); paths in them are Drive paths from the root, "/top/sub/name":
 * - `POST /__reset` — `{ "pathPrefix": "/top/" }` removes the files whose path (plus "/")
 *   starts with it, the upload sessions aimed there and the faults scoped there; `{ "all": true }`
 *   (or, on an unguarded instance, no body) removes everything (the root stays).
 * - `POST /__fault` — FaultSpec (./common.ts) plus optional `reason` (the Drive error reason,
 *   e.g. "userRateLimitExceeded" with status 403; default by status) and optional `path` (a
 *   Drive path prefix: the fault then hits only requests that touch a file under it — the file
 *   in the URL, the parent (and name) in `q`, the parent of a create or copy, `addParents`, or
 *   the target of an upload session — also when that target has been deleted since). `about`
 *   touches no file, so a scoped fault never hits it: fault `about` on a private instance.
 *   With `after: true` (status 0 or >= 400) the request is served first — its effect lands, e.g.
 *   a chunk is stored or a file committed — and then the answer is replaced by the error, or
 *   lost (status 0: `handle` rejects): "committed, answer lost" and "5xx after the bytes landed".
 * - `POST /__mutate` `{ parent, name, mimeType?, bytes?, exportBytes?, modifiedTime?, trashed?,
 *   targetId? }` creates a file out of band — always a new one, also when the name exists.
 *   `parent` is a folder id ("root" allowed) or a path ("/top/sub", folders created as needed).
 *   With `{ id, … }` that file is changed in place instead (new bytes → new md5 and size;
 *   version +1; modifiedTime moves on by at least 1 ms unless given). `bytes`/`exportBytes` are
 *   base64, `modifiedTime` RFC 3339 or ms. Answers `{ id }`.
 * - `POST /__expire-session` `{ uploadId }` — the session answers 404 from now on.
 * - `GET /__dump[?prefix=/top/]` — `{ files: [{ id, path, name, mimeType, parent, size,
 *   md5Checksum, exportSize, version, createdTime, modifiedTime, trashed, explicitlyTrashed }],
 *   sessions: [{ uploadId, kind, fileId, path, received, total }] }`; `sessions` lists only
 *   live (incomplete, unexpired) sessions.
 * Guarded instances (`guardControl: true`; the routed singleton `fakeGdrive` is one, because
 * every test file shares it) answer 400 to an unscoped reset without `{ "all": true }`, to a
 * reset whose `pathPrefix`, a fault whose `path`, or a `/__dump` whose `prefix` does not start
 * with "/<top folder>/" (so a test on the singleton always dumps `?prefix=/<its folder>/`), and
 * to a `/__mutate` aimed outside a top-level folder.
 */
import {
  badControl,
  callable,
  concat,
  decodePath,
  Faults,
  fromBase64,
  jsonResponse,
  md5Hex,
  networkFailure,
  noContent,
  parseFault,
  readJson,
  readSizedBody,
  serveBytes,
  UNSCOPED_RESET,
  type FakeServer,
  type FaultSpec,
} from "./common.js";

export interface FakeGdriveOptions {
  /** Which bearer tokens are accepted (default: any non-empty token). */
  isLive?: (token: string) => boolean;
  /** Largest page the server returns, whatever `pageSize` asks for (default 1000). */
  pageSize?: number;
  /** Largest export, in bytes (default 10 MiB). */
  exportLimit?: number;
  /** Lifetime of an upload session (default one week, as Drive). */
  sessionLifetimeMs?: number;
  /** Refuse control requests that are not scoped to a top-level folder (the singleton is guarded). */
  guardControl?: boolean;
  /** The account `about` reports. */
  user?: { emailAddress: string; permissionId: string; displayName?: string };
  /**
   * Status of a completed resumable **create** (default 200; Drive documents "200 OK or 201
   * Created" and live v3 answers 200). Updates always answer 200.
   */
  createStatus?: 200 | 201;
  /**
   * Order of a `files.list` without `orderBy`, which Drive leaves unspecified: "creation"
   * (default) or "reverse" (newest first), so a test can catch code that relies on an order.
   */
  listOrder?: "creation" | "reverse";
}

const GOOGLE = "application/vnd.google-apps.";
const FOLDER = `${GOOGLE}folder`;
const SHORTCUT = `${GOOGLE}shortcut`;
const OCTET = "application/octet-stream";
const ALIGN = 256 * 1024;
const MAX_PAGE = 1000;
const DEFAULT_PAGE = 100;
const WEEK = 7 * 24 * 3600 * 1000;
/** A Drive path inside one top-level folder: "/<top>/...". */
const SCOPED_PREFIX = /^\/[^/]+\//;

const PDF = "application/pdf";
const EXPORT_FORMATS: Readonly<Record<string, readonly string[]>> = {
  [`${GOOGLE}document`]: [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    PDF,
    "text/plain",
    "application/rtf",
    "application/vnd.oasis.opendocument.text",
    "text/html",
    "application/epub+zip",
    "application/zip",
  ],
  [`${GOOGLE}spreadsheet`]: [
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    PDF,
    "text/csv",
    "text/tab-separated-values",
    "application/x-vnd.oasis.opendocument.spreadsheet",
    "application/zip",
  ],
  [`${GOOGLE}presentation`]: [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    PDF,
    "text/plain",
    "application/vnd.oasis.opendocument.presentation",
  ],
  [`${GOOGLE}drawing`]: [PDF, "image/png", "image/jpeg", "image/svg+xml"],
};

const FAULT_REASONS: Record<number, string> = {
  400: "badRequest",
  401: "authError",
  403: "forbidden",
  404: "notFound",
  429: "rateLimitExceeded",
  500: "internalError",
  502: "badGateway",
  503: "backendError",
  504: "backendError",
};

interface DFile {
  id: string;
  seq: number;
  name: string;
  mimeType: string;
  parent: string | null; // null only for the root
  bytes: Uint8Array;
  md5: string | null;
  exportBytes: Uint8Array | null;
  createdTime: number;
  modifiedTime: number;
  version: number;
  explicitlyTrashed: boolean;
  targetId: string | null;
  description: string | null;
}

interface Session {
  id: string;
  kind: "create" | "update";
  fileId: string | null; // update
  parent: string | null; // create
  name: string | null;
  mimeType: string | null;
  modifiedTime: number | null;
  description: string | null;
  trashed: boolean | null;
  total: number | null;
  chunks: Uint8Array[];
  received: number;
  createdAt: number;
  expired: boolean;
  /** The file resource at completion: a completed session answers with it. */
  done: Record<string, unknown> | null;
  /** The target's path when the session was opened (scoped resets still find it once the target is gone). */
  openedPath: string | null;
}

interface ScopedFault {
  faults: Faults; // holds this one spec, so matching is exactly common.ts's
  left: number;
  scope: string | null;
  reason: string | null;
  /** Serve the request first (its effect lands), then answer the fault instead of the result. */
  after: boolean;
}

type FaultHit = { spec: FaultSpec; reason: string | null; after: boolean };

interface Meta {
  name?: string | undefined;
  mimeType?: string | undefined;
  parents?: string[] | undefined;
  modifiedTime?: number | undefined;
  description?: string | undefined;
  trashed?: boolean | undefined;
  shortcutTarget?: string | undefined;
}

/** A finished error response, thrown from deep inside a handler. */
class Refused {
  readonly res: Response;
  constructor(res: Response) {
    this.res = res;
  }
}

class ControlError extends Error {}

const enc = new TextEncoder();
const iso = (ms: number) => new Date(ms).toISOString();
const isGoogle = (mime: string) => mime.startsWith(GOOGLE);
/**
 * Whether a file reports `size`. Google-native files do (Drive documents a size for "first party
 * editor files"); here it is the length of their stored `bytes`, which is NOT the size of an
 * export: an adapter must never take it for the exported length.
 */
const hasSize = (f: DFile) => f.mimeType !== FOLDER && f.mimeType !== SHORTCUT;

/** Reasons Drive reports under the `usageLimits` domain. */
const USAGE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "quotaExceeded"]);

/** A plain-text error, as the upload endpoint answers for its sessions (not Drive's JSON). */
const plainError = (status: number, message: string) =>
  new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function randomId(prefix: string, n: number): string {
  let s = prefix;
  for (const b of crypto.getRandomValues(new Uint8Array(n))) s += ID_CHARS[b & 63]!;
  return s;
}
let instances = 0;

function driveError(
  status: number,
  reason: string,
  message: string,
  extra: { location?: string; locationType?: string; headers?: Record<string, string> } = {},
): Response {
  const item: Record<string, string> = { domain: USAGE_LIMIT_REASONS.has(reason) ? "usageLimits" : "global", reason, message };
  if (extra.location !== undefined) {
    item.location = extra.location;
    item.locationType = extra.locationType ?? "parameter";
  }
  const res = jsonResponse({ error: { code: status, message, errors: [item] } }, status);
  for (const [k, v] of Object.entries(extra.headers ?? {})) res.headers.set(k, v);
  return res;
}

const refuse = (res: Response) => new Refused(res);
const notFound = (id: string) => refuse(driveError(404, "notFound", `File not found: ${id}.`, { location: "fileId" }));
const invalid = (location: string, message = "Invalid Value") => refuse(driveError(400, "invalid", message, { location }));
const badRequest = (message: string) => refuse(driveError(400, "badRequest", message));
const forbidden = (reason: string, message: string) => refuse(driveError(403, reason, message));
const notWritable = () =>
  forbidden("fieldNotWritable", "The resource body includes fields which are not directly writable.");
const rootRefused = () =>
  forbidden("insufficientFilePermissions", "The user does not have sufficient permissions for this file.");

// ------------------------------------------------------------------ `fields` (partial responses)

/** A field selection: name → sub-selection, or null for the whole value. "*" selects all. */
type Sel = Map<string, Sel | null>;
type Schema = { readonly [k: string]: true | Schema };

const FILE_SCHEMA: Schema = {
  kind: true,
  id: true,
  name: true,
  mimeType: true,
  parents: true,
  createdTime: true,
  modifiedTime: true,
  version: true,
  size: true,
  md5Checksum: true,
  trashed: true,
  explicitlyTrashed: true,
  description: true,
  shortcutDetails: { targetId: true, targetMimeType: true },
};
const LIST_SCHEMA: Schema = { kind: true, nextPageToken: true, incompleteSearch: true, files: FILE_SCHEMA };
const ABOUT_SCHEMA: Schema = {
  kind: true,
  user: { kind: true, displayName: true, emailAddress: true, permissionId: true, me: true },
  storageQuota: { limit: true, usage: true, usageInDrive: true, usageInDriveTrash: true },
};

function mergeSel(sel: Sel, key: string, value: Sel | null): void {
  const cur = sel.get(key);
  if (!sel.has(key)) sel.set(key, value);
  else if (cur === null || cur === undefined || value === null) sel.set(key, null);
  else for (const [k, v] of value) mergeSel(cur, k, v);
}

function insertPath(sel: Sel, path: string[], leaf: Sel | null): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (rest.length === 0) {
    mergeSel(sel, head, leaf);
    return;
  }
  const inner: Sel = new Map();
  insertPath(inner, rest, leaf);
  mergeSel(sel, head, inner);
}

/** Parses `a,b(c,d),e/f,*`; null on a syntax error. */
function parseFields(s: string): Sel | null {
  let i = 0;
  const ws = () => {
    while (s[i] === " ") i++;
  };
  const name = (): string | null => {
    ws();
    const m = /^[A-Za-z0-9_*]+/.exec(s.slice(i));
    if (!m) return null;
    i += m[0].length;
    ws();
    return m[0];
  };
  const list = (sel: Sel): boolean => {
    for (;;) {
      const first = name();
      if (first === null) return false;
      const path = [first];
      while (s[i] === "/") {
        i++;
        const next = name();
        if (next === null) return false;
        path.push(next);
      }
      let sub: Sel | null = null;
      if (s[i] === "(") {
        i++;
        sub = new Map();
        if (!list(sub) || s[i] !== ")") return false;
        i++;
        ws();
      }
      insertPath(sel, path, sub);
      if (s[i] !== ",") return true;
      i++;
    }
  };
  const root: Sel = new Map();
  return list(root) && i === s.length ? root : null;
}

/** The first selected name the schema does not have (or sub-selects a scalar), else null. */
function badField(sel: Sel, schema: Schema, prefix = ""): string | null {
  for (const [k, sub] of sel) {
    if (k === "*") {
      if (sub !== null) return prefix + k;
      continue;
    }
    const s = schema[k];
    if (s === undefined) return prefix + k;
    if (sub === null) continue;
    if (s === true) return prefix + k;
    const bad = badField(sub, s, `${prefix}${k}/`);
    if (bad !== null) return bad;
  }
  return null;
}

function project(v: unknown, sel: Sel): unknown {
  if (Array.isArray(v)) return v.map((x) => project(x, sel));
  if (typeof v !== "object" || v === null || sel.has("*")) return v;
  const obj = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, sub] of sel) {
    const x = obj[k];
    if (x !== undefined) out[k] = sub === null ? x : project(x, sub);
  }
  return out;
}

const DEFAULT_FILE_SEL = parseFields("kind,id,name,mimeType")!;
const DEFAULT_LIST_SEL = parseFields("kind,incompleteSearch,nextPageToken,files(kind,id,name,mimeType)")!;

// ------------------------------------------------------------------ `q`

type Term =
  | { kind: "parent"; id: string }
  | { kind: "name"; value: string }
  | { kind: "mimeType"; value: string; negate: boolean }
  | { kind: "trashed"; value: boolean };

type Tok = { t: "str"; v: string } | { t: "word"; v: string } | { t: "op"; v: string };

function tokenize(q: string): Tok[] | null {
  const out: Tok[] = [];
  let i = 0;
  while (i < q.length) {
    const c = q[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === "'") {
      let v = "";
      i++;
      for (;;) {
        if (i >= q.length) return null;
        const d = q[i]!;
        if (d === "\\") {
          const e = q[i + 1];
          if (e !== "'" && e !== "\\") return null;
          v += e;
          i += 2;
        } else if (d === "'") {
          i++;
          break;
        } else {
          v += d;
          i++;
        }
      }
      out.push({ t: "str", v });
    } else if (c === "=") {
      out.push({ t: "op", v: "=" });
      i++;
    } else if (c === "!" && q[i + 1] === "=") {
      out.push({ t: "op", v: "!=" });
      i += 2;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(q.slice(i));
      if (!m) return null;
      out.push({ t: "word", v: m[0] });
      i += m[0].length;
    }
  }
  return out;
}

/** The terms of a `q` this fake implements, or null for anything else. */
function parseQuery(q: string): Term[] | null {
  const toks = tokenize(q);
  if (toks === null) return null;
  if (toks.length === 0) return [];
  const isWord = (k: number, w: string, anyCase = false) => {
    const t = toks[k];
    return t?.t === "word" && (anyCase ? t.v.toLowerCase() === w : t.v === w);
  };
  const terms: Term[] = [];
  let i = 0;
  for (;;) {
    const a = toks[i];
    const b = toks[i + 1];
    const c = toks[i + 2];
    if (a?.t === "str" && isWord(i + 1, "in", true) && isWord(i + 2, "parents")) {
      terms.push({ kind: "parent", id: a.v });
    } else if (isWord(i, "name") && b?.t === "op" && b.v === "=" && c?.t === "str") {
      terms.push({ kind: "name", value: c.v });
    } else if (isWord(i, "mimeType") && b?.t === "op" && c?.t === "str") {
      terms.push({ kind: "mimeType", value: c.v, negate: b.v === "!=" });
    } else if (isWord(i, "trashed") && b?.t === "op" && b.v === "=" && c?.t === "word" && (c.v === "true" || c.v === "false")) {
      terms.push({ kind: "trashed", value: c.v === "true" });
    } else {
      return null;
    }
    i += 3;
    if (i === toks.length) return terms;
    if (!isWord(i, "and", true)) return null;
    i++;
  }
}

function nameCompare(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

const splitIds = (v: string | null) => (v === null ? [] : v.split(",").map((s) => s.trim()).filter((s) => s !== ""));

// ------------------------------------------------------------------ the server

class FakeGdrive implements FakeServer {
  private files = new Map<string, DFile>();
  private sessions = new Map<string, Session>();
  private faults: ScopedFault[] = [];
  private seq = 0;
  private readonly root: DFile;
  private readonly isLive: (token: string) => boolean;
  private readonly maxPage: number;
  private readonly exportLimit: number;
  private readonly lifetime: number;
  private readonly guard: boolean;
  private readonly createStatus: 200 | 201;
  private readonly listOrder: "creation" | "reverse";
  private readonly user: { emailAddress: string; permissionId: string; displayName: string };

  constructor(opts: FakeGdriveOptions) {
    this.isLive = opts.isLive ?? ((t) => t.length > 0);
    this.maxPage = opts.pageSize ?? MAX_PAGE;
    this.exportLimit = opts.exportLimit ?? 10 * 1024 * 1024;
    this.lifetime = opts.sessionLifetimeMs ?? WEEK;
    this.guard = opts.guardControl ?? false;
    this.createStatus = opts.createStatus ?? 200;
    this.listOrder = opts.listOrder ?? "creation";
    this.user = {
      emailAddress: opts.user?.emailAddress ?? "fake.user@example.com",
      permissionId: opts.user?.permissionId ?? "00000000000000000001",
      displayName: opts.user?.displayName ?? "Fake User",
    };
    const now = Date.now();
    this.root = {
      // Not random: the routed singleton is built at import time, and workerd forbids random
      // values in global scope. Distinct per instance all the same.
      id: `0AFakeRoot${String(++instances).padStart(9, "0")}`,
      seq: this.seq++,
      name: "My Drive",
      mimeType: FOLDER,
      parent: null,
      bytes: new Uint8Array(0),
      md5: null,
      exportBytes: null,
      createdTime: now,
      modifiedTime: now,
      version: 1,
      explicitlyTrashed: false,
      targetId: null,
      description: null,
    };
    this.files.set(this.root.id, this.root);
  }

  reset(): void {
    this.files = new Map([[this.root.id, this.root]]);
    this.sessions.clear();
    this.faults = [];
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__")) return this.control(req, url);
    const path = decodePath(url.pathname);
    if (path === null) return driveError(400, "badRequest", "Malformed path.");

    let ignoreRange = false;
    let after: FaultHit | null = null;
    if (this.faults.length > 0) {
      const touched = this.faults.some((f) => f.scope !== null) ? await this.touched(req, url, path) : [];
      const hit = this.takeFault(req.method, path, url.search, touched);
      if (hit?.after) after = hit;
      else if (hit) {
        const r = this.faultResponse(req, hit.spec, hit.reason);
        if (r === "ignore-range") ignoreRange = true;
        else return r;
      }
    }
    const res = await this.serve(req, url, path, ignoreRange);
    if (after === null) return res;
    // An `after` fault: the request took effect, but its answer is lost (status 0) or replaced.
    await res.body?.cancel();
    if (after.spec.status === 0) networkFailure();
    return this.faultResponse(req, after.spec, after.reason) as Response; // `after` faults are 0 or >= 400
  }

  /** Auth, then the API. */
  private async serve(req: Request, url: URL, path: string, ignoreRange: boolean): Promise<Response> {
    const auth = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization")?.trim() ?? "");
    if (!auth || !this.isLive(auth[1]!)) {
      return driveError(401, "authError", "Invalid Credentials", {
        location: "Authorization",
        locationType: "header",
        headers: { "www-authenticate": 'Bearer realm="https://accounts.google.com/"' },
      });
    }
    try {
      return await this.route(req, url, path, ignoreRange);
    } catch (e) {
      if (e instanceof Refused) return e.res;
      throw e;
    }
  }

  private async route(req: Request, url: URL, path: string, ignoreRange: boolean): Promise<Response> {
    const m = req.method;
    if (path === "/drive/v3/about" && m === "GET") return this.about(url);
    if (path === "/drive/v3/files") {
      if (m === "GET") return this.list(url);
      if (m === "POST") return this.create(req, url);
    }
    let x = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (x) {
      if (m === "GET") return this.get(req, url, x[1]!, ignoreRange);
      if (m === "PATCH") return this.update(req, url, x[1]!);
      if (m === "DELETE") return this.remove(x[1]!);
    }
    x = /^\/drive\/v3\/files\/([^/]+)\/copy$/.exec(path);
    if (x && m === "POST") return this.copy(req, url, x[1]!);
    x = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(path);
    if (x && m === "GET") return this.exportFile(url, x[1]!);
    x = /^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/.exec(path);
    if (x) return this.upload(req, url, x[1] ?? null);
    return driveError(404, "notFound", "Not Found");
  }

  // ------------------------------------------------------------------ helpers

  private alias(id: string): string {
    return id === "root" ? this.root.id : id;
  }

  private byId(id: string): DFile {
    const f = this.files.get(this.alias(id));
    if (!f) throw notFound(id);
    return f;
  }

  private isTrashed(f: DFile): boolean {
    for (let cur: DFile | undefined = f; cur; cur = cur.parent === null ? undefined : this.files.get(cur.parent)) {
      if (cur.explicitlyTrashed) return true;
    }
    return false;
  }

  /** "/a/b/name" ("" for the root), or null when the chain is broken. */
  private pathOf(f: DFile): string | null {
    const names: string[] = [];
    let cur: DFile = f;
    while (cur.parent !== null) {
      names.unshift(cur.name);
      const up = this.files.get(cur.parent);
      if (!up) return null;
      cur = up;
    }
    return names.length === 0 ? "" : `/${names.join("/")}`;
  }

  private pathOfId(id: string): string | null {
    const f = this.files.get(this.alias(id));
    return f ? this.pathOf(f) : null;
  }

  /** True when `id` is `ancestor` or lies inside it. */
  private isWithin(id: string, ancestor: string): boolean {
    for (let cur = this.files.get(id); cur; cur = cur.parent === null ? undefined : this.files.get(cur.parent)) {
      if (cur.id === ancestor) return true;
    }
    return false;
  }

  private resource(f: DFile): Record<string, unknown> {
    const r: Record<string, unknown> = { kind: "drive#file", id: f.id, name: f.name, mimeType: f.mimeType };
    if (f.parent !== null) r.parents = [f.parent];
    r.createdTime = iso(f.createdTime);
    r.modifiedTime = iso(f.modifiedTime);
    r.version = String(f.version);
    if (hasSize(f)) r.size = String(f.bytes.length);
    if (f.md5 !== null) r.md5Checksum = f.md5;
    r.trashed = this.isTrashed(f);
    r.explicitlyTrashed = f.explicitlyTrashed;
    if (f.description !== null) r.description = f.description;
    if (f.mimeType === SHORTCUT && f.targetId !== null) {
      const t = this.files.get(f.targetId);
      r.shortcutDetails = t ? { targetId: f.targetId, targetMimeType: t.mimeType } : { targetId: f.targetId };
    }
    return r;
  }

  private newFile(p: {
    parent: string;
    name: string;
    mimeType: string;
    bytes?: Uint8Array | undefined;
    exportBytes?: Uint8Array | null | undefined;
    modifiedTime?: number | undefined;
    targetId?: string | null | undefined;
    description?: string | null | undefined;
    explicitlyTrashed?: boolean | undefined;
  }): DFile {
    const now = Date.now();
    const bytes = p.mimeType === FOLDER || p.mimeType === SHORTCUT ? new Uint8Array(0) : (p.bytes ?? new Uint8Array(0));
    const f: DFile = {
      id: randomId("1", 32),
      seq: this.seq++,
      name: p.name,
      mimeType: p.mimeType,
      parent: p.parent,
      bytes,
      md5: isGoogle(p.mimeType) ? null : md5Hex(bytes),
      exportBytes: p.exportBytes ?? null,
      createdTime: now,
      modifiedTime: p.modifiedTime ?? now,
      version: 1,
      explicitlyTrashed: p.explicitlyTrashed ?? false,
      targetId: p.targetId ?? null,
      description: p.description ?? null,
    };
    this.files.set(f.id, f);
    return f;
  }

  /** The `fields` selection of this request, validated against `schema`. */
  private selection(url: URL, schema: Schema, fallback: Sel | "required"): Sel {
    const raw = url.searchParams.get("fields")?.trim() ?? "";
    if (raw === "") {
      if (fallback === "required") {
        throw refuse(driveError(400, "required", "The 'fields' parameter is required for this method.", { location: "fields" }));
      }
      return fallback;
    }
    const sel = parseFields(raw);
    const bad = sel === null ? raw : badField(sel, schema);
    if (sel === null || bad !== null) {
      throw refuse(driveError(400, "invalidParameter", `Invalid field selection ${bad}`, { location: "fields" }));
    }
    return sel;
  }

  /** Request metadata (JSON); read-only fields → 403 fieldNotWritable, unknown ones → 400. */
  private async metadata(req: Request, mode: "create" | "update"): Promise<Meta> {
    const text = await req.text();
    if (text.trim() === "") return {};
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw badRequest("Invalid JSON payload received.");
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw badRequest("Invalid JSON payload received.");
    const meta: Meta = {};
    const str = (k: string, v: unknown): string => {
      if (typeof v !== "string") throw badRequest(`Invalid value at '${k}'.`);
      return v;
    };
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      switch (k) {
        case "name":
          meta.name = str(k, v);
          break;
        case "mimeType":
          meta.mimeType = str(k, v);
          break;
        case "description":
          meta.description = str(k, v);
          break;
        case "modifiedTime": {
          const t = Date.parse(str(k, v));
          if (Number.isNaN(t)) throw invalid("modifiedTime");
          meta.modifiedTime = t;
          break;
        }
        case "trashed":
          if (typeof v !== "boolean") throw badRequest("Invalid value at 'trashed'.");
          meta.trashed = v;
          break;
        case "starred":
          break; // accepted and ignored
        case "parents":
          if (mode === "update") throw notWritable();
          if (!Array.isArray(v) || !v.every((p) => typeof p === "string")) throw badRequest("Invalid value at 'parents'.");
          meta.parents = v as string[];
          break;
        case "shortcutDetails": {
          if (mode === "update") throw notWritable();
          const t = (v as { targetId?: unknown } | null)?.targetId;
          if (typeof t !== "string") throw badRequest("Invalid value at 'shortcutDetails'.");
          meta.shortcutTarget = t;
          break;
        }
        case "kind":
        case "id":
        case "size":
        case "md5Checksum":
        case "version":
        case "createdTime":
        case "explicitlyTrashed":
          throw notWritable();
        default:
          throw badRequest(`Invalid JSON payload received. Unknown name "${k}".`);
      }
    }
    return meta;
  }

  /** The one folder a new file goes into (root by default). */
  private parentFor(parents: string[] | undefined): DFile {
    if (parents === undefined || parents.length === 0) return this.root;
    if (parents.length > 1) throw forbidden("cannotAddParent", "Increasing the number of parents is not allowed.");
    const p = this.byId(parents[0]!);
    if (p.mimeType !== FOLDER) throw badRequest("The parent is not a folder.");
    return p;
  }

  /** Where a session writes: its target's path now, or (target gone) the path it had when opened. */
  private sessionPath(s: Session): string | null {
    return this.targetPath(s.kind, s.fileId, s.parent, s.name) ?? s.openedPath;
  }

  private targetPath(kind: "create" | "update", fileId: string | null, parent: string | null, name: string | null): string | null {
    if (kind === "update") return fileId === null ? null : this.pathOfId(fileId);
    const p = parent === null ? null : this.pathOfId(parent);
    return p === null ? null : `${p}/${name ?? "Untitled"}`;
  }

  private isExpired(s: Session): boolean {
    return s.expired || Date.now() - s.createdAt > this.lifetime;
  }

  // ------------------------------------------------------------------ faults and control

  /** The Drive paths a request touches, for scoped faults. */
  private async touched(req: Request, url: URL, path: string): Promise<string[]> {
    const out: string[] = [];
    const add = (p: string | null) => {
      if (p !== null) out.push(p);
    };
    const m = /^\/(?:upload\/)?drive\/v3\/files\/([^/]+)/.exec(path);
    if (m) add(this.pathOfId(m[1]!));
    const sp = url.searchParams;
    const sid = sp.get("upload_id");
    const s = sid === null ? undefined : this.sessions.get(sid);
    if (s) add(this.sessionPath(s));
    const terms = parseQuery(sp.get("q") ?? "") ?? [];
    const name = terms.find((t): t is { kind: "name"; value: string } => t.kind === "name");
    for (const t of terms) {
      if (t.kind !== "parent") continue;
      const p = this.pathOfId(t.id);
      add(p);
      if (p !== null && name) add(`${p}/${name.value}`);
    }
    for (const id of splitIds(sp.get("addParents"))) add(this.pathOfId(id));
    if ((req.method === "POST" || req.method === "PATCH") && sid === null) {
      try {
        const meta = JSON.parse(await req.clone().text()) as { name?: unknown; parents?: unknown };
        const n = typeof meta.name === "string" ? meta.name : "";
        const parent = Array.isArray(meta.parents) && typeof meta.parents[0] === "string" ? meta.parents[0] : null;
        if (parent !== null) {
          const p = this.pathOfId(parent);
          if (p !== null) add(`${p}/${n}`);
        } else if (path === "/drive/v3/files" || path === "/upload/drive/v3/files") {
          add(`/${n}`);
        }
      } catch {
        // no JSON body
      }
    }
    return out;
  }

  private takeFault(method: string, path: string, search: string, touched: string[]): FaultHit | null {
    for (const e of this.faults) {
      const scope = e.scope;
      if (scope !== null && !touched.some((t) => `${t}/`.startsWith(scope))) continue;
      const spec = e.faults.take(method, path, search);
      if (!spec) continue;
      e.left--;
      this.faults = this.faults.filter((x) => x.left > 0);
      return { spec, reason: e.reason, after: e.after };
    }
    return null;
  }

  private faultResponse(req: Request, f: FaultSpec, reason: string | null): Response | "ignore-range" {
    if (f.status === 0) networkFailure();
    if (f.status >= 200 && f.status < 300) {
      if (req.method === "GET") return "ignore-range";
      if (f.status === 204 || f.status === 205) return new Response(null, { status: f.status });
      const message = "Injected fault.";
      return jsonResponse({ error: { code: 500, message, errors: [{ domain: "global", reason: "backendError", message }] } }, f.status);
    }
    const headers: Record<string, string> = {};
    if (f.retryAfter !== undefined) headers["retry-after"] = String(f.retryAfter);
    return driveError(f.status, reason ?? FAULT_REASONS[f.status] ?? "injectedFault", "Injected fault.", { headers });
  }

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      const prefix = url.searchParams.get("prefix") ?? "";
      if (this.guard && !SCOPED_PREFIX.test(prefix)) return badControl('a guarded fake dumps one top-level folder: ?prefix=/<top folder>/');
      return jsonResponse(this.dump(prefix));
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return badControl("body must be a JSON object");
    const b = body as Record<string, unknown>;
    switch (name) {
      case "/__reset": {
        const prefix = b.pathPrefix;
        if (prefix === undefined) {
          if (this.guard && b.all !== true) return badControl(UNSCOPED_RESET);
          this.reset();
        } else if (typeof prefix !== "string") return badControl("pathPrefix must be a string");
        else if (this.guard && !SCOPED_PREFIX.test(prefix)) return badControl('pathPrefix must start with "/<top folder>/"');
        else this.resetUnder(prefix);
        return noContent();
      }
      case "/__fault": {
        const spec = parseFault(b);
        const scope = typeof b.path === "string" ? b.path : null;
        const reason = typeof b.reason === "string" ? b.reason : null;
        const after = b.after === true;
        if (
          !spec ||
          (b.path !== undefined && scope === null) ||
          (b.reason !== undefined && reason === null) ||
          (b.after !== undefined && typeof b.after !== "boolean")
        ) {
          return badControl("expected { method, pathPrefix, status, count, retryAfter?, query?, reason?, path?, after? }");
        }
        if (after && spec.status !== 0 && spec.status < 400) return badControl("an after fault needs status 0 or >= 400");
        if (this.guard && (scope === null || !SCOPED_PREFIX.test(scope))) {
          return badControl('a guarded fake needs a fault "path" starting with "/<top folder>/"');
        }
        const faults = new Faults();
        faults.add(spec);
        if (spec.count > 0) this.faults.push({ faults, left: spec.count, scope, reason, after });
        return noContent();
      }
      case "/__mutate":
        try {
          return jsonResponse({ id: this.mutate(b) });
        } catch (e) {
          if (e instanceof ControlError) return badControl(e.message);
          throw e;
        }
      case "/__expire-session": {
        const s = typeof b.uploadId === "string" ? this.sessions.get(b.uploadId) : undefined;
        if (!s) return badControl("expected { uploadId } of a known session");
        s.expired = true;
        return noContent();
      }
      default:
        return badControl(`unknown control endpoint ${name}`);
    }
  }

  private resetUnder(prefix: string): void {
    const under = (p: string | null) => p !== null && `${p}/`.startsWith(prefix);
    const doomedSessions = [...this.sessions.values()].filter((s) => under(this.sessionPath(s))).map((s) => s.id);
    const doomed = [...this.files.values()].filter((f) => f !== this.root && under(this.pathOf(f))).map((f) => f.id);
    for (const id of doomed) this.files.delete(id);
    for (const id of doomedSessions) this.sessions.delete(id);
    this.faults = this.faults.filter((e) => e.scope === null || !e.scope.startsWith(prefix));
  }

  private dump(prefix: string) {
    const under = (p: string) => prefix === "" || `${p}/`.startsWith(prefix);
    const files = [...this.files.values()]
      .filter((f) => f !== this.root)
      .map((f) => ({ f, path: this.pathOf(f) ?? "" }))
      .filter(({ path }) => under(path))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.f.seq - b.f.seq))
      .map(({ f, path }) => ({
        id: f.id,
        path,
        name: f.name,
        mimeType: f.mimeType,
        parent: f.parent,
        size: hasSize(f) ? f.bytes.length : null,
        md5Checksum: f.md5,
        exportSize: f.exportBytes === null ? null : f.exportBytes.length,
        version: f.version,
        createdTime: iso(f.createdTime),
        modifiedTime: iso(f.modifiedTime),
        trashed: this.isTrashed(f),
        explicitlyTrashed: f.explicitlyTrashed,
      }));
    const sessions = [...this.sessions.values()]
      .filter((s) => s.done === null && !this.isExpired(s))
      .map((s) => ({ s, path: this.sessionPath(s) }))
      .filter(({ path }) => prefix === "" || (path !== null && under(path)))
      .map(({ s, path }) => ({ uploadId: s.id, kind: s.kind, fileId: s.fileId, path, received: s.received, total: s.total }));
    return { files, sessions };
  }

  /** A folder by path from the root, creating missing folders; ambiguous → ControlError. */
  private mkdirs(path: string): DFile {
    let cur = this.root;
    for (const seg of path.split("/").filter((s) => s !== "")) {
      const hits = [...this.files.values()].filter((f) => f.parent === cur.id && f.mimeType === FOLDER && f.name === seg && !f.explicitlyTrashed);
      if (hits.length > 1) throw new ControlError(`ambiguous parent path: two folders named ${seg}`);
      cur = hits[0] ?? this.newFile({ parent: cur.id, name: seg, mimeType: FOLDER });
    }
    return cur;
  }

  private mutate(b: Record<string, unknown>): string {
    const str = (k: string): string | undefined => {
      const v = b[k];
      if (v === undefined) return undefined;
      if (typeof v !== "string") throw new ControlError(`${k} must be a string`);
      return v;
    };
    const decode = (k: string): Uint8Array | undefined => {
      const v = str(k);
      if (v === undefined) return undefined;
      try {
        return fromBase64(v);
      } catch {
        throw new ControlError(`${k} must be base64`);
      }
    };
    const name = str("name");
    const mimeType = str("mimeType");
    const targetId = str("targetId");
    const bytes = decode("bytes");
    const exportBytes = decode("exportBytes");
    let trashed: boolean | undefined;
    if (b.trashed !== undefined) {
      if (typeof b.trashed !== "boolean") throw new ControlError("trashed must be a boolean");
      trashed = b.trashed;
    }
    let modifiedTime: number | undefined;
    if (typeof b.modifiedTime === "number") modifiedTime = b.modifiedTime;
    else if (typeof b.modifiedTime === "string") modifiedTime = Date.parse(b.modifiedTime);
    else if (b.modifiedTime !== undefined) throw new ControlError("modifiedTime must be RFC 3339 or ms");
    if (modifiedTime !== undefined && Number.isNaN(modifiedTime)) throw new ControlError("modifiedTime must be RFC 3339 or ms");
    if (targetId !== undefined && !this.files.has(targetId)) throw new ControlError("targetId is not a known file");
    const scoped = (p: string | null) => !this.guard || (p !== null && SCOPED_PREFIX.test(p));

    const id = str("id");
    if (id !== undefined) {
      const f = this.files.get(id);
      if (!f || f === this.root) throw new ControlError("id is not a known file");
      if (!scoped(this.pathOf(f))) throw new ControlError("a guarded fake changes files inside a top-level folder only");
      if (name !== undefined) f.name = name;
      if (mimeType !== undefined) f.mimeType = mimeType;
      if (bytes !== undefined && hasSize(f)) f.bytes = bytes;
      f.md5 = isGoogle(f.mimeType) ? null : md5Hex(f.bytes);
      if (exportBytes !== undefined) f.exportBytes = exportBytes;
      if (targetId !== undefined) f.targetId = targetId;
      if (trashed !== undefined) f.explicitlyTrashed = trashed;
      f.modifiedTime = modifiedTime ?? Math.max(Date.now(), f.modifiedTime + 1);
      f.version++;
      return f.id;
    }

    const parent = str("parent");
    if (name === undefined || name === "" || parent === undefined) throw new ControlError("expected { parent, name } or { id }");
    const mime = mimeType ?? OCTET;
    if (mime === SHORTCUT && targetId === undefined) throw new ControlError("a shortcut needs targetId");
    let dir: DFile | undefined;
    if (parent === "" || parent.startsWith("/")) {
      const norm = parent.replace(/\/+$/, "");
      if (!scoped(`${norm}/${name}`)) throw new ControlError("a guarded fake creates files inside a top-level folder only");
      dir = this.mkdirs(norm);
    } else {
      dir = this.files.get(this.alias(parent));
      if (dir && !scoped(`${this.pathOf(dir) ?? ""}/${name}`)) {
        throw new ControlError("a guarded fake creates files inside a top-level folder only");
      }
    }
    if (!dir || dir.mimeType !== FOLDER) throw new ControlError("parent is not a folder");
    return this.newFile({
      parent: dir.id,
      name,
      mimeType: mime,
      bytes,
      exportBytes,
      modifiedTime,
      targetId,
      explicitlyTrashed: trashed,
    }).id;
  }

  // ------------------------------------------------------------------ metadata operations

  private about(url: URL): Response {
    const sel = this.selection(url, ABOUT_SCHEMA, "required");
    let usage = 0;
    let trash = 0;
    for (const f of this.files.values()) {
      if (!hasSize(f)) continue;
      usage += f.bytes.length;
      if (this.isTrashed(f)) trash += f.bytes.length;
    }
    const body = {
      kind: "drive#about",
      user: { kind: "drive#user", me: true, ...this.user },
      storageQuota: {
        limit: String(15 * 1024 ** 3),
        usage: String(usage),
        usageInDrive: String(usage),
        usageInDriveTrash: String(trash),
      },
    };
    return jsonResponse(project(body, sel));
  }

  private compileQuery(q: string): (f: DFile) => boolean {
    const terms = parseQuery(q);
    if (terms === null) throw invalid("q");
    const checks = terms.map((t): ((f: DFile) => boolean) => {
      switch (t.kind) {
        case "parent": {
          const p = this.byId(t.id);
          return (f) => f.parent === p.id;
        }
        case "name": {
          const v = t.value.toLowerCase();
          return (f) => f.name.toLowerCase() === v;
        }
        case "mimeType":
          return (f) => (f.mimeType === t.value) !== t.negate;
        case "trashed":
          return (f) => this.isTrashed(f) === t.value;
      }
      // Unreachable: parseQuery returns only the four kinds above.
      throw invalid("q");
    });
    return (f) => checks.every((c) => c(f));
  }

  private compileOrder(orderBy: string): (a: DFile, b: DFile) => number {
    const keys = orderBy.split(",").map((k) => k.trim()).filter((k) => k !== "");
    const cmps = keys.map((k): ((a: DFile, b: DFile) => number) => {
      const m = /^(folder|name|name_natural|createdTime|modifiedTime)(?:\s+(asc|desc))?$/.exec(k);
      if (!m) throw invalid("orderBy", `Invalid sorting key: ${k}`);
      const sign = m[2] === "desc" ? -1 : 1;
      switch (m[1]) {
        case "folder":
          return (a, b) => sign * (Number(b.mimeType === FOLDER) - Number(a.mimeType === FOLDER));
        case "createdTime":
          return (a, b) => sign * (a.createdTime - b.createdTime);
        case "modifiedTime":
          return (a, b) => sign * (a.modifiedTime - b.modifiedTime);
        default:
          return (a, b) => sign * nameCompare(a.name, b.name);
      }
    });
    return (a, b) => {
      for (const c of cmps) {
        const r = c(a, b);
        if (r !== 0) return r;
      }
      return this.listOrder === "reverse" ? b.seq - a.seq : a.seq - b.seq;
    };
  }

  private list(url: URL): Response {
    const sp = url.searchParams;
    const sel = this.selection(url, LIST_SCHEMA, DEFAULT_LIST_SEL);
    const spaces = sp.get("spaces");
    if (spaces?.split(",").some((s) => s.trim() !== "drive")) {
      throw badRequest("fake: only spaces=drive is implemented");
    }
    const corpora = sp.get("corpora");
    if ((corpora !== null && corpora !== "user") || sp.has("driveId") || sp.get("includeItemsFromAllDrives") === "true") {
      throw badRequest("fake: only corpora=user (My Drive) is implemented");
    }
    let size = DEFAULT_PAGE;
    const sizeRaw = sp.get("pageSize");
    if (sizeRaw !== null) {
      if (!/^\d+$/.test(sizeRaw) || Number(sizeRaw) < 1 || Number(sizeRaw) > MAX_PAGE) {
        throw invalid("pageSize", `Invalid value '${sizeRaw}'. Values must be within the range: [1, 1000]`);
      }
      size = Number(sizeRaw);
    }
    size = Math.min(size, this.maxPage);
    const q = sp.get("q") ?? "";
    const orderBy = sp.get("orderBy") ?? "";
    const filter = this.compileQuery(q);
    const order = this.compileOrder(orderBy);
    const all = [...this.files.values()].filter((f) => f !== this.root && filter(f)).sort(order);

    const bound = md5Hex(enc.encode(`${q}\n${orderBy}`)).slice(0, 12);
    let offset = 0;
    const token = sp.get("pageToken");
    if (token !== null) {
      let t: { o?: unknown; h?: unknown };
      try {
        t = JSON.parse(atob(token)) as { o?: unknown; h?: unknown };
      } catch {
        throw invalid("pageToken");
      }
      if (typeof t.o !== "number" || !Number.isInteger(t.o) || t.o < 0 || t.h !== bound) throw invalid("pageToken");
      offset = t.o;
    }
    const body: Record<string, unknown> = { kind: "drive#fileList", incompleteSearch: false };
    if (offset + size < all.length) body.nextPageToken = btoa(JSON.stringify({ o: offset + size, h: bound }));
    body.files = all.slice(offset, offset + size).map((f) => this.resource(f));
    return jsonResponse(project(body, sel));
  }

  private get(req: Request, url: URL, id: string, ignoreRange: boolean): Response {
    const f = this.byId(id);
    const alt = url.searchParams.get("alt") ?? "json";
    if (alt === "media") {
      if (isGoogle(f.mimeType)) {
        throw forbidden(
          "fileNotDownloadable",
          "Only files with binary content can be downloaded. Use Export with Docs Editors files.",
        );
      }
      return serveBytes(req, f.bytes, { "content-type": f.mimeType }, {
        ignoreRange,
        unsatisfiable: () => driveError(416, "requestedRangeNotSatisfiable", "Request range not satisfiable"),
      });
    }
    if (alt !== "json") throw invalid("alt");
    return jsonResponse(project(this.resource(f), this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL)));
  }

  private async create(req: Request, url: URL): Promise<Response> {
    if (url.searchParams.has("uploadType")) throw badRequest("fake: media uploads go to /upload/drive/v3/files");
    const sel = this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL);
    const meta = await this.metadata(req, "create");
    const parent = this.parentFor(meta.parents);
    const mimeType = meta.mimeType ?? OCTET;
    if (mimeType === SHORTCUT) {
      if (meta.shortcutTarget === undefined) throw badRequest("A shortcut needs shortcutDetails.targetId.");
      this.byId(meta.shortcutTarget);
    } else if (meta.shortcutTarget !== undefined) {
      throw badRequest("shortcutDetails is only allowed on shortcuts.");
    }
    const f = this.newFile({
      parent: parent.id,
      name: meta.name ?? "Untitled",
      mimeType,
      modifiedTime: meta.modifiedTime,
      targetId: meta.shortcutTarget === undefined ? null : this.alias(meta.shortcutTarget),
      description: meta.description,
      explicitlyTrashed: meta.trashed,
    });
    return jsonResponse(project(this.resource(f), sel));
  }

  private async update(req: Request, url: URL, id: string): Promise<Response> {
    const f = this.byId(id);
    const sel = this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL);
    const meta = await this.metadata(req, "update");
    const add = splitIds(url.searchParams.get("addParents"));
    const remove = splitIds(url.searchParams.get("removeParents"));
    if (f === this.root && (add.length > 0 || remove.length > 0 || meta.trashed !== undefined || meta.name !== undefined)) {
      throw rootRefused();
    }
    let parent = f.parent;
    if (add.length > 0 || remove.length > 0) {
      const set = new Set<string>(f.parent === null ? [] : [f.parent]);
      for (const r of remove) set.delete(this.alias(r));
      for (const a of add) {
        const p = this.byId(a);
        if (p.mimeType !== FOLDER) throw badRequest("The parent is not a folder.");
        set.add(p.id);
      }
      if (set.size > 1) throw forbidden("cannotAddParent", "Increasing the number of parents is not allowed.");
      const next = [...set][0];
      if (next === undefined) throw forbidden("cannotRemoveParent", "A file must keep exactly one parent.");
      if (this.isWithin(next, f.id)) throw badRequest("A folder cannot be moved into itself or one of its descendants.");
      parent = next;
    }
    if (meta.mimeType !== undefined && meta.mimeType !== f.mimeType && (isGoogle(meta.mimeType) || isGoogle(f.mimeType))) {
      throw badRequest("fake: the type of a folder, shortcut or Google file cannot be changed");
    }
    const renamed = meta.name !== undefined && meta.name !== f.name;
    f.parent = parent;
    if (meta.name !== undefined) f.name = meta.name;
    if (meta.mimeType !== undefined) f.mimeType = meta.mimeType;
    if (meta.description !== undefined) f.description = meta.description;
    if (meta.trashed !== undefined) f.explicitlyTrashed = meta.trashed;
    if (meta.modifiedTime !== undefined) f.modifiedTime = meta.modifiedTime;
    else if (renamed) f.modifiedTime = Math.max(Date.now(), f.modifiedTime + 1); // a rename is a modification
    f.version++;
    return jsonResponse(project(this.resource(f), sel));
  }

  private remove(id: string): Response {
    const f = this.byId(id);
    if (f === this.root) throw rootRefused();
    const doomed = [...this.files.values()].filter((x) => this.isWithin(x.id, f.id)).map((x) => x.id);
    for (const d of doomed) this.files.delete(d);
    return noContent();
  }

  private async copy(req: Request, url: URL, id: string): Promise<Response> {
    const src = this.byId(id);
    const sel = this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL);
    const meta = await this.metadata(req, "create");
    if (src.mimeType === FOLDER || src === this.root) throw forbidden("cannotCopyFile", "This file cannot be copied by the user.");
    if (meta.shortcutTarget !== undefined) throw notWritable();
    const parent = meta.parents === undefined ? this.byId(src.parent!) : this.parentFor(meta.parents);
    const f = this.newFile({
      parent: parent.id,
      name: meta.name ?? `Copy of ${src.name}`, // the safe assumption; a copy never silently takes the source's name
      mimeType: src.mimeType,
      bytes: src.bytes.slice(),
      exportBytes: src.exportBytes?.slice() ?? null,
      modifiedTime: meta.modifiedTime,
      targetId: src.targetId,
      description: meta.description ?? src.description,
      explicitlyTrashed: meta.trashed,
    });
    return jsonResponse(project(this.resource(f), sel));
  }

  private exportFile(url: URL, id: string): Response {
    const f = this.byId(id);
    const target = url.searchParams.get("mimeType");
    if (target === null || target === "") {
      throw refuse(driveError(400, "required", "Required parameter: mimeType", { location: "mimeType" }));
    }
    const formats = EXPORT_FORMATS[f.mimeType];
    if (formats === undefined) throw forbidden("fileNotExportable", "Export only supports Docs Editors files.");
    if (!formats.includes(target)) throw badRequest("The requested conversion is not supported.");
    const bytes = f.exportBytes ?? new Uint8Array(0);
    if (bytes.length > this.exportLimit) throw forbidden("exportSizeLimitExceeded", "This file is too large to be exported.");
    return new Response(bytes.slice(), {
      status: 200,
      headers: { "content-type": target, "content-length": String(bytes.length) },
    });
  }

  // ------------------------------------------------------------------ resumable uploads

  private async upload(req: Request, url: URL, id: string | null): Promise<Response> {
    const sp = url.searchParams;
    const sid = sp.get("upload_id");
    if (sid !== null) {
      // Errors on a session URI are plain text, not Drive's JSON (so a caller that parses every
      // error body as JSON fails here).
      const s = this.sessions.get(sid);
      if (!s || this.isExpired(s)) return plainError(404, "Not Found");
      if (req.method === "DELETE") {
        this.sessions.delete(sid);
        return new Response(null, { status: 499 });
      }
      if (req.method !== "PUT") return plainError(404, "Not Found");
      try {
        return await this.sessionPut(req, url, s);
      } catch (e) {
        if (!(e instanceof Refused) || ![400, 404, 411].includes(e.res.status)) throw e;
        const body = (await e.res.json()) as { error: { message: string } };
        return plainError(e.res.status, body.error.message);
      }
    }
    if (sp.get("uploadType") !== "resumable") throw badRequest("fake: only uploadType=resumable is implemented");
    if (id === null && req.method === "POST") return this.openSession(req, url, null);
    if (id !== null && req.method === "PATCH") return this.openSession(req, url, id);
    return driveError(404, "notFound", "Not Found");
  }

  private async openSession(req: Request, url: URL, id: string | null): Promise<Response> {
    this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL); // validated now; applied to the final answer
    const meta = await this.metadata(req, id === null ? "create" : "update");
    let total: number | null = null;
    const declared = req.headers.get("x-upload-content-length");
    if (declared !== null) {
      if (!/^\d+$/.test(declared.trim())) throw badRequest("Invalid X-Upload-Content-Length.");
      total = Number(declared);
    }
    const base = {
      id: randomId("ABPtcP", 60),
      name: meta.name ?? null,
      modifiedTime: meta.modifiedTime ?? null,
      description: meta.description ?? null,
      trashed: meta.trashed ?? null,
      total,
      chunks: [],
      received: 0,
      createdAt: Date.now(),
      expired: false,
      done: null,
      openedPath: null,
    };
    let s: Session;
    if (id === null) {
      if (meta.shortcutTarget !== undefined) throw badRequest("shortcutDetails is only allowed on shortcuts.");
      const parent = this.parentFor(meta.parents);
      const mimeType = meta.mimeType ?? req.headers.get("x-upload-content-type");
      if (mimeType !== null && isGoogle(mimeType)) throw badRequest("fake: uploads cannot create folders, shortcuts or Google files");
      s = { ...base, kind: "create", fileId: null, parent: parent.id, mimeType };
    } else {
      const f = this.byId(id);
      if (isGoogle(f.mimeType) || (meta.mimeType !== undefined && isGoogle(meta.mimeType))) {
        throw badRequest("fake: content cannot be uploaded to a folder, shortcut or Google file");
      }
      s = { ...base, kind: "update", fileId: f.id, parent: null, mimeType: meta.mimeType ?? null };
    }
    s.openedPath = this.targetPath(s.kind, s.fileId, s.parent, s.name);
    this.sessions.set(s.id, s);
    const location = new URL(url.origin + url.pathname);
    for (const [k, v] of url.searchParams) location.searchParams.append(k, v);
    location.searchParams.set("upload_id", s.id);
    return new Response(null, { status: 200, headers: { location: location.toString() } });
  }

  private incomplete(s: Session): Response {
    const headers: Record<string, string> = {};
    if (s.received > 0) headers.range = `bytes=0-${s.received - 1}`;
    return new Response(null, { status: 308, headers });
  }

  // A status query: Content-Range "bytes *" + "/<total>"; `total` is null for an unknown ("*") total.
  private statusQuery(s: Session, total: number | null, sel: Sel): Response {
    if (s.done !== null) return jsonResponse(project(s.done, sel), 200);
    if (total !== null && s.total !== null && total !== s.total) throw badRequest("The total size differs from the session's.");
    if (total !== null && s.received === total) {
      s.total = total;
      return this.commit(s, sel);
    }
    return this.incomplete(s);
  }

  private async sessionPut(req: Request, url: URL, s: Session): Promise<Response> {
    const sel = this.selection(url, FILE_SCHEMA, DEFAULT_FILE_SEL);
    const cr = req.headers.get("content-range")?.trim() ?? null;
    const q = cr === null ? null : /^bytes \*\/(\d+|\*)$/.exec(cr);
    if (q) {
      if ((await req.arrayBuffer()).byteLength !== 0) throw badRequest("A status query has no body.");
      return this.statusQuery(s, q[1] === "*" ? null : Number(q[1]), sel);
    }
    const body = await readSizedBody(req);
    if (body === "missing-length") throw refuse(driveError(411, "lengthRequired", "Content-Length is required."));
    if (body === "length-mismatch") throw badRequest("The body does not match Content-Length.");
    let start: number;
    let end: number; // inclusive
    let total: number | null;
    if (cr === null) {
      // The whole file in one request.
      if (body.length === 0) return this.statusQuery(s, 0, sel);
      start = 0;
      end = body.length - 1;
      total = body.length;
    } else {
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(cr);
      if (!m) throw badRequest("Malformed Content-Range.");
      start = Number(m[1]);
      end = Number(m[2]);
      total = m[3] === "*" ? null : Number(m[3]);
      if (end < start || (total !== null && end >= total)) throw badRequest("Malformed Content-Range.");
      if (body.length !== end - start + 1) throw badRequest("The body length does not match Content-Range.");
    }
    if (s.done !== null) return jsonResponse(project(s.done, sel), 200);
    if (total !== null && s.total !== null && total !== s.total) throw badRequest("The total size differs from the session's.");
    const final = total !== null && end + 1 === total;
    if (!final && body.length % ALIGN !== 0) {
      throw badRequest("Chunk size must be a multiple of 256 KiB (262144 bytes) except for the final chunk.");
    }
    if (start !== s.received) return this.incomplete(s);
    if (total !== null) s.total = total;
    s.chunks.push(body);
    s.received += body.length;
    return final ? this.commit(s, sel) : this.incomplete(s);
  }

  private commit(s: Session, sel: Sel): Response {
    const bytes = concat(s.chunks);
    let f: DFile;
    let status: number;
    if (s.kind === "create") {
      const parent = s.parent === null ? undefined : this.files.get(s.parent);
      if (!parent) throw notFound(s.parent ?? "root");
      f = this.newFile({
        parent: parent.id,
        name: s.name ?? "Untitled",
        mimeType: s.mimeType ?? OCTET,
        bytes,
        modifiedTime: s.modifiedTime ?? undefined,
        description: s.description,
        explicitlyTrashed: s.trashed ?? undefined,
      });
      status = this.createStatus;
    } else {
      const cur = s.fileId === null ? undefined : this.files.get(s.fileId);
      if (!cur) throw notFound(s.fileId ?? "");
      cur.bytes = bytes;
      cur.md5 = md5Hex(bytes);
      if (s.name !== null) cur.name = s.name;
      if (s.mimeType !== null) cur.mimeType = s.mimeType;
      if (s.description !== null) cur.description = s.description;
      if (s.trashed !== null) cur.explicitlyTrashed = s.trashed;
      cur.modifiedTime = s.modifiedTime ?? Math.max(Date.now(), cur.modifiedTime + 1);
      cur.version++;
      f = cur;
      status = 200;
    }
    s.chunks = [];
    s.done = this.resource(f);
    return jsonResponse(project(s.done, sel), status);
  }
}

export function createFakeGdrive(opts: FakeGdriveOptions = {}): FakeServer {
  return new FakeGdrive(opts);
}

/** The instance vitest.worker.config.ts routes https://www.googleapis.com to (Task 9 adds the route). */
export const fakeGdrive = callable(createFakeGdrive({ guardControl: true }));
