/**
 * In-memory fake S3 (path-style), the oracle for the S3 adapter and every engine test that
 * uses it. Reached from the Worker under test as https://s3.fake.test, routed by
 * `routeToFakes` in vitest.worker.config.ts to the `fakeS3` singleton in the Node process
 * that hosts Miniflare. Tests may also create private instances with `createFakeS3()` and
 * call `handle` directly (e.g. as an injected fetch); those live in the test's own isolate.
 *
 * Implemented (strictest common denominator of AWS S3 and R2):
 * - Paths are decoded as AWS S3 does: a raw "+" is a space ("/b/p+q" is key "p q"); "%2B" is
 *   a literal "+". The same applies to `x-amz-copy-source` and to /__fault path matching.
 * - Auth: a SigV4 `Authorization: AWS4-HMAC-SHA256 ...` header (or presigned
 *   `X-Amz-Signature`) must be present; it is not verified. `x-amz-content-sha256`, when a
 *   hex digest, must match the body (400 XAmzContentSHA256Mismatch).
 * - Buckets exist implicitly. HEAD /<bucket> → 200.
 * - ListObjectsV2 (`list-type=2`): prefix, delimiter, max-keys (default and cap 1000),
 *   continuation-token, start-after, encoding-type=url; keys in UTF-8 byte order; ETags
 *   emitted as `&quot;…&quot;` like S3.
 * - GetObject (Range, If-Match, If-None-Match), HeadObject, PutObject (Content-Length
 *   required → 411; If-None-Match: * honoured), DeleteObject (204 even if missing),
 *   CopyObject (`x-amz-copy-source`, `x-amz-copy-source-if-match`; a source over `maxCopyBytes`
 *   (default 5 GiB) or a copy onto its own key → 400 InvalidRequest).
 * - Multipart: Create, UploadPart, UploadPartCopy (`x-amz-copy-source`, optional
 *   `x-amz-copy-source-range: bytes=a-b` inclusive, out of the object → 400 InvalidArgument;
 *   `x-amz-copy-source-if-match` → 412), Complete, Abort, ListParts, ListMultipartUploads. Complete
 *   enforces ascending part order, matching ETags, a minimum part size (5 MiB, except the
 *   last) and — by default, as R2 does — equal sizes for all parts but the last, which may
 *   not be larger. Upload ids contain "+", "/" and "=" (as R2's do), so callers must encode
 *   them. A Complete retried after success gets 404 NoSuchUpload.
 * - ETag: quoted 32-hex content id (single PUT, and each part); multipart: `"<32 hex>-<part count>"`,
 *   computed as S3 does: the hex MD5 of the parts' ETags taken as binary MD5s, then the count.
 * - Last-Modified has whole-second resolution (as S3).
 *
 * Control endpoints (no auth):
 * - `POST /__reset` — with JSON `{ "pathPrefix": "/bucket/dir/" }` only objects, uploads and
 *   faults under that prefix; with `{ "all": true }` (or, on an unguarded instance, no body)
 *   everything.
 * - `POST /__fault` — see FaultSpec in ./common.ts.
 * Guarded instances (`guardControl: true`, which the routed singleton `fakeS3` is, because
 * every test file shares it) answer 400 to an unscoped reset without `{ "all": true }`, and to
 * a reset or fault whose `pathPrefix` does not start with "/<bucket>/".
 * - `POST /__mutate` `{ path: "/bucket/key", bytes: base64, mtime?: ms }` — create or replace
 *   an object out of band (new ETag; Last-Modified moves on by at least a second).
 * - `GET /__dump[?prefix=/bucket/]` — JSON `{ objects: [{ path, size, etag, lastModified }],
 *   uploads: [{ path, uploadId, parts: [{ partNumber, size, etag }], initiated }] }`.
 * Paths in control endpoints are decoded: "/bucket/my key.txt".
 */
import { xmlElements, xmlText } from "../../src/providers/xml.js";
import {
  afterSec,
  badControl,
  bareEtag,
  callable,
  concat,
  contentHash,
  decodePath,
  Faults,
  fromBase64,
  fromHex,
  httpDate,
  ifMatchOk,
  ifNoneMatchHit,
  jsonResponse,
  md5Hex,
  networkFailure,
  noContent,
  nowSec,
  parseFault,
  readJson,
  serveBytes,
  sha256Hex,
  UNSCOPED_RESET,
  utf8Compare,
  type FakeServer,
  type FaultSpec,
} from "./common.js";

export interface FakeS3Options {
  /** Minimum size of every part but the last (default 5 MiB, as S3 and R2). */
  minPartSize?: number;
  /** Require all parts but the last to be the same size, last not larger (default true, as R2). */
  fixedPartSize?: boolean;
  /** Refuse unscoped resets and prefixes shorter than "/<bucket>/" (default false; the singleton is guarded). */
  guardControl?: boolean;
  /** Largest CopyObject source, in bytes (default 5 GiB, as S3); larger needs UploadPartCopy. */
  maxCopyBytes?: number;
}

/** S3 path decoding: "+" is a space (form-style), then percent-decoding. */
const s3Decode = (raw: string) => decodePath(raw.replace(/\+/g, "%20"));

/** A pathPrefix that stays inside one bucket: "/<bucket>/...". */
const SCOPED_PREFIX = /^\/[^/]+\//;

interface S3Object {
  bytes: Uint8Array;
  etag: string; // quoted
  lastModified: number; // ms, whole seconds
  contentType: string;
}

interface Part {
  bytes: Uint8Array;
  etag: string; // quoted
  lastModified: number;
}

interface Upload {
  id: string;
  bucket: string;
  key: string;
  parts: Map<number, Part>;
  initiated: number;
}

const XMLNS = "http://s3.amazonaws.com/doc/2006-03-01/";
const MAX_KEYS = 1000;
const MAX_PARTS = 10_000;

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "apos" }[c]};`);
const el = (name: string, value: string | number) => `<${name}>${esc(String(value))}</${name}>`;
const iso = (ms: number) => new Date(ms).toISOString();

/** S3's `encoding-type=url`: form-style (space as "+"), "/" kept, everything else reserved escaped. */
function s3UrlEncode(s: string): string {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+")
    .replace(/%2F/g, "/");
}

function xmlResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    status,
    headers: { "content-type": "application/xml", ...headers },
  });
}

function s3Error(
  req: Request,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  if (req.method === "HEAD") return new Response(null, { status, headers });
  return xmlResponse(
    `<Error>${el("Code", code)}${el("Message", message)}${el("RequestId", "FAKE")}</Error>`,
    status,
    headers,
  );
}

const FAULT_CODES: Record<number, string> = {
  400: "InvalidRequest",
  401: "Unauthorized",
  403: "AccessDenied",
  404: "NoSuchKey",
  409: "OperationAborted",
  429: "TooManyRequests",
  500: "InternalError",
  502: "BadGateway",
  503: "SlowDown",
  504: "GatewayTimeout",
};

function randomUploadId(): string {
  const raw = crypto.getRandomValues(new Uint8Array(18));
  let s = "";
  for (const b of raw) s += String.fromCharCode(b);
  // Real R2 ids are base64 with "+" and "/": make sure every id needs URL-encoding.
  return `${btoa(s)}+/=`;
}

class FakeS3 implements FakeServer {
  private buckets = new Map<string, Map<string, S3Object>>();
  private uploads = new Map<string, Upload>();
  private faults = new Faults();
  private readonly minPartSize: number;
  private readonly fixedPartSize: boolean;
  private readonly guard: boolean;
  private readonly maxCopyBytes: number;

  constructor(opts: FakeS3Options) {
    this.minPartSize = opts.minPartSize ?? 5 * 1024 * 1024;
    this.fixedPartSize = opts.fixedPartSize ?? true;
    this.guard = opts.guardControl ?? false;
    this.maxCopyBytes = opts.maxCopyBytes ?? 5 * 1024 * 1024 * 1024;
  }

  reset(): void {
    this.buckets.clear();
    this.uploads.clear();
    this.faults.clear();
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__")) return this.control(req, url);

    const decoded = s3Decode(url.pathname);
    if (decoded === null) return s3Error(req, 400, "InvalidURI", "Couldn't parse the specified URI.");

    let ignoreRange = false;
    const fault = this.faults.take(req.method, decoded, url.search);
    if (fault) {
      const r = this.faultResponse(req, fault);
      if (r === "ignore-range") ignoreRange = true;
      else return r;
    }

    const auth = req.headers.get("authorization");
    const presigned = url.searchParams.has("X-Amz-Signature");
    if (!presigned && (auth === null || !auth.startsWith("AWS4-HMAC-SHA256 "))) {
      return s3Error(req, 403, "AccessDenied", "Access Denied");
    }

    // Path-style: /<bucket>/<key>; split on the raw path so an encoded "/" in the bucket can't move it.
    const raw = url.pathname.slice(1);
    const slash = raw.indexOf("/");
    const bucket = s3Decode(slash < 0 ? raw : raw.slice(0, slash)) ?? "";
    const key = slash < 0 ? "" : s3Decode(raw.slice(slash + 1)) ?? "";
    if (bucket === "") return s3Error(req, 501, "NotImplemented", "ListBuckets is not implemented.");

    let body: Uint8Array | null = null;
    if (req.method === "PUT" || req.method === "POST") {
      body = new Uint8Array(await req.arrayBuffer());
      const declared = req.headers.get("x-amz-content-sha256");
      if (declared !== null && /^[0-9a-f]{64}$/i.test(declared) && (await sha256Hex(body)) !== declared.toLowerCase()) {
        return s3Error(req, 400, "XAmzContentSHA256Mismatch", "The provided 'x-amz-content-sha256' header does not match what was computed.");
      }
    }

    const q = url.searchParams;
    if (key === "") return this.bucketOp(req, bucket, q);

    switch (req.method) {
      case "GET":
        if (q.has("uploadId")) return this.listParts(req, bucket, key, q.get("uploadId")!);
        return this.getObject(req, bucket, key, ignoreRange);
      case "HEAD":
        return this.getObject(req, bucket, key, true);
      case "PUT":
        if (q.has("uploadId")) {
          if (req.headers.has("x-amz-copy-source")) return this.uploadPartCopy(req, bucket, key, q);
          return this.uploadPart(req, bucket, key, q, body!);
        }
        if (req.headers.has("x-amz-copy-source")) return this.copyObject(req, bucket, key);
        return this.putObject(req, bucket, key, body!);
      case "POST":
        if (q.has("uploads")) return this.createUpload(bucket, key);
        if (q.has("uploadId")) return this.completeUpload(req, bucket, key, q.get("uploadId")!, body!);
        return s3Error(req, 501, "NotImplemented", "This POST operation is not implemented.");
      case "DELETE":
        if (q.has("uploadId")) return this.abortUpload(req, bucket, key, q.get("uploadId")!);
        this.buckets.get(bucket)?.delete(key);
        return noContent();
      default:
        return s3Error(req, 405, "MethodNotAllowed", "The specified method is not allowed against this resource.");
    }
  }

  // ------------------------------------------------------------------ faults and control

  private faultResponse(req: Request, f: FaultSpec): Response | "ignore-range" {
    if (f.status === 0) networkFailure();
    if (f.status >= 200 && f.status < 300) {
      if (req.method === "GET") return "ignore-range";
      // S3's notorious "200 OK with an <Error> body" (e.g. on CompleteMultipartUpload).
      return xmlResponse(`<Error>${el("Code", "InternalError")}${el("Message", "We encountered an internal error. Please try again.")}</Error>`, f.status);
    }
    const headers: Record<string, string> = {};
    if (f.retryAfter !== undefined) headers["retry-after"] = String(f.retryAfter);
    return s3Error(req, f.status, FAULT_CODES[f.status] ?? "InjectedFault", "Injected fault.", headers);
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
      else if (this.guard && !SCOPED_PREFIX.test(prefix)) return badControl('pathPrefix must start with "/<bucket>/"');
      else this.resetUnder(prefix);
      return noContent();
    }
    if (name === "/__fault") {
      const spec = parseFault(body);
      if (!spec) return badControl("expected { method, pathPrefix, status, count, retryAfter?, query? }");
      if (this.guard && !SCOPED_PREFIX.test(spec.pathPrefix)) return badControl('pathPrefix must start with "/<bucket>/"');
      this.faults.add(spec);
      return noContent();
    }
    if (name === "/__mutate") {
      const b = body as { path?: unknown; bytes?: unknown; mtime?: unknown };
      if (typeof b.path !== "string" || typeof b.bytes !== "string") return badControl("expected { path, bytes }");
      const p = b.path.replace(/^\//, "");
      const slash = p.indexOf("/");
      if (slash <= 0 || slash === p.length - 1) return badControl("path must be /<bucket>/<key>");
      const bucket = p.slice(0, slash);
      const key = p.slice(slash + 1);
      const bytes = fromBase64(b.bytes);
      const prev = this.buckets.get(bucket)?.get(key);
      const lastModified =
        typeof b.mtime === "number" ? Math.floor(b.mtime / 1000) * 1000 : prev ? afterSec(prev.lastModified) : nowSec();
      await this.store(bucket, key, bytes, prev?.contentType ?? "binary/octet-stream", lastModified);
      return noContent();
    }
    return badControl(`unknown control endpoint ${name}`);
  }

  private resetUnder(prefix: string): void {
    for (const [bucket, objects] of this.buckets) {
      for (const key of [...objects.keys()]) if (`/${bucket}/${key}`.startsWith(prefix)) objects.delete(key);
    }
    for (const [id, u] of this.uploads) if (`/${u.bucket}/${u.key}`.startsWith(prefix)) this.uploads.delete(id);
    this.faults.clearUnder(prefix);
  }

  private dump(prefix: string) {
    const objects: { path: string; size: number; etag: string; lastModified: number }[] = [];
    for (const [bucket, map] of this.buckets) {
      for (const [key, o] of map) {
        const path = `/${bucket}/${key}`;
        if (path.startsWith(prefix)) objects.push({ path, size: o.bytes.length, etag: o.etag, lastModified: o.lastModified });
      }
    }
    objects.sort((a, b) => utf8Compare(a.path, b.path));
    const uploads = [...this.uploads.values()]
      .map((u) => ({
        path: `/${u.bucket}/${u.key}`,
        uploadId: u.id,
        parts: [...u.parts.entries()]
          .sort(([a], [b]) => a - b)
          .map(([partNumber, p]) => ({ partNumber, size: p.bytes.length, etag: p.etag })),
        initiated: u.initiated,
      }))
      .filter((u) => u.path.startsWith(prefix))
      .sort((a, b) => utf8Compare(a.path, b.path) || a.initiated - b.initiated);
    return { objects, uploads };
  }

  // ------------------------------------------------------------------ objects

  private async store(bucket: string, key: string, bytes: Uint8Array, contentType: string, lastModified: number, etag?: string) {
    let map = this.buckets.get(bucket);
    if (!map) {
      map = new Map();
      this.buckets.set(bucket, map);
    }
    const obj: S3Object = { bytes, etag: etag ?? `"${await contentHash(bytes)}"`, lastModified, contentType };
    map.set(key, obj);
    return obj;
  }

  private objectHeaders(o: S3Object): Record<string, string> {
    return { etag: o.etag, "last-modified": httpDate(o.lastModified), "content-type": o.contentType };
  }

  private getObject(req: Request, bucket: string, key: string, ignoreRange: boolean): Response {
    const o = this.buckets.get(bucket)?.get(key);
    if (!o) return s3Error(req, 404, "NoSuchKey", "The specified key does not exist.");
    if (!ifMatchOk(req.headers.get("if-match"), true, o.etag)) {
      return s3Error(req, 412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
    }
    const inm = req.headers.get("if-none-match");
    if (ifNoneMatchHit(inm, true, o.etag)) return new Response(null, { status: 304, headers: { etag: o.etag } });
    return serveBytes(req, o.bytes, this.objectHeaders(o), {
      ignoreRange,
      unsatisfiable: () => s3Error(req, 416, "InvalidRange", "The requested range is not satisfiable"),
    });
  }

  private async putObject(req: Request, bucket: string, key: string, body: Uint8Array): Promise<Response> {
    const length = this.checkLength(req, body);
    if (length) return length;
    const existing = this.buckets.get(bucket)?.get(key);
    if (req.headers.get("if-none-match")?.trim() === "*" && existing) {
      return s3Error(req, 412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
    }
    if (!ifMatchOk(req.headers.get("if-match"), existing !== undefined, existing?.etag ?? null)) {
      return s3Error(req, 412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
    }
    const o = await this.store(bucket, key, body, req.headers.get("content-type") ?? "binary/octet-stream", nowSec());
    return new Response(null, { status: 200, headers: { etag: o.etag } });
  }

  /** Content-Length must be present and match the body (S3 rejects chunked uploads without it). */
  private checkLength(req: Request, body: Uint8Array): Response | null {
    const cl = req.headers.get("content-length");
    if (cl === null || !/^\d+$/.test(cl.trim())) {
      return s3Error(req, 411, "MissingContentLength", "You must provide the Content-Length HTTP header.");
    }
    if (Number(cl) !== body.length) {
      return s3Error(req, 400, "IncompleteBody", "You did not provide the number of bytes specified by the Content-Length HTTP header.");
    }
    return null;
  }

  /** The object `x-amz-copy-source` names, after its If-Match; or the error response. */
  private copySource(req: Request): { bucket: string; key: string; object: S3Object } | Response {
    const header = req.headers.get("x-amz-copy-source")!;
    const src = s3Decode(header.split("?")[0]!.replace(/^\//, ""));
    const slash = src?.indexOf("/") ?? -1;
    if (src === null || slash <= 0) return s3Error(req, 400, "InvalidArgument", "Copy Source must mention the source bucket and key.");
    const bucket = src.slice(0, slash);
    const key = src.slice(slash + 1);
    const object = this.buckets.get(bucket)?.get(key);
    if (!object) return s3Error(req, 404, "NoSuchKey", "The specified key does not exist.");
    if (!ifMatchOk(req.headers.get("x-amz-copy-source-if-match"), true, object.etag)) {
      return s3Error(req, 412, "PreconditionFailed", "At least one of the pre-conditions you specified did not hold");
    }
    return { bucket, key, object };
  }

  private async copyObject(req: Request, bucket: string, key: string): Promise<Response> {
    const found = this.copySource(req);
    if (found instanceof Response) return found;
    const source = found.object;
    if (found.bucket === bucket && found.key === key) {
      return s3Error(req, 400, "InvalidRequest", "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.");
    }
    if (source.bytes.length > this.maxCopyBytes) {
      return s3Error(req, 400, "InvalidRequest", `The specified copy source is larger than the maximum allowable size for a copy source: ${this.maxCopyBytes}`);
    }
    const o = await this.store(bucket, key, source.bytes.slice(), source.contentType, nowSec());
    return xmlResponse(`<CopyObjectResult xmlns="${XMLNS}">${el("LastModified", iso(o.lastModified))}${el("ETag", o.etag)}</CopyObjectResult>`);
  }

  // ------------------------------------------------------------------ bucket operations

  private bucketOp(req: Request, bucket: string, q: URLSearchParams): Response {
    if (req.method === "HEAD") return new Response(null, { status: 200 });
    if (req.method !== "GET") return s3Error(req, 501, "NotImplemented", "This bucket operation is not implemented.");
    if (q.has("uploads")) return this.listUploads(bucket, q);
    if (q.get("list-type") === "2") return this.listObjectsV2(req, bucket, q);
    return s3Error(req, 501, "NotImplemented", "Only ListObjectsV2 (list-type=2) is implemented.");
  }

  private listObjectsV2(req: Request, bucket: string, q: URLSearchParams): Response {
    const prefix = q.get("prefix") ?? "";
    const delimiter = q.get("delimiter") ?? "";
    const encoding = q.get("encoding-type");
    if (encoding !== null && encoding !== "url") return s3Error(req, 400, "InvalidArgument", "Invalid Encoding Method specified in Request");
    const enc = encoding === "url" ? s3UrlEncode : (s: string) => s;

    const mkRaw = q.get("max-keys");
    if (mkRaw !== null && !/^\d+$/.test(mkRaw)) return s3Error(req, 400, "InvalidArgument", "Provided max-keys not an integer or within integer range");
    const maxKeys = Math.min(MAX_KEYS, mkRaw === null ? MAX_KEYS : Number(mkRaw));

    // Marker: the last key or common prefix already returned (continuation-token), or start-after.
    const token = q.get("continuation-token");
    let after: string | null = null;
    let afterIsPrefix = false;
    if (token !== null) {
      try {
        const t = JSON.parse(new TextDecoder().decode(fromBase64(token))) as { a: string; p: boolean };
        if (typeof t.a !== "string") throw new Error("bad token");
        after = t.a;
        afterIsPrefix = t.p === true;
      } catch {
        return s3Error(req, 400, "InvalidArgument", "The continuation token provided is incorrect");
      }
    } else if (q.get("start-after")) {
      after = q.get("start-after");
    }

    const keys = [...(this.buckets.get(bucket)?.keys() ?? [])].filter((k) => k.startsWith(prefix)).sort(utf8Compare);
    type Item = { kind: "key"; key: string } | { kind: "prefix"; prefix: string };
    const items: Item[] = [];
    let lastPrefix: string | null = null;
    for (const key of keys) {
      if (items.length > maxKeys) break; // one extra item tells us the listing is truncated
      if (after !== null && (utf8Compare(key, after) <= 0 || (afterIsPrefix && key.startsWith(after)))) continue;
      if (delimiter !== "") {
        const i = key.indexOf(delimiter, prefix.length);
        if (i >= 0) {
          const cp = key.slice(0, i + delimiter.length);
          if (cp !== lastPrefix) {
            lastPrefix = cp;
            items.push({ kind: "prefix", prefix: cp });
          }
          continue;
        }
      }
      items.push({ kind: "key", key });
    }
    const page = items.slice(0, maxKeys);
    const truncated = maxKeys > 0 && items.length > maxKeys;
    const objects = this.buckets.get(bucket);

    let xml = `<ListBucketResult xmlns="${XMLNS}">${el("Name", bucket)}${el("Prefix", enc(prefix))}`;
    if (delimiter !== "") xml += el("Delimiter", enc(delimiter));
    xml += el("MaxKeys", maxKeys) + el("KeyCount", page.length) + el("IsTruncated", truncated ? "true" : "false");
    if (encoding === "url") xml += el("EncodingType", "url");
    if (token !== null) xml += el("ContinuationToken", token);
    else if (q.get("start-after")) xml += el("StartAfter", enc(q.get("start-after")!));
    if (truncated) {
      const last = page[page.length - 1]!;
      const next = last.kind === "key" ? { a: last.key, p: false } : { a: last.prefix, p: true };
      xml += el("NextContinuationToken", btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(next)))));
    }
    for (const it of page) {
      if (it.kind !== "key") continue;
      const o = objects!.get(it.key)!;
      xml +=
        `<Contents>${el("Key", enc(it.key))}${el("LastModified", iso(o.lastModified))}${el("ETag", o.etag)}` +
        `${el("Size", o.bytes.length)}${el("StorageClass", "STANDARD")}</Contents>`;
    }
    for (const it of page) if (it.kind === "prefix") xml += `<CommonPrefixes>${el("Prefix", enc(it.prefix))}</CommonPrefixes>`;
    return xmlResponse(`${xml}</ListBucketResult>`);
  }

  private listUploads(bucket: string, q: URLSearchParams): Response {
    const prefix = q.get("prefix") ?? "";
    const ups = [...this.uploads.values()]
      .filter((u) => u.bucket === bucket && u.key.startsWith(prefix))
      .sort((a, b) => utf8Compare(a.key, b.key) || a.initiated - b.initiated);
    let xml = `<ListMultipartUploadsResult xmlns="${XMLNS}">${el("Bucket", bucket)}${el("Prefix", prefix)}${el("MaxUploads", 1000)}${el("IsTruncated", "false")}`;
    for (const u of ups) {
      xml += `<Upload>${el("Key", u.key)}${el("UploadId", u.id)}${el("StorageClass", "STANDARD")}${el("Initiated", iso(u.initiated))}</Upload>`;
    }
    return xmlResponse(`${xml}</ListMultipartUploadsResult>`);
  }

  // ------------------------------------------------------------------ multipart

  private findUpload(bucket: string, key: string, id: string): Upload | null {
    const u = this.uploads.get(id);
    return u && u.bucket === bucket && u.key === key ? u : null;
  }

  private noSuchUpload(req: Request): Response {
    return s3Error(req, 404, "NoSuchUpload", "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.");
  }

  private createUpload(bucket: string, key: string): Response {
    const id = randomUploadId();
    this.uploads.set(id, { id, bucket, key, parts: new Map(), initiated: Date.now() });
    return xmlResponse(`<InitiateMultipartUploadResult xmlns="${XMLNS}">${el("Bucket", bucket)}${el("Key", key)}${el("UploadId", id)}</InitiateMultipartUploadResult>`);
  }

  private async uploadPart(req: Request, bucket: string, key: string, q: URLSearchParams, body: Uint8Array): Promise<Response> {
    const n = Number(q.get("partNumber"));
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
      return s3Error(req, 400, "InvalidArgument", "Part number must be an integer between 1 and 10000, inclusive");
    }
    const length = this.checkLength(req, body);
    if (length) return length;
    const u = this.findUpload(bucket, key, q.get("uploadId")!);
    if (!u) return this.noSuchUpload(req);
    const etag = `"${await contentHash(body)}"`;
    u.parts.set(n, { bytes: body, etag, lastModified: nowSec() });
    return new Response(null, { status: 200, headers: { etag } });
  }

  private async uploadPartCopy(req: Request, bucket: string, key: string, q: URLSearchParams): Promise<Response> {
    const n = Number(q.get("partNumber"));
    if (!Number.isInteger(n) || n < 1 || n > MAX_PARTS) {
      return s3Error(req, 400, "InvalidArgument", "Part number must be an integer between 1 and 10000, inclusive");
    }
    const u = this.findUpload(bucket, key, q.get("uploadId")!);
    if (!u) return this.noSuchUpload(req);
    const found = this.copySource(req);
    if (found instanceof Response) return found;
    const size = found.object.bytes.length;
    let start = 0;
    let end = size - 1; // inclusive
    const range = req.headers.get("x-amz-copy-source-range");
    if (range !== null) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range.trim());
      if (!m || Number(m[1]) > Number(m[2]) || Number(m[2]) >= size) {
        return s3Error(req, 400, "InvalidArgument", "The x-amz-copy-source-range value must be of the form bytes=first-last where first and last are the zero-based offsets of the first and last bytes to copy");
      }
      start = Number(m[1]);
      end = Number(m[2]);
    }
    const bytes = found.object.bytes.slice(start, end + 1);
    const etag = `"${await contentHash(bytes)}"`;
    const lastModified = nowSec();
    u.parts.set(n, { bytes, etag, lastModified });
    return xmlResponse(`<CopyPartResult xmlns="${XMLNS}">${el("LastModified", iso(lastModified))}${el("ETag", etag)}</CopyPartResult>`);
  }

  private listParts(req: Request, bucket: string, key: string, id: string): Response {
    const u = this.findUpload(bucket, key, id);
    if (!u) return this.noSuchUpload(req);
    let xml = `<ListPartsResult xmlns="${XMLNS}">${el("Bucket", bucket)}${el("Key", key)}${el("UploadId", id)}${el("IsTruncated", "false")}`;
    for (const [n, p] of [...u.parts.entries()].sort(([a], [b]) => a - b)) {
      xml += `<Part>${el("PartNumber", n)}${el("LastModified", iso(p.lastModified))}${el("ETag", p.etag)}${el("Size", p.bytes.length)}</Part>`;
    }
    return xmlResponse(`${xml}</ListPartsResult>`);
  }

  private async completeUpload(req: Request, bucket: string, key: string, id: string, body: Uint8Array): Promise<Response> {
    const u = this.findUpload(bucket, key, id);
    if (!u) return this.noSuchUpload(req);
    const xml = new TextDecoder().decode(body);
    const requested = xmlElements(xml, "Part").map((p) => ({
      n: Number(xmlText(p, "PartNumber")),
      etag: xmlText(p, "ETag"),
    }));
    if (xmlElements(xml, "CompleteMultipartUpload").length !== 1 || requested.length === 0) {
      return s3Error(req, 400, "MalformedXML", "The XML you provided was not well-formed or did not validate against our published schema");
    }
    const parts: Part[] = [];
    for (const [i, r] of requested.entries()) {
      if (!Number.isInteger(r.n) || (i > 0 && r.n <= requested[i - 1]!.n)) {
        return s3Error(req, 400, "InvalidPartOrder", "The list of parts was not in ascending order. Parts must be ordered by part number.");
      }
      const p = u.parts.get(r.n);
      if (!p || r.etag === null || bareEtag(r.etag) !== bareEtag(p.etag)) {
        return s3Error(req, 400, "InvalidPart", "One or more of the specified parts could not be found. The part may not have been uploaded, or the specified entity tag may not match the part's entity tag.");
      }
      parts.push(p);
    }
    for (let i = 0; i < parts.length - 1; i++) {
      if (parts[i]!.bytes.length < this.minPartSize) {
        return s3Error(req, 400, "EntityTooSmall", "Your proposed upload is smaller than the minimum allowed object size.");
      }
    }
    if (this.fixedPartSize && parts.length > 1) {
      const size = parts[0]!.bytes.length;
      const unequal = parts.slice(0, -1).some((p) => p.bytes.length !== size) || parts[parts.length - 1]!.bytes.length > size;
      if (unequal) return s3Error(req, 400, "InvalidPart", "All non-trailing parts must have the same length.");
    }
    // As S3 computes it: the MD5 of the parts' binary MD5s (here their 32-hex ETags), "-", the count.
    const etag = `"${md5Hex(concat(parts.map((p) => fromHex(bareEtag(p.etag)))))}-${parts.length}"`;
    const o = await this.store(bucket, key, concat(parts.map((p) => p.bytes)), "binary/octet-stream", nowSec(), etag);
    this.uploads.delete(id);
    return xmlResponse(
      `<CompleteMultipartUploadResult xmlns="${XMLNS}">${el("Location", `https://s3.fake.test/${bucket}/${key}`)}` +
        `${el("Bucket", bucket)}${el("Key", key)}${el("ETag", o.etag)}</CompleteMultipartUploadResult>`,
    );
  }

  private abortUpload(req: Request, bucket: string, key: string, id: string): Response {
    if (!this.findUpload(bucket, key, id)) return this.noSuchUpload(req);
    this.uploads.delete(id);
    return noContent();
  }
}

export function createFakeS3(opts: FakeS3Options = {}): FakeServer {
  return new FakeS3(opts);
}

/** The instance vitest.worker.config.ts routes https://s3.fake.test to (callable, as the config uses it). */
export const fakeS3 = callable(createFakeS3({ guardControl: true }));
