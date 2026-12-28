import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { auditRefusedAccess } from "../db/audit.js";
import type { AppEnv, Env } from "../env.js";
import { ApiError, jsonError } from "../http/errors.js";
import { SETUP_CSS_PATH, serveSetupCss, uiTable } from "../ui/serve.js";
import { type AllowedEmails, hasInvisibleCharacter, normalizeEmail, parseAllowedEmails } from "./allowed-emails.js";
import { accessDeniedPage, NO_PERSON, notAllowedPage, setupPage, type SetupCheck } from "./pages.js";
import { isApiPath } from "./security.js";

export interface AccessConfig {
  /** `<team>.cloudflareaccess.com`, without scheme or path. */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  aud: string;
}

export { SETUP_CSS_PATH };

/** How long `ctx.access.getIdentity()` may take before the request is refused. */
export const ACCESS_IDENTITY_TIMEOUT_MS = 5000;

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

/** The same refusal in platform mode, where there is no token to speak of. */
function noPerson(): ApiError {
  return new ApiError(401, "access_denied", NO_PERSON);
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

/** Token mode: ACCESS_TEAM_DOMAIN is a bare hostname and ACCESS_AUD is set. */
export function isAccessConfigured(env: Env): boolean {
  return teamDomainOf(env) !== undefined && (env.ACCESS_AUD ?? "").trim() !== "";
}

/**
 * What proves a sign-in, chosen by the two variables alone, never by the request:
 * - `token`: both are set and usable; Access's signed token, checked here, is the only proof;
 * - `platform`: both are unset (absent, empty or only spaces); Cloudflare's `ctx.access` is;
 * - `broken`: anything else (one set, or a team domain that is not a bare hostname); nothing is.
 */
export type AccessMode = "platform" | "token" | "broken";

export function accessMode(env: Env): AccessMode {
  if (isAccessConfigured(env)) return "token";
  const unset = (v: string | undefined) => (v ?? "").trim() === "";
  return unset(env.ACCESS_TEAM_DOMAIN) && unset(env.ACCESS_AUD) ? "platform" : "broken";
}

/**
 * `ctx.access`, which Cloudflare fills in when Access authenticated this request and nothing the
 * client sends can. Undefined when it is absent, or when there is no context (Hono's getter throws).
 */
function accessContextOf(c: Context<AppEnv>): CloudflareAccessContext | undefined {
  try {
    return (c.executionCtx as ExecutionContext).access ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The email of the person Cloudflare says signed in to this request (platform mode). Asked once,
 * for at most ACCESS_IDENTITY_TIMEOUT_MS, and kept nowhere. No audience, no answer, a late or odd
 * answer, a service token or no email: the same 401, so callers fail closed.
 */
async function platformIdentity(access: CloudflareAccessContext): Promise<{ email: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const aud: unknown = access.aud;
    if (typeof aud !== "string" || aud === "") throw noPerson();
    // The race handles both promises, so one that rejects after it is over surfaces nowhere.
    const identity: unknown = await Promise.race([
      access.getIdentity(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(noPerson()), ACCESS_IDENTITY_TIMEOUT_MS);
      }),
    ]);
    if (typeof identity !== "object" || identity === null || Array.isArray(identity)) throw noPerson();
    const { email, service_token_status: serviceToken } = identity as Record<string, unknown>;
    // A person's is false or absent; any other value, known or not, is not a person.
    if (serviceToken !== false && serviceToken !== undefined && serviceToken !== null) throw noPerson();
    if (typeof email !== "string" || email === "") throw noPerson();
    return { email };
  } catch {
    throw noPerson();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What the app needs before anyone gets in, in the order the setup page lists it: in platform mode
 * Access itself (`accessPresent`: this request came through it) and the three values, otherwise
 * the two Access variables and the three values.
 * `allowed` is ALLOWED_EMAILS as parsed; its problem is passed on unless it is "missing". For
 * two or more entries the check carries how many (`count`), never one of them: the app has one
 * user, and ALLOWED_EMAILS must name exactly one address.
 */
function setupChecks(env: Env, allowed: AllowedEmails, mode: AccessMode, accessPresent: boolean): SetupCheck[] {
  const present = (v: string | undefined) => typeof v === "string" && v.trim() !== "";
  const allowedCheck: SetupCheck =
    !allowed.ok && allowed.problem === "more_than_one"
      ? { name: "ALLOWED_EMAILS", ok: false, problem: "more_than_one", count: allowed.count }
      : allowed.ok || allowed.problem === "missing"
        ? { name: "ALLOWED_EMAILS", ok: allowed.ok }
        : { name: "ALLOWED_EMAILS", ok: false, problem: allowed.problem };
  const accessChecks: SetupCheck[] =
    mode === "platform"
      ? [{ name: "ACCESS", ok: accessPresent }]
      : [
          { name: "ACCESS_TEAM_DOMAIN", ok: teamDomainOf(env) !== undefined },
          { name: "ACCESS_AUD", ok: present(env.ACCESS_AUD) },
        ];
  return [
    ...accessChecks,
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
 *    case-sensitive, no decoding), is answered first, without a token: always the same file of
 *    the embedded web UI, whatever else the request carries (only its method is looked at), and
 *    a plain 404 where the build has no such stylesheet (`serveSetupCss`), so the setup and
 *    sign-in pages can be styled under the unchanged CSP;
 * 1. the dev bypass, only with DEV_BYPASS_ACCESS="true", a loopback CF-Connecting-IP, no CF-Ray,
 *    and a request to localhost/127.0.0.1 (see `isLocalDevRequest`);
 *    It needs no ALLOWED_EMAILS: the variable is never consulted for it;
 * 2. a 503 setup page while ALLOWED_EMAILS (missing, malformed, or two or more entries) or a
 *    secret is missing, or the two Access variables are half set or malformed (`accessMode`:
 *    broken);
 * 3. the proof of sign-in, by the mode, never a mix of the two:
 *    - platform mode (neither variable set): `ctx.access`. Absent, Access is not protecting this
 *      address: the 503 setup page, whatever token, cookie or email header the request carries
 *      (none of them is ever read in this mode). Present, `platformIdentity` gives the person's
 *      email, or a 401;
 *    - token mode (both set): a valid Access JWT from `Cf-Access-Jwt-Assertion` (or the
 *      `CF_Authorization` cookie), or a 401. `ctx.access` is not looked at;
 *    the allowed address is compared only after sign-in, so a 401 says nothing about it;
 * 4. the signed-in email, with no control character, invisible format character or non-ASCII
 *    space in it (`hasInvisibleCharacter`), and, trimmed of ASCII space and lowercased for ASCII
 *    A-Z only (`normalizeEmail`), equal to the one address in ALLOWED_EMAILS; any other address
 *    is refused, the refusal is audited (`access.refused`, at most once per email per hour; a
 *    failed write is swallowed) and the answer is a 403: `not_allowed` JSON on /api, the "Not
 *    allowed" page elsewhere;
 * 5. the email as Access has it (not lowercased) becomes `c.var.actor` (and, with the team
 *    domain, null in platform mode, `c.var.identity`).
 */
export function accessMiddleware(opts: {
  keys?: (cfg: AccessConfig) => JWTVerifyGetKey;
} = {}): MiddlewareHandler<AppEnv> {
  const keysFor = opts.keys ?? remoteKeys;
  // The Worker builds this middleware once at module load, so this is once per isolate.
  let devBypassWarned = false;
  return async (c, next) => {
    if ((c.req.method === "GET" || c.req.method === "HEAD") && new URL(c.req.url).pathname === SETUP_CSS_PATH) {
      return serveSetupCss(uiTable().files, c.req.method);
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
    const mode = accessMode(c.env);
    const access = mode === "platform" ? accessContextOf(c) : undefined;
    const checks = setupChecks(c.env, allowed, mode, access !== undefined);
    if (checks.some((check) => !check.ok)) {
      return api
        ? jsonError(new ApiError(503, "setup_required", "This app is not set up yet: see the setup page"))
        : html(setupPage(checks), 503);
    }

    let email: string;
    let teamDomain: string | null;
    try {
      if (mode === "token") {
        // The mode guarantees both are non-empty strings here.
        const cfg: AccessConfig = { teamDomain: teamDomainOf(c.env) ?? "", aud: (c.env.ACCESS_AUD ?? "").trim() };
        const token = tokenFrom(c);
        if (token === undefined) throw accessDenied();
        ({ email } = await verifyAccessJwt(token, cfg, keysFor(cfg)));
        teamDomain = cfg.teamDomain;
      } else {
        // Broken mode, and platform mode without `ctx.access`, were answered by the setup page;
        // this refuses them all the same.
        if (access === undefined) throw noPerson();
        ({ email } = await platformIdentity(access));
        teamDomain = null;
      }
    } catch (err) {
      return api
        ? jsonError(err instanceof ApiError ? err : accessDenied())
        : html(accessDeniedPage(mode === "token" ? "token" : "platform"), 401);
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
    c.set("identity", { mode: "access", email, teamDomain });
    return next();
  };
}
