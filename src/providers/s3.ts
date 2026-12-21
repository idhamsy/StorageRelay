/**
 * S3-compatible adapter (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO), signed with
 * SigV4 by aws4fetch. Everything the engine sees goes through the Provider interface.
 *
 * - Keys: `prefix/path`, each segment percent-encoded per SigV4 (all but A–Z a–z 0–9 - _ . ~),
 *   so "+" goes out as %2B (a raw "+" in an S3 path is a space) and "/" stays a separator.
 *   "." and ".." segments are refused: URL parsing would resolve them away.
 * - Bodies: streamed through FixedLengthStream so workerd sends a real Content-Length (S3
 *   rejects chunked uploads; Workers drop a hand-set Content-Length on a plain stream), and
 *   signed as UNSIGNED-PAYLOAD. The XML bodies we build are hashed.
 * - Request size: a PutObject or UploadPart body is at most `maxRequestBody` (MAX_REQUEST_BODY,
 *   100,664,928 bytes: shared/request-limit.ts), under Cloudflare's 100 MiB limit on a request
 *   body a Workflow sends. The engine never hands either more (its part size is at most 96 MiB
 *   here, and a file over that goes in parts); `write` and `uploadPart` refuse a larger declared
 *   size before any request, as a backstop (an upload session begun with larger parts before the
 *   cap existed fails its next part, and the file starts again).
 * - Copies (`copy`, and `move` = copy + delete) are server-side: CopyObject up to 5 GiB, above
 *   that a multipart upload of UploadPartCopy parts (1 GiB, 4 in flight), every request
 *   conditional on the source's ETag when it has a strong one.
 * - Small response bodies (testConnection, CreateMultipartUpload, 2xx bodies that may hold an
 *   <Error>) are read up to 1 MiB; a larger one fails Fatal.
 * - `readWithEntry` (a whole-file copy's source read, plan 2026-11-23 R9): one GetObject whose
 *   headers give the entry `stat` would build from HeadObject; after one answer without a usable
 *   Content-Length the instance asks HeadObject, then GetObject, as before.
 * - Retries: every request whose body we can rebuild goes through withRetry; streamed PUTs
 *   (write, uploadPart) are tried once and fail as typed errors for the engine to reschedule.
 *   A source that yields more or fewer bytes than declared fails Fatal (retrying cannot help).
 * - Redirects are never followed (`redirect: "manual"`) and never success: S3 answers a request
 *   to the wrong region with 301 PermanentRedirect, which would otherwise read as an empty 2xx.
 * - Endpoints must be https (http to localhost, 127.0.0.1 and *.fake.test only with
 *   ALLOW_LOCAL_HTTP="true": tests, local dev; see parseServiceUrl) and name a public host
 *   (host-rules.ts; a stored endpoint it refuses fails connect-fatal HostNotAllowed). Virtual-host
 *   style needs a DNS-safe bucket name; dotted names fall back to path-style (TLS wildcards do
 *   not cover them).
 * - Errors carry the operation and HTTP status only — never URLs, keys, credentials or bodies.
 * - Names (`encodeNames`, spec 2026-11-17 §5.3): off, a key segment is the path segment itself,
 *   and an empty key segment ("/x", "a//b", a "dir/" object holding data) is `unsupported`. On,
 *   every path segment goes through NAME_CODECS.s3 (`toNative`), so a key may start with "/" or
 *   hold "//", and `list` answers each name after the listing prefix through `toStandard`: an
 *   empty name is `‛`, so "dir/" holding data is the file `dir/‛`. A name holding "/", or a
 *   common prefix not ending in "/" (a server that ignores the delimiter), is `unsupported`
 *   (reason "unaddressable") at `<dir>/<name as sent>`, never dropped; a zero-byte such key
 *   ending in "/" is a folder marker. The request URL keeps empty segments (aws4fetch does not
 *   collapse "//" for service "s3", nor does the URL parser).
 * - Upload sessions (`{ kind: "s3", path, uploadId, key }`): `key` is the full object key, root
 *   prefix included, the upload began under. UploadPart, Complete and Abort address the object by
 *   it, so a session outlives a flip of `encodeNames` (the janitor aborts a dead run's upload under
 *   the key it began with, whatever the option now says). A session recorded before `key` existed
 *   is addressed by its path, as then. A `key` outside this remote's root prefix, with a "." or
 *   ".." segment, over 1024 bytes, or other than one of the two keys its path has (option off or
 *   on) is refused before any request (`sessionOf`).
 */
import { AwsClient } from "aws4fetch";
import { MAX_REQUEST_BODY } from "../../shared/request-limit.js";
import { encodesNames, NAME_CODECS, type NameCodec } from "./name-codec.js";
import {
  boundedText,
  classifyResponse,
  emptyStream,
  parseServiceUrl,
  serverCode,
  sliceStream,
  withRetry,
  type RetryOptions,
  uncachedFetch,
  cacheModeFor,
} from "./http.js";
import { checkSize, sendSized } from "./upload.js";
import { escapeXml, xmlElements, xmlText } from "./xml.js";
import {
  AuthExpired,
  connectFatal,
  Fatal,
  isConnectFatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  Transient,
  type Capabilities,
  type Entry,
  type ListPage,
  type PartReceipt,
  type Provider,
  type ProviderNames,
  type ReadOptions,
  type UnsupportedName,
  type UploadSession,
} from "./types.js";

export interface S3Config {
  /** Service URL without the bucket, e.g. https://s3.us-east-1.amazonaws.com. */
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** https://host/bucket/key (true) or https://bucket.host/key (false). */
  pathStyle: boolean;
  /** "" or "a/b" without slashes at the ends: every key lives under it. */
  prefix: string;
  /** The store requires equal part sizes (R2). */
  fixedPartSize: boolean;
  /**
   * Encode names this storage cannot hold (src/providers/name-codec.ts, set "s3"). absent = false:
   * a remote saved before this option existed.
   */
  encodeNames?: boolean;
}

export interface S3Deps {
  fetch?: typeof fetch;
  /** Backoff tuning for retried requests (tests pass a no-op sleep). */
  retry?: RetryOptions;
  /** Tests lower these: largest CopyObject source, and the part size of a multipart copy. */
  copyLimits?: { single: number; part: number };
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MAX_KEY_BYTES = 1024;
const MAX_OBJECT_COPY = 5 * GiB;
const MAX_PARTS = 10_000;
/**
 * `capabilities.caseSensitiveNames` of every S3 provider: keys are compared byte for byte. Also
 * read, without a provider, through `staticCapabilitiesOf` (registry.ts).
 */
export const S3_CASE_SENSITIVE_NAMES = true;
export const COPY_PART_BYTES = 1024 * 1024 * 1024; // 1 GiB parts over MAX_OBJECT_COPY (5 GiB)
export const COPY_PARALLEL = 4; // copied parts in flight at once
const MAX_SMALL_BODY = 1024 * 1024; // testConnection, CreateMultipartUpload, 2xx bodies read by okBody
const XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";

const utf8 = new TextEncoder();
const byteLength = (s: string) => utf8.encode(s).length;

/** SigV4 URI encoding of one key segment (or query value). */
export function encodeSegment(s: string): string {
  let out: string;
  try {
    out = encodeURIComponent(s);
  } catch {
    throw new Fatal("s3 path is not valid Unicode");
  }
  return out.replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Inverse of S3's `encoding-type=url` (form-style: "+" is a space). */
function decodeListed(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, "%20"));
  } catch {
    throw new Fatal("s3 ListObjectsV2 returned a malformed key");
  }
}

const bareEtag = (e: string) => e.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");

/**
 * The strong validator an ETag header gives, or null: a weak ETag (`W/…`) only says the content
 * is equivalent, so the nonce-reuse rule (spec §8.2) cannot rely on it, and it never matches a
 * strong If-Match.
 */
const strongEtag = (e: string | null): string | null => (e === null || /^\s*W\//.test(e) ? null : bareEtag(e));

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A 301 that named the bucket's real region (x-amz-bucket-region). */
class WrongRegion extends Fatal {
  constructor(
    message: string,
    readonly region: string,
    status: number,
    code: string | null,
  ) {
    super(message, { status, ...(code === null ? {} : { code }) });
  }
}

interface Call {
  headers?: Record<string, string>;
  body?: BodyInit | null;
}

/** A 404 about the multipart upload of a copy, not its source: Transient (the retry starts over). */
function uploadGone(e: NotFound): Transient {
  return new Transient("s3 copy failed: the multipart upload is no longer there", {
    status: 404,
    ...(e.code === null ? {} : { code: e.code }),
  });
}

/**
 * A HeadObject refusal that names no code: a 403 (AuthExpired) or 400 (Fatal) with an empty body,
 * which is every HEAD error. `stat` then reads the code with a 1-byte GET (`refusalOf`).
 */
const refusedWithoutCode = (e: unknown): e is ProviderError =>
  (e instanceof AuthExpired || e instanceof Fatal) && e.code === null && (e.status === 403 || e.status === 400);

/** A full object key as a URL path: each segment SigV4-encoded, "/" kept. */
const encodeKey = (key: string) => key.split("/").map(encodeSegment).join("/");

/** `dir` and one standard name, as a path (src/engine/paths.ts `joinRel`). */
const childPath = (dir: string, name: string) => (dir === "" ? name : `${dir}/${name}`);

class S3Provider implements Provider {
  readonly capabilities: Capabilities;
  /** Set only with `encodeNames` on: absent, names are stored as they are. */
  declare readonly names?: ProviderNames;
  /** NAME_CODECS.s3 with `encodeNames` on, else null. */
  private readonly codec: NameCodec | null;
  private readonly client: AwsClient;
  private readonly send: (r: Request) => Promise<Response>;
  private readonly retryOpts: RetryOptions;
  private readonly copyLimits: { single: number; part: number };
  /** "" or "a/b/": every key starts with it. */
  private readonly rootPrefix: string;
  /** Bucket URL ending in "/", or the reason the config cannot be used (`hostNotAllowed`: the host rules refused the endpoint). */
  private readonly bucketUrl: string | { error: string; hostNotAllowed?: true };
  /** `readWithEntry` once met an answer it could not build an entry from: it asks `stat` first now (R9). */
  private statFirst = false;

  constructor(private readonly cfg: S3Config, deps: S3Deps) {
    const root = cfg.prefix.replace(/^\/+|\/+$/g, "");
    this.rootPrefix = root === "" ? "" : `${root}/`;
    // The rule of `nameCodecOf` (registry.ts), which s3.ts cannot import (registry.ts imports it).
    this.codec = encodesNames(cfg) ? NAME_CODECS.s3 : null;
    if (this.codec !== null) {
      const codec = this.codec;
      const rootPrefix = this.rootPrefix;
      this.names = Object.freeze({
        native: codec.toNative,
        display: codec.display,
        // Standard `‛` is the native "". Alone at the bucket root (no prefix) it is the empty key,
        // which S3 cannot hold; as the last segment anywhere else the key ends in "/", which the
        // listing answers as the file only when it holds data (no data: a folder marker, skipped).
        // An empty segment inside a key ("a//b") is stored and listed back.
        emptyNames: Object.freeze({
          storage: "S3" as const,
          refuses(path: string, size: number): boolean {
            const native = path.split("/").map((s) => codec.toNative(s));
            if (native[native.length - 1] !== "") return false;
            return size === 0 || (rootPrefix === "" && native.length === 1);
          },
        }),
      });
    }
    const keyRoom = MAX_KEY_BYTES - byteLength(this.rootPrefix);
    this.capabilities = {
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: cfg.fixedPartSize,
      minPartSize: 5 * MiB,
      maxParts: MAX_PARTS,
      maxSingleUpload: 5 * GiB,
      maxRequestBody: MAX_REQUEST_BODY,
      maxNameBytes: keyRoom,
      maxPathBytes: keyRoom,
      atomicMove: false,
      backslashInNames: true,
      caseSensitiveNames: S3_CASE_SENSITIVE_NAMES,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      // Each list is one stateless request; a seventh would only wait for a connection (R1).
      scanConcurrency: 6,
      // Every request is stateless and the instance keeps nothing per file (plan 2026-11-23, R2).
      smallReads: 6,
      smallWrites: 6,
      // GET with If-Match is checked by the server in the request that returns the bytes, and
      // `read` checks the response's ETag as well (spec §8.2; engine/transfer-parts.ts).
      atomicConditionalRead: true,
    };
    this.client = new AwsClient({
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      service: "s3",
      region: cfg.region,
      retries: 0,
    });
    // No GET or HEAD through Cloudflare's cache (uncachedFetch): a signed HEAD must reach the
    // server as a HEAD.
    this.send = uncachedFetch(deps.fetch);
    this.retryOpts = deps.retry ?? {};
    this.copyLimits = deps.copyLimits ?? { single: MAX_OBJECT_COPY, part: COPY_PART_BYTES };
    this.bucketUrl = S3Provider.bucketUrlFor(cfg);
  }

  private static bucketUrlFor(cfg: S3Config): string | { error: string; hostNotAllowed?: true } {
    const parsed = parseServiceUrl(cfg.endpoint);
    if ("problem" in parsed) {
      return { error: `s3 endpoint ${parsed.problem}`, ...(parsed.hostNotAllowed ? { hostNotAllowed: true as const } : {}) };
    }
    const url = parsed.url;
    if (!/^[A-Za-z0-9.\-_]{1,255}$/.test(cfg.bucket)) return { error: "s3 bucket name is not valid" };
    // A dotted bucket breaks TLS on bucket.host (the wildcard covers one label): use path-style.
    const pathStyle = cfg.pathStyle || cfg.bucket.includes(".");
    if (!pathStyle && !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(cfg.bucket)) {
      return { error: "s3 bucket name is not valid for virtual-host style — turn on path-style" };
    }
    const base = url.pathname.replace(/\/+$/, "");
    return pathStyle
      ? `${url.protocol}//${url.host}${base}/${cfg.bucket}/`
      : `${url.protocol}//${cfg.bucket}.${url.host}${base}/`;
  }

  /**
   * The bucket URL. An endpoint the host rules refuse (stored before them, or written around the
   * API) fails connect-fatal HostNotAllowed before any request: the API answers host_not_allowed
   * and a run ends instead of failing every item. Every other problem is Fatal.
   */
  private base(): string {
    if (typeof this.bucketUrl !== "string") {
      if (this.bucketUrl.hostNotAllowed) throw connectFatal("HostNotAllowed", "s3 endpoint: HostNotAllowed");
      throw new Fatal(this.bucketUrl.error);
    }
    return this.bucketUrl;
  }

  /**
   * Full object key (or, for `list`, folder key without its trailing "/") for an engine path:
   * with `encodeNames` on, each segment as its native name.
   */
  private key(path: string): string {
    if (path === "") throw new Fatal("s3 path is empty");
    const codec = this.codec;
    const key = this.rootPrefix + (codec === null ? path : path.split("/").map((s) => codec.toNative(s)).join("/"));
    if (key.split("/").some((s) => s === "." || s === "..")) {
      throw new Fatal("s3 paths may not contain '.' or '..' segments");
    }
    if (byteLength(key) > MAX_KEY_BYTES) throw new Fatal("s3 key is longer than 1024 bytes");
    return key;
  }

  /** The key of an object: never empty (only the path `‛` at the bucket root, encoded, maps to ""). */
  private objectKey(path: string): string {
    const key = this.key(path);
    if (key === "") throw new Fatal("s3 path is empty");
    return key;
  }

  private encodedKey(path: string): string {
    return encodeKey(this.objectKey(path));
  }

  private objectUrl(path: string, query = ""): string {
    return this.base() + this.encodedKey(path) + query;
  }

  /** The URL of the object at the full key `key` (an upload session's, see `sessionOf`). */
  private keyUrl(key: string, query: string): string {
    return this.base() + encodeKey(key) + query;
  }

  private bucketQuery(params: [string, string][]): string {
    return `${this.base()}?${params.map(([k, v]) => `${k}=${encodeSegment(v)}`).join("&")}`;
  }

  /** One signed request; only 2xx is success. Non-2xx is a typed error, network failure Transient. */
  private async call(op: string, method: string, url: string, init: Call = {}): Promise<Response> {
    const signed = await this.client.sign(url, {
      method,
      headers: init.headers ?? {},
      body: init.body ?? null,
      redirect: "manual",
      // no-store on a GET or HEAD only (cacheModeFor): on a PUT or POST the runtime would add a
      // Cache-Control that S3 stores as the object's metadata. Signed with the init, so the
      // Request aws4fetch builds carries it (uncachedFetch then passes it on as it is).
      ...cacheModeFor(method),
    });
    let res: Response;
    try {
      res = await this.send(signed);
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      throw new Transient(`s3 ${op} failed: network error`);
    }
    const region = res.status >= 300 && res.status < 400 ? res.headers.get("x-amz-bucket-region") : null;
    const err = await classifyResponse(res, `s3 ${op}`);
    if (err) {
      if (region !== null && /^[a-z0-9-]{1,32}$/.test(region)) throw new WrongRegion(err.message, region, err.status ?? 0, err.code);
      throw err;
    }
    return res;
  }

  /** A PUT with a streamed body of exactly `size` bytes (not retried: the stream is consumed). */
  private async putSized(
    op: string,
    url: string,
    headers: Record<string, string>,
    body: ReadableStream<Uint8Array>,
    size: number,
  ): Promise<Response> {
    return sendSized(body, size, (stream) =>
      this.call(op, "PUT", url, { headers: { ...headers, "content-length": String(size) }, body: stream }),
    );
  }

  private retry<T>(fn: () => Promise<T>): Promise<T> {
    return withRetry(fn, this.retryOpts);
  }

  /**
   * Reads a 2xx body that S3 may use to report a failure (CopyObject, UploadPartCopy,
   * CompleteMultipartUpload), up to MAX_SMALL_BODY.
   */
  private async okBody(op: string, res: Response): Promise<string> {
    const text = await boundedText(res, `s3 ${op}`, MAX_SMALL_BODY);
    if (xmlElements(text, "Error").length > 0) {
      const safe = serverCode(xmlText(text, "Code"));
      throw new Transient(`s3 ${op} failed: HTTP ${res.status} with an error body${safe ? ` (${safe})` : ""}`, {
        status: res.status,
        ...(safe ? { code: safe } : {}),
      });
    }
    return text;
  }

  // ---------------------------------------------------------------------------- Provider

  async testConnection(): Promise<{ ok: true } | { ok: false; detail: string }> {
    try {
      const url = this.bucketQuery([
        ["list-type", "2"],
        ["max-keys", "1"],
        ["prefix", this.rootPrefix],
      ]);
      const xml = await this.retry(async () =>
        boundedText(await this.call("ListObjectsV2", "GET", url), "s3 ListObjectsV2", MAX_SMALL_BODY),
      );
      if (xmlElements(xml, "ListBucketResult").length !== 1) {
        return { ok: false, detail: "the endpoint did not answer like an S3 service — check the endpoint URL" };
      }
      return { ok: true };
    } catch (e) {
      if (isConnectFatal(e)) throw e; // HostNotAllowed: the API's own text (api/remotes.ts)
      if (e instanceof WrongRegion) {
        return { ok: false, detail: `the bucket is in region ${e.region} — set that region (and its endpoint)` };
      }
      if (e instanceof Fatal && e.code === "AuthorizationHeaderMalformed") {
        return { ok: false, detail: "the region does not match this endpoint — check the region setting" };
      }
      if (e instanceof AuthExpired) {
        if (e.code === "InvalidAccessKeyId") return { ok: false, detail: "the access key ID is not recognised" };
        if (e.code === "SignatureDoesNotMatch") {
          return { ok: false, detail: "signature mismatch — check the secret access key and region" };
        }
        return { ok: false, detail: `access denied — check the key's permissions on ${this.cfg.bucket}` };
      }
      if (e instanceof NotFound) return { ok: false, detail: `bucket ${this.cfg.bucket} not found at this endpoint` };
      if (e instanceof ProviderError) return { ok: false, detail: e.message };
      return { ok: false, detail: "s3 connection test failed" };
    }
  }

  /**
   * The request of `testConnection` (ListObjectsV2 of the remote's prefix, one key at most), its
   * errors as they are. A key without the list permission answers a 403 AccessDenied, which is
   * about the bucket's policy, not the key (the run's check goes on; `isRunLevel`).
   */
  async checkAccess(): Promise<void> {
    const url = this.bucketQuery([
      ["list-type", "2"],
      ["max-keys", "1"],
      ["prefix", this.rootPrefix],
    ]);
    await this.retry(async () => boundedText(await this.call("ListObjectsV2", "GET", url), "s3 ListObjectsV2", MAX_SMALL_BODY));
  }

  async list(dir: string, cursor?: string): Promise<ListPage> {
    const prefix = dir === "" ? this.rootPrefix : `${this.key(dir)}/`;
    const params: [string, string][] = [
      ["list-type", "2"],
      ["delimiter", "/"],
      ["encoding-type", "url"],
      ["prefix", prefix],
    ];
    if (cursor !== undefined) params.push(["continuation-token", cursor]);
    const url = this.bucketQuery(params);
    const xml = await this.retry(async () => boundedText(await this.call("ListObjectsV2", "GET", url), "s3 ListObjectsV2"));
    if (xmlElements(xml, "ListBucketResult").length !== 1) throw new Fatal("s3 ListObjectsV2 returned an unexpected body");

    const urlEncoded = xmlText(xml, "EncodingType")?.trim() === "url";
    const decode = urlEncoded ? decodeListed : (s: string) => s;
    const codec = this.codec;
    const entries: Entry[] = [];
    const unsupported: UnsupportedName[] = [];
    for (const c of xmlElements(xml, "Contents")) {
      const key = decode(xmlText(c, "Key") ?? "");
      if (!key.startsWith(prefix)) continue;
      // A size that is not a non-negative safe integer (a broken or hostile server) is never stored.
      const sizeText = xmlText(c, "Size")?.trim() ?? "";
      const size = /^\d+$/.test(sizeText) && Number.isSafeInteger(Number(sizeText)) ? Number(sizeText) : null;
      let path: string;
      if (codec !== null) {
        // The name after the listing prefix, never sliced from the raw key. A "/" in it is a key a
        // delimiter listing never returns (a server ignoring the delimiter): no standard path is
        // guessed for it. A zero-byte one ending in "/" is a folder marker, as with the option
        // off; any other is reported "unaddressable" under the listed folder, the name as sent
        // (its standard path is unknown, so mirror deletes nothing: a scan gap).
        const name = key.slice(prefix.length);
        if (name.includes("/")) {
          if (name.endsWith("/") && size === 0) continue;
          unsupported.push({ path: childPath(dir, name), isDir: false, reason: "unaddressable" });
          continue;
        }
        // An empty "dir/" (the key is the prefix) is a folder marker; one holding data is the file `dir/‛`.
        if (name === "" && size === 0) continue;
        path = childPath(dir, codec.toStandard(name));
      } else {
        if (key.endsWith("/")) {
          // An empty "dir/" is a folder marker; one holding data is an object no path can name.
          if (size !== null && size > 0) {
            unsupported.push({ path: key.slice(this.rootPrefix.length), isDir: false });
          }
          continue;
        }
        path = key.slice(this.rootPrefix.length);
      }
      if (size === null) {
        unsupported.push({ path, isDir: false, reason: "size" });
        continue;
      }
      const mtime = Date.parse(xmlText(c, "LastModified") ?? "");
      const etag = xmlText(c, "ETag");
      entries.push({
        path,
        size,
        mtime: Number.isNaN(mtime) ? null : mtime,
        isDir: false,
        validator: strongEtag(etag),
      });
    }
    for (const cp of xmlElements(xml, "CommonPrefixes")) {
      const p = decode(xmlText(cp, "Prefix") ?? "");
      if (!p.startsWith(prefix) || p.length <= prefix.length) continue;
      if (codec !== null) {
        // "dir//" is the folder `dir/‛`. A prefix not ending in the delimiter, or a name holding
        // "/", is never returned by a delimiter listing: reported "unaddressable" as above, the
        // name as sent (without the closing delimiter when there is one).
        const name = p.endsWith("/") ? p.slice(prefix.length, -1) : p.slice(prefix.length);
        if (!p.endsWith("/") || name.includes("/")) {
          unsupported.push({ path: childPath(dir, name), isDir: true, reason: "unaddressable" });
          continue;
        }
        entries.push({ path: childPath(dir, codec.toStandard(name)), size: 0, mtime: null, isDir: true, validator: null });
        continue;
      }
      const path = p.slice(this.rootPrefix.length, -1);
      if (p.length === prefix.length + 1) {
        unsupported.push({ path, isDir: true, encodable: true }); // "dir//": a folder with an empty name
        continue;
      }
      entries.push({ path, size: 0, mtime: null, isDir: true, validator: null });
    }

    const page: ListPage = { entries };
    if (unsupported.length > 0) page.unsupported = unsupported;
    if (xmlText(xml, "IsTruncated")?.trim() !== "true") return page;
    const next = xmlText(xml, "NextContinuationToken");
    if (next === null || next === "") throw new Fatal("s3 ListObjectsV2 is truncated without a continuation token");
    page.cursor = next;
    return page;
  }

  async stat(path: string): Promise<Entry | null> {
    const url = this.objectUrl(path);
    let res: Response;
    try {
      res = await this.retry(() => this.call("HeadObject", "HEAD", url));
    } catch (e) {
      if (e instanceof NotFound) return null;
      if (refusedWithoutCode(e)) throw await this.refusalOf(url, e);
      throw e;
    }
    const length = res.headers.get("content-length");
    if (length === null || !/^\d+$/.test(length)) throw new Fatal("s3 HeadObject returned no Content-Length");
    const mtime = Date.parse(res.headers.get("last-modified") ?? "");
    const etag = res.headers.get("etag");
    return {
      path,
      size: Number(length),
      mtime: Number.isNaN(mtime) ? null : mtime,
      isDir: false,
      validator: strongEtag(etag),
    };
  }

  /**
   * The error to throw for a HeadObject refused with a 400 or 403 and no code (a HEAD answer has
   * no body). The same object is asked once more as a signed 1-byte GET (`Range: bytes=0-0`, no
   * retry), whose error body names the code: a refused key or signature (InvalidAccessKeyId,
   * SignatureDoesNotMatch, …) then reads as a reconnect (provider-errors.ts
   * ACCOUNT_WIDE_403_CODES; verify's `isRunLevel`), a real AccessDenied stays "refused access to
   * this file". That error is returned when it is a 400, 401 or 403 with a code; anything else (the
   * GET answers, a 404, a code-less or network failure) returns the HEAD's own error `head`. The
   * returned GET error's message reads "s3 GetObject failed …" although the caller asked for a
   * stat; it is seen in logs only (the item text is built from its class, status and code).
   */
  private async refusalOf(url: string, head: ProviderError): Promise<ProviderError> {
    try {
      const res = await this.call("GetObject", "GET", url, { headers: { range: "bytes=0-0" } });
      await res.body?.cancel().catch(() => {});
    } catch (e) {
      if (e instanceof ProviderError && e.code !== null && (e.status === 400 || e.status === 401 || e.status === 403)) return e;
    }
    return head;
  }

  async read(
    path: string,
    range?: { start: number; end: number },
    opts: ReadOptions = {},
  ): Promise<ReadableStream<Uint8Array>> {
    const url = this.objectUrl(path);
    if (range !== undefined) {
      const { start, end } = range;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
        throw new Fatal("s3 read range is invalid");
      }
      if (end === start) return emptyStream();
    }
    const headers: Record<string, string> = range ? { range: `bytes=${range.start}-${range.end - 1}` } : {};
    if (opts.ifMatch !== undefined) headers["if-match"] = `"${opts.ifMatch}"`;
    let res: Response;
    try {
      res = await this.retry(() => this.call("GetObject", "GET", url, { headers }));
    } catch (e) {
      if (opts.ifMatch !== undefined && e instanceof ProviderError && e.status === 412) {
        throw new PreconditionFailed("s3 GetObject: the object changed (If-Match failed)", { status: 412 });
      }
      throw e;
    }
    const body = res.body ?? emptyStream();
    if (opts.ifMatch !== undefined && strongEtag(res.headers.get("etag")) !== opts.ifMatch) {
      // A server that ignores If-Match: never hand out bytes of a version nobody asked for.
      await body.cancel().catch(() => {});
      throw new PreconditionFailed("s3 GetObject: the object's ETag is not the one required", { status: res.status });
    }
    if (range === undefined) return body;
    if (res.status === 206) {
      const cr = /^bytes (\d+)-(\d+)\//.exec(res.headers.get("content-range") ?? "");
      if (cr === null || Number(cr[1]) !== range.start) {
        await body.cancel().catch(() => {});
        throw new Fatal("s3 GetObject returned a different range than requested");
      }
      return body;
    }
    return sliceStream(body, range.start, range.end - range.start, "s3 GetObject"); // server ignored Range
  }

  /**
   * One GetObject: the bytes, and the entry `stat` builds from HeadObject, taken from the same
   * headers (`content-length` digits, `last-modified`, the strong ETag). No usable
   * `content-length`: `entry` null, and from then on this instance asks `stat`, then `read`, one
   * after the other (`statFirst`): a server whose answers never describe the file costs one GET
   * per step, not one per file (plan 2026-11-23, R9).
   */
  async readWithEntry(path: string): Promise<{ entry: Entry | null; body: ReadableStream<Uint8Array> }> {
    if (this.statFirst) {
      const entry = await this.stat(path);
      if (entry === null) throw new NotFound("s3 HeadObject failed: HTTP 404", { status: 404 });
      return { entry, body: await this.read(path) };
    }
    const url = this.objectUrl(path);
    const res = await this.retry(() => this.call("GetObject", "GET", url));
    const body = res.body ?? emptyStream();
    const length = res.headers.get("content-length");
    if (length === null || !/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
      this.statFirst = true;
      return { entry: null, body };
    }
    const mtime = Date.parse(res.headers.get("last-modified") ?? "");
    const entry: Entry = {
      path,
      size: Number(length),
      mtime: Number.isNaN(mtime) ? null : mtime,
      isDir: false,
      validator: strongEtag(res.headers.get("etag")),
    };
    return { entry, body };
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number): Promise<void> {
    checkSize(size, this.capabilities.maxSingleUpload, "s3 PutObject");
    // A backstop: the engine sends a file over the request cap in parts.
    checkSize(size, this.capabilities.maxRequestBody, "s3 PutObject");
    const url = this.objectUrl(path);
    const res = await this.putSized("PutObject", url, { "content-type": "application/octet-stream" }, body, size);
    await res.body?.cancel();
  }

  async beginUpload(path: string): Promise<UploadSession> {
    const url = this.objectUrl(path, "?uploads");
    // The native key, root prefix included: the session addresses the upload by it from now on.
    const key = this.objectKey(path);
    const xml = await this.retry(async () =>
      boundedText(
        await this.call("CreateMultipartUpload", "POST", url, { headers: { "content-type": "application/octet-stream" } }),
        "s3 CreateMultipartUpload",
        MAX_SMALL_BODY,
      ),
    );
    const uploadId = xmlText(xml, "UploadId")?.trim() ?? "";
    if (uploadId === "") throw new Fatal("s3 CreateMultipartUpload returned no UploadId");
    return { kind: "s3", path, uploadId, key };
  }

  async uploadPart(
    s: UploadSession,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
  ): Promise<PartReceipt> {
    const { uploadId, key } = this.sessionOf(s);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
      throw new Fatal("s3 UploadPart: part number must be 1–10000");
    }
    // S3's 5 GiB part limit, and the request cap (a backstop: the engine's parts are within it).
    checkSize(size, Math.min(5 * GiB, this.capabilities.maxRequestBody), "s3 UploadPart");
    const url = this.keyUrl(key, `?partNumber=${partNumber}&uploadId=${encodeSegment(uploadId)}`);
    const res = await this.putSized("UploadPart", url, {}, body, size);
    await res.body?.cancel();
    const etag = res.headers.get("etag");
    if (etag === null || etag.trim() === "") throw new Fatal("s3 UploadPart returned no ETag");
    return { partNumber, etag };
  }

  async finishUpload(s: UploadSession, parts: PartReceipt[]): Promise<void> {
    const { uploadId, key } = this.sessionOf(s);
    if (parts.length === 0) throw new Fatal("s3 CompleteMultipartUpload needs at least one part");
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.partNumber === sorted[i - 1]!.partNumber) throw new Fatal("s3 CompleteMultipartUpload: duplicate part number");
    }
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload xmlns="${XMLNS}">` +
      sorted
        .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`)
        .join("") +
      "</CompleteMultipartUpload>";
    const hash = await sha256Hex(xml);
    const url = this.keyUrl(key, `?uploadId=${encodeSegment(uploadId)}`);
    // NoSuchUpload (NotFound) is never taken as success here, not even on a retry whose earlier
    // attempt may have completed with its response lost: the adapter cannot tell. The engine
    // (finishParts, review I-2) HEADs the object and takes it as completed only when its ETag is
    // exactly the multipart ETag these parts make; otherwise it fails the item (UPLOAD_GONE).
    await this.retry(async () => {
      const res = await this.call("CompleteMultipartUpload", "POST", url, {
        headers: { "content-type": "application/xml", "x-amz-content-sha256": hash },
        body: xml,
      });
      await this.okBody("CompleteMultipartUpload", res);
    });
  }

  async abortUpload(s: UploadSession): Promise<void> {
    const { uploadId, key } = this.sessionOf(s);
    const url = this.keyUrl(key, `?uploadId=${encodeSegment(uploadId)}`);
    try {
      const res = await this.retry(() => this.call("AbortMultipartUpload", "DELETE", url));
      await res.body?.cancel();
    } catch (e) {
      if (e instanceof NotFound) return; // already aborted or completed
      throw e;
    }
  }

  async mkdirs(_dir: string): Promise<void> {
    // S3 has no directories: a prefix exists as soon as a key under it does.
  }

  async move(from: string, to: string): Promise<void> {
    const src = await this.stat(from);
    if (src === null) throw new NotFound("s3 move failed: the source does not exist", { status: 404 });
    if (from === to) return;
    await this.copy(from, to, src);
    await this.delete(from);
  }

  async copy(from: string, to: string, known?: { size: number; validator: string | null }): Promise<void> {
    const src = known ?? (await this.stat(from));
    if (src === null) throw new NotFound("s3 copy failed: the source does not exist", { status: 404 });
    if (from === to) return;
    const headers: Record<string, string> = {
      "x-amz-copy-source": `/${encodeSegment(this.cfg.bucket)}/${this.encodedKey(from)}`,
    };
    if (src.validator !== null) headers["x-amz-copy-source-if-match"] = `"${src.validator}"`;
    try {
      if (src.size <= this.copyLimits.single) await this.copyObject(to, headers);
      else await this.copyInParts(to, src.size, headers);
    } catch (e) {
      if (e instanceof ProviderError && e.status === 412) {
        throw new Transient("s3 copy failed: the source changed during the copy", { status: 412 });
      }
      throw e;
    }
  }

  private async copyObject(to: string, headers: Record<string, string>): Promise<void> {
    const url = this.objectUrl(to);
    await this.retry(async () =>
      this.okBody("CopyObject", await this.call("CopyObject", "PUT", url, { headers, body: new Uint8Array(0) })),
    );
  }

  /**
   * A multipart upload of UploadPartCopy parts, COPY_PARALLEL at a time. Any failure stops
   * starting new parts, waits for the ones in flight, aborts the upload (best effort) and rethrows.
   * NotFound is kept for "the source does not exist" (a part's NoSuchKey): a vanished upload
   * (a part's NoSuchUpload, or any 404 on Complete, e.g. a retry after a lost response) is
   * Transient, so the caller never takes it for a missing source.
   */
  private async copyInParts(to: string, size: number, headers: Record<string, string>): Promise<void> {
    const partSize = this.copyLimits.part;
    const count = Math.ceil(size / partSize);
    if (count > MAX_PARTS) throw new Fatal("s3 copy failed: the source needs more than 10000 parts");
    const session = await this.beginUpload(to);
    try {
      const receipts: PartReceipt[] = new Array<PartReceipt>(count);
      // Shared by the workers; a property, so the checks after `await` are not narrowed away.
      const state: { next: number; failed: boolean; error: unknown } = { next: 0, failed: false, error: undefined };
      const worker = async () => {
        while (!state.failed && state.next < count) {
          const i = state.next++;
          const start = i * partSize;
          const end = Math.min(size, start + partSize) - 1; // inclusive
          try {
            receipts[i] = await this.copyPart(session, i + 1, start, end, headers);
          } catch (e) {
            if (!state.failed) {
              state.failed = true;
              state.error = e instanceof NotFound && e.code === "NoSuchUpload" ? uploadGone(e) : e;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(COPY_PARALLEL, count) }, () => worker()));
      if (state.failed) throw state.error;
      try {
        await this.finishUpload(session, receipts);
      } catch (e) {
        throw e instanceof NotFound ? uploadGone(e) : e;
      }
    } catch (e) {
      await this.abortUpload(session).catch(() => {});
      throw e;
    }
  }

  private async copyPart(
    s: UploadSession,
    partNumber: number,
    start: number,
    end: number,
    copyHeaders: Record<string, string>,
  ): Promise<PartReceipt> {
    const { uploadId, key } = this.sessionOf(s);
    const url = this.keyUrl(key, `?partNumber=${partNumber}&uploadId=${encodeSegment(uploadId)}`);
    const headers = { ...copyHeaders, "x-amz-copy-source-range": `bytes=${start}-${end}` };
    const xml = await this.retry(async () =>
      this.okBody("UploadPartCopy", await this.call("UploadPartCopy", "PUT", url, { headers, body: new Uint8Array(0) })),
    );
    const result = xmlElements(xml, "CopyPartResult")[0];
    const etag = result === undefined ? "" : (xmlText(result, "ETag")?.trim() ?? "");
    if (etag === "") throw new Fatal("s3 UploadPartCopy returned no ETag");
    return { partNumber, etag };
  }

  async delete(path: string): Promise<void> {
    const url = this.objectUrl(path);
    try {
      const res = await this.retry(() => this.call("DeleteObject", "DELETE", url));
      await res.body?.cancel();
    } catch (e) {
      if (e instanceof NotFound) return;
      throw e;
    }
  }

  // ---------------------------------------------------------------------------- helpers

  /**
   * The upload id of an S3 session and the key its object is addressed by: the `key` it began
   * under, or, for a session recorded before `key` existed, its path's key under today's options.
   * A `key` is refused, before any request, unless it is a non-empty string under this remote's
   * root prefix with no "." or ".." segment, at most 1024 bytes, and one of the two keys the
   * session's path has (`encodeNames` off: the path itself; on: each segment's native name). So a
   * handle trusted for its path (engine `recordedUpload`) never names another object.
   */
  private sessionOf(s: UploadSession): { uploadId: string; key: string } {
    const id = s.uploadId;
    const path = s.path;
    if (s.kind !== "s3" || typeof id !== "string" || id === "" || typeof path !== "string") {
      throw new Fatal("not an s3 upload session");
    }
    const key: unknown = s.key;
    if (key === undefined) return { uploadId: id, key: this.objectKey(path) };
    const plainKey = this.rootPrefix + path;
    const nativeKey = this.rootPrefix + path.split("/").map((seg) => NAME_CODECS.s3.toNative(seg)).join("/");
    if (
      typeof key !== "string" ||
      key === "" ||
      !key.startsWith(this.rootPrefix) ||
      key.split("/").some((seg) => seg === "." || seg === "..") ||
      byteLength(key) > MAX_KEY_BYTES ||
      (key !== plainKey && key !== nativeKey)
    ) {
      throw new Fatal("not an s3 upload session");
    }
    return { uploadId: id, key };
  }
}

export function createS3Provider(cfg: S3Config, deps: S3Deps = {}): Provider {
  return new S3Provider(cfg, deps);
}
