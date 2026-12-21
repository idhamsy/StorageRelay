/**
 * In-memory fake OAuth 2.0 token endpoint for Google, the Microsoft identity platform v2.0,
 * Dropbox and pCloud, written from the providers' documentation (it is the oracle for
 * src/oauth/tokens.ts and src/oauth/pcloud.ts).
 * Routed (Task 9) from `oauth2.googleapis.com` and `login.microsoftonline.com`, (Dropbox plan
 * Task 2) from `api.dropboxapi.com` for the path `/oauth2/token` only (the rest of that host is
 * the Dropbox data fake's), and (pCloud plan Task 2) from `api.pcloud.com` and `eapi.pcloud.com`
 * for the path `/oauth2_token` only (the rest of both hosts is the pCloud data fake's); tests may
 * also create private instances with `createFakeOAuth()` and call `handle` directly.
 *
 * Implemented:
 * - `POST /token` (Google), `POST /<tenant>/oauth2/v2.0/token` (Microsoft; the tenant is
 *   letters, digits, "." and "-") and `POST /oauth2/token` (Dropbox). Body
 *   `application/x-www-form-urlencoded` (else 400 `invalid_request`); other methods → 405. JSON
 *   answers in RFC 6749 §5.1 / §5.2 shape. The client's credentials are read from the form only
 *   (Dropbox also takes HTTP basic auth, which the app never uses: refused here as a missing
 *   `client_id`).
 * - `grant_type=authorization_code`: the code must have been registered with `/__code` and is
 *   single use (consumed by the first attempt, whatever its outcome; unknown or used → 400
 *   `invalid_grant`). `client_id` and `client_secret` must be the registered ones (else 401
 *   `invalid_client`); `redirect_uri` must be the registered one (Google 400
 *   `redirect_uri_mismatch`, Microsoft 400 `invalid_grant`); `code_verifier` must hash (S256) to
 *   the registered challenge (missing or wrong → 400 `invalid_grant`). Success: `access_token`
 *   `at-<n>`, `token_type: "Bearer"`, `expires_in` (default 3600 s), a `refresh_token`, and
 *   `scope` = the registered scope verbatim (absent when none was registered).
 * - `refresh_token_expires_in`: sent on code exchanges and refreshes only while a refresh lifetime
 *   is set (the client's, from `/__refresh_lifetime`, else the `refreshLifetimeSec` option);
 *   by default (null) the field is not sent, as for a published Google app or Microsoft.
 * - `grant_type=refresh_token`: client checked as above against the grant; an unknown or revoked
 *   refresh token → 400 `invalid_grant`. A new access token each time; Microsoft also issues a new
 *   refresh token every time (the old ones stay valid, as Microsoft's do), Google never does.
 * - Dropbox, from the authorization page of its documentation (the rules above, except):
 *   a wrong client → 400 with the body `{"error": "invalid_client: Invalid client_id or
 *   client_secret"}` (the description inside `error`, no `error_description`: not documented,
 *   but how Dropbox is reported to answer it), and on a refresh the client is checked before the
 *   refresh token (an unknown token with a wrong secret is that answer, not `invalid_grant`);
 *   a wrong `redirect_uri` → 400 `invalid_grant`; a `scope` on a code exchange → 400
 *   `invalid_request` (it is "only allowed when grant_type=refresh_token"; checked before the
 *   code is consumed, like a missing field). Success: `token_type: "bearer"` (lower case),
 *   `expires_in` 14400 s (the `lifetimeSec` option, when given, wins). A code exchange answers
 *   `refresh_token`, `scope` = the registered scope, `account_id` = the code's `account`
 *   (register it as `dbid:…` to match the Dropbox data fake's account) and `uid` (digits,
 *   deprecated by Dropbox). A refresh answers a new access token and **no** refresh token
 *   (Dropbox never rotates it), no `account_id`, no `uid`, and `scope` only when the request
 *   carried one (that value: "Only returned when the scope parameter was set"). Never
 *   `refresh_token_expires_in`, whatever the refresh lifetime settings say (a Dropbox refresh
 *   token lasts until revoked). The option `pkceWithSecret` (default
 *   "accepted"; not measured yet: Gate A step 2, Ruling R16) set to "refused" answers 400
 *   `invalid_request` to a code exchange that carries both `client_secret` and `code_verifier`.
 * - Other grant types → 400 `unsupported_grant_type`; missing fields → 400 `invalid_request`.
 * - pCloud, from the oauth2_token page and Gate 0 step 1 (pCloud plan G3): `POST /oauth2_token`
 *   on `api.pcloud.com` (region "us") or `eapi.pcloud.com` ("eu"; the same path on any other
 *   host → 404). Stricter than pCloud, so the app must send exactly the documented three
 *   parameters as a form: a GET (any method but POST), a query string, a body that is not
 *   form-encoded, a missing `client_id`, `client_secret` or `code`, and any `code_verifier`,
 *   `redirect_uri` or `grant_type` answer HTTP 400. Then (faults first, as for the others) the
 *   secret is checked **first** (measured): a `client_secret` that is not the one registered
 *   for its `client_id` (measured), and a `client_id` that no `/__pcloud_code` registered (not
 *   measured), answer HTTP 200 `{ result: 2093, error: "Invalid 'client_secret' provided." }`
 *   with `X-Error: 2093`, and the code is not touched. A code is
 *   single use (consumed by the first attempt that passes the secret check, whatever its outcome)
 *   and belongs to one client and one region: a used code, a code never issued, a code of
 *   another client and a code sent to the other region's host answer HTTP 200 `{ result: 2074,
 *   error: "Expired 'code' provided." }` with `X-Error: 2074` (the first measured; the others
 *   take the same refusal). Success: HTTP 200 `{ result: 0, userid, locationid, token_type:
 *   "bearer", access_token }`, the keys Gate 0 printed, in that order, pretty-printed with tabs
 *   and newlines as pCloud's are; `userid` is a bare JSON number of 20 digits by default (over
 *   2^53, so a reader that goes through a JavaScript number loses it), `locationid` 1 or 2, **no
 *   `uid`** (a code registered with `idKey: "uid"` answers the docs' key instead). No refresh
 *   grant exists, and no token here expires.
 * - **One live pCloud token for each client ID and userid** (the pCloud plan's R22 and 10.3;
 *   measured at Gate A step 3, 2026-12-10, and step 11 (b) and (c), 2026-12-17: each sign-in of
 *   the same app and account ended the token of the other remote). A token issued for a client
 *   ID and a userid ends every earlier token of that pair of the same region: `pcloudEnded`
 *   answers true for it from then on, and the pCloud data fake refuses it (its option
 *   `isEnded`; the code it answers is that fake's own).
 * - `isLive(accessToken)`: issued here, not past its lifetime, not expired with `/__expire`, and
 *   its grant not revoked. The data fakes take it as their `isLive` option. A pCloud token is
 *   not among them (it has no grant and no lifetime): `pcloudRegionOf(accessToken)` answers the
 *   region a pCloud token was issued for ("us" | "eu"), or null, and the pCloud data fake takes
 *   it (pCloud plan Task 3a); `pcloudUseridOf(accessToken)` answers the userid it was issued
 *   with (the code's `userid`, decimal digits), or null, and the pCloud data fake's `userinfo`
 *   answers it (its option `useridOf`, Task 3b).
 *
 * Control endpoints (no auth):
 * - `POST /__code { code, clientId, clientSecret, redirectUri, challenge, scope?, account? }` → 204.
 * - `POST /__pcloud_code { code, clientId, clientSecret, region: "us" | "eu", userid?, idKey? }`
 *   → 204: a pCloud code (`userid`: decimal digits without a leading zero, default 20 digits;
 *   `idKey`: "userid" (default) or "uid"). The client's secret is the last one registered.
 * - `POST /__revoke { refreshToken }` → 204: revokes the whole grant (every refresh token issued
 *   on it, and its access tokens), as Google's revocation does. 400 if unknown.
 * - `POST /__expire { accessToken }` → 204 (400 if unknown).
 * - `POST /__refresh_lifetime { clientId?, refreshLifetimeSec }` → 204: the seconds sent as
 *   `refresh_token_expires_in` to that client (a positive integer, or null: not sent), or, without
 *   `clientId`, the instance's default (refused on a guarded instance). A reset drops it.
 * - `POST /__fault` — FaultSpec from ./common.ts, plus optional `clientId` (only requests whose
 *   form `client_id` equals it match) and `error` (the OAuth error code of the answer; default by
 *   status). `status: 0` = network failure.
 * - `GET /__dump` → `{ codes, grants: [{ clientId, account, scope, revoked, refreshTokens }],
 *   requests: { authorization_code, refresh_token }, pcloud: { codes, tokens: [{ clientId,
 *   region, userid }], requests } }` (`pcloud.requests`: the `/oauth2_token` requests that
 *   reached the secret check).
 * - `POST /__reset` — `{ clientId }` drops that client's codes, grants, access tokens, faults and
 *   refresh lifetime (pCloud's codes, tokens and secret included);
 *   `{ all: true }` (or, on an unguarded instance, no body) drops everything. Guarded instances
 *   (`guardControl: true`, the routed singleton) refuse an unscoped reset and a fault without
 *   `clientId`, since every test file shares them. A full reset zeroes the request counters;
 *   token numbers never restart, so a token is never issued twice.
 *
 * Web-standard APIs only: the same module runs in Node (behind Miniflare's outboundService) and
 * inside workerd.
 */
import {
  badControl,
  callable,
  jsonResponse,
  networkFailure,
  noContent,
  parseFault,
  readJson,
  UNSCOPED_RESET,
  type CallableFake,
  type FakeServer,
  type FaultSpec,
} from "./common.js";

export interface FakeOAuthOptions {
  /** Access token lifetime, seconds (default 3600 for Google and Microsoft, 14400 for Dropbox). */
  lifetimeSec?: number;
  /**
   * Whether Dropbox's token endpoint takes `client_secret` together with `code_verifier` (default
   * "accepted"; Gate A step 2 measures it, Ruling R16). "refused": such an exchange → 400
   * `invalid_request`.
   */
  pkceWithSecret?: "accepted" | "refused";
  /** `refresh_token_expires_in`, seconds, on code exchanges and refreshes (default null: the field is not sent). */
  refreshLifetimeSec?: number | null;
  /** Refuse unscoped resets and unscoped faults (the routed singleton). */
  guardControl?: boolean;
  /** Clock, ms (default Date.now). */
  now?: () => number;
}

export interface FakeOAuth extends FakeServer {
  isLive(accessToken: string): boolean;
  /** The region a pCloud access token was issued for here, or null (pCloud tokens never expire). */
  pcloudRegionOf(accessToken: string): FakePcloudRegion | null;
  /** The userid a pCloud access token was issued with here (its code's `userid`, decimal digits), or null. */
  pcloudUseridOf(accessToken: string): string | null;
  /** A pCloud access token issued here that a later token of the same client ID and userid ended (R22). */
  pcloudEnded(accessToken: string): boolean;
}

type Kind = "google" | "microsoft" | "dropbox";

export type FakePcloudRegion = "us" | "eu";
/** pCloud's two API hosts and the region each one serves (the path `/oauth2_token` only, here). */
const PCLOUD_HOSTS: ReadonlyMap<string, FakePcloudRegion> = new Map([
  ["api.pcloud.com", "us"],
  ["eapi.pcloud.com", "eu"],
]);
/** The parameters of another flow, which the app never sends to pCloud. */
const PCLOUD_FOREIGN_PARAMS = ["code_verifier", "redirect_uri", "grant_type"];
/** What Gate 0 recorded for a wrong secret and for a used code (G3). */
const PCLOUD_BAD_SECRET = { result: 2093, error: "Invalid 'client_secret' provided." };
const PCLOUD_BAD_CODE = { result: 2074, error: "Expired 'code' provided." };
/** A pCloud account id: decimal digits, no leading zero. */
const PCLOUD_USERID = /^[1-9][0-9]{0,39}$/;

interface PcloudCode {
  clientId: string;
  region: FakePcloudRegion;
  userid: string;
  idKey: "userid" | "uid";
}

interface PcloudToken {
  clientId: string;
  region: FakePcloudRegion;
  userid: string;
  /** A later token of the same client ID and userid was issued (R22): pCloud refuses this one. */
  ended: boolean;
}

/** Dropbox's short-lived access token: four hours (`expires_in` 14400 in its examples). */
const DROPBOX_LIFETIME_SEC = 14_400;
/** Dropbox's reported answer to a wrong app key or secret: the description is inside `error`. */
const DROPBOX_BAD_CLIENT = "invalid_client: Invalid client_id or client_secret";

interface PendingCode {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  challenge: string;
  scope: string | null;
  account: string;
}

interface Grant {
  clientId: string;
  clientSecret: string;
  scope: string | null;
  account: string;
  /** Dropbox's deprecated numeric `uid` of the account (digits). */
  uid: string;
  revoked: boolean;
  refreshTokens: string[];
}

interface AccessRecord {
  grant: Grant;
  expiresAt: number;
  expired: boolean;
}

interface OAuthFault extends FaultSpec {
  clientId?: string;
  error?: string;
}

const MS_TOKEN_PATH = /^\/([A-Za-z0-9.-]{1,128})\/oauth2\/v2\.0\/token$/;

/** A refusal the fake makes stricter than pCloud (the app must send exactly the documented form). */
function pcloudStrict(reason: string): Response {
  return new Response(JSON.stringify({ error: `fake: ${reason}` }), { status: 400, headers: { "content-type": "application/json" } });
}

/** pCloud's error shape: HTTP 200, `{ result, error }` pretty-printed, and `X-Error: <result>`. */
function pcloudRefusal(r: { result: number; error: string }): Response {
  return new Response(`{\n\t"result": ${r.result},\n\t"error": ${JSON.stringify(r.error)}\n}`, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "x-error": String(r.result) },
  });
}

const DEFAULT_FAULT_ERRORS: Record<number, string> = {
  400: "invalid_request",
  401: "invalid_client",
  429: "rate_limited",
  500: "server_error",
  503: "temporarily_unavailable",
};

function oauthError(status: number, error: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error, error_description: `fake: ${error}` }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

async function s256(verifier: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let bin = "";
  for (const b of d) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

class FakeOAuthServer implements FakeOAuth {
  private codes = new Map<string, PendingCode>();
  private grants = new Map<string, Grant>(); // refresh token → grant
  private access = new Map<string, AccessRecord>();
  private faults: OAuthFault[] = [];
  private requests = { authorization_code: 0, refresh_token: 0 };
  private counter = 0;
  /** pCloud: pending codes, issued tokens, each client's secret, and the `/oauth2_token` requests counted. */
  private pcloudCodes = new Map<string, PcloudCode>();
  private pcloudTokens = new Map<string, PcloudToken>();
  private pcloudSecrets = new Map<string, string>();
  private pcloudRequests = 0;
  /** The last default pCloud userid given (its own counter). */
  private pcloudUids = 0;
  /** The last `uid` given to a grant (its own counter, so token numbers do not move). */
  private uids = 100_000;
  /** The `lifetimeSec` option; null: each provider's own default. */
  private readonly lifetimeSec: number | null;
  private readonly pkceWithSecret: "accepted" | "refused";
  /** The `refreshLifetimeSec` option: what a full reset returns to. */
  private readonly optionRefreshLifetimeSec: number | null;
  /** The instance's refresh lifetime (the option, or an unscoped control call); null: not sent. */
  private refreshLifetimeSec: number | null;
  /** Per client id, set by `/__refresh_lifetime`; wins over the instance's. */
  private refreshLifetimes = new Map<string, number | null>();
  private readonly guard: boolean;
  private readonly now: () => number;

  constructor(opts: FakeOAuthOptions) {
    this.lifetimeSec = opts.lifetimeSec ?? null;
    this.pkceWithSecret = opts.pkceWithSecret ?? "accepted";
    this.optionRefreshLifetimeSec = opts.refreshLifetimeSec ?? null;
    this.refreshLifetimeSec = this.optionRefreshLifetimeSec;
    this.guard = opts.guardControl ?? false;
    this.now = opts.now ?? Date.now;
  }

  reset(): void {
    this.codes.clear();
    this.grants.clear();
    this.access.clear();
    this.faults = [];
    this.requests = { authorization_code: 0, refresh_token: 0 };
    this.refreshLifetimes.clear();
    this.refreshLifetimeSec = this.optionRefreshLifetimeSec;
    this.pcloudCodes.clear();
    this.pcloudTokens.clear();
    this.pcloudSecrets.clear();
    this.pcloudRequests = 0;
  }

  isLive(accessToken: string): boolean {
    const r = this.access.get(accessToken);
    return r !== undefined && !r.expired && !r.grant.revoked && this.now() < r.expiresAt;
  }

  pcloudRegionOf(accessToken: string): FakePcloudRegion | null {
    return this.pcloudTokens.get(accessToken)?.region ?? null;
  }

  pcloudUseridOf(accessToken: string): string | null {
    return this.pcloudTokens.get(accessToken)?.userid ?? null;
  }

  pcloudEnded(accessToken: string): boolean {
    return this.pcloudTokens.get(accessToken)?.ended === true;
  }

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/__")) return this.control(req, url);
    if (url.pathname === "/oauth2_token") {
      const region = PCLOUD_HOSTS.get(url.hostname);
      if (region === undefined) return oauthError(404, "not_found");
      return this.pcloudToken(req, url, region);
    }

    let kind: Kind;
    if (url.pathname === "/token") kind = "google";
    else if (MS_TOKEN_PATH.test(url.pathname)) kind = "microsoft";
    else if (url.pathname === "/oauth2/token") kind = "dropbox";
    else return oauthError(404, "not_found");
    if (req.method !== "POST") return oauthError(405, "invalid_request");

    const type = req.headers.get("content-type") ?? "";
    const text = await req.text();
    const form = new URLSearchParams(text);
    const fault = this.takeFault(req.method, url.pathname, url.search, form.get("client_id"));
    if (fault !== null) {
      if (fault.status === 0) networkFailure();
      const headers: Record<string, string> = {};
      if (fault.retryAfter !== undefined) headers["retry-after"] = String(fault.retryAfter);
      return oauthError(fault.status, fault.error ?? DEFAULT_FAULT_ERRORS[fault.status] ?? "server_error", headers);
    }
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) return oauthError(400, "invalid_request");

    const grantType = form.get("grant_type");
    if (grantType === "authorization_code") {
      this.requests.authorization_code++;
      return this.redeemCode(kind, form);
    }
    if (grantType === "refresh_token") {
      this.requests.refresh_token++;
      return this.refresh(kind, form);
    }
    return oauthError(400, grantType === null ? "invalid_request" : "unsupported_grant_type");
  }

  // ------------------------------------------------------------------ pCloud

  /** `POST /oauth2_token` on a pCloud host (see the header for every rule). */
  private async pcloudToken(req: Request, url: URL, region: FakePcloudRegion): Promise<Response> {
    if (req.method !== "POST") return pcloudStrict("use POST, with a form");
    const type = req.headers.get("content-type") ?? "";
    const form = new URLSearchParams(await req.text());
    const fault = this.takeFault(req.method, url.pathname, url.search, form.get("client_id"));
    if (fault !== null) {
      if (fault.status === 0) networkFailure();
      const headers: Record<string, string> = {};
      if (fault.retryAfter !== undefined) headers["retry-after"] = String(fault.retryAfter);
      return oauthError(fault.status, fault.error ?? DEFAULT_FAULT_ERRORS[fault.status] ?? "server_error", headers);
    }
    if (url.search !== "") return pcloudStrict("parameters go in the form, never in the URL");
    if (!type.toLowerCase().startsWith("application/x-www-form-urlencoded")) return pcloudStrict("the body must be a form");
    for (const k of PCLOUD_FOREIGN_PARAMS) if (form.has(k)) return pcloudStrict(`no ${k}`);
    const clientId = form.get("client_id");
    const secret = form.get("client_secret");
    const code = form.get("code");
    if (clientId === null || secret === null || code === null) return pcloudStrict("client_id, client_secret and code");
    this.pcloudRequests++;
    // The secret first (measured: a wrong secret with a made-up code is 2093, not 2074).
    if (this.pcloudSecrets.get(clientId) !== secret) return pcloudRefusal(PCLOUD_BAD_SECRET);
    const pending = this.pcloudCodes.get(code);
    this.pcloudCodes.delete(code); // single use, whatever the outcome
    if (pending === undefined || pending.clientId !== clientId || pending.region !== region) return pcloudRefusal(PCLOUD_BAD_CODE);
    const accessToken = `pc-${++this.counter}-${crypto.randomUUID().replaceAll("-", "")}`;
    // R22: one live token for each app and account; the new one ends every earlier one of the pair.
    for (const t of this.pcloudTokens.values()) if (t.clientId === clientId && t.userid === pending.userid && t.region === region) t.ended = true;
    this.pcloudTokens.set(accessToken, { clientId, region, userid: pending.userid, ended: false });
    // Written by hand: the userid is a bare JSON number of up to 40 digits (checked at
    // registration), which JSON.stringify of a JavaScript number could not keep.
    const body = [
      "{",
      `\t"result": 0,`,
      `\t"${pending.idKey}": ${pending.userid},`,
      `\t"locationid": ${region === "us" ? 1 : 2},`,
      `\t"token_type": "bearer",`,
      `\t"access_token": ${JSON.stringify(accessToken)}`,
      "}",
    ].join("\n");
    return new Response(body, { status: 200, headers: { "content-type": "application/json; charset=utf-8" } });
  }

  // ------------------------------------------------------------------ grants

  private clientOk(form: URLSearchParams, clientId: string, clientSecret: string): boolean {
    return form.get("client_id") === clientId && form.get("client_secret") === clientSecret;
  }

  /** A refused client: Dropbox answers 400, Google and Microsoft 401. */
  private badClient(kind: Kind): Response {
    if (kind === "dropbox") {
      // As reported for Dropbox (not documented): the description inside `error`, no
      // `error_description`.
      return new Response(JSON.stringify({ error: DROPBOX_BAD_CLIENT }), {
        status: 400,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    return oauthError(401, "invalid_client");
  }

  /** Dropbox: true when some grant or pending code of this `client_id` has this secret (the client is known). */
  private knownClient(form: URLSearchParams): boolean {
    const id = form.get("client_id");
    const secret = form.get("client_secret");
    for (const g of this.grants.values()) if (g.clientId === id && g.clientSecret === secret) return true;
    for (const p of this.codes.values()) if (p.clientId === id && p.clientSecret === secret) return true;
    return false;
  }

  private async redeemCode(kind: Kind, form: URLSearchParams): Promise<Response> {
    const code = form.get("code");
    const redirect = form.get("redirect_uri");
    const verifier = form.get("code_verifier");
    if (code === null || form.get("client_id") === null) return oauthError(400, "invalid_request");
    // Dropbox: `scope` is "only allowed when grant_type=refresh_token".
    if (kind === "dropbox" && form.has("scope")) return oauthError(400, "invalid_request");
    const pending = this.codes.get(code);
    this.codes.delete(code); // single use, whatever the outcome
    if (pending === undefined) return oauthError(400, "invalid_grant");
    if (!this.clientOk(form, pending.clientId, pending.clientSecret)) return this.badClient(kind);
    if (redirect !== pending.redirectUri) {
      return oauthError(400, kind === "google" ? "redirect_uri_mismatch" : "invalid_grant");
    }
    // Not measured yet (Gate A step 2, R16): Dropbox may refuse the secret with the verifier.
    if (kind === "dropbox" && this.pkceWithSecret === "refused" && verifier !== null && form.has("client_secret")) {
      return oauthError(400, "invalid_request");
    }
    if (verifier === null || (await s256(verifier)) !== pending.challenge) return oauthError(400, "invalid_grant");

    const grant: Grant = {
      clientId: pending.clientId,
      clientSecret: pending.clientSecret,
      scope: pending.scope,
      account: pending.account,
      uid: String(++this.uids),
      revoked: false,
      refreshTokens: [],
    };
    const refreshToken = this.newRefreshToken(grant);
    return this.tokenResponse(kind, grant, refreshToken);
  }

  private refresh(kind: Kind, form: URLSearchParams): Response {
    const rt = form.get("refresh_token");
    if (rt === null || form.get("client_id") === null) return oauthError(400, "invalid_request");
    const grant = this.grants.get(rt);
    if (kind === "dropbox") {
      // Dropbox is reported to check the client before the refresh token: an unknown token sent
      // with a wrong secret answers invalid_client.
      const clientRight = grant === undefined ? this.knownClient(form) : this.clientOk(form, grant.clientId, grant.clientSecret);
      if (!clientRight) return this.badClient(kind);
    }
    if (grant === undefined) return oauthError(400, "invalid_grant");
    if (!this.clientOk(form, grant.clientId, grant.clientSecret)) return this.badClient(kind);
    if (grant.revoked) return oauthError(400, "invalid_grant");
    // Only Microsoft rotates the refresh token; Google and Dropbox answer none on a refresh.
    return this.tokenResponse(kind, grant, kind === "microsoft" ? this.newRefreshToken(grant) : null, { scope: form.get("scope") });
  }

  private newRefreshToken(grant: Grant): string {
    const rt = `rt-${++this.counter}-${crypto.randomUUID()}`;
    grant.refreshTokens.push(rt);
    this.grants.set(rt, grant);
    return rt;
  }

  /**
   * A token answer. `refresh` is set on a refresh grant (with the request's `scope`, or null):
   * Dropbox then sends `scope` only when the request had one (that value), and never
   * `account_id` or `uid` (listed for the code grant only).
   */
  private tokenResponse(kind: Kind, grant: Grant, refreshToken: string | null, refresh: { scope: string | null } | null = null): Response {
    const accessToken = `at-${++this.counter}`;
    const lifetimeSec = this.lifetimeSec ?? (kind === "dropbox" ? DROPBOX_LIFETIME_SEC : 3600);
    this.access.set(accessToken, { grant, expiresAt: this.now() + lifetimeSec * 1000, expired: false });
    const body: Record<string, unknown> = {
      access_token: accessToken,
      // Dropbox: "will always be bearer", in lower case.
      token_type: kind === "dropbox" ? "bearer" : "Bearer",
      expires_in: lifetimeSec,
    };
    if (refreshToken !== null) body.refresh_token = refreshToken;
    const refreshLifetime = this.refreshLifetimes.has(grant.clientId)
      ? this.refreshLifetimes.get(grant.clientId)!
      : this.refreshLifetimeSec;
    // A Dropbox refresh token lasts until revoked: the field is never sent.
    if (refreshLifetime !== null && kind !== "dropbox") body.refresh_token_expires_in = refreshLifetime;
    if (kind === "dropbox" && refresh !== null) {
      // "Only returned when the scope parameter was set" (the authorization page).
      if (refresh.scope !== null) body.scope = refresh.scope;
    } else if (grant.scope !== null) {
      body.scope = grant.scope;
    }
    if (kind === "dropbox" && refresh === null) {
      body.account_id = grant.account;
      body.uid = grant.uid;
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }

  // ------------------------------------------------------------------ faults and control

  private takeFault(method: string, path: string, search: string, clientId: string | null): OAuthFault | null {
    for (const f of this.faults) {
      if (f.count <= 0) continue;
      if (f.method !== "*" && f.method.toUpperCase() !== method) continue;
      if (!path.startsWith(f.pathPrefix)) continue;
      if (f.query !== undefined && !search.includes(f.query)) continue;
      if (f.clientId !== undefined && f.clientId !== clientId) continue;
      f.count--;
      this.faults = this.faults.filter((x) => x.count > 0);
      return f;
    }
    return null;
  }

  private resetClient(clientId: string): void {
    for (const [code, p] of this.codes) if (p.clientId === clientId) this.codes.delete(code);
    for (const [rt, g] of this.grants) if (g.clientId === clientId) this.grants.delete(rt);
    for (const [at, r] of this.access) if (r.grant.clientId === clientId) this.access.delete(at);
    this.faults = this.faults.filter((f) => f.clientId !== clientId);
    this.refreshLifetimes.delete(clientId);
    for (const [code, p] of this.pcloudCodes) if (p.clientId === clientId) this.pcloudCodes.delete(code);
    for (const [at, t] of this.pcloudTokens) if (t.clientId === clientId) this.pcloudTokens.delete(at);
    this.pcloudSecrets.delete(clientId);
  }

  /** A 20-digit userid (over 2^53), different for every code registered without one. */
  private defaultPcloudUserid(): string {
    return `9${String(++this.pcloudUids).padStart(19, "0")}`;
  }

  private dump() {
    const grants = [...new Set(this.grants.values())].map((g) => ({
      clientId: g.clientId,
      account: g.account,
      scope: g.scope,
      revoked: g.revoked,
      refreshTokens: [...g.refreshTokens],
    }));
    const pcloud = {
      codes: this.pcloudCodes.size,
      tokens: [...this.pcloudTokens.values()].map((t) => ({ clientId: t.clientId, region: t.region, userid: t.userid })),
      requests: this.pcloudRequests,
    };
    return { codes: this.codes.size, grants, requests: { ...this.requests }, pcloud };
  }

  private async control(req: Request, url: URL): Promise<Response> {
    const name = url.pathname;
    if (name === "/__dump") {
      if (req.method !== "GET") return badControl("use GET");
      return jsonResponse(this.dump());
    }
    if (req.method !== "POST") return badControl("use POST");
    const body = await readJson(req);
    if (body === null || typeof body !== "object") return badControl("body must be JSON");
    const b = body as Record<string, unknown>;
    const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : null);

    if (name === "/__code") {
      const [code, clientId, clientSecret, redirectUri, challenge] = [
        str("code"),
        str("clientId"),
        str("clientSecret"),
        str("redirectUri"),
        str("challenge"),
      ];
      if (code === null || clientId === null || clientSecret === null || redirectUri === null || challenge === null) {
        return badControl("expected { code, clientId, clientSecret, redirectUri, challenge, scope?, account? }");
      }
      this.codes.set(code, { clientId, clientSecret, redirectUri, challenge, scope: str("scope"), account: str("account") ?? "account-1" });
      return noContent();
    }
    if (name === "/__pcloud_code") {
      const [code, clientId, clientSecret, region] = [str("code"), str("clientId"), str("clientSecret"), str("region")];
      const userid = b.userid === undefined ? this.defaultPcloudUserid() : str("userid");
      const idKey = b.idKey === undefined ? "userid" : str("idKey");
      if (
        code === null ||
        clientId === null ||
        clientSecret === null ||
        (region !== "us" && region !== "eu") ||
        userid === null ||
        !PCLOUD_USERID.test(userid) ||
        (idKey !== "userid" && idKey !== "uid")
      ) {
        return badControl('expected { code, clientId, clientSecret, region: "us" | "eu", userid?: digits, idKey?: "userid" | "uid" }');
      }
      this.pcloudCodes.set(code, { clientId, region, userid, idKey });
      this.pcloudSecrets.set(clientId, clientSecret);
      return noContent();
    }
    if (name === "/__revoke") {
      const grant = this.grants.get(str("refreshToken") ?? "");
      if (grant === undefined) return badControl("unknown refreshToken");
      grant.revoked = true;
      return noContent();
    }
    if (name === "/__expire") {
      const rec = this.access.get(str("accessToken") ?? "");
      if (rec === undefined) return badControl("unknown accessToken");
      rec.expired = true;
      return noContent();
    }
    if (name === "/__refresh_lifetime") {
      const sec = b.refreshLifetimeSec;
      if (sec !== null && !(typeof sec === "number" && Number.isSafeInteger(sec) && sec > 0)) {
        return badControl("expected { clientId?, refreshLifetimeSec: a positive integer or null }");
      }
      const clientId = str("clientId");
      if (clientId !== null) this.refreshLifetimes.set(clientId, sec);
      else if (this.guard) return badControl("a refresh lifetime on a shared fake needs a clientId");
      else this.refreshLifetimeSec = sec;
      return noContent();
    }
    if (name === "/__fault") {
      const spec = parseFault(body);
      if (spec === null) return badControl("expected { method, pathPrefix, status, count, retryAfter?, query?, clientId?, error? }");
      const fault: OAuthFault = { ...spec };
      const clientId = str("clientId");
      const error = str("error");
      if (clientId !== null) fault.clientId = clientId;
      if (error !== null) fault.error = error;
      if (this.guard && fault.clientId === undefined) return badControl("a fault on a shared fake needs a clientId");
      this.faults.push(fault);
      return noContent();
    }
    if (name === "/__reset") {
      const clientId = str("clientId");
      if (clientId !== null) this.resetClient(clientId);
      else if (this.guard && b.all !== true) return badControl(UNSCOPED_RESET);
      else this.reset();
      return noContent();
    }
    return badControl(`unknown control endpoint ${name}`);
  }
}

export function createFakeOAuth(opts: FakeOAuthOptions = {}): FakeOAuth {
  return new FakeOAuthServer(opts);
}

/** The routed singleton (guarded: every test file shares it). */
const shared = createFakeOAuth({ guardControl: true });
export const fakeOAuth: CallableFake & Pick<FakeOAuth, "isLive" | "pcloudRegionOf" | "pcloudUseridOf" | "pcloudEnded"> = Object.assign(callable(shared), {
  isLive: (accessToken: string) => shared.isLive(accessToken),
  pcloudRegionOf: (accessToken: string) => shared.pcloudRegionOf(accessToken),
  pcloudUseridOf: (accessToken: string) => shared.pcloudUseridOf(accessToken),
  pcloudEnded: (accessToken: string) => shared.pcloudEnded(accessToken),
});
