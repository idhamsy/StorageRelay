/**
 * Shared plumbing for the fake servers: control endpoints, fault injection, Range parsing,
 * content hashing. Web-standard APIs only — the same module runs in Node (behind Miniflare's
 * outboundService) and inside workerd (when a test calls a fake's `handle` directly).
 */

/** What every fake exposes. `handle` serves one request; `reset` empties all state. */
export interface FakeServer {
  handle(req: Request): Promise<Response>;
  reset(): void;
}

/** A callable fake (what vitest.worker.config.ts routes to) that is also a FakeServer. */
export type CallableFake = FakeServer & ((req: Request) => Promise<Response>);

export function callable(server: FakeServer): CallableFake {
  const fn = (req: Request) => server.handle(req);
  return Object.assign(fn, { handle: fn, reset: () => server.reset() });
}

/**
 * `POST /__fault` body. The next `count` requests whose method matches (`"*"` = any), whose
 * decoded path starts with `pathPrefix`, and whose raw query string contains `query` (if
 * given) are answered with `status` instead of being served:
 * - 4xx/5xx: an error response in the server's format, `Retry-After: retryAfter` if given;
 * - 2xx on GET: served normally but ignoring any Range header (a server without Range support);
 * - 2xx on other methods: that status with an error-looking body and no effect;
 * - 0: `handle` rejects with a TypeError, like fetch on a network failure. (Only when `handle`
 *   is called directly, e.g. as an injected fetch: through Miniflare's outboundService the
 *   throw comes back to the Worker as a 500 response.)
 */
export interface FaultSpec {
  method: string;
  pathPrefix: string;
  status: number;
  count: number;
  retryAfter?: number | string;
  query?: string;
}

export class Faults {
  private list: FaultSpec[] = [];

  add(spec: FaultSpec): void {
    this.list.push({ ...spec });
  }

  clear(): void {
    this.list = [];
  }

  /** Drops faults aimed at or inside `prefix` (a scoped reset must not leave them armed). */
  clearUnder(prefix: string): void {
    this.list = this.list.filter((f) => !f.pathPrefix.startsWith(prefix));
  }

  /** The first live fault matching this request, consumed by one. */
  take(method: string, path: string, search: string): FaultSpec | null {
    for (const f of this.list) {
      if (f.count <= 0) continue;
      if (f.method !== "*" && f.method.toUpperCase() !== method) continue;
      if (!path.startsWith(f.pathPrefix)) continue;
      if (f.query !== undefined && !search.includes(f.query)) continue;
      f.count--;
      this.list = this.list.filter((x) => x.count > 0);
      return f;
    }
    return null;
  }
}

export function parseFault(body: unknown): FaultSpec | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b.method !== "string" || typeof b.pathPrefix !== "string") return null;
  if (typeof b.status !== "number" || typeof b.count !== "number") return null;
  const spec: FaultSpec = { method: b.method, pathPrefix: b.pathPrefix, status: b.status, count: b.count };
  if (typeof b.retryAfter === "number" || typeof b.retryAfter === "string") spec.retryAfter = b.retryAfter;
  if (typeof b.query === "string") spec.query = b.query;
  return spec;
}

export function networkFailure(): never {
  throw new TypeError("fake network failure (injected)");
}

export async function readJson(req: Request): Promise<unknown> {
  const t = await req.text();
  if (t.trim() === "") return {};
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return null;
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const noContent = () => new Response(null, { status: 204 });

/** Message for a refused unscoped reset on a guarded (shared) fake. */
export const UNSCOPED_RESET =
  "unscoped /__reset refused on a shared fake: send { pathPrefix } for your own namespace, or { all: true }";

export function badControl(message: string): Response {
  return jsonResponse({ error: message }, 400);
}

export function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function hex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** "0aff…" → bytes (an even number of hex digits). */
export function fromHex(s: string): Uint8Array {
  const out = new Uint8Array(s.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const MD5_SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
// prettier-ignore
const MD5_K = new Uint32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/**
 * MD5 (RFC 1321) of `bytes`, as 32 hex chars: the fake's multipart ETag is computed as S3's is.
 * Plain code because the routed fakes run in Node, whose WebCrypto has no MD5 (workerd's has).
 */
export function md5Hex(bytes: Uint8Array): string {
  const n = bytes.length;
  const total = (Math.floor((n + 8) / 64) + 1) * 64;
  const padded = new Uint8Array(total);
  padded.set(bytes);
  padded[n] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = n * 8;
  view.setUint32(total - 8, bits >>> 0, true);
  view.setUint32(total - 4, Math.floor(bits / 2 ** 32), true);
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let j = 0; j < 16; j++) m[j] = view.getUint32(off + 4 * j, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const s = MD5_SHIFTS[(i >> 4) * 4 + (i & 3)]!;
      const x = (a + f + MD5_K[i]! + m[g]!) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((x << s) | (x >>> (32 - s)))) | 0;
    }
    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }
  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((w, i) => {
    out.setUint32(4 * i, w >>> 0, true);
  });
  return hex(new Uint8Array(out.buffer));
}

/** 32 hex chars (MD5-sized) of SHA-256: a stable content id. */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).subarray(0, 16));
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export const httpDate = (ms: number) => new Date(ms).toUTCString();

/** Byte-wise UTF-8 order, which is how S3 sorts keys (differs from UTF-16 for astral chars). */
export function utf8Compare(a: string, b: string): number {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

/**
 * Parses a single-range `Range: bytes=...` header against `size`.
 * - null: no header, or a form we ignore (multiple ranges, other units, malformed) → serve 200
 *   with the whole body, as servers do;
 * - "unsatisfiable": → 416;
 * - otherwise inclusive [start, end], clamped to the object.
 */
export function parseRange(header: string | null, size: number): { start: number; end: number } | "unsatisfiable" | null {
  if (header === null) return null;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!m) return null;
  const [, a = "", b = ""] = m;
  if (a === "" && b === "") return null;
  if (a === "") {
    const n = Number(b);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (b !== "" && Number(b) < start) return null;
  if (start >= size) return "unsatisfiable";
  const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
  return { start, end };
}

/**
 * Builds a GET/HEAD response for `bytes`, honouring Range unless `ignoreRange`.
 * Returns the 416 response itself for an unsatisfiable range.
 */
export function serveBytes(
  req: Request,
  bytes: Uint8Array,
  headers: Record<string, string>,
  opts: { ignoreRange: boolean; unsatisfiable: () => Response },
): Response {
  const head = req.method === "HEAD";
  const range = opts.ignoreRange ? null : parseRange(req.headers.get("range"), bytes.length);
  if (range === "unsatisfiable") {
    const r = opts.unsatisfiable();
    r.headers.set("content-range", `bytes */${bytes.length}`);
    return r;
  }
  const h = new Headers(headers);
  h.set("accept-ranges", "bytes");
  if (range === null) {
    h.set("content-length", String(bytes.length));
    return new Response(head ? null : bytes.slice(), { status: 200, headers: h });
  }
  const body = bytes.slice(range.start, range.end + 1);
  h.set("content-length", String(body.length));
  h.set("content-range", `bytes ${range.start}-${range.end}/${bytes.length}`);
  return new Response(head ? null : body, { status: 206, headers: h });
}

/** Strips a leading "W/" and surrounding quotes for ETag comparison. */
export function bareEtag(e: string): string {
  return e.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
}

/**
 * `If-Match` (RFC 9110 strong comparison): true when the header is absent, or when the resource
 * exists and an entry is "*" or equals its ETag with neither side weak (a `W/` tag never matches).
 */
export function ifMatchOk(header: string | null, exists: boolean, etag: string | null): boolean {
  if (header === null) return true;
  if (!exists) return false;
  return header.split(",").some((t) => {
    const v = t.trim();
    if (v === "*") return true;
    if (etag === null || v.startsWith("W/") || etag.startsWith("W/")) return false;
    return bareEtag(v) === bareEtag(etag);
  });
}

/** `If-None-Match` (weak comparison): true when the resource exists and an entry is "*" or matches. */
export function ifNoneMatchHit(header: string | null, exists: boolean, etag: string | null): boolean {
  if (header === null || !exists) return false;
  return header.split(",").some((t) => {
    const v = t.trim();
    return v === "*" || (etag !== null && bareEtag(v) === bareEtag(etag));
  });
}

/** Request body, or an error string when Content-Length is missing or does not match. */
export async function readSizedBody(req: Request): Promise<Uint8Array | "missing-length" | "length-mismatch"> {
  const cl = req.headers.get("content-length");
  if (cl === null || !/^\d+$/.test(cl.trim())) return "missing-length";
  const body = new Uint8Array(await req.arrayBuffer());
  return body.length === Number(cl) ? body : "length-mismatch";
}

/** Decodes a percent-encoded path; null if malformed. */
export function decodePath(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** Now, truncated to whole seconds (HTTP dates and S3 Last-Modified have second resolution). */
export const nowSec = () => Math.floor(Date.now() / 1000) * 1000;

/** A whole-second time at least one second after `prev`, so an out-of-band change is visible. */
export const afterSec = (prev: number) => Math.max(nowSec(), Math.floor(prev / 1000) * 1000 + 1000);
