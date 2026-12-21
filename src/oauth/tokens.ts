/**
 * Token exchange and refresh at the providers' token endpoints, and the refreshing access-token
 * source the Drive, OneDrive and Dropbox adapters use (D5, D6).
 *
 * pCloud (pCloud plan R2, R3): a pCloud client never reaches `exchangeCode` or `refreshTokens`.
 * Its code is exchanged by `exchangePcloudCode` (src/oauth/pcloud.ts, which shares this module's
 * request rules: `unlessAborted`, `requestFailed`, TOKEN_TIMEOUT_MS, TOKEN_RESPONSE_LIMIT), and its
 * token is fixed (`fixedAccessTokens`, src/oauth/fixed-token.ts): it has no refresh token, so
 * `accessTokens` is never built for it, and the stored set's `refreshToken` slot, which holds the
 * same token (R3), is never sent to any token endpoint. `clientForm` throws Fatal for it, so both
 * functions throw before any request.
 *
 * The form of a token request (`clientForm`): `client_id` and `client_secret` always; `scope`
 * for Microsoft only (the v2.0 endpoint takes it on both grants). Google and Dropbox get no
 * `scope` on either grant (Dropbox allows it on a refresh only, and the app never narrows a
 * grant). Google never rotates the refresh token; Dropbox never does either (its refresh token
 * lasts until revoked and reports no `refresh_token_expires_in`, so `refreshExpiresAt` is never
 * set for it); Microsoft rotates it on every refresh.
 *
 * Secret hygiene: no access token, refresh token, authorization code, PKCE verifier or client
 * secret ever reaches an error message, an error code or a log line (nothing here logs). Error
 * texts name the provider, the operation, the HTTP status and a sanitised OAuth error code only;
 * the provider's `error_description` is never read into a message, and an `error` of the form
 * `"<code>: <text>"` (Dropbox's reported answer to a wrong app secret) gives its code only
 * (`sanitizedCode`).
 *
 * Token requests: each has TOKEN_TIMEOUT_MS (30 s) for the answer and its body (an error answer's
 * too), and a timeout is `Transient("<op> failed: timed out")`, told apart from a network error by
 * the request's own signal (R18). Every wait is raced against that signal, so a timeout never
 * depends on the runtime (or an injected fetch) ending a stalled answer or body.
 *
 * Token source rules (`accessTokens`):
 * - `get()` returns the access token it holds while that has more than its margin left: for a
 *   token this instance refreshed, `min(REFRESH_SKEW_MS, half the lifetime it had when it
 *   arrived)`, so a five-minute token is not refreshed on every request (R21); for a token loaded
 *   from the store, REFRESH_SKEW_MS (the store keeps no lifetime).
 *   Otherwise it loads the store again first (another isolate may have refreshed) and uses a
 *   stored token with more than REFRESH_SKEW_MS left. Only then it refreshes, with the stored
 *   refresh token when that descends from this instance's config refresh token (`origin`, see
 *   StoredTokens) and the config's otherwise, and saves the result (the new refresh token when
 *   the response rotates it, the one it used otherwise). Concurrent calls share one renewal.
 *   A failing save is swallowed: the fresh token is held and returned (the store is a cache).
 * - The refresh token's expiry (`refresh_token_expires_in`, read into `TokenSet.refreshExpiresAt`
 *   on exchanges and refreshes; an absurd value is ignored, never an error): the saved set carries
 *   `refreshExpiresAt` = the reported one; null when the response rotated the refresh token and
 *   reported none; no key otherwise. The store keeps it in its own column (plan R9).
 * - Both chains (D-1 in both directions): when the stored set's `origin` differs from the
 *   config's, the config's refresh token is tried first and, on `invalid_grant`, the stored one
 *   once (saved under the stored origin when it works). This covers an instance with the old
 *   config meeting a reconnect's row, and a new config meeting a stale write whose chain still
 *   works. `unauthorized_client` takes the same path (Google sends it for a refresh token issued
 *   to another client, so it is about the token). `invalid_client` is not retried with the other
 *   token: the client itself was refused, the instance latches, and its mark is checked against
 *   the refresh token the store held when the renewal loaded it. When that stored set belongs to
 *   another chain (`origin` differs: a reconnect landed after this instance read its config, or
 *   a stale write), nothing is marked: the refused client secret is this instance's, which a
 *   reconnect may already have replaced (final review A M1).
 * - A refusal (AuthExpired from refreshTokens) marks the remote once per renewal with
 *   `store.markReconnect(why, <the refresh token refused last>)`; the store flags only while its
 *   refresh token is still that one (I9), and a failing mark (the remote was deleted: a
 *   foreign-key error) is swallowed so it never hides the auth error; a failed mark is tried once
 *   more on the instance's next call (D1 may only have been busy). A refused refresh token is
 *   never sent again by this instance. The error thrown is one `connectFatal("AuthFailed", …)`
 *   object per instance, the same object for every caller and every later call: the run ends
 *   with "refused access — reconnect the remote" instead of failing item after item.
 */
import { boundedText, parseRetryAfter, uncachedFetch } from "../providers/http.js";
import {
  AuthExpired,
  Fatal,
  RateLimited,
  Transient,
  connectFatal,
  type ConnectFatalError,
  type ProviderError,
} from "../providers/types.js";
import { scopeOf, tokenEndpoint, unknownProvider, type OAuthClient } from "./providers.js";

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** ms since the epoch. */
  expiresAt: number;
  scope?: string;
  /**
   * When the refresh token expires, ms since the epoch: present only when the response carried a
   * valid `refresh_token_expires_in` (Google sends it for an app in Testing). Counted from the
   * request, like `expiresAt`.
   */
  refreshExpiresAt?: number;
}

export interface TokenDeps {
  fetch?: typeof fetch;
  /** ms since the epoch (default Date.now). */
  now?: () => number;
  /** How long a token request may take, answer and body (default TOKEN_TIMEOUT_MS). */
  timeoutMs?: number;
}

/**
 * How long a token request may take: the answer and the bounded read of its body (C2 L-4, R18).
 * The answer is small, so one timer covers both.
 */
export const TOKEN_TIMEOUT_MS = 30_000;

/** What `unlessAborted` sees when the signal wins. */
const ABORTED = Symbol("aborted");

/**
 * `work`'s outcome, or a rejection as soon as `signal` aborts, whichever comes first: the timeout
 * holds even when the runtime does not end a stalled answer or body on abort. The listener is
 * removed once settled. A later outcome of `work` is dropped; a late value goes to `onLate` (to
 * cancel a response that arrived after the timeout). The caller tells a timeout by
 * `signal.aborted`, never by this rejection.
 */
export async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal, onLate?: (value: T) => void): Promise<T> {
  let onAbort = () => {};
  const aborted = new Promise<typeof ABORTED>((resolve) => {
    onAbort = () => resolve(ABORTED);
  });
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    const first = await Promise.race([work.then((value) => ({ value })), aborted]);
    if (typeof first !== "symbol") return first.value;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  work.then(
    (value) => onLate?.(value),
    () => {},
  );
  throw new Error("aborted");
}

/** A token request that failed without an answer; no cause: a runtime's network error text may quote the request. */
export function requestFailed(op: string, signal: AbortSignal): Transient {
  return new Transient(`${op} failed: ${signal.aborted ? "timed out" : "network error"}`);
}

/** Most bytes of a token endpoint response read into memory. */
export const TOKEN_RESPONSE_LIMIT = 64 * 1024;

/** OAuth error codes (RFC 6749 §5.2 and extensions): a short identifier, never free text. */
const OAUTH_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Refresh refusals that only a new consent can fix. Microsoft answers `interaction_required` or
 * `consent_required` when the user must sign in again (MFA, a changed password, a policy).
 */
const REVOKED_CODES = new Set(["invalid_grant", "interaction_required", "consent_required"]);
/** RFC 6749 §4.1.2.1 codes some endpoints also send in a 4xx token answer: the server is busy, retry. */
const BUSY_CODES = new Set(["temporarily_unavailable", "server_error"]);

/** The longest access-token lifetime believed (24 h): `expiresAt` always stays a safe integer. */
export const MAX_LIFETIME_SECONDS = 24 * 3600;

/** The leading code of an `error` that carries its description after it: `"<code>: <text>"`. */
const CODE_THEN_TEXT = /^([A-Za-z0-9_.-]{1,64}): /;

/**
 * The OAuth `error` code of a token answer's body, or null. An `error` that is a code is taken
 * as it is. Dropbox is reported (not documented; Gate A step 2 records it) to put its
 * description inside `error` for a wrong app key or secret:
 * `"invalid_client: Invalid client_id or client_secret"`; for that form the leading code is
 * taken and the text after it is always dropped, so no free text reaches a message. Google and
 * Microsoft never send that form (their description is in `error_description`, never read), so
 * their codes read as before. Anything else (spaces, no colon, a longer head) → null.
 */
function sanitizedCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const code = (parsed as { error?: unknown }).error;
    if (typeof code !== "string") return null;
    if (OAUTH_CODE.test(code)) return code;
    const head = CODE_THEN_TEXT.exec(code);
    return head === null ? null : head[1]!;
  } catch {
    return null;
  }
}

/**
 * Maps a non-2xx token response to a typed error. `refresh` decides how a refusal reads:
 * - refresh: `invalid_grant` (and Microsoft's re-sign-in codes) → AuthExpired code
 *   "invalid_grant"; `invalid_client` → AuthExpired code "invalid_client" (the client itself was
 *   refused); `unauthorized_client` → AuthExpired code "unauthorized_client" (Google also sends it
 *   for a refresh token issued to another client: it is about that token, not the client);
 * - exchange (a code for tokens): every 4xx is Fatal with the sanitised code. A wrong verifier,
 *   a used code or a wrong redirect URI all answer `invalid_grant` there, and none of them means
 *   an authorization expired; the callback turns any failure into `oauth_error=exchange`.
 * 3xx → Fatal (requests use `redirect: "manual"`); 429 → RateLimited; 5xx, 408 and a 4xx whose
 * code is `temporarily_unavailable` or `server_error` (both grants) → Transient: a busy server must
 * not end the run or latch the token source. A 4xx whose body is still not read when `signal`
 * aborts → Transient "timed out" (retried; nothing is marked).
 */
async function classifyTokenResponse(
  res: Response,
  op: string,
  refresh: boolean,
  signal: AbortSignal,
): Promise<ProviderError> {
  const status = res.status;
  const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
  if (status === 429 || status >= 500 || status === 408 || status < 400) {
    await res.body?.cancel().catch(() => {});
    const message = `${op} failed: HTTP ${status}`;
    if (status === 429) return new RateLimited(message, retryAfterMs, { status });
    if (status < 400) return new Fatal(message, { status });
    return new Transient(message, { status, retryAfterMs });
  }
  let code: string | null = null;
  try {
    code = sanitizedCode(await unlessAborted(boundedText(res, op, TOKEN_RESPONSE_LIMIT), signal));
  } catch {
    if (signal.aborted) return requestFailed(op, signal);
    // A body that is too large or breaks off is worth no more than the status.
  }
  if (code !== null && BUSY_CODES.has(code)) {
    return new Transient(`${op} failed: HTTP ${status} (${code})`, { status, code, retryAfterMs });
  }
  if (refresh && code !== null && REVOKED_CODES.has(code)) {
    return new AuthExpired(`${op} failed: HTTP ${status} (${code})`, { status, code: "invalid_grant" });
  }
  if (refresh && (code === "invalid_client" || code === "unauthorized_client")) {
    return new AuthExpired(`${op} failed: HTTP ${status} (${code})`, { status, code });
  }
  const message = `${op} failed: HTTP ${status}${code === null ? "" : ` (${code})`}`;
  return new Fatal(message, code === null ? { status } : { status, code });
}

/**
 * `expires_in`: seconds as a number or a digit string (older Microsoft responses), floored and
 * capped at MAX_LIFETIME_SECONDS; null (not a token response) when it is not at least 1 s.
 */
function lifetimeSeconds(v: unknown): number | null {
  const n = secondsOf(v);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(Math.floor(n), MAX_LIFETIME_SECONDS);
}

/** Seconds as a number or a string of 1–10 digits; NaN for anything else. */
function secondsOf(v: unknown): number {
  return typeof v === "number" ? v : typeof v === "string" && /^\d{1,10}$/.test(v) ? Number(v) : NaN;
}

/**
 * The longest refresh-token lifetime believed (400 days): a larger `refresh_token_expires_in` is
 * treated as absent, never capped, since a capped value would read as a real expiry.
 */
export const MAX_REFRESH_LIFETIME_SECONDS = 400 * 86_400;

/**
 * `refresh_token_expires_in`: read like `expires_in` (a number or a digit string, floored); null
 * (absent) when it is missing, under 1 s, over MAX_REFRESH_LIFETIME_SECONDS or of another type.
 * Never fails the token response: the expiry is only shown and reminded of.
 */
function refreshLifetimeSeconds(v: unknown): number | null {
  const n = secondsOf(v);
  if (!Number.isFinite(n) || n < 1 || n > MAX_REFRESH_LIFETIME_SECONDS) return null;
  return Math.floor(n);
}

function parseTokenSet(text: string, op: string, now: number): TokenSet {
  const invalid = () => new Fatal(`${op} failed: the response is not a token response`);
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw invalid();
  }
  if (typeof body !== "object" || body === null) throw invalid();
  const b = body as Record<string, unknown>;
  const accessToken = b.access_token;
  const tokenType = b.token_type;
  const refreshToken = b.refresh_token;
  if (typeof accessToken !== "string" || accessToken === "") throw invalid();
  if (tokenType !== undefined && (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer")) throw invalid();
  const lifetime = lifetimeSeconds(b.expires_in);
  if (lifetime === null) throw invalid();
  if (refreshToken !== undefined && refreshToken !== null && typeof refreshToken !== "string") throw invalid();
  const set: TokenSet = {
    accessToken,
    refreshToken: typeof refreshToken === "string" && refreshToken !== "" ? refreshToken : null,
    expiresAt: now + lifetime * 1000,
  };
  if (typeof b.scope === "string") set.scope = b.scope;
  const refreshLifetime = refreshLifetimeSeconds(b.refresh_token_expires_in);
  if (refreshLifetime !== null) set.refreshExpiresAt = now + refreshLifetime * 1000;
  return set;
}

/** POSTs `form` to the client's token endpoint and reads the token response. */
async function tokenRequest(
  c: OAuthClient,
  form: URLSearchParams,
  op: string,
  refresh: boolean,
  deps: TokenDeps,
): Promise<TokenSet> {
  // Through uncachedFetch, as every storage and OAuth request. A token request is a POST, which
  // Cloudflare's cache never keeps, so it goes on without a cache mode.
  const doFetch = uncachedFetch(deps.fetch);
  const now = deps.now ?? Date.now;
  const url = tokenEndpoint(c);
  // A timeout is told by this signal, not by the error's name: runtimes report an aborted fetch
  // as AbortError, TimeoutError or a TypeError, and an injected fetch may throw anything. The
  // timer is cleared when the request ends, answered or not.
  const timeout = new AbortController();
  const signal = timeout.signal;
  const timer = setTimeout(() => timeout.abort(), deps.timeoutMs ?? TOKEN_TIMEOUT_MS);
  try {
    // The lifetime counts from the request, so a slow answer never extends it past the token's
    // real life (the provider started it when it issued the token).
    const sentAt = now();
    let res: Response;
    try {
      const answer = doFetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form.toString(),
        redirect: "manual",
        signal,
      });
      res = await unlessAborted(answer, signal, (late) => {
        late.body?.cancel().catch(() => {});
      });
    } catch {
      throw requestFailed(op, signal);
    }
    if (res.status < 200 || res.status >= 300) throw await classifyTokenResponse(res, op, refresh, signal);
    let text: string;
    try {
      text = await unlessAborted(boundedText(res, op, TOKEN_RESPONSE_LIMIT), signal);
    } catch (e) {
      if (e instanceof Fatal) throw e;
      throw requestFailed(op, signal);
    }
    return parseTokenSet(text, op, sentAt);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The client's credentials and, for Microsoft, the scope (the v2.0 endpoint takes it on both
 * grants). Google and Dropbox: no `scope` on either grant (Dropbox refuses it on a code exchange
 * and the app never narrows a grant on a refresh). pCloud: Fatal (its exchange is
 * `exchangePcloudCode`, and it has no refresh), so the form is never sent and no pCloud secret is
 * ever posted in another provider's form. An exhaustive switch: no arm stands for "the other
 * provider".
 */
function clientForm(c: OAuthClient, fields: Record<string, string>): URLSearchParams {
  const form = new URLSearchParams(fields);
  form.set("client_id", c.clientId);
  form.set("client_secret", c.clientSecret);
  switch (c.provider) {
    case "onedrive":
      form.set("scope", scopeOf(c));
      break;
    case "gdrive":
    case "dropbox":
      break;
    case "pcloud":
      throw new Fatal("pcloud tokens are not requested through this form");
    default:
      return unknownProvider(c.provider);
  }
  return form;
}

/**
 * Redeems an authorization code (with its PKCE verifier and the exact redirect URI of the
 * authorize request). A refusal is Fatal with the provider's code; 429 → RateLimited;
 * 5xx / network → Transient. The response body is read bounded (64 KiB). A pCloud client is
 * Fatal before any request (`exchangePcloudCode` is its exchange).
 */
export function exchangeCode(
  c: OAuthClient,
  p: { code: string; verifier: string; redirectUri: string },
  deps: TokenDeps = {},
): Promise<TokenSet> {
  const form = clientForm(c, {
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    code_verifier: p.verifier,
  });
  return tokenRequest(c, form, `${c.provider} token request`, false, deps);
}

/**
 * A new access token for `refreshToken`. `invalid_grant` → AuthExpired code "invalid_grant";
 * `invalid_client` → AuthExpired code "invalid_client"; `unauthorized_client` → AuthExpired code
 * "unauthorized_client"; 429 →
 * RateLimited; 5xx / network → Transient; anything else → Fatal. `refreshToken` of the result is
 * null when the provider did not rotate it (Google and Dropbox never do). A pCloud client is
 * Fatal before any request: a pCloud token is never sent to a token endpoint as a refresh token.
 */
export function refreshTokens(c: OAuthClient, refreshToken: string, deps: TokenDeps = {}): Promise<TokenSet> {
  const form = clientForm(c, { grant_type: "refresh_token", refresh_token: refreshToken });
  return tokenRequest(c, form, `${c.provider} token refresh`, true, deps);
}

/**
 * What a TokenStore keeps for one remote (sealed by the store; D1-backed in Task 9).
 * `origin` is `tokenOrigin(<the (re)connect refresh token this set descends from>)`: after a
 * reconnect, a set written by an instance that still had the old config (a stale write that
 * expires later, so it wins the store's "newest expiry" rule) carries the old origin, and the
 * token source then refreshes with the config's new refresh token instead of the stale one (and
 * falls back to the stored one once on `invalid_grant`, see the module comment). The
 * store must keep `origin` with the rest; the connect callback writes `tokenOrigin(refreshToken)`.
 */
export interface StoredTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  origin: string;
  /**
   * What a refresh learned about the refresh token's expiry, for the store's own column (never
   * sealed with the rest, see src/oauth/store.ts): a number, the expiry the provider reported (ms);
   * null, the refresh token changed and no expiry was reported (the old one's no longer holds);
   * absent, nothing learned (the store keeps what it has, R9). `renew` sets it; a set loaded from
   * the store never carries it.
   */
  refreshExpiresAt?: number | null;
}

export interface TokenStore {
  load(): Promise<StoredTokens | null>;
  save(t: StoredTokens): Promise<void>;
  /** Flags the remote only while the stored refresh token is still `rejectedRefreshToken` (or nothing is stored and it is the config's). */
  markReconnect(why: "revoked" | "client_rejected", rejectedRefreshToken: string): Promise<void>;
}

export interface AccessTokens {
  /**
   * A token valid for more than its margin: REFRESH_SKEW_MS for a token loaded from the store;
   * `min(REFRESH_SKEW_MS, half its lifetime)` for one this instance refreshed (R21).
   */
  get(): Promise<string>;
  /** The API answered 401 to `token`: the next get() refreshes (once per rejected token). */
  reject(token: string): void;
}

export const REFRESH_SKEW_MS = 5 * 60 * 1000;

/** A refused refresh token and the reconnect reason it gets. */
interface Refusal {
  token: string;
  why: "revoked" | "client_rejected";
}

/** How many rejected access tokens an instance remembers (a step sees one or two). */
const MAX_REJECTED = 16;

/** Hex SHA-256 of a (re)connect refresh token: `StoredTokens.origin`. */
export async function tokenOrigin(refreshToken: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(refreshToken)));
  let s = "";
  for (const b of digest) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * The refreshing token source of one provider instance. `configRefreshToken` is the one from
 * (re)connect (in the sealed remote config); a newer one in the store wins while it descends
 * from it. Single-flight; nothing here logs. See the module comment for the rules.
 */
export function accessTokens(
  c: OAuthClient,
  configRefreshToken: string,
  store: TokenStore,
  deps: TokenDeps = {},
): AccessTokens {
  const now = deps.now ?? Date.now;
  const tokenDeps: TokenDeps = {
    now,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
  };
  /** The token this instance holds and its margin (`skewMs`, see `usable`). */
  let held: { accessToken: string; expiresAt: number; skewMs: number } | null = null;
  let renewing: Promise<string> | null = null;
  let origin: Promise<string> | null = null;
  const rejected = new Set<string>();
  /** Refresh tokens the endpoint refused; never sent again by this instance. */
  const refused = new Set<string>();
  /** The one connect-fatal error this instance throws once a refresh was refused. */
  let authError: ConnectFatalError | null = null;
  /** The endpoint refused the client itself: no refresh token of this instance can work. */
  let clientRefused = false;
  /** A mark whose write failed once: retried once on the next call that ends refused. */
  let markRetry: Refusal | null = null;

  async function mark(r: Refusal, retryLater: boolean): Promise<void> {
    try {
      await store.markReconnect(r.why, r.token);
      markRetry = null;
    } catch {
      // The remote may be gone (foreign-key error) or D1 busy: the auth error is what matters.
      markRetry = retryLater ? r : null;
    }
  }

  /** Not rejected and more than `skewMs` left (R21: the margin depends on where the token came from). */
  const usable = (accessToken: string, expiresAt: number, skewMs: number) =>
    accessToken !== "" && !rejected.has(accessToken) && expiresAt - now() > skewMs;

  async function renew(): Promise<string> {
    const stored = await store.load();
    if (stored !== null && usable(stored.accessToken, stored.expiresAt, REFRESH_SKEW_MS)) {
      held = { accessToken: stored.accessToken, expiresAt: stored.expiresAt, skewMs: REFRESH_SKEW_MS };
      return stored.accessToken;
    }
    if (clientRefused && authError !== null) {
      if (markRetry !== null) await mark(markRetry, false);
      throw authError;
    }
    origin ??= tokenOrigin(configRefreshToken);
    const ours = await origin;
    const storedToken = stored !== null && stored.refreshToken !== null && stored.refreshToken !== "" ? stored.refreshToken : null;
    // Same chain: the stored (possibly rotated) token. Another chain: the config's first, then
    // the stored one once on invalid_grant.
    const candidates: { token: string; origin: string }[] =
      stored !== null && storedToken !== null && stored.origin === ours
        ? [{ token: storedToken, origin: ours }]
        : [{ token: configRefreshToken, origin: ours }];
    if (stored !== null && storedToken !== null && stored.origin !== ours && storedToken !== configRefreshToken) {
      candidates.push({ token: storedToken, origin: stored.origin });
    }

    let lastRefusal: Refusal | null = null;
    for (const cand of candidates) {
      if (refused.has(cand.token)) continue;
      let fresh: TokenSet;
      let refreshedAt: number;
      try {
        fresh = await refreshTokens(c, cand.token, tokenDeps);
        refreshedAt = now();
      } catch (e) {
        if (!(e instanceof AuthExpired)) throw e;
        refused.add(cand.token);
        authError ??= connectFatal("AuthFailed", `${c.provider} authorization expired — reconnect the remote`, e);
        if (e.code === "invalid_client") {
          // The client was refused, so every refresh token is: no other token is tried, and the
          // mark is checked against the token the store held when this renewal loaded it (a
          // reconnect that lands meanwhile changes it, so I9 still holds). A stored set of another
          // chain is not marked at all: a reconnect may have replaced this instance's secret.
          lastRefusal =
            stored !== null && stored.origin !== ours ? null : { token: storedToken ?? cand.token, why: "client_rejected" };
          clientRefused = true;
          break;
        }
        lastRefusal = { token: cand.token, why: e.code === "unauthorized_client" ? "client_rejected" : "revoked" };
        continue;
      }
      const next: StoredTokens = {
        accessToken: fresh.accessToken,
        refreshToken: fresh.refreshToken ?? cand.token,
        expiresAt: fresh.expiresAt,
        origin: cand.origin,
      };
      // The refresh token's expiry (R9): the one reported; none reported for a rotated refresh
      // token clears the stored one (it was the old token's); otherwise nothing is learned.
      if (fresh.refreshExpiresAt !== undefined) next.refreshExpiresAt = fresh.refreshExpiresAt;
      else if (fresh.refreshToken !== null && fresh.refreshToken !== cand.token) next.refreshExpiresAt = null;
      // R21: half the lifetime it arrived with when that is under twice REFRESH_SKEW_MS, so a
      // short-lived token is reused by this instance instead of refreshed on every request.
      held = {
        accessToken: next.accessToken,
        expiresAt: next.expiresAt,
        skewMs: Math.min(REFRESH_SKEW_MS, (fresh.expiresAt - refreshedAt) / 2),
      };
      try {
        await store.save(next);
      } catch {
        // The token is valid and held; the next renewal (or another isolate) writes again.
      }
      return next.accessToken;
    }

    if (lastRefusal !== null) await mark(lastRefusal, true);
    else if (markRetry !== null) await mark(markRetry, false);
    // Every candidate is refused, now or earlier in this instance.
    throw authError ?? connectFatal("AuthFailed", `${c.provider} authorization expired — reconnect the remote`);
  }

  return {
    get(): Promise<string> {
      const h = held;
      if (h !== null && usable(h.accessToken, h.expiresAt, h.skewMs)) return Promise.resolve(h.accessToken);
      if (renewing !== null) return renewing;
      const p = renew();
      renewing = p;
      const clear = () => {
        if (renewing === p) renewing = null;
      };
      p.then(clear, clear);
      return p;
    },
    reject(token: string): void {
      if (token === "" || rejected.has(token)) return;
      rejected.add(token);
      if (rejected.size > MAX_REJECTED) rejected.delete(rejected.values().next().value as string);
    },
  };
}

/** A fixed token, for tests and for the connect flow's first calls. `reject` does nothing. */
export function staticTokens(token: string): AccessTokens {
  return {
    get: () => Promise.resolve(token),
    reject: () => {},
  };
}
