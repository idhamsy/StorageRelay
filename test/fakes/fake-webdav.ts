/**
 * In-memory fake WebDAV server, the oracle for the WebDAV adapter and every engine test that
 * uses it. Reached from the Worker under test as https://dav.fake.test, routed by
 * `routeToFakes` in vitest.worker.config.ts to the `fakeWebdav` singleton in the Node process
 * that hosts Miniflare. Tests may also create private instances with `createFakeWebdav()` and
 * call `handle` directly; those live in the test's own isolate.
 *
 * Implemented (sabre/Nextcloud-like):
 * - Everything is under `/dav/` (the root collection); other paths → 404.
 * - Basic auth `user:pass` required, else 401 with `WWW-Authenticate: Basic`.
 * - PROPFIND with Depth 0 or 1 → 207 multistatus using the `d:` prefix: resourcetype,
 *   getlastmodified (RFC 1123), and for files getcontentlength, getetag, getcontenttype.
 *   Collections also get a second propstat, `HTTP/1.1 404 Not Found`, listing empty
 *   getcontentlength / getetag / getcontenttype, as sabre and Nextcloud do; it comes first in
 *   every other response, so a client must pick the propstat by status, not by position.
 *   hrefs are absolute paths with every segment percent-encoded (encodeURIComponent);
 *   collections end in "/"; Depth 1 lists the target first, then children in UTF-8 order.
 *   Depth infinity or no Depth → 403 (propfind-finite-depth).
 * - GET / HEAD with Range (206 / 416), If-Match, If-None-Match; GET of a collection → 405.
 * - PUT: Content-Length required (411), parent must exist (409), a collection target → 405,
 *   If-None-Match: * and If-Match honoured; 201 created / 204 replaced.
 * - MKCOL: 201; 405 if anything exists there; 409 if the parent is missing.
 * - MOVE with `Destination` (an absolute URI, RFC 4918: a bare path → 400; another host → 502)
 *   and `Overwrite`
 *   (default T): 201 / 204; 412 if Overwrite: F and the target exists; 404 missing source;
 *   409 missing target parent or moving a collection into itself; moves whole subtrees and
 *   keeps modification times. A server that ignores `Overwrite` (plan 2026-12-18, Task 3: the
 *   option `ignoreOverwrite`, or `/__config` with `ignoreOverwrite: true` for a prefix) treats
 *   every MOVE whose target is at or under it as `Overwrite: T`: an existing target, a folder
 *   with everything in it included, is deleted first.
 * - DELETE: files and whole collections, 204; 404 if missing.
 * - ETag: a content id, rendered per `etagStyle`: "strong" (default) `"<hex>"`, "weak"
 *   `W/"<hex>"`, or "none" (no ETag header, no getetag). If-Match uses strong comparison, so a
 *   weak or missing ETag never satisfies it (only "*" does); If-None-Match compares weakly.
 *   Last-Modified: whole seconds. Parent collections' times change when children are added or
 *   removed.
 *
 * Control endpoints (no auth):
 * - `POST /__reset` — with JSON `{ "pathPrefix": "/dav/x/" }` only the nodes at or under that
 *   prefix (the collection /dav/x itself included), and the faults and configs under it; with
 *   `{ "all": true }` (or, on an unguarded instance, no body) everything except the root.
 * - `POST /__fault` — see FaultSpec in ./common.ts (`status: 200` on GET = ignore Range).
 * - `POST /__config` `{ pathPrefix: "/dav/x/", etagStyle?: "strong" | "weak" | "none",
 *   ignoreOverwrite?: boolean }` (at least one of the two) — the ETag style for resources at or
 *   under the prefix (longest prefix wins; otherwise the instance's `etagStyle`), and whether a
 *   MOVE onto a target at or under it ignores `Overwrite` (see MOVE). Applies to existing and
 *   future files; cleared by a reset covering it.
 * - `POST /__mutate` `{ path: "/dav/dir/file", bytes: base64, mtime?: ms }` — create or replace
 *   a file out of band, creating missing parent collections (new ETag; Last-Modified moves on
 *   by at least a second unless `mtime` is given).
 * - `GET /__dump[?prefix=/dav/dir/]` — JSON `{ objects: [{ path, isDir, size, etag,
 *   lastModified }], uploads: [] }`, collections without a trailing "/", root omitted.
 * Paths in control endpoints are decoded: "/dav/my dir/a b.txt".
 * Guarded instances (`guardControl: true`, which the routed singleton `fakeWebdav` is, because
 * every test file shares it) answer 400 to an unscoped reset without `{ "all": true }`, and to
 * a reset, fault or config whose `pathPrefix` does not start with "/dav/<dir>/".
 */
import {
  afterSec,
  badControl,
  callable,
  contentHash,
  decodePath,
  Faults,
  fromBase64,
  httpDate,
  ifMatchOk,
  ifNoneMatchHit,
  jsonResponse,
  networkFailure,
  noContent,
  nowSec,
  parseFault,
  readJson,
  readSizedBody,
  serveBytes,
  UNSCOPED_RESET,
  utf8Compare,
  type FakeServer,
  type FaultSpec,
} from "./common.js";

export type EtagStyle = "strong" | "weak" | "none";

export interface FakeWebdavOptions {
  /** How ETags are presented (default "strong"); see the header comment. */
  etagStyle?: EtagStyle;
  /** Refuse unscoped resets and prefixes outside "/dav/<dir>/" (default false; the singleton is guarded). */
  guardControl?: boolean;
  /** Every MOVE is `Overwrite: T`, whatever its header says (default false; a server that ignores the header). */
  ignoreOverwrite?: boolean;
}

const ETAG_STYLES: readonly string[] = ["strong", "weak", "none"];
/** A pathPrefix that stays inside one top-level directory: "/dav/<dir>/...". */
const SCOPED_PREFIX = /^\/dav\/[^/]+\//;

const BASE = "/dav";
const USER = "user";
const PASS = "pass";

type Node =
  | { kind: "dir"; mtime: number }
  | { kind: "file"; mtime: number; bytes: Uint8Array; etag: string; contentType: string };

const EXCEPTIONS: Record<number, string> = {
  400: "BadRequest",
  401: "NotAuthenticated",
  403: "Forbidden",
  404: "NotFound",
  405: "MethodNotAllowed",
  409: "Conflict",
  411: "LengthRequired",
  412: "PreconditionFailed",
  415: "UnsupportedMediaType",
  416: "RequestedRangeNotSatisfiable",
  423: "Locked",
  429: "TooManyRequests",
  500: "InternalServerError",
  501: "NotImplemented",
  502: "BadGateway",
  503: "ServiceUnavailable",
  507: "InsufficientStorage",
};

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" }[c]};`);

function davError(req: Request, status: number, message: string, headers: Record<string, string> = {}): Response {
  if (req.method === "HEAD") return new Response(null, { status, headers });
  const exception = `Sabre\\DAV\\Exception\\${EXCEPTIONS[status] ?? "Injected"}`;
  return new Response(
    `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">` +
      `<s:exception>${esc(exception)}</s:exception><s:message>${esc(message)}</s:message></d:error>`,
    { status, headers: { "content-type": "application/xml; charset=utf-8", ...headers } },
  );
}

const parentOf = (key: string) => (key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "");
const isUnder = (key: string, dir: string) => dir === "" || key === dir || key.startsWith(`${dir}/`);

/** True when the resource at `path` (decoded, no trailing "/") is at or under `prefix`. */
const covers = (prefix: string, path: string) => path.startsWith(prefix) || `${path}/`.startsWith(prefix);

/**
 * Raw URL path → node key ("" = root, "a/b" = /dav/a/b), or "outside" / "bad".
 * Each segment is percent-decoded on its own, so an encoded "/" cannot create a level.
 */
function keyOf(rawPath: string): string | "outside" | "bad" {
  if (rawPath !== BASE && !rawPath.startsWith(`${BASE}/`)) return "outside";
  const segments = rawPath.slice(BASE.length).split("/").filter((s) => s !== "");
  const decoded: string[] = [];
  for (const s of segments) {
    const d = decodePath(s);
    if (d === null || d.includes("/") || d === "." || d === ".." || d === "") return "bad";
    decoded.push(d);
  }
  return decoded.join("/");
}

const hrefOf = (key: string, isDir: boolean) =>
  key === "" ? `${BASE}/` : `${BASE}/${key.split("/").map(encodeURIComponent).join("/")}${isDir ? "/" : ""}`;

class FakeWebdav implements FakeServer {
  private nodes = new Map<string, Node>();
  private faults = new Faults();
  private configs: { pathPrefix: string; etagStyle: EtagStyle }[] = [];
  /** Prefixes under which a MOVE ignores `Overwrite` (`/__config`). */
  private ignoring: string[] = [];
  private readonly defaultStyle: EtagStyle;
  private readonly guard: boolean;
  private readonly ignoreAll: boolean;

  constructor(opts: FakeWebdavOptions) {
    this.defaultStyle = opts.etagStyle ?? "strong";
    this.guard = opts.guardControl ?? false;
    this.ignoreAll = opts.ignoreOverwrite ?? false;
    this.reset();
  }

  reset(): void {
    this.nodes.clear();
    this.nodes.set("", { kind: "dir", mtime: nowSec() });
    this.faults.clear();
    this.configs = [];
    this.ignoring = [];
  }

  /** The ETag clients see for `key`, per the configured style; null for collections or "none". */
  private etagOf(key: string, node: Node | undefined): string | null {
    if (node?.kind !== "file") return null;
    const path = `${BASE}/${key}`;
    let style = this.defaultStyle;
    let best = -1;
    for (const c of this.configs) {
      if (covers(c.pathPrefix, path) && c.pathPrefix.length > best) {
        best = c.pathPrefix.length;
        style = c.etagStyle;
      }
    }
    return style === "none" ? null : style === "weak" ? `W/${node.etag}` : node.etag;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__")) return this.control(req, url);

    let ignoreRange = false;
    const fault = this.faults.take(req.method, decodePath(url.pathname) ?? url.pathname, url.search);
    if (fault) {
      const r = this.faultResponse(req, fault);
      if (r === "ignore-range") ignoreRange = true;
      else return r;
    }

    if (!this.authorized(req.headers.get("authorization"))) {
      return davError(req, 401, "No public access to this resource.", { "www-authenticate": 'Basic realm="fake"' });
    }

    const key = keyOf(url.pathname);
    if (key === "outside") return davError(req, 404, "Not found.");
    if (key === "bad") return davError(req, 400, "Invalid path.");

    switch (req.method) {
      case "OPTIONS":
        return new Response(null, {
          status: 200,
          headers: { dav: "1, 2", allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, MKCOL, MOVE", "content-length": "0" },
        });
      case "PROPFIND":
        return this.propfind(req, key);
      case "GET":
      case "HEAD":
        return this.get(req, key, ignoreRange || req.method === "HEAD");
      case "PUT":
        return this.put(req, key);
      case "MKCOL":
        return this.mkcol(req, key);
      case "MOVE":
        return this.move(req, url, key);
      case "DELETE":
        return this.delete(req, key);
      default:
        return davError(req, 501, `${req.method} is not implemented.`);
    }
  }

  private authorized(header: string | null): boolean {
    const m = header === null ? null : /^Basic\s+(\S+)$/i.exec(header);
    if (!m) return false;
    try {
      return atob(m[1]!) === `${USER}:${PASS}`;
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ faults and control

  private faultResponse(req: Request, f: FaultSpec): Response | "ignore-range" {
    if (f.status === 0) networkFailure();
    if (f.status >= 200 && f.status < 300) {
      if (req.method === "GET") return "ignore-range";
      return new Response(null, { status: f.status });
    }
    const headers: Record<string, string> = {};
    if (f.retryAfter !== undefined) headers["retry-after"] = String(f.retryAfter);
    if (f.status === 401) headers["www-authenticate"] = 'Basic realm="fake"';
    return davError(req, f.status, "Injected fault.", headers);
  }

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      return jsonResponse(this.dump(url.searchParams.get("prefix") ?? ""));
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (body === null) return badControl("body must be JSON");
    if (name === "/__reset") {
      const { pathPrefix: prefix, all } = body as { pathPrefix?: unknown; all?: unknown };
      if (prefix === undefined) {
        if (this.guard && all !== true) return badControl(UNSCOPED_RESET);
        this.reset();
      } else if (typeof prefix !== "string") return badControl("pathPrefix must be a string");
      else if (this.guard && !SCOPED_PREFIX.test(prefix)) return badControl('pathPrefix must start with "/dav/<dir>/"');
      else this.resetUnder(prefix);
      return noContent();
    }
    if (name === "/__fault") {
      const spec = parseFault(body);
      if (!spec) return badControl("expected { method, pathPrefix, status, count, retryAfter?, query? }");
      if (this.guard && !SCOPED_PREFIX.test(spec.pathPrefix)) return badControl('pathPrefix must start with "/dav/<dir>/"');
      this.faults.add(spec);
      return noContent();
    }
    if (name === "/__config") {
      const { pathPrefix, etagStyle, ignoreOverwrite } = body as { pathPrefix?: unknown; etagStyle?: unknown; ignoreOverwrite?: unknown };
      const style = etagStyle === undefined || (typeof etagStyle === "string" && ETAG_STYLES.includes(etagStyle));
      const ignore = ignoreOverwrite === undefined || typeof ignoreOverwrite === "boolean";
      if (typeof pathPrefix !== "string" || !style || !ignore || (etagStyle === undefined && ignoreOverwrite === undefined)) {
        return badControl('expected { pathPrefix, etagStyle?: "strong" | "weak" | "none", ignoreOverwrite?: boolean }');
      }
      if (this.guard && !SCOPED_PREFIX.test(pathPrefix)) return badControl('pathPrefix must start with "/dav/<dir>/"');
      if (etagStyle !== undefined) {
        this.configs = this.configs.filter((c) => c.pathPrefix !== pathPrefix);
        this.configs.push({ pathPrefix, etagStyle: etagStyle as EtagStyle });
      }
      if (ignoreOverwrite !== undefined) {
        this.ignoring = this.ignoring.filter((p) => p !== pathPrefix);
        if (ignoreOverwrite === true) this.ignoring.push(pathPrefix);
      }
      return noContent();
    }
    if (name === "/__mutate") {
      const b = body as { path?: unknown; bytes?: unknown; mtime?: unknown };
      if (typeof b.path !== "string" || typeof b.bytes !== "string") return badControl("expected { path, bytes }");
      if (!b.path.startsWith(`${BASE}/`)) return badControl(`path must start with ${BASE}/`);
      const key = b.path.slice(BASE.length + 1).split("/").filter((s) => s !== "").join("/");
      if (key === "" || this.nodes.get(key)?.kind === "dir") return badControl("path must name a file");
      const segments = key.split("/");
      for (let i = 1; i < segments.length; i++) {
        const dir = segments.slice(0, i).join("/");
        const n = this.nodes.get(dir);
        if (n?.kind === "file") return badControl(`${dir} is a file`);
        if (!n) this.addNode(dir, { kind: "dir", mtime: nowSec() });
      }
      const prev = this.nodes.get(key);
      const mtime =
        typeof b.mtime === "number" ? Math.floor(b.mtime / 1000) * 1000 : prev ? afterSec(prev.mtime) : nowSec();
      await this.writeFile(key, fromBase64(b.bytes), prev?.kind === "file" ? prev.contentType : "application/octet-stream", mtime);
      return noContent();
    }
    return badControl(`unknown control endpoint ${name}`);
  }

  private resetUnder(prefix: string): void {
    for (const key of [...this.nodes.keys()]) {
      if (key !== "" && covers(prefix, `${BASE}/${key}`)) this.nodes.delete(key);
    }
    this.faults.clearUnder(prefix);
    this.configs = this.configs.filter((c) => !c.pathPrefix.startsWith(prefix));
    this.ignoring = this.ignoring.filter((p) => !p.startsWith(prefix));
  }

  private dump(prefix: string) {
    const objects = [...this.nodes.entries()]
      .filter(([key]) => key !== "" && `${BASE}/${key}`.startsWith(prefix))
      .sort(([a], [b]) => utf8Compare(a, b))
      .map(([key, n]) => ({
        path: `${BASE}/${key}`,
        isDir: n.kind === "dir",
        size: n.kind === "file" ? n.bytes.length : 0,
        etag: this.etagOf(key, n),
        lastModified: n.mtime,
      }));
    return { objects, uploads: [] as never[] };
  }

  // ------------------------------------------------------------------ tree helpers

  /** Adds or replaces a node and bumps its parent's modification time. */
  private addNode(key: string, node: Node): void {
    this.nodes.set(key, node);
    this.touchParent(key);
  }

  private touchParent(key: string): void {
    const parent = this.nodes.get(parentOf(key));
    if (parent) parent.mtime = Math.max(parent.mtime, nowSec());
  }

  private async writeFile(key: string, bytes: Uint8Array, contentType: string, mtime: number): Promise<boolean> {
    const existed = this.nodes.has(key);
    this.addNode(key, { kind: "file", bytes, etag: `"${await contentHash(bytes)}"`, contentType, mtime });
    return existed;
  }

  private parentIsDir(key: string): boolean {
    return key !== "" && this.nodes.get(parentOf(key))?.kind === "dir";
  }

  private subtree(key: string): string[] {
    return [...this.nodes.keys()].filter((k) => k !== "" && isUnder(k, key));
  }

  // ------------------------------------------------------------------ methods

  private propfind(req: Request, key: string): Response {
    const depth = req.headers.get("depth")?.trim().toLowerCase();
    if (depth !== "0" && depth !== "1") {
      return new Response(
        `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:"><d:propfind-finite-depth/></d:error>`,
        { status: 403, headers: { "content-type": "application/xml; charset=utf-8" } },
      );
    }
    const node = this.nodes.get(key);
    if (!node) return davError(req, 404, "Resource not found.");
    const keys = [key];
    if (depth === "1" && node.kind === "dir") {
      const children = [...this.nodes.keys()].filter((k) => k !== "" && k !== key && parentOf(k) === key);
      keys.push(...children.sort(utf8Compare));
    }
    let xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">`;
    for (const [i, k] of keys.entries()) {
      const n = this.nodes.get(k)!;
      let props = `<d:getlastmodified>${httpDate(n.mtime)}</d:getlastmodified>`;
      let missing = "";
      if (n.kind === "dir") {
        props += `<d:resourcetype><d:collection/></d:resourcetype>`;
        missing =
          `<d:propstat><d:prop><d:getcontentlength/><d:getetag/><d:getcontenttype/></d:prop>` +
          `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>`;
      } else {
        const etag = this.etagOf(k, n);
        props +=
          `<d:resourcetype/><d:getcontentlength>${n.bytes.length}</d:getcontentlength>` +
          (etag === null ? "" : `<d:getetag>${esc(etag)}</d:getetag>`) +
          `<d:getcontenttype>${esc(n.contentType)}</d:getcontenttype>`;
      }
      const found = `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
      // The 404 propstat leads in every other response: clients must not rely on the order.
      const propstats = i % 2 === 0 ? missing + found : found + missing;
      xml += `<d:response><d:href>${esc(hrefOf(k, n.kind === "dir"))}</d:href>${propstats}</d:response>`;
    }
    return new Response(`${xml}</d:multistatus>`, {
      status: 207,
      headers: { "content-type": "application/xml; charset=utf-8" },
    });
  }

  private get(req: Request, key: string, ignoreRange: boolean): Response {
    const node = this.nodes.get(key);
    if (!node) return davError(req, 404, "File not found.");
    if (node.kind === "dir") {
      if (req.method === "HEAD") return new Response(null, { status: 200, headers: { "last-modified": httpDate(node.mtime) } });
      return davError(req, 405, "GET is not allowed on a collection.");
    }
    const etag = this.etagOf(key, node);
    const etagHeader: Record<string, string> = etag === null ? {} : { etag };
    if (!ifMatchOk(req.headers.get("if-match"), true, etag)) return davError(req, 412, "An If-Match header did not match.");
    if (ifNoneMatchHit(req.headers.get("if-none-match"), true, etag)) {
      return new Response(null, { status: 304, headers: etagHeader });
    }
    return serveBytes(
      req,
      node.bytes,
      { ...etagHeader, "last-modified": httpDate(node.mtime), "content-type": node.contentType },
      { ignoreRange, unsatisfiable: () => davError(req, 416, "The requested range is not satisfiable.") },
    );
  }

  private async put(req: Request, key: string): Promise<Response> {
    const body = await readSizedBody(req);
    if (body === "missing-length") return davError(req, 411, "A Content-Length header is required.");
    if (body === "length-mismatch") return davError(req, 400, "The body does not match Content-Length.");
    const existing = this.nodes.get(key);
    if (existing?.kind === "dir") return davError(req, 405, "Cannot PUT to a collection.");
    if (!this.parentIsDir(key)) return davError(req, 409, "The parent collection does not exist.");
    if (req.headers.get("if-none-match")?.trim() === "*" && existing) return davError(req, 412, "The resource already exists.");
    if (!ifMatchOk(req.headers.get("if-match"), existing !== undefined, this.etagOf(key, existing))) {
      return davError(req, 412, "An If-Match header did not match.");
    }
    const existed = await this.writeFile(key, body, req.headers.get("content-type") ?? "application/octet-stream", nowSec());
    const etag = this.etagOf(key, this.nodes.get(key));
    return new Response(null, { status: existed ? 204 : 201, headers: etag === null ? {} : { etag } });
  }

  private async mkcol(req: Request, key: string): Promise<Response> {
    if (this.nodes.has(key)) return davError(req, 405, "The resource you tried to create already exists.");
    if (!this.parentIsDir(key)) return davError(req, 409, "Parent node does not exist.");
    if ((await req.arrayBuffer()).byteLength > 0) return davError(req, 415, "MKCOL with a body is not supported.");
    this.addNode(key, { kind: "dir", mtime: nowSec() });
    return new Response(null, { status: 201 });
  }

  private move(req: Request, url: URL, key: string): Response {
    const destination = req.headers.get("destination");
    if (destination === null) return davError(req, 400, "The Destination header is required.");
    // RFC 4918 §10.3: Destination is an absolute URI; a bare path is a client bug.
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(destination.trim())) {
      return davError(req, 400, "The Destination header must be an absolute URI.");
    }
    let dest: URL;
    try {
      dest = new URL(destination.trim());
    } catch {
      return davError(req, 400, "The Destination header is not a valid URL.");
    }
    if (dest.host !== url.host) return davError(req, 502, "The Destination is on another server.");
    const to = keyOf(dest.pathname);
    if (to === "outside") return davError(req, 403, "The Destination is outside this share.");
    if (to === "bad") return davError(req, 400, "Invalid Destination path.");
    const ignores = this.ignoreAll || this.ignoring.some((p) => covers(p, `${BASE}/${to}`));
    const overwrite = ignores || (req.headers.get("overwrite") ?? "T").trim().toUpperCase() !== "F";

    if (key === "") return davError(req, 403, "Cannot move the root.");
    const node = this.nodes.get(key);
    if (!node) return davError(req, 404, "Source not found.");
    if (to === key) return davError(req, 403, "Source and destination are the same.");
    if (to === "" || isUnder(to, key)) return davError(req, 409, "Cannot move a collection into itself.");
    if (!this.parentIsDir(to)) return davError(req, 409, "The destination parent does not exist.");
    const existed = this.nodes.has(to);
    if (existed && !overwrite) return davError(req, 412, "The destination exists and Overwrite is F.");

    if (existed) for (const k of this.subtree(to)) this.nodes.delete(k);
    for (const k of this.subtree(key)) {
      const n = this.nodes.get(k)!;
      this.nodes.delete(k);
      this.nodes.set(to + k.slice(key.length), n);
    }
    this.touchParent(key);
    this.touchParent(to);
    return new Response(null, { status: existed ? 204 : 201 });
  }

  private delete(req: Request, key: string): Response {
    if (key === "") return davError(req, 403, "Cannot delete the root.");
    if (!this.nodes.has(key)) return davError(req, 404, "Not found.");
    for (const k of this.subtree(key)) this.nodes.delete(k);
    this.touchParent(key);
    return new Response(null, { status: 204 });
  }
}

export function createFakeWebdav(opts: FakeWebdavOptions = {}): FakeServer {
  return new FakeWebdav(opts);
}

/** The instance vitest.worker.config.ts routes https://dav.fake.test to (callable, as the config uses it). */
export const fakeWebdav = callable(createFakeWebdav({ guardControl: true }));
