/**
 * WebDAV adapter (Nextcloud, Hetzner Storage Box, Koofr and other RFC 4918 servers),
 * with HTTP Basic auth. Everything the engine sees goes through the Provider interface.
 *
 * - URLs: the base URL (a collection, normalized to end in "/") plus the engine path, each
 *   segment percent-encoded (everything but A–Z a–z 0–9 - _ . ~), so "#", "?", "%" and "+" in
 *   names stay literal. "", "." and ".." segments are refused: URL parsing would resolve them.
 *   Collections are addressed with a trailing "/".
 * - Listing: PROPFIND Depth 1. Properties are read only from the propstat whose status is 2xx
 *   (sabre/Nextcloud put empty, unknown props in a 404 propstat, sometimes first). A child
 *   with no 2xx propstat at all (only 403 / 404, or a status-only response) is reported in
 *   `ListPage.unsupported`, a folder when its href ends in "/". hrefs (an
 *   absolute path or URI, percent-encoded) are decoded per segment and made relative to the base
 *   URL's path. A child whose own segment does not decode (not UTF-8), decodes to "." or "..", or
 *   holds an encoded "/" is reported in `unsupported` too (reason "unaddressable", its segment as
 *   sent), so one bad name fails that child, not the listing; such a segment in the part that
 *   should spell the base URL or the listed folder makes the href one of another path (ignored).
 *   A relative href still fails the listing, and `stat` and the connection test (Depth 0) still
 *   fail on any bad segment. The server returns one level in one response: there is no paging.
 * - `validator` is always null: WebDAV ETags are not trusted as strong (spec §8.2), so a
 *   persisted part plan is never resumed against a WebDAV source.
 * - No conditional requests are ever sent (no If-None-Match / If-Modified-Since), so a 304 can
 *   only come from a broken server and is an error like every other non-2xx.
 * - Reads: `Range: bytes=a-b`; a 206 is checked and passed through, a 200 (Range ignored) is
 *   cut to the range while streaming. `readWithEntry` (a whole-file copy's source read, plan
 *   2026-11-23 R9) takes the entry `stat` would answer from the GET's own headers; after one
 *   answer that does not describe the file the instance asks PROPFIND, then GET, as before.
 * - Uploads: one PUT with a real Content-Length via FixedLengthStream (no multipart). A source
 *   that yields more or fewer bytes than declared fails Fatal. The engine writes to a temporary
 *   name and MOVEs it into place, so `write` just writes the path it is given.
 * - Retries: every request without a streamed body goes through withRetry; PUTs are tried once
 *   and fail as typed errors for the engine to reschedule. A MOVE answered 404 for a file this
 *   instance just wrote is sent again after 1 s, 2 s and 4 s (MOVE_VISIBLE_WAITS_MS; some servers
 *   show a new file only after a delay), then fails Transient "MoveNotVisibleYet"; a MOVE 404 for
 *   any other file is NotFound "MoveNotFound". A PUT answered 404 under a folder that is there
 *   (its MKCOL succeeded through this instance, or a PROPFIND shows it) fails Transient
 *   "PutNotVisibleYet" for the step to retry; any other PUT 404 is NotFound "PutNotFound", and the
 *   folder is forgotten so the next file's mkdirs sends its MKCOL again.
 * - Redirects are never followed (`redirect: "manual"`) and never success, with one exception:
 *   PROPFIND / DELETE / MOVE of a path without "/" that the server redirects to exactly that
 *   path + "/" (Apache's mod_dir on a collection) is re-sent once in slash form. nginx's 409 for
 *   DELETE / MOVE of such a path is retried in slash form when a PROPFIND shows a directory.
 * - DELETE, MOVE, MKCOL and PUT succeed only on 200/201/204: a 207 is a partial failure.
 *   423 Locked is Transient; 507 Insufficient Storage is Fatal("destination is full").
 * - MOVE refuses a destination that is a folder: with Overwrite: T the server would delete it, so
 *   it asks for the target first (PROPFIND). Not for a new file (`expectNew`, which the engine sets
 *   only after this instance's probe said yes): its MOVE goes first, with Overwrite: F, and the
 *   server refuses an existing target itself; any refusal (412, or whatever else a server sends
 *   but a 2xx, a 404, a 401 or a retryable error) leads to the PROPFIND and Overwrite: T as above
 *   (plan 2026-12-18, S3).
 * - `refusesOverwrite(dir)` (the probe, asked once per Workflow instance at `transfer-start`):
 *   two temp-named files of 1 and 2 bytes and a temp-named folder in `dir`, a MOVE with
 *   Overwrite: F of the first onto the second and onto the folder, each answered HTTP 412 exactly
 *   (a 404 is sent again after MOVE_VISIBLE_WAITS_MS), then all three as they were; the three are
 *   deleted after, best effort. Anything else answers false; it never throws.
 * - `copy` is not supported (Fatal, no request sent): the engine moves on WebDAV (`atomicMove`).
 * - Base URLs must be https (http to localhost, 127.0.0.1 and *.fake.test only with
 *   ALLOW_LOCAL_HTTP="true": tests, local dev; see parseServiceUrl) and name a public host
 *   (host-rules.ts; a stored base URL it refuses fails connect-fatal HostNotAllowed).
 * - Errors carry the operation and HTTP status only — never URLs, names, credentials or bodies.
 */
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
import {
  boundedText,
  classifyResponse,
  emptyStream,
  parseRetryAfter,
  parseServiceUrl,
  sliceStream,
  withRetry,
  type RetryOptions,
  uncachedFetch,
  cacheModeFor,
} from "./http.js";
import { TEMP_PREFIX } from "../engine/streams.js";
import { checkSize, sendSized } from "./upload.js";
import { xmlElements, xmlText } from "./xml.js";
import {
  AuthExpired,
  connectFatal,
  Fatal,
  isConnectFatal,
  NotFound,
  ProviderError,
  Transient,
  type Capabilities,
  type Entry,
  type ListPage,
  type PartReceipt,
  type PlaceOptions,
  type Provider,
  type ReadOptions,
  type UnsupportedName,
  type UploadSession,
} from "./types.js";

export interface WebdavConfig {
  /** URL of the collection that is the remote's root, ending in "/". */
  baseUrl: string;
  username: string;
  password: string;
}

export interface WebdavDeps {
  fetch?: typeof fetch;
  /** Backoff tuning for retried requests (tests pass a no-op sleep). */
  retry?: RetryOptions;
}

const NO_MULTIPART = "multipart is not supported by WebDAV";

/**
 * Waits before a MOVE is sent again when the server answered 404 for a file this instance just
 * wrote (a server that shows a new file only after a delay; seen on Koofr, 2026-11-21). 7 s in
 * all, per MOVE; a batch step has an hour.
 */
export const MOVE_VISIBLE_WAITS_MS: readonly number[] = [1000, 2000, 4000];

const PROPFIND_BODY =
  `<?xml version="1.0" encoding="utf-8"?>\n<d:propfind xmlns:d="DAV:"><d:prop>` +
  `<d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>`;

/**
 * `capabilities.caseSensitiveNames` of every WebDAV provider. Not guaranteed: servers on Windows
 * or macOS file systems fold case (and normalisation). Also read, without a provider, through
 * `staticCapabilitiesOf` (registry.ts).
 */
export const WEBDAV_CASE_SENSITIVE_NAMES = false;

/** `capabilities.maxNameBytes` of every WebDAV provider (listed in KNOWN_NAME_LIMITS, src/engine/paths.ts). */
export const WEBDAV_MAX_NAME_BYTES = 255;

const CAPABILITIES: Capabilities = {
  rangeRead: true,
  multipartUpload: false,
  fixedPartSize: false,
  minPartSize: 0,
  maxParts: 1,
  maxSingleUpload: Number.MAX_SAFE_INTEGER,
  maxRequestBody: MAX_REQUEST_BODY,
  maxNameBytes: WEBDAV_MAX_NAME_BYTES,
  maxPathBytes: 4096,
  atomicMove: true,
  backslashInNames: false,
  caseSensitiveNames: WEBDAV_CASE_SENSITIVE_NAMES,
  // A server on Windows (IIS) drops dots and spaces at the end of a name (F2).
  trailingDotsSpacesMayFold: true,
  uploadCarryBytes: 0,
  secretSession: false,
  restrictedNames: false,
  // 4, not 6: a folder is one PROPFIND answer of any size (boundedText: up to MAX_LISTING_BYTES each) (R3).
  scanConcurrency: 4,
  // Small files hold one request each; overlapping `mkdirs` share each folder's MKCOL (`making`),
  // and `written` is kept per file (plan 2026-11-23, R2).
  smallReads: 6,
  smallWrites: 6,
};

const utf8 = new TextEncoder();

/** RFC 3986 encoding of one path segment (also `!'()*`, which encodeURIComponent leaves alone). */
function encodeSegment(s: string): string {
  let out: string;
  try {
    out = encodeURIComponent(s);
  } catch {
    throw new Fatal("webdav path is not valid Unicode");
  }
  return out.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Percent-decodes one href segment; null if malformed. */
function decodeSegment(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/** Basic credentials per RFC 7617: UTF-8, then base64. */
function basicAuth(username: string, password: string): string {
  const bytes = utf8.encode(`${username}:${password}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `Basic ${btoa(bin)}`;
}

/** One resource from a multistatus response. */
interface DavResource {
  /** Decoded path segments relative to the base URL ([] = the base itself). */
  segments: string[];
  isDir: boolean;
  size: number;
  mtime: number | null;
}

/** The PROPFIND answer was not a multistatus document (not a WebDAV server, or a login page). */
class NotMultistatus extends Fatal {
  constructor(op: string) {
    super(`webdav ${op} returned an unexpected body`);
    this.name = "Fatal";
  }
}

/** Statuses that mean success for the methods that change things; 207 there is a partial failure. */
const DONE = [200, 201, 204];

/** `n` random bytes as lower-case hex. */
function randomHex(n: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** A probe name: `.ecs-tmp-<8 random hex>-<16 random hex>`, which the engine's `isTempName` accepts (the scan skips such files). */
const probeName = () => `${TEMP_PREFIX}${randomHex(4)}-${randomHex(8)}`;

/** A stream of exactly `bytes`. */
const bytesOf = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/**
 * Whether a MOVE sent with Overwrite: F failed in a way that lets the target's PROPFIND and a
 * MOVE with Overwrite: T follow (S3): a refusal the retries cannot change. Not a 404 (today's
 * not-visible-yet handling), not a 401 (the credentials), not a retryable error (thrown as
 * today's MOVE throws it). A 403 is a refusal like a 412: a server may answer it in its place.
 */
function refusedTarget(e: unknown): boolean {
  if (!(e instanceof ProviderError) || e.retryable || e instanceof NotFound) return false;
  // S3: every answer but a 2xx or a 404 falls back, so a 403 does too; a 401 is the credentials.
  if (e instanceof AuthExpired) return e.status === 403;
  return !isConnectFatal(e);
}

interface Call {
  headers?: Record<string, string>;
  /** A string body (re-sent as is on the slash retry) or a stream (never re-sent). */
  body?: string | ReadableStream<Uint8Array> | null;
  /** Accepted statuses (default: any 2xx). Anything else is Fatal; 207 "partially failed". */
  ok?: number[];
  /**
   * The target may be a collection addressed without its trailing "/": follow one redirect whose
   * Location path is exactly the request path + "/" (Apache's mod_dir), re-sending to the
   * original URL + "/" (and, for MOVE, appending "/" to the Destination too).
   */
  slashRedirect?: boolean;
}

/**
 * PROPFIND result: the resources under the base URL; those it would not describe (no 2xx
 * propstat, e.g. only 403 / 404 ones, or a status-only response), with `isDir` from the href's
 * trailing "/"; and how many hrefs fell outside the base.
 */
interface Propfind {
  resources: DavResource[];
  undescribed: { segments: string[]; isDir: boolean }[];
  /** Children of the listed folder whose own segment cannot be addressed (Depth 1 only). */
  unaddressable: { parent: string[]; raw: string; isDir: boolean }[];
  outside: number;
}

/** An href naming a child of the listed folder whose own segment the app cannot address. */
interface BadChild {
  /** The listed folder's decoded segments, relative to the base URL. */
  parent: string[];
  /** The child's segment as sent (still percent-encoded). */
  raw: string;
}

/** Whether a 2xx `prop` describes a collection. */
const isCollection = (props: string): boolean => {
  const resourcetype = xmlElements(props, "resourcetype")[0];
  return resourcetype !== undefined && xmlElements(resourcetype, "collection").length > 0;
};

/** Whether an href names a collection by its form (a trailing "/"): for names the server did not describe. */
const hrefIsDir = (href: string): boolean => href.trim().replace(/[?#].*$/, "").endsWith("/");

const decodedPath = (p: string): string | null => {
  try {
    return decodeURIComponent(p).normalize("NFC");
  } catch {
    return null;
  }
};

/** True when `location` (resolved against `url`) has exactly `url`'s path plus "/". Scheme and host may differ (proxies). */
function isSlashRedirect(url: string, location: string | null): boolean {
  if (location === null) return false;
  let target: URL;
  try {
    target = new URL(location, url);
  } catch {
    return false;
  }
  const from = new URL(url).pathname;
  if (from.endsWith("/")) return false;
  const want = decodedPath(`${from}/`);
  return want !== null && decodedPath(target.pathname) === want;
}

interface Base {
  /** Normalized base URL, ending in "/". */
  url: string;
  /** Its path, decoded per segment and NFC-normalized, for matching hrefs. */
  segments: string[];
}

class WebdavProvider implements Provider {
  readonly capabilities: Capabilities = { ...CAPABILITIES };
  private readonly send: (r: Request) => Promise<Response>;
  private readonly retryOpts: RetryOptions;
  /** The base, or why the config cannot be used (`hostNotAllowed`: the host rules refused the URL). */
  private readonly baseInfo: Base | { error: string; hostNotAllowed?: true };
  private readonly authorization: string;
  /**
   * Folders `mkdirs` already ensured through this instance (the engine builds one per step), so a
   * batch of files in one deep folder sends its MKCOLs once, not once per file (M14). A delete or
   * move of a folder forgets it and everything under it.
   */
  private readonly ensured = new Set<string>();
  /**
   * Folder levels whose MKCOL is in flight, by path: calls of `mkdirs` that overlap (a batch
   * step's small lane starts several files in one new folder at once) share it, so each level is
   * sent once (plan 2026-11-23, Task 1). Removed when it settles; one that failed rejects every
   * caller waiting on it and leaves the level not ensured, so the next `mkdirs` sends it again.
   */
  private readonly making = new Map<string, Promise<void>>();
  /** Folders whose MKCOL this instance saw succeed (2xx): a PUT 404 right under one is "not visible yet". */
  private readonly created = new Set<string>();
  /** Files whose PUT this instance saw succeed and that were not moved or deleted since. */
  private readonly written = new Set<string>();
  /** `readWithEntry` once met an answer it could not build an entry from: it asks `stat` first now (R9). */
  private statFirst = false;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(cfg: WebdavConfig, deps: WebdavDeps) {
    this.send = uncachedFetch(deps.fetch); // no GET or HEAD through Cloudflare's cache
    this.retryOpts = deps.retry ?? {};
    this.sleep = deps.retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.baseInfo = WebdavProvider.baseFor(cfg);
    this.authorization = basicAuth(cfg.username, cfg.password);
  }

  private static baseFor(cfg: WebdavConfig): Base | { error: string; hostNotAllowed?: true } {
    const parsed = parseServiceUrl(cfg.baseUrl);
    if ("problem" in parsed) {
      return { error: `webdav URL ${parsed.problem}`, ...(parsed.hostNotAllowed ? { hostNotAllowed: true as const } : {}) };
    }
    if (cfg.username === "" || cfg.username.includes(":")) {
      return { error: "webdav username must be non-empty and must not contain ':'" };
    }
    const url = parsed.url;
    const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
    const segments: string[] = [];
    for (const raw of path.split("/")) {
      if (raw === "") continue;
      const d = decodeSegment(raw);
      if (d === null) return { error: "webdav URL is not a valid URL" };
      segments.push(d.normalize("NFC"));
    }
    return { url: `${url.protocol}//${url.host}${path}`, segments };
  }

  /**
   * The base. A URL the host rules refuse (stored before them, or written around the API) fails
   * connect-fatal HostNotAllowed before any request: the API answers host_not_allowed and a run
   * ends instead of failing every item. Every other problem is Fatal.
   */
  private base(): Base {
    if ("error" in this.baseInfo) {
      if (this.baseInfo.hostNotAllowed) throw connectFatal("HostNotAllowed", "webdav URL: HostNotAllowed");
      throw new Fatal(this.baseInfo.error);
    }
    return this.baseInfo;
  }

  /** Engine path → its segments ([] for ""), refusing empty, "." and ".." segments. */
  private segmentsOf(path: string): string[] {
    if (path === "") return [];
    const segments = path.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new Fatal("webdav paths may not contain empty, '.' or '..' segments");
    }
    if (utf8.encode(path).length > CAPABILITIES.maxPathBytes) throw new Fatal("webdav path is too long");
    return segments;
  }

  /** Absolute URL of `path`; collections (and the root) end in "/". */
  private url(path: string, collection = false): string {
    const segments = this.segmentsOf(path);
    const base = this.base().url;
    if (segments.length === 0) return base;
    return base + segments.map(encodeSegment).join("/") + (collection ? "/" : "");
  }

  /**
   * One request (plus at most one trailing-slash redirect, see Call.slashRedirect). Only 2xx (or
   * `init.ok`) is success; anything else is a typed error, a network failure Transient.
   */
  private async call(op: string, method: string, url: string, init: Call = {}): Promise<Response> {
    let res = await this.sendOnce(op, method, url, init.headers ?? {}, init.body ?? null);
    if (init.slashRedirect && [301, 302, 307, 308].includes(res.status) && isSlashRedirect(url, res.headers.get("location"))) {
      await res.body?.cancel();
      const headers = { ...(init.headers ?? {}) };
      if (method === "MOVE" && headers.destination !== undefined && !headers.destination.endsWith("/")) {
        headers.destination += "/";
      }
      res = await this.sendOnce(op, method, `${url}/`, headers, init.body ?? null);
    }
    const err = await this.classify(res, op);
    if (err) throw err;
    if (init.ok !== undefined && !init.ok.includes(res.status)) {
      await res.body?.cancel();
      if (res.status === 207) throw new Fatal(`webdav ${op} partially failed`, { status: 207 });
      throw new Fatal(`webdav ${op} failed: HTTP ${res.status}`, { status: res.status });
    }
    return res;
  }

  private async sendOnce(
    op: string,
    method: string,
    url: string,
    init: Record<string, string>,
    body: string | ReadableStream<Uint8Array> | null,
  ): Promise<Response> {
    const headers = new Headers(init);
    headers.set("authorization", this.authorization);
    // no-store on a GET or HEAD only (cacheModeFor); PROPFIND, PUT, MOVE, … are never cached.
    const req = new Request(url, { method, headers, body, redirect: "manual", ...cacheModeFor(method) });
    try {
      return await this.send(req);
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new Transient(`webdav ${op} failed: network error`);
    }
  }

  /**
   * classifyResponse plus WebDAV's own statuses: 423 Locked (e.g. Nextcloud's FileLocked while
   * another client writes) is Transient, with the code "Locked" when the server named none; 507
   * Insufficient Storage is Fatal, as retrying cannot free space.
   */
  private async classify(res: Response, op: string): Promise<ProviderError | null> {
    const status = res.status;
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    const err = await classifyResponse(res, `webdav ${op}`);
    if (err === null) return null;
    if (status === 423) {
      // A code always (the server's exception name, else "Locked"): after the retries the item
      // reads LOCKED_AT_STORAGE by it (src/engine/provider-errors.ts LOCK_CODES).
      return new Transient(err.message, { status, retryAfterMs, code: err.code ?? "Locked" });
    }
    if (status === 507) return new Fatal("destination is full", { status });
    return err;
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /**
   * PROPFIND at `url`: the resources it describes under the base URL, in document order.
   * `listed` (Depth 1): how many segments below the base URL the listed folder has, so a child
   * whose own segment cannot be addressed is reported instead of failing the listing.
   */
  private async propfind(url: string, depth: "0" | "1", listed?: number): Promise<Propfind> {
    const op = "PROPFIND";
    const xml = await this.retry(async () => {
      const res = await this.call(op, "PROPFIND", url, {
        headers: { depth, "content-type": "application/xml; charset=utf-8" },
        body: PROPFIND_BODY,
        slashRedirect: true,
      });
      return boundedText(res, `webdav ${op}`);
    });
    if (xmlElements(xml, "multistatus").length !== 1) throw new NotMultistatus(op);
    const base = this.base().segments;
    const out: DavResource[] = [];
    const undescribed: Propfind["undescribed"] = [];
    const unaddressable: Propfind["unaddressable"] = [];
    let outside = 0;
    for (const response of xmlElements(xml, "response")) {
      let props: string | null = null;
      for (const propstat of xmlElements(response, "propstat")) {
        if (!/^\s*HTTP\/\d(?:\.\d)?\s+2\d\d(?:\s|$)/.test(xmlText(propstat, "status") ?? "")) continue;
        props = (props ?? "") + (xmlElements(propstat, "prop")[0] ?? "");
      }
      const href = xmlText(response, "href");
      if (href === null) throw new Fatal(`webdav ${op} returned a response without an href`);
      const segments = this.hrefSegments(href, base, op, listed);
      if (segments === null) {
        outside++; // outside the base: not ours
        continue;
      }
      if (!Array.isArray(segments)) {
        // A child the app cannot address: reported, whatever its properties say (never parsed).
        unaddressable.push({ ...segments, isDir: props === null ? hrefIsDir(href) : isCollection(props) });
        continue;
      }
      if (props === null) {
        // A status-only response, or every property refused: the name exists but cannot be read.
        undescribed.push({ segments, isDir: hrefIsDir(href) });
        continue;
      }
      const isDir = isCollection(props);
      let size = 0;
      if (!isDir) {
        const length = xmlText(props, "getcontentlength")?.trim() ?? "";
        if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
          throw new Fatal(`webdav ${op} returned a file without a valid size`);
        }
        size = Number(length);
      }
      const mtime = Date.parse(xmlText(props, "getlastmodified")?.trim() ?? "");
      out.push({ segments, isDir, size, mtime: Number.isNaN(mtime) ? null : mtime });
    }
    return { resources: out, undescribed, unaddressable, outside };
  }

  /**
   * An href's path relative to the base URL, decoded per segment; null when it is not under the
   * base. Accepts an absolute path or an absolute URI (whose host is ignored).
   *
   * A segment that does not decode, decodes to "." or "..", or holds an encoded "/": without
   * `listed` (Depth 0) the PROPFIND fails Fatal. With `listed` (the listed folder's depth below the
   * base), such a segment where the base URL or the listed folder should be makes the href one of
   * another path (null); as the last segment right below the listed folder it is a child the app
   * cannot address (a `BadChild`); anywhere deeper the href names no child (null: a Depth 1
   * answer lists children only).
   */
  private hrefSegments(href: string, base: string[], op: string, listed?: number): string[] | BadChild | null {
    let path = href.trim();
    const origin = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/.exec(path);
    if (origin !== null) path = path.slice(origin[0].length) || "/";
    if (!path.startsWith("/")) throw new Fatal(`webdav ${op} returned a relative href`);
    path = path.replace(/[?#].*$/, "");
    const raws = path.split("/").filter((raw) => raw !== "");
    const child = listed === undefined ? null : base.length + listed;
    const segments: string[] = [];
    for (const [i, raw] of raws.entries()) {
      const d = decodeSegment(raw);
      if (d === null || d === "." || d === ".." || d.includes("/")) {
        if (child === null) {
          if (d?.includes("/")) throw new Fatal(`webdav ${op} returned a name containing '/'`);
          throw new Fatal(`webdav ${op} returned a malformed href`);
        }
        if (i !== child || raws.length !== child + 1) return null;
        for (let j = 0; j < base.length; j++) if (segments[j]!.normalize("NFC") !== base[j]) return null;
        return { parent: segments.slice(base.length), raw };
      }
      segments.push(d);
    }
    if (segments.length < base.length) return null;
    for (let i = 0; i < base.length; i++) if (segments[i]!.normalize("NFC") !== base[i]) return null;
    return segments.slice(base.length);
  }

  // ---------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      const { resources, outside } = await this.propfind(this.base().url, "0");
      const self = resources.find((r) => r.segments.length === 0);
      if (self === undefined) {
        return outside > 0
          ? { ok: false, detail: "the server's paths don't match this URL — check the exact path and its upper/lower case" }
          : { ok: false, detail: "the URL did not answer like a WebDAV server — check the URL" };
      }
      if (!self.isDir) return { ok: false, detail: "the URL points at a file, not a folder — check the URL" };
      return { ok: true };
    } catch (e) {
      if (isConnectFatal(e)) throw e; // HostNotAllowed: the API's own text (api/remotes.ts)
      if (e instanceof NotMultistatus) {
        return { ok: false, detail: "the URL did not answer like a WebDAV server — check the URL" };
      }
      if (e instanceof AuthExpired) {
        return e.status === 403
          ? { ok: false, detail: "access to this folder was denied — check the account's permissions" }
          : {
              ok: false,
              detail: "the server rejected the username or password — check them (use an app password where the provider offers one)",
            };
      }
      if (e instanceof NotFound) return { ok: false, detail: "no folder at this URL — check the URL" };
      if (e instanceof Fatal && e.status !== null && e.status >= 300 && e.status < 400) {
        return { ok: false, detail: "the server redirected the request — check the URL (https, exact path)" };
      }
      if (e instanceof Fatal && (e.status === 405 || e.status === 501)) {
        return { ok: false, detail: "the URL did not answer like a WebDAV server — check the URL" };
      }
      if (e instanceof ProviderError) return { ok: false, detail: e.message };
      return { ok: false, detail: "webdav connection test failed" };
    }
  }

  /** The request of `testConnection` (PROPFIND of the base folder, depth 0), its errors as they are. */
  async checkAccess(): Promise<void> {
    await this.propfind(this.base().url, "0");
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    if (cursor !== undefined) throw new Fatal("webdav list does not page");
    const parent = this.segmentsOf(dir).map((s) => s.normalize("NFC"));
    const { resources, undescribed, unaddressable } = await this.propfind(this.url(dir, true), "1", parent.length);
    const under = (r: { segments: string[] }) => parent.every((s, i) => r.segments[i]!.normalize("NFC") === s);
    // RFC 4918 always lists the folder itself. Without it the hrefs do not match the URL (e.g. a
    // proxy rewrote the path), and an empty listing would read as "the folder is empty".
    if (!resources.some((r) => r.segments.length === parent.length && under(r))) {
      throw new Fatal("webdav PROPFIND did not describe the requested folder");
    }
    const entries: Entry[] = [];
    for (const r of resources) {
      if (r.segments.length !== parent.length + 1 || !under(r)) continue; // the folder itself, or not a child
      const name = r.segments[parent.length]!;
      entries.push({
        path: dir === "" ? name : `${dir}/${name}`,
        size: r.size,
        mtime: r.mtime,
        isDir: r.isDir,
        validator: null,
      });
    }
    // Children the server would not describe show up in the scan as failed items, not silence.
    const unsupported: UnsupportedName[] = [];
    for (const u of undescribed) {
      if (u.segments.length !== parent.length + 1 || !under(u)) continue;
      const name = u.segments[parent.length]!;
      unsupported.push({ path: dir === "" ? name : `${dir}/${name}`, isDir: u.isDir, reason: "undescribed" });
    }
    // Children whose name the app cannot address fail alone (src/engine/scan.ts), at their segment as sent.
    for (const u of unaddressable) {
      if (u.parent.length !== parent.length || !under({ segments: u.parent })) continue;
      unsupported.push({ path: dir === "" ? u.raw : `${dir}/${u.raw}`, isDir: u.isDir, reason: "unaddressable" });
    }
    return unsupported.length > 0 ? { entries, unsupported } : { entries };
  }

  async stat(path: string): Promise<Entry | null> {
    if (path === "") throw new Fatal("webdav path is empty");
    let resources: DavResource[];
    try {
      resources = (await this.propfind(this.url(path), "0")).resources;
    } catch (e) {
      if (e instanceof NotFound) return null;
      throw e;
    }
    if (resources.length === 0) throw new Fatal("webdav PROPFIND returned no properties");
    // Only the resource asked for (M11): never another one the server described instead.
    const wanted = this.segmentsOf(path).map((s) => s.normalize("NFC"));
    const r = resources.find(
      (x) => x.segments.length === wanted.length && wanted.every((s, i) => x.segments[i]!.normalize("NFC") === s),
    );
    if (r === undefined) throw new Fatal("webdav PROPFIND did not describe the requested path");
    return { path, size: r.size, mtime: r.mtime, isDir: r.isDir, validator: null };
  }

  /** `_opts.ifMatch` is ignored: WebDAV validators are never trusted as strong (always null). */
  async read(
    path: string,
    range?: { start: number; end: number },
    _opts?: ReadOptions,
  ): Promise<ReadableStream<Uint8Array>> {
    if (path === "") throw new Fatal("webdav path is empty");
    const url = this.url(path);
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal("webdav read range is invalid");
      }
      if (end === start) return emptyStream();
    }
    // A ranged read must be byte ranges of the stored file, not of a compressed representation.
    const headers: Record<string, string> = range
      ? { range: `bytes=${range.start}-${range.end - 1}`, "accept-encoding": "identity" }
      : {};
    const res = await this.retry(() => this.call("GET", "GET", url, { headers }));
    const body = res.body ?? emptyStream();
    if (range === undefined) return body;
    if (res.status === 206) {
      const cr = /^bytes (\d+)-(\d+)\//.exec(res.headers.get("content-range") ?? "");
      const encoding = res.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
      if (encoding !== "" && encoding !== "identity") {
        await body.cancel().catch(() => {});
        throw new Fatal("webdav GET returned a compressed range");
      }
      if (cr === null || Number(cr[1]) !== range.start) {
        await body.cancel().catch(() => {});
        throw new Fatal("webdav GET returned a different range than requested");
      }
      return sliceStream(body, 0, range.end - range.start, "webdav GET"); // never more than asked for
    }
    return sliceStream(body, range.start, range.end - range.start, "webdav GET"); // server ignored Range
  }

  /**
   * One GET, as `read` sends it for a whole file: the bytes, and `{ path, size, mtime, isDir:
   * false, validator: null }` from its headers when `content-length` is digits, `last-modified`
   * parses and `content-encoding` is absent or `identity`; else `entry` null, and from then on
   * this instance asks `stat`, then `read`, one after the other (`statFirst`; plan 2026-11-23,
   * R9). A GET refused with a Fatal (a folder at the path: 405, or a 3xx to its slash form) takes
   * that same `stat` then `read` path, so the caller sees what `stat` sees (a folder, nothing).
   */
  async readWithEntry(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    if (this.statFirst) return this.statThenRead(path);
    if (path === "") throw new Fatal("webdav path is empty");
    const url = this.url(path);
    let res: Response;
    try {
      res = await this.retry(() => this.call("GET", "GET", url));
    } catch (e) {
      if (e instanceof Fatal && !isConnectFatal(e)) return this.statThenRead(path);
      throw e;
    }
    const body = res.body ?? emptyStream();
    const length = res.headers.get("content-length") ?? "";
    const mtime = Date.parse(res.headers.get("last-modified") ?? "");
    const encoding = res.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
    const described =
      /^\d+$/.test(length) && Number.isSafeInteger(Number(length)) && !Number.isNaN(mtime) && (encoding === "" || encoding === "identity");
    if (!described) {
      this.statFirst = true;
      return { entry: null, body };
    }
    return { entry: { path, size: Number(length), mtime, isDir: false, validator: null }, body };
  }

  /** `stat`, then (a file) `read`: NotFound when nothing is there; a folder answers its entry and an empty body. */
  private async statThenRead(path: string): Promise<{ entry: Entry; body: ReadableStream<Uint8Array> }> {
    const entry = await this.stat(path);
    if (entry === null) throw new NotFound("webdav GET failed: HTTP 404", { status: 404 });
    if (entry.isDir) return { entry, body: emptyStream() };
    return { entry, body: await this.read(path) };
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    if (path === "") throw new Fatal("webdav path is empty");
    checkSize(size, Math.min(CAPABILITIES.maxSingleUpload, CAPABILITIES.maxRequestBody), "webdav PUT");
    const url = this.url(path);
    let res: Response;
    try {
      res = await sendSized(body, size, (stream) =>
        this.call("PUT", "PUT", url, {
          headers: { "content-type": "application/octet-stream", "content-length": String(size) },
          body: stream,
          ok: DONE,
        }),
      );
    } catch (e) {
      // 409 Conflict: the parent is not a collection (RFC 4918 §9.7.1). When a file sits there
      // (mkdirs accepts MKCOL's 405 for any existing item), say so in the engine's terms: the
      // item fails with IN_THE_WAY, never "destination error: <server text>" (final review).
      if (e instanceof ProviderError && e.status === 409) {
        const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        if (parent !== "" && (await this.stat(parent).catch(() => null))?.isDir === false) {
          this.forget(parent);
          throw new Fatal("webdav PUT: a file is in the way", { code: "not_a_folder", status: 409 });
        }
      }
      if (e instanceof NotFound) throw await this.putNotFound(path);
      throw e;
    }
    await res.body?.cancel();
    this.written.add(path);
  }

  /** What a PUT's 404 means (plan 2026-11-22, R4): not visible yet (retryable), or gone. */
  private async putNotFound(path: string): Promise<ProviderError> {
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (parent !== "") {
      if (this.created.has(parent) || (await this.stat(parent).catch(() => null))?.isDir === true) {
        return new Transient("webdav PUT failed: HTTP 404 (not visible yet)", { status: 404, code: "PutNotVisibleYet" });
      }
      this.forget(parent);
    }
    return new NotFound("webdav PUT failed: HTTP 404", { status: 404, code: "PutNotFound" });
  }

  async beginUpload(_path: string): Promise<UploadSession> {
    throw new Fatal(NO_MULTIPART);
  }

  async uploadPart(
    _s: UploadSession,
    _partNumber: number,
    _body: ReadableStream<Uint8Array>,
    _size: number,
  ): Promise<PartReceipt> {
    throw new Fatal(NO_MULTIPART);
  }

  async finishUpload(_s: UploadSession, _parts: PartReceipt[]): Promise<void> {
    throw new Fatal(NO_MULTIPART);
  }

  async abortUpload(_s: UploadSession): Promise<void> {
    throw new Fatal(NO_MULTIPART);
  }

  async mkdirs(dir: string): Promise<void> {
    const segments = this.segmentsOf(dir);
    for (let i = 1; i <= segments.length; i++) {
      const path = segments.slice(0, i).join("/");
      if (this.ensured.has(path)) continue;
      // A level another call is making right now: wait for that request instead of sending one.
      let pending = this.making.get(path);
      if (pending === undefined) {
        const p = this.makeLevel(path);
        this.making.set(path, p);
        // Registered before any caller awaits `p`, so the entry is gone when they go on: a caller
        // that failed with it and calls again sends a new MKCOL.
        const clear = () => {
          if (this.making.get(path) === p) this.making.delete(path);
        };
        p.then(clear, clear);
        pending = p;
      }
      await pending;
    }
  }

  /** One level of `mkdirs`: its MKCOL, and what an answer other than 2xx means. Ensured only on success. */
  private async makeLevel(path: string): Promise<void> {
    const url = this.url(path, true);
    try {
      const res = await this.retry(() => this.call("MKCOL", "MKCOL", url, { ok: DONE }));
      await res.body?.cancel();
      this.created.add(path);
    } catch (e) {
      // 405: something exists there. If it is a file, it is accepted here and the next PUT
      // under it fails (409), which reports the problem where it matters.
      if (e instanceof ProviderError && e.status === 405) {
        this.ensured.add(path);
        return;
      }
      // Servers disagree on how to say "already exists" (409, 406, a 423 variant…): when the
      // failure is not about credentials and not worth retrying, check what is there.
      if (e instanceof ProviderError && !(e instanceof AuthExpired) && !e.retryable) {
        if ((await this.stat(path))?.isDir === true) {
          this.ensured.add(path);
          return;
        }
      }
      throw e;
    }
    this.ensured.add(path);
  }

  /** Forgets `path` and everything under it as ensured (and created) folders. */
  private forget(path: string): void {
    for (const d of this.ensured) if (d === path || d.startsWith(`${path}/`)) this.ensured.delete(d);
    for (const d of this.created) if (d === path || d.startsWith(`${path}/`)) this.created.delete(d);
  }

  /**
   * Runs `send` for a path that may be a collection addressed without its trailing "/". nginx
   * answers DELETE / MOVE of `/dir` with 409; if `path` then turns out to be a directory, `send`
   * is repeated once in collection form. (Apache's 301 to `/dir/` is handled in `call`.)
   */
  private async maybeCollection(path: string, send: (collection: boolean) => Promise<Response>): Promise<Response> {
    try {
      return await send(false);
    } catch (e) {
      if (!(e instanceof ProviderError) || e.status !== 409) throw e;
      if ((await this.stat(path))?.isDir !== true) throw e;
      return send(true);
    }
  }

  /**
   * `opts.expectNew` (set by the engine only after this instance's probe, `refusesOverwrite`, saw
   * the server refuse Overwrite: F onto a file and onto a folder): the MOVE goes first, with
   * Overwrite: F and without asking for the target; a refused one (`refusedTarget`) takes the
   * path below from its PROPFIND. Without it: today's path.
   */
  async move(from: string, to: string, opts?: PlaceOptions): Promise<void> {
    if (from === "" || to === "") throw new Fatal("webdav path is empty");
    this.url(from);
    this.url(to);
    this.forget(from);
    this.forget(to);
    // A folder's move takes the files written under it along (as delete does); `from` itself
    // stays in `written` until the loop below settles, as it gates the wait-and-resend.
    for (const f of this.written) if (f.startsWith(`${from}/`)) this.written.delete(f);
    if (from === to) {
      if ((await this.stat(from)) === null) throw new NotFound("webdav MOVE failed: the source does not exist", { status: 404 });
      return;
    }
    if (opts?.expectNew === true) {
      try {
        await this.moveSent(from, to, "F");
        return;
      } catch (e) {
        if (!refusedTarget(e)) throw e;
      }
    }
    // RFC 4918 §9.9.3: MOVE with Overwrite: T first DELETEs an existing destination, and a folder
    // there would go with everything in it. The engine only ever moves files onto files.
    if ((await this.stat(to))?.isDir === true) throw new Fatal("webdav MOVE: destination is a folder", { code: "not_a_file" });
    await this.moveSent(from, to, "T");
  }

  /**
   * MOVE `from` onto `to` with `overwrite`, through withRetry, with the wait-and-resend for a file
   * this instance just wrote (R1) and the lost-answer check (R2); `written` is settled here.
   */
  private async moveSent(from: string, to: string, overwrite: "T" | "F"): Promise<void> {
    const moveOnce = async (): Promise<void> => {
      let attempt = 0;
      await this.retry(async () => {
        attempt++;
        try {
          const res = await this.maybeCollection(from, (collection) =>
            this.call("MOVE", "MOVE", this.url(from, collection), {
              headers: { destination: this.url(to, collection), overwrite },
              ok: DONE,
              slashRedirect: true,
            }),
          );
          await res.body?.cancel();
        } catch (e) {
          // An earlier attempt may have moved the file with its response lost: the source is then
          // gone. Accept that only if the source is missing and the target is there, and never for
          // a file this instance just wrote: a server that does not show it yet also answers
          // "source missing" while an old version sits at the target, so that 404 goes to the
          // wait-and-resend below (a lost answer for such a file then ends MoveNotVisibleYet and
          // the step uploads it again, which is safe).
          if (
            attempt > 1 &&
            e instanceof NotFound &&
            !this.written.has(from) &&
            (await this.stat(from)) === null &&
            (await this.stat(to)) !== null
          ) {
            return;
          }
          throw e;
        }
      });
    };
    // A 404 for a file this instance just wrote (R1): the server may not show it yet, and the
    // MOVE did nothing, so it is sent again after each wait. A first-try 404 is never read as
    // "moved, answer lost" (R2): that stays inside moveOnce, after a Transient attempt only.
    for (let i = 0; ; i++) {
      try {
        await moveOnce();
        this.written.delete(from);
        return;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e;
        if (!this.written.has(from)) throw new NotFound("webdav MOVE failed: HTTP 404", { status: 404, code: "MoveNotFound" });
        if (i >= MOVE_VISIBLE_WAITS_MS.length) {
          this.written.delete(from);
          throw new Transient("webdav MOVE failed: HTTP 404 (not visible yet)", { status: 404, code: "MoveNotVisibleYet" });
        }
        await this.sleep(MOVE_VISIBLE_WAITS_MS[i]!);
      }
    }
  }

  /**
   * The probe (plan 2026-12-18, S3): whether this server refuses a MOVE with Overwrite: F onto an
   * existing file and onto an existing folder, leaving both intact. In `dir` (made if missing; not
   * for the root): `a` (1 byte), `b` (2 bytes) and a folder `c`, each a new temp name; MOVE `a`
   * onto `b`, then onto `c`, with Overwrite: F (`refusedOnce`); then `a`, `b` and `c` must be as
   * made. The three are deleted after, best effort. Any error or other answer: false; never throws.
   * An isolate that dies inside leaves at most the three temp names (the scan skips such files).
   */
  async refusesOverwrite(dir: string): Promise<boolean> {
    const at = (name: string) => (dir === "" ? name : `${dir}/${name}`);
    const a = at(probeName());
    const b = at(probeName());
    const c = at(probeName());
    try {
      if (dir !== "") await this.mkdirs(dir);
      await this.write(a, bytesOf(Uint8Array.of(1)), 1);
      await this.write(b, bytesOf(Uint8Array.of(2, 2)), 2);
      const made = await this.retry(() => this.call("MKCOL", "MKCOL", this.url(c, true), { ok: DONE }));
      await made.body?.cancel();
      if (!(await this.refusedOnce(a, b))) return false;
      if (!(await this.refusedOnce(a, c))) return false;
      const fileA = await this.stat(a);
      const fileB = await this.stat(b);
      const folder = await this.stat(c);
      return fileA?.isDir === false && fileA.size === 1 && fileB?.isDir === false && fileB.size === 2 && folder?.isDir === true;
    } catch {
      return false;
    } finally {
      for (const path of [a, b, c]) await this.delete(path).catch(() => {});
    }
  }

  /**
   * One MOVE of the probe, with Overwrite: F, outside withRetry and with no fallback: true only for
   * HTTP 412 (RFC 4918 §9.9.4: the target exists and Overwrite is F). A 404 (the server does not
   * show `from` yet) is sent again after each wait of MOVE_VISIBLE_WAITS_MS and decides nothing
   * while it lasts; one on the last try, and every other status, answer false.
   */
  private async refusedOnce(from: string, to: string): Promise<boolean> {
    for (let i = 0; ; i++) {
      const res = await this.sendOnce("MOVE", "MOVE", this.url(from), { destination: this.url(to), overwrite: "F" }, null);
      const status = res.status;
      await res.body?.cancel();
      if (status === 412) return true;
      if (status !== 404 || i >= MOVE_VISIBLE_WAITS_MS.length) return false;
      await this.sleep(MOVE_VISIBLE_WAITS_MS[i]!);
    }
  }

  async copy(_from: string, _to: string, _known?: { size: number; validator: string | null }): Promise<void> {
    throw new Fatal("webdav copy is not supported");
  }

  async delete(path: string): Promise<void> {
    if (path === "") throw new Fatal("webdav refuses to delete the root");
    this.url(path);
    this.forget(path);
    for (const f of this.written) if (f === path || f.startsWith(`${path}/`)) this.written.delete(f);
    try {
      const res = await this.retry(() =>
        this.maybeCollection(path, (collection) =>
          this.call("DELETE", "DELETE", this.url(path, collection), { ok: DONE, slashRedirect: true }),
        ),
      );
      await res.body?.cancel();
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
  }
}

export function createWebdavProvider(cfg: WebdavConfig, deps: WebdavDeps = {}): Provider {
  return new WebdavProvider(cfg, deps);
}
