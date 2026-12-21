import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { auditRefusedAccess } from "../db/audit.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError, jsonError } from "../http/errors.js";
import { type AllowedEmails, hasInvisibleCharacter, normalizeEmail, parseAllowedEmails } from "./allowed-emails.js";
import { accessDeniedPage, notAllowedPage, setupPage, type SetupCheck } from "./pages.js";
import { isApiPath } from "./security.js";

export interface AccessConfig {
  /** `<team>.cloudflareaccess.com`, without scheme or path. */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  aud: string;
}

/** The one path answered before the Access check: the stylesheet of the two static pages. */
export const SETUP_CSS_PATH = "/setup.css";

/**
 * `text/css`, alone or with parameters (`; charset=utf-8`), any case: the only answer handed out
 * for SETUP_CSS_PATH. `text/cssx` or `text/css-foo` is not CSS.
 */
const CSS_CONTENT_TYPE = /^text\/css\s*(;|$)/i;

const DEV_ACTOR = "dev@localhost";
/** Fixed text, logged once per isolate: no request data, no config values. */
const DEV_BYPASS_WARNING =
  "StorageRelay: DEV_BYPASS_ACCESS is active — Cloudflare Access is NOT enforced for local requests. " +
  "Never expose `wrangler dev` on a non-loopback interface with this setting.";
const DEV_HOSTS = new Set(["localhost", "127.0.0.1"]);
/** Loopback peers as `wrangler dev` reports them in CF-Connecting-IP. */
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
/** A bare lowercase DNS hostname: what ACCESS_TEAM_DOMAIN must be before it goes into a URL. */
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function accessDenied(): ApiError {
  return new ApiError(401, "access_denied", "Cloudflare Access token is missing or invalid");
}

function notAllowed(): ApiError {
  return new ApiError(403, "not_allowed", "This account is not the one allowed to use this app");
}

/**
 * Verifies a Cloudflare Access JWT: RS256 only, issued by the team, for this application's
 * audience, with an `exp` in the future and an email. Any failure, including an unreachable
 * key set, is the same 401 so callers fail closed and nothing about the token leaks.
 */
export async function verifyAccessJwt(
  token: string,
  cfg: AccessConfig,
  keys: JWTVerifyGetKey,
): Promise<{ email: string }> {
  let email: unknown;
  try {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      issuer: `https://${cfg.teamDomain}`,
      audience: cfg.aud,
      requiredClaims: ["exp"],
    });
    email = payload["email"];
  } catch {
    throw accessDenied();
  }
  if (typeof email !== "string" || email === "") throw accessDenied();
  return { email };
}

/** One remote key set per team domain per isolate; jose caches and refreshes the keys in it. */
const remoteKeySets = new Map<string, JWTVerifyGetKey>();

function remoteKeys(cfg: AccessConfig): JWTVerifyGetKey {
  let keys = remoteKeySets.get(cfg.teamDomain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`https://${cfg.teamDomain}/cdn-cgi/access/certs`));
    remoteKeySets.set(cfg.teamDomain, keys);
  }
  return keys;
}

/**
 * ACCESS_TEAM_DOMAIN as used for the issuer, the JWKS URL and the key-set cache: trimmed and
 * lowercased, since Access issues tokens with a lowercase `iss` and the issuer match is exact.
 * Undefined unless it is a bare hostname.
 */
function teamDomainOf(env: Env): string | undefined {
  const domain = (env.ACCESS_TEAM_DOMAIN ?? "").trim().toLowerCase();
  return HOSTNAME.test(domain) ? domain : undefined;
}

/** True when ACCESS_TEAM_DOMAIN is a bare hostname and ACCESS_AUD is set. */
export function isAccessConfigured(env: Env): boolean {
  return teamDomainOf(env) !== undefined && (env.ACCESS_AUD ?? "").trim() !== "";
}

/**
 * The five values the app needs before anyone gets in, in the order the setup page lists them.
 * `allowed` is ALLOWED_EMAILS as parsed; its problem is passed on unless it is "missing". For
 * two or more entries the check carries how many (`count`), never one of them: the app has one
 * user, and ALLOWED_EMAILS must name exactly one address.
 */
function setupChecks(env: Env, allowed: AllowedEmails): SetupCheck[] {
  const present = (v: string | undefined) => typeof v === "string" && v.trim() !== "";
  const allowedCheck: SetupCheck =
    !allowed.ok && allowed.problem === "more_than_one"
      ? { name: "ALLOWED_EMAILS", ok: false, problem: "more_than_one", count: allowed.count }
      : allowed.ok || allowed.problem === "missing"
        ? { name: "ALLOWED_EMAILS", ok: allowed.ok }
        : { name: "ALLOWED_EMAILS", ok: false, problem: allowed.problem };
  return [
    { name: "ACCESS_TEAM_DOMAIN", ok: teamDomainOf(env) !== undefined },
    { name: "ACCESS_AUD", ok: present(env.ACCESS_AUD) },
    allowedCheck,
    { name: "MASTER_KEY", ok: present(env.MASTER_KEY) },
    { name: "APP_SECRET", ok: present(env.APP_SECRET) },
  ];
}

function html(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The dev-bypass condition (consulted only with DEV_BYPASS_ACCESS="true"): a loopback
 * CF-Connecting-IP, no CF-Ray, and a request to localhost or 127.0.0.1. At the Cloudflare edge it
 * is never true: the edge sets CF-Connecting-IP to the real client address, always adds CF-Ray,
 * and does not route these hosts to a Worker. Under `wrangler dev` it proves nothing about the
 * client: Miniflare sets CF-Connecting-IP only when the request did not carry one, so a client
 * that can reach the dev port can send all three. There the bind address is the control:
 * `npm run dev` and `npm run preview` pass `--ip 127.0.0.1`, and `wrangler dev` must never listen
 * on another interface while the bypass is on.
 */
function isLocalDevRequest(c: Context<AppEnv>): boolean {
  const peer = c.req.header("cf-connecting-ip");
  return (
    peer !== undefined &&
    LOOPBACK_PEERS.has(peer) &&
    c.req.header("cf-ray") === undefined &&
    DEV_HOSTS.has(new URL(c.req.url).hostname)
  );
}

function tokenFrom(c: Context<AppEnv>): string | undefined {
  return c.req.header("Cf-Access-Jwt-Assertion") || getCookie(c, "CF_Authorization") || undefined;
}

/**
 * Fail-closed Cloudflare Access check for every request, API and SPA alike:
 * 0. exactly GET or HEAD of the path SETUP_CSS_PATH, compared as the URL parser gives it (exact,
 *    case-sensitive, no decoding), is answered first, without a token: always the same fixed
 *    request to ASSETS, with nothing from the incoming one but the origin (scheme, host, port),
 *    which the assets binding ignores, and only a `text/css` answer (CSS_CONTENT_TYPE) is handed
 *    out (anything else, or a throw, is a plain 404), so the setup and sign-in pages can be
 *    styled under the unchanged CSP;
 * 1. the dev bypass, only with DEV_BYPASS_ACCESS="true", a loopback CF-Connecting-IP, no CF-Ray,
 *    and a request to localhost/127.0.0.1 (see `isLocalDevRequest`);
 *    It needs no ALLOWED_EMAILS: the variable is never consulted for it;
 * 2. a 503 setup page while the Access vars, ALLOWED_EMAILS (missing, malformed, or two or more
 *    entries) or the secrets are missing;
 * 3. a valid Access JWT from `Cf-Access-Jwt-Assertion` (or the `CF_Authorization` cookie);
 *    anything else is a 401, whatever the address: the allowed address is compared only after
 *    sign-in;
 * 4. the token's email, with no control character, invisible format character or non-ASCII
 *    space in it (`hasInvisibleCharacter`), and, trimmed of ASCII space and lowercased for ASCII
 *    A-Z only (`normalizeEmail`), equal to the one address in ALLOWED_EMAILS; any other address
 *    is refused, the refusal is audited (`access.refused`, at most once per email per hour; a
 *    failed write is swallowed) and the answer is a 403: `not_allowed` JSON on /api, the "Not
 *    allowed" page elsewhere;
 * 5. the token's email, as the token has it (not lowercased), becomes `c.var.actor` (and, with
 *    the team domain, `c.var.identity`).
 */
export function accessMiddleware(opts: {
  keys?: (cfg: AccessConfig) => JWTVerifyGetKey;
} = {}): MiddlewareHandler<AppEnv> {
  const keysFor = opts.keys ?? remoteKeys;
  // The Worker builds this middleware once at module load, so this is once per isolate.
  let devBypassWarned = false;
  return async (c, next) => {
    if ((c.req.method === "GET" || c.req.method === "HEAD") && new URL(c.req.url).pathname === SETUP_CSS_PATH) {
      // Always this one asset, whatever else the request carried (query, headers, body).
      const notFound = () => new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
      try {
        const res = await c.env.ASSETS.fetch(new Request(new URL(SETUP_CSS_PATH, c.req.url), { method: c.req.method }));
        const type = (res.headers.get("content-type") ?? "").trim();
        // The assets binding answers an unknown path with the SPA's index.html: never hand that out here.
        return res.ok && CSS_CONTENT_TYPE.test(type) ? res : notFound();
      } catch {
        // A throw would reach onError and become a JSON 500 before Access: answer the same plain 404.
        return notFound();
      }
    }

    const api = isApiPath(c.req.path);

    if (c.env.DEV_BYPASS_ACCESS === "true" && isLocalDevRequest(c)) {
      if (!devBypassWarned) {
        devBypassWarned = true;
        console.warn(DEV_BYPASS_WARNING);
      }
      c.set("actor", DEV_ACTOR);
      c.set("identity", { mode: "dev" });
      return next();
    }

    const allowed = parseAllowedEmails(c.env.ALLOWED_EMAILS);
    const checks = setupChecks(c.env, allowed);
    if (checks.some((check) => !check.ok)) {
      return api
        ? jsonError(new ApiError(503, "setup_required", "This app is not set up yet: see the setup page"))
        : html(setupPage(checks), 503);
    }
    // setupChecks guarantees both are non-empty strings here.
    const cfg: AccessConfig = { teamDomain: teamDomainOf(c.env) ?? "", aud: (c.env.ACCESS_AUD ?? "").trim() };

    const token = tokenFrom(c);
    let email: string;
    try {
      if (token === undefined) throw accessDenied();
      ({ email } = await verifyAccessJwt(token, cfg, keysFor(cfg)));
    } catch (err) {
      return api ? jsonError(err instanceof ApiError ? err : accessDenied()) : html(accessDeniedPage(), 401);
    }

    // setupChecks guarantees one valid address here; the `!allowed.ok` arm still refuses everyone.
    // An email carrying an invisible or non-ASCII space character is refused like any address
    // other than the allowed one, whatever the rest of it says: it can only look like the allowed
    // address, never be it.
    if (hasInvisibleCharacter(email) || !allowed.ok || normalizeEmail(email) !== allowed.email) {
      try {
        await auditRefusedAccess(c.env.DB, email);
      } catch {
        // The refusal stands whether or not it could be recorded.
      }
      return api ? jsonError(notAllowed()) : html(notAllowedPage(email), 403);
    }
    c.set("actor", email);
    c.set("identity", { mode: "access", email, teamDomain: cfg.teamDomain });
    return next();
  };
}
