/**
 * Shared HTTP failure handling for the fetch-based adapters (S3, WebDAV): turn a non-2xx
 * response into a typed ProviderError, and retry the retryable ones with backoff. Also the one
 * fetch every storage and OAuth request goes through (`uncachedFetch`: no GET or HEAD goes
 * through Cloudflare's cache).
 */
import { env } from "cloudflare:workers";
import type { Env } from "../env.js";
import { classifyHost } from "./host-rules.js";
import { xmlText } from "./xml.js";
import { AuthExpired, Fatal, NotFound, ProviderError, RateLimited, Transient, type UploadDeadline } from "./types.js";

const ERROR_BODY_LIMIT = 2048;

/**
 * Parses a Retry-After header (delta-seconds or HTTP-date) into milliseconds from `now`.
 * A date in the past is 0; anything unparseable is null.
 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  if (!/[A-Za-z]/.test(v)) return null; // "-5", "1.5": not a valid delta-seconds or date
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/**
 * Most bytes of a listing response (S3 ListObjectsV2 page, WebDAV PROPFIND) read into memory: a
 * larger one, from a broken or hostile server or a folder with several hundred thousand
 * children, fails Fatal instead of exhausting the isolate's memory.
 */
export const MAX_LISTING_BYTES = 32 * 1024 * 1024;

/** The body as text, failing Fatal ("<op> response is too large") past `max` bytes. */
export async function boundedText(res: Response, op: string, max: number = MAX_LISTING_BYTES): Promise<string> {
  const tooLarge = () => new Fatal(`${op} response is too large`);
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}

/** Reads at most `limit` bytes of the body as text, then cancels the rest. */
async function readCapped(res: Response, limit: number): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } catch {
    // A broken error body is not worth more than the status.
  } finally {
    reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(total, limit));
  let o = 0;
  for (const c of chunks) {
    if (o >= buf.length) break;
    const take = c.subarray(0, buf.length - o);
    buf.set(take, o);
    o += take.length;
  }
  return new TextDecoder().decode(buf);
}

/**
 * The codes the app's own adapters and engine set on an error, each read somewhere for a fixed
 * text or a decision (a pCloud folder too large, a Drive twin, a path pCloud could not send, a
 * link loop, a changed host key, …). An S3-compatible or WebDAV server is any host the user
 * typed, so it could answer with one of these as its own code and pick another storage type's
 * text (audit B L2): `serverCode` drops them, and such an error keeps its status only. Every other
 * adapter takes its codes from a fixed API host (Google, Microsoft, Dropbox, pCloud) or maps them
 * itself (SFTP's status numbers). test/worker/providers/http.test.ts checks that the engine's
 * own code constants are here. Codes adapters also set but that read only as a generic text
 * (`quota`, `PermissionDenied`, `resourceLocked`, `invalid_grant`: a full destination, refused
 * access, a locked file, reconnect) are left out on purpose: a server may send them itself, and
 * borrowing one picks no other storage type's advice.
 */
export const ADAPTER_CODES: ReadonlySet<string> = new Set([
  // Several adapters: a file and a folder under one name, a name another case of which is there.
  "not_a_file",
  "not_a_folder",
  "name_case_conflict",
  // pCloud: a listing over its cap, a path it could not send, its refused write (2003).
  "folder_too_large",
  "path_too_long",
  "access_denied",
  // Google Drive: twins of a name, a copy that lost the race, Google-native and export limits.
  "duplicate_name",
  "concurrent_create",
  "native",
  "export_too_large",
  // Dropbox: a refused name, content restricted at the source, a file it cannot download.
  "name_refused",
  "path_restricted_content",
  "unsupported_file",
  // WebDAV's own 404 readings.
  "PutNotFound",
  "MoveNotFound",
  "PutNotVisibleYet",
  "MoveNotVisibleYet",
  // SFTP: a refused parted upload, a lost connection, and the connect failures (CONNECT_FATAL_CODES).
  "PartsBeginUnsupported",
  "PartWriteUnsupported",
  "ConnectionLost",
  "HostKeyMismatch",
  "AuthFailed",
  "NoCommonAlgorithm",
  "HostNotAllowed",
  // The engine: a link loop in the scan, a part or a step too slow.
  "link_loop",
  "SourceTooSlow",
  "DestinationTooSlow",
  "StepTooSlow",
]);

/**
 * A code a server sent, as an error's code: trimmed, a short identifier (so it can never smuggle
 * a path or other body text into a message), and none of ADAPTER_CODES; else null.
 */
export function serverCode(raw: string | null): string | null {
  if (raw === null) return null;
  const code = raw.trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(code) && !ADAPTER_CODES.has(code) ? code : null;
}

/**
 * The provider's error code from an S3 `<Error><Code>` or a sabre/WebDAV `<s:exception>`
 * (last namespace segment), through `serverCode`.
 */
function errorCode(body: string): string | null {
  let code = xmlText(body, "Code");
  if (code === null) {
    const exception = xmlText(body, "exception");
    if (exception !== null) code = exception.split("\\").pop() ?? null;
  }
  return serverCode(code);
}

/**
 * Maps a response to a typed error, or null for 2xx (the only success).
 * `op` names the provider and operation, e.g. "s3 GET object"; it is the only context in the
 * message, together with the status and the provider's error code.
 *
 * 3xx → Fatal: adapters send `redirect: "manual"`, and a redirect is never success (S3 answers
 * a wrong-region request with 301 PermanentRedirect; following one would replay a stale
 * signature). 429 → RateLimited (Retry-After honoured); 403 S3 `InvalidObjectState` (archived
 * object) → Fatal; other 401/403 → AuthExpired; 404 → NotFound; 5xx, 408 and S3
 * `RequestTimeout` → Transient (a 503's Retry-After is kept); other → Fatal.
 */
export async function classifyResponse(res: Response, op: string): Promise<ProviderError | null> {
  const status = res.status;
  if (status >= 200 && status < 300) return null;
  const code = errorCode(await readCapped(res, ERROR_BODY_LIMIT));
  const message = `${op} failed: HTTP ${status}${code === null ? "" : ` (${code})`}`;
  const opts = { status, ...(code === null ? {} : { code }) };
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));

  if (status < 400) return new Fatal(message, opts);
  if (status === 429) return new RateLimited(message, retryAfterMs, opts);
  if (status === 403 && code === "InvalidObjectState") {
    return new Fatal("object is archived (e.g. Glacier) — restore it before transferring", opts);
  }
  if (status === 401 || status === 403) return new AuthExpired(message, opts);
  if (status === 404) return new NotFound(message, opts);
  if (status >= 500 || status === 408 || code === "RequestTimeout") {
    return new Transient(message, { ...opts, retryAfterMs });
  }
  return new Fatal(message, opts);
}

export interface RetryOptions {
  /** Total attempts including the first (default 4). */
  attempts?: number;
  /** Backoff ceiling for the first retry, doubled each retry (default 500 ms). */
  baseMs?: number;
  /** Upper bound on any single delay, Retry-After included (default 30 s). */
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** [0, 1) source for full jitter (default Math.random). */
  random?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn`, retrying retryable ProviderErrors (and fetch's TypeError, treated as Transient).
 * Delay: the error's `retryAfterMs` if set, else full jitter over `baseMs * 2^retry`; both
 * capped at `maxMs`. Non-retryable and unknown errors are rethrown at once; after the last
 * attempt the last error is thrown (a TypeError surfaces as Transient).
 *
 * Only for idempotent requests whose body is absent or re-created by `fn` on every call:
 * a consumed ReadableStream cannot be sent twice.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const baseMs = opts.baseMs ?? 500;
  const maxMs = opts.maxMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;

  for (let attempt = 0; ; attempt++) {
    let err: unknown;
    try {
      return await fn();
    } catch (e) {
      err = e instanceof TypeError ? new Transient("network error", { cause: e }) : e;
    }
    if (!(err instanceof ProviderError) || !err.retryable || attempt + 1 >= attempts) throw err;
    const delay =
      err.retryAfterMs !== null
        ? Math.min(err.retryAfterMs, maxMs)
        : random() * Math.min(maxMs, baseMs * 2 ** attempt);
    await sleep(delay);
  }
}

/**
 * Drive and OneDrive requests must receive their response headers within these, else the request
 * is aborted and fails Transient("<op> failed: timed out") (C2 L-4, R18; `headersWithin`). The
 * timer stops when the headers arrive: a body (a download, a listing, an export) is never cut.
 * - HEADERS_TIMEOUT_MS: every request that carries no upload bytes: metadata reads, the small
 *   JSON bodies (Drive's session start, PATCH, folder create and copy; OneDrive's
 *   createUploadSession, folder create, copy and move), the session's offset question (Drive: a
 *   PUT with no bytes; OneDrive: a GET), a session cancel, OneDrive's simple PUT of 0 bytes.
 * - BODY_HEADERS_TIMEOUT_MS: a request that carries upload bytes (`hasUploadBytes`: a byte-array
 *   body): an upload fragment of at most 8 MiB on Drive (about 0.25 Mbit/s to arrive in time) or
 *   10 MiB on OneDrive (about 0.3 Mbit/s), or OneDrive's simple PUT of at most 4 MiB.
 * Why 5 minutes and not more: withRetry makes 4 attempts at most 30 s apart, and the resumable
 * sender (resumable.ts) asks the session for its offset (a request without upload bytes) before
 * each retry. One fragment that never answers therefore costs at most
 * 4 × 5 min + 3 × 2 min + 3 × 30 s = 27.5 min, well under the one-hour step timeout
 * (STEP_CONFIG) with room for the rest of the step; with 15 minutes the four sends alone would be
 * the whole hour. A request without upload bytes costs at most 4 × 2 min + 3 × 30 s = 9.5 min.
 * The session cancel after a failed whole-file write (both adapters' `dropSession`) is one
 * attempt bounded by its `cancelTimeoutMs` (10 s). Do not raise `retry.attempts` (or these
 * values) without redoing these sums.
 * HEADERS_TIMEOUT_MS also bounds the Connect identity request (src/api/oauth.ts `identify`: Drive
 * `about`, Graph `/me/drive`): one attempt, never retried.
 */
export const HEADERS_TIMEOUT_MS = 2 * 60_000;
/** See HEADERS_TIMEOUT_MS. */
export const BODY_HEADERS_TIMEOUT_MS = 5 * 60_000;

/**
 * Whether a request carries upload bytes (a non-empty byte array: an upload fragment or a simple
 * PUT's content). A JSON body is a string: small metadata, which keeps the short timeout.
 */
export const hasUploadBytes = (body: unknown): boolean => body instanceof Uint8Array && body.length > 0;

/**
 * The slowest stream an upload whose answer comes only after its whole body is given time for:
 * 1 Mbit/s end to end, the source's reading included (Dropbox's data append; pCloud's
 * `upload_write` and `uploadfile`, pCloud plan R14 and R18).
 */
export const UPLOAD_MIN_BYTES_PER_SECOND = 125_000;

/**
 * How long an adapter with the upload deadline `d` (`Capabilities.uploadDeadline`) waits for the
 * answer to an upload of `size` bytes: the body at `d.bytesPerSecond`, never less than `d.floorMs`.
 * The one function the adapters' own timers (Dropbox's `appendHeadersMs`, pCloud's
 * `uploadHeadersMs`) and the engine's part watch (src/engine/streams.ts `partWatch`) compute it
 * with, so the declared numbers and the timer cannot drift (plan 2026-11-29-pcloud-api, 10.7, R26).
 */
export function uploadDeadlineMs(d: UploadDeadline, size: number): number {
  return Math.max(d.floorMs, Math.ceil((size / d.bytesPerSecond) * 1000));
}

/**
 * Sends one request (`send` builds and fetches it with the signal it is given) and waits at most
 * `ms` for its response headers. The signal aborts when the timer fires, or when `outer` (a
 * caller's own signal) does; the timer is cleared as soon as the response arrives, so its body is
 * never cut. The race also ends the wait for a fetch that ignores its signal (a response that
 * arrives after all is never read). A timeout is Transient("<op> failed: timed out"), told by the
 * timer's own flag, never by the error's name or text; a ProviderError from `send` passes through;
 * any other failure is Transient("<op> failed: network error"). Neither has a cause: a runtime's
 * error text may quote the URL.
 */
export async function headersWithin(
  op: string,
  ms: number,
  outer: AbortSignal | undefined,
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<Response> {
  const timer = new AbortController();
  let fired = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    handle = setTimeout(() => {
      fired = true;
      timer.abort();
      reject(new Transient(`${op} failed: timed out`));
    }, ms);
  });
  const signal = outer === undefined ? timer.signal : AbortSignal.any([outer, timer.signal]);
  let sent: Promise<Response>;
  try {
    sent = send(signal);
  } catch (e) {
    sent = Promise.reject(e);
  }
  try {
    return await Promise.race([sent, expired]);
  } catch (e) {
    if (fired) {
      sent.then(
        (res) => {
          res.body?.cancel().catch(() => {});
        },
        () => {},
      );
      throw new Transient(`${op} failed: timed out`);
    }
    if (e instanceof ProviderError) throw e;
    throw new Transient(`${op} failed: network error`);
  } finally {
    clearTimeout(handle);
  }
}

/** The cache mode of every storage and OAuth GET and HEAD (`uncachedFetch`, `cacheModeFor`). */
export const NO_STORE = "no-store" as const;

/** True for the methods Cloudflare's cache answers or rewrites: GET and HEAD (any case). */
function goesThroughCache(method: string): boolean {
  const m = method.toUpperCase();
  return m === "GET" || m === "HEAD";
}

/**
 * The cache mode a request of `method` is built with: `{ cache: "no-store" }` for a GET or HEAD,
 * nothing for any other method (PUT, POST, DELETE, PROPFIND, MKCOL, MOVE, COPY, …). Cloudflare
 * never caches or rewrites those, and the mode would only add headers: for no-store the runtime
 * sets `cache-control: no-cache` and `pragma: no-cache` on a request that has none, and S3 and
 * its compatibles keep a PutObject's or CreateMultipartUpload's Cache-Control as the stored
 * object's metadata (review 2026-12-01, I1).
 */
export function cacheModeFor(method: string): { cache?: typeof NO_STORE } {
  return goesThroughCache(method) ? { cache: NO_STORE } : {};
}

/**
 * A fetch over `inner` (an adapter's injected fetch, else the global one) whose every GET and
 * HEAD bypasses Cloudflare's cache: `cache: "no-store"` (Workers compatibility date 2024-11-11
 * or later; wrangler.jsonc has 2026-10-15). Every storage adapter and every OAuth request (token
 * endpoint, Connect identity) sends through one, so none can forget it. Any other method goes on
 * exactly as given, without a cache mode (`cacheModeFor` says why).
 *
 * Why (bug 2026-11-30): without it a Worker subrequest for a key with an extension Cloudflare
 * caches by default (.bin, .zip, .dmg, .iso, …) went through the cache, which sent a signed S3
 * HEAD on to the origin as a GET. Its SigV4 had been computed for HEAD, so the server answered a
 * body-less 403 (SignatureDoesNotMatch), read as "the source refused access to this file". With
 * no-store a HEAD stays a HEAD, and no file bytes can be kept in the edge cache.
 *
 * The call keeps its shape. The method is the init's, else the Request's, else GET. A GET or
 * HEAD: a lone Request goes on as one Request (as it is when it already has `cache: "no-store"`,
 * else a copy with it, which keeps its method, headers, redirect and signal; a GET or HEAD has no
 * body); a URL, or a Request with an init, goes on with the init plus `cache: "no-store"`. Any
 * other method: the same arguments, unchanged.
 */
export function uncachedFetch(inner?: typeof fetch): typeof fetch {
  const send: typeof fetch = inner ?? ((input, init) => (init === undefined ? fetch(input) : fetch(input, init)));
  return (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (!goesThroughCache(method)) return init === undefined ? send(input) : send(input, init);
    if (init === undefined && input instanceof Request) {
      return send(input.cache === NO_STORE ? input : new Request(input, { cache: NO_STORE }));
    }
    return send(input, { ...init, cache: NO_STORE });
  };
}

/** Hosts that may be reached over plain http when `localHttpAllowed`: local servers and the test fakes. */
export function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".fake.test");
}

/** The Worker var that opens the plain-http exception (declared on Env). */
export type LocalHttpVars = Pick<Env, "ALLOW_LOCAL_HTTP">;

/**
 * True only with ALLOW_LOCAL_HTTP="true": set by the workerd test run (vitest.worker.config.ts)
 * and, optionally, in a developer's `.dev.vars`. wrangler.jsonc never declares it (a config test
 * enforces that), so a deployed Worker accepts https service URLs only, even for localhost.
 */
export function localHttpAllowed(vars: LocalHttpVars = env): boolean {
  return vars.ALLOW_LOCAL_HTTP === "true";
}

/** The text of every endpoint host refusal; it never names the host. */
export const ENDPOINT_HOST_REFUSED =
  "must use a public host — private, local and loopback addresses and local names are refused";

/**
 * True when `url`'s host may be fetched: the shared host rules (`classifyHost`, host-rules.ts) on
 * its hostname without the IPv6 brackets. Cloudflare's IP ranges are not refused here (R2 and
 * other Cloudflare-hosted endpoints are legitimate; an IP literal there is left to the platform).
 * Under `localHttpAllowed(vars)` exactly `localhost` and `127.0.0.1` pass as well.
 */
export function serviceHostAllowed(url: URL, vars: LocalHttpVars = env): boolean {
  const h = url.hostname;
  const host = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  // With refuseCloudflare false the verdict is never "cloudflare": a Cloudflare address is "ok".
  return classifyHost(host, { allowLoopback: localHttpAllowed(vars), refuseCloudflare: false }) === "ok";
}

/**
 * Parses a service URL (S3 endpoint, WebDAV base URL): https only, no credentials, query or
 * fragment, and a public host (`serviceHostAllowed`: private, loopback, link-local, CGNAT,
 * documentation and other reserved addresses in every spelling, and local names, are refused;
 * `hostNotAllowed` marks that refusal, so an adapter can fail connect-fatal on it). Plain http
 * is accepted only for a local host (`isLocalHost`) and only when `localHttpAllowed(vars)` (tests
 * and local development; `vars` defaults to the Worker's env), which also lets exactly
 * `localhost` and `127.0.0.1` pass the host rules. Returns the URL, or why it cannot be used,
 * phrased to follow the field's name ("… must be an https URL"); no problem names the host.
 */
export function parseServiceUrl(
  raw: string,
  vars: LocalHttpVars = env,
): { url: URL } | { problem: string; hostNotAllowed?: true } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { problem: "is not a valid URL" };
  }
  const localHttp = url.protocol === "http:" && isLocalHost(url.hostname) && localHttpAllowed(vars);
  if (url.protocol !== "https:" && !localHttp) {
    return { problem: "must be an https URL" };
  }
  if (url.username || url.password || url.search || url.hash) {
    return { problem: "must not contain credentials, a query or a fragment" };
  }
  if (!serviceHostAllowed(url, vars)) return { problem: ENDPOINT_HOST_REFUSED, hostNotAllowed: true };
  return { url };
}

/** An already-closed body. */
export function emptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({ start: (c) => c.close() });
}

/**
 * Skips `skip` bytes, then passes `take` bytes and stops, without buffering: for a server that
 * ignored a Range header and sent the whole body. A body that ends early errors the stream with
 * Transient (`op` names the provider and operation).
 */
export function sliceStream(
  body: ReadableStream<Uint8Array>,
  skip: number,
  take: number,
  op: string,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let toSkip = skip;
  let left = take;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (true) {
        if (left <= 0) {
          controller.close();
          await reader.cancel().catch(() => {});
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          controller.error(new Transient(`${op} failed: response ended before the requested range`));
          return;
        }
        let chunk = value;
        if (toSkip > 0) {
          const n = Math.min(toSkip, chunk.length);
          toSkip -= n;
          chunk = chunk.subarray(n);
        }
        if (chunk.length === 0) continue;
        if (chunk.length > left) chunk = chunk.subarray(0, left);
        left -= chunk.length;
        controller.enqueue(chunk);
        return;
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}
