/**
 * JSON helpers for the REST adapters (Google Drive, OneDrive): the provider's error code from a
 * JSON error body, a size-bounded JSON read, and the check every URL a provider returns must pass
 * before it is fetched (Graph upload, download and monitor URLs; Drive session URIs).
 *
 * Nothing here puts a message, a path or a URL from a response into an error: only the caller's
 * `op` (provider and operation) and a short identifier ever reach an error text.
 */
import { boundedText, isLocalHost, localHttpAllowed, serviceHostAllowed, type LocalHttpVars } from "./http.js";
import { Fatal } from "./types.js";

/** Most bytes of a JSON response that is not a listing page (an item, a session, a monitor status). */
export const MAX_JSON_BYTES = 1024 * 1024;

/** A provider error code we pass on: a short identifier, so it can never carry a name or free text. */
const IDENTIFIER = /^[A-Za-z0-9._-]{1,64}$/;

const identifier = (v: unknown): string | null => (typeof v === "string" && IDENTIFIER.test(v) ? v : null);

const record = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** `{ error: { code, message, errors: [{ reason }] } }` (Google) or `{ error: { code, innerError } }` (Graph) → a short identifier, or null. Never the message. */
export function jsonErrorCode(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const error = record(record(parsed)?.["error"]);
  if (error === null) return null;

  // Google: the first errors[].reason ("rateLimitExceeded", "storageQuotaExceeded"): the 403s
  // differ only there. Its `code` is the HTTP status (a number), so it is never taken.
  const errors = error["errors"];
  if (Array.isArray(errors)) {
    const reason = identifier(record(errors[0])?.["reason"]);
    if (reason !== null) return reason;
  }
  // Graph: the code ("itemNotFound", "nameAlreadyExists"); when it is missing, the innermost
  // innerError code. Google without a usable reason: the status ("PERMISSION_DENIED").
  const code = identifier(error["code"]);
  if (code !== null) return code;
  let inner = record(error["innerError"] ?? error["innererror"]);
  let innermost: string | null = null;
  for (let depth = 0; inner !== null && depth < 8; depth++) {
    innermost = identifier(inner["code"]) ?? innermost;
    inner = record(inner["innerError"] ?? inner["innererror"]);
  }
  return innermost ?? identifier(error["status"]);
}

/** The body parsed as JSON, read up to `max` bytes. Fatal "<op> response is too large" / "<op> response is not JSON". */
export async function boundedJson<T>(res: Response, op: string, max: number = MAX_JSON_BYTES): Promise<T> {
  const text = await boundedText(res, op, max);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Fatal(`${op} response is not JSON`);
  }
}

/**
 * A URL a provider returned (Graph upload, download and monitor URLs; Drive session URIs).
 * Callers must never attach an `Authorization` header to it: the bearer token goes only to the
 * provider's fixed API origin, and these URLs may point anywhere the response said (Plan 3C
 * Global Constraints, "Outbound requests"). The one stated exception is Drive's session URI,
 * which Task 7 also pins to `https://www.googleapis.com` before sending the token. Fetch it with
 * `redirect: "manual"`, and never put it in an error, a log or a step result.
 *
 * https only (http under ALLOW_LOCAL_HTTP for local hosts); no credentials; a public host, by the
 * same rules as a service URL (`serviceHostAllowed`: private, loopback, link-local, CGNAT,
 * documentation and other reserved addresses and local names are refused, except exactly
 * `localhost` and `127.0.0.1` under ALLOW_LOCAL_HTTP). Fatal("<op>: the provider returned an
 * unusable URL") otherwise.
 * `vars` defaults to the Worker's env (tests pass their own, as for parseServiceUrl). A query is
 * allowed: upload and download URLs carry their authorisation in it.
 */
export function providerUrl(raw: unknown, op: string, vars?: LocalHttpVars): URL {
  const unusable = () => new Fatal(`${op}: the provider returned an unusable URL`);
  if (typeof raw !== "string") throw unusable();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw unusable();
  }
  const localHttp = url.protocol === "http:" && isLocalHost(url.hostname) && localHttpAllowed(vars);
  if (url.protocol !== "https:" && !localHttp) throw unusable();
  if (!serviceHostAllowed(url, vars)) throw unusable();
  if (url.username !== "" || url.password !== "") throw unusable();
  return url;
}
