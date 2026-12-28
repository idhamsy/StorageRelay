import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env.js";
import { ApiError, jsonError } from "../http/errors.js";

/** No inline script or style anywhere: the SPA and the static pages load only same-origin files. */
export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** `/api` itself and everything under it. */
export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

/**
 * Set on every response besides the CSP. HSTS matters on a custom domain (`*.workers.dev` is
 * HSTS-preloaded already); X-Frame-Options covers old browsers that ignore `frame-ancestors`.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

/**
 * Adds the security headers to every response, including error pages, the setup page, its
 * stylesheet (answered before the Access check, src/auth/access.ts, through this same wrapper)
 * and the UI files (src/ui/serve.ts). Register it first so it wraps the Access check and
 * everything after it.
 */
export function securityHeaders(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const api = isApiPath(c.req.path);
    const apply = (headers: Headers) => {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
      if (api) headers.set("Cache-Control", "no-store");
    };
    try {
      // In place: a response rebuilt around its body would lose a FixedLengthStream's known
      // length, and with it the Content-Length of a download (src/api/browse.ts).
      apply(c.res.headers);
    } catch {
      // A response from fetch() or Response.redirect() has immutable headers; copy before editing.
      const res = new Response(c.res.body, c.res);
      apply(res.headers);
      c.res = undefined;
      c.res = res;
    }
  };
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const READS = new Set(["GET", "HEAD"]);
/** The `Sec-Fetch-Site` values (trimmed, lower-cased) a read may carry; see csrfGuard. */
const READ_SITES = new Set(["same-origin", "none"]);
/**
 * `application/json`, alone or with parameters (`; charset=utf-8`), on the trimmed, lower-cased
 * header. `application/jsonp` or `application/json-seq` is not JSON.
 */
const JSON_CONTENT_TYPE = /^application\/json\s*(;|$)/;

/**
 * The OAuth callbacks (Plan 3C D4): the provider sends the browser back here with a cross-site,
 * top-level GET, so the cross-site read refusal is lifted for exactly these four paths (Google
 * Drive, OneDrive, Dropbox, pCloud), and only for a navigation: a request a browser marks with another
 * `Sec-Fetch-Mode` (an `<img>`, a `fetch`) is refused as any cross-site read. The single-use state,
 * bound to the Access identity that started the flow, replaces it (src/api/oauth.ts). Every other
 * rule still applies to them.
 */
export const OAUTH_CALLBACK = /^\/api\/oauth\/callback\/(gdrive|onedrive|dropbox|pcloud)$/;

/**
 * Mutating API calls must come from the app's own origin and carry JSON. A cross-site form
 * can send neither a matching `Origin` nor `application/json` without a CORS preflight, which
 * the Worker never answers.
 *
 * Reads (GET, HEAD) are refused too unless the browser marks them `Sec-Fetch-Site: same-origin`
 * or `none` (typed in the address bar), or sends no such header (old browsers, curl, tests).
 * Another site cannot read the answer, but it could make a signed-in browser spend the Worker's
 * requests (a folder listing calls the storage provider). `same-site` is refused like
 * `cross-site` (audit B L2): a sibling host is same-site (every `*.workers.dev` Worker of one
 * account, every subdomain of a custom domain), Access's `CF_Authorization` cookie is
 * `SameSite=Lax` and so goes with a same-site subresource request, and nothing legitimate sends
 * `same-site` to `/api` (the SPA is same-origin). Any other value is refused as well. The one
 * exception is a GET navigation to an OAuth callback (OAUTH_CALLBACK).
 */
export function csrfGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const mode = c.req.header("Sec-Fetch-Mode");
    const callback =
      c.req.method === "GET" && OAUTH_CALLBACK.test(c.req.path) && (mode === undefined || mode.trim().toLowerCase() === "navigate");
    const site = c.req.header("Sec-Fetch-Site");
    if (!callback && READS.has(c.req.method) && site !== undefined && !READ_SITES.has(site.trim().toLowerCase())) {
      return jsonError(new ApiError(403, "cross_site", "Request refused: it came from another site"));
    }
    if (MUTATING.has(c.req.method)) {
      const origin = c.req.header("Origin");
      const contentType = (c.req.header("Content-Type") ?? "").trim().toLowerCase();
      if (origin !== new URL(c.req.url).origin || !JSON_CONTENT_TYPE.test(contentType)) {
        return jsonError(
          new ApiError(403, "csrf", "Request refused: it must come from this app and send JSON"),
        );
      }
    }
    await next();
  };
}
