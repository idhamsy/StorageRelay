/**
 * The four OAuth providers (Plan 3C; Dropbox plan Task 2; pCloud plan Task 2): their fixed
 * endpoints, scopes and authorize URLs.
 *
 * - Google: authorization-code flow with PKCE S256 and the client secret (a "Web application"
 *   client), `access_type=offline` and `prompt=select_account consent` on every connect and
 *   reconnect: `consent` makes Google return a refresh token every time, and `select_account`
 *   shows the account chooser, so Google never silently uses the browser's current account (a
 *   second remote would otherwise land on the first remote's account).
 * - Microsoft identity platform v2.0: the same flow against `login.microsoftonline.com/<tenant>`
 *   (platform "Web" with a client secret), `response_mode=query`, `prompt=select_account`.
 * - Dropbox: the same code flow with the app secret and PKCE S256 against the constants
 *   `www.dropbox.com/oauth2/authorize` (a browser redirect only) and
 *   `api.dropboxapi.com/oauth2/token`. `token_access_type=offline` asks for a refresh token (the
 *   default `online` gives none); `force_reapprove=true` on every connect and reconnect, so
 *   Dropbox never redirects silently with the browser's current account (the reason Google gets
 *   `select_account`); no `prompt` (`force_reapprove` already does what `prompt=consent` does).
 *   The scopes are
 *   DROPBOX_SCOPE, what the adapter's calls need. The secret and the verifier are both sent;
 *   Gate A step 2 (Ruling R16) showed Dropbox takes them together, so PKCE stays for Dropbox
 *   (the app's "Allow public clients" must be Allow, or Dropbox refuses the PKCE request).
 * - pCloud (pCloud plan R1 to R3): the code flow as pCloud documents it, against the constant
 *   `my.pcloud.com/oauth2/authorize` (a browser redirect only): `client_id`,
 *   `response_type=code`, `redirect_uri`, `state` and `force_reapprove=1`, nothing else. No
 *   `scope` (pCloud has none: the app's access is set where the app is registered, so `scopeOf`
 *   is "" and `scopeGranted` is true) and no PKCE (pCloud has none; the single-use state and the
 *   client secret bind the code). The token endpoint depends on the account's region, which only
 *   the callback names, so `tokenEndpoint` is Fatal for pCloud: the exchange is
 *   `exchangePcloudCode` (src/oauth/pcloud.ts), and a pCloud token is fixed (no refresh).
 *
 * Every host is a constant: the only value that reaches a URL path is the Microsoft tenant, and
 * only after `isTenant` (no "/", no "." or ".." segment, no percent sign), so it can never move a
 * request to another path or host. Every branch on the provider is an exhaustive `switch` whose
 * `default` passes the provider to `unknownProvider` (a `never`): no arm stands for "the other
 * provider", so a Dropbox client can never take Google's or Microsoft's path. Nothing here logs,
 * and no error text carries a value.
 */
import { Fatal } from "../providers/types.js";

export type OAuthProvider = "gdrive" | "onedrive" | "dropbox" | "pcloud";

/** Full Drive access: needed to read existing folders as a source and to adopt a backup (D7). */
export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/drive";
/** The user's own drive only (not `.All`), plus a refresh token (D7). */
export const MICROSOFT_SCOPE = "Files.ReadWrite offline_access";
/** What the adapter's calls need, and nothing more (R13). */
export const DROPBOX_SCOPE = "account_info.read files.metadata.read files.content.read files.content.write";

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MICROSOFT_LOGIN_ORIGIN = "https://login.microsoftonline.com";
/** Graph returns its scopes fully qualified ("https://graph.microsoft.com/Files.ReadWrite"). */
const GRAPH_RESOURCE_PREFIX = "https://graph.microsoft.com/";
/** Used when a OneDrive client has no tenant: personal and work accounts both sign in. */
const DEFAULT_TENANT = "common";
/** The browser is sent here; the app itself never fetches it. */
const DROPBOX_AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
const DROPBOX_TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
/** The browser is sent here; the app itself never fetches it (pCloud plan, Global Constraints). */
const PCLOUD_AUTHORIZE_URL = "https://my.pcloud.com/oauth2/authorize";

/**
 * A tenant id (a GUID) or domain ("contoso.onmicrosoft.com"), or one of "consumers",
 * "organizations", "common" (which the same pattern accepts). Letters, digits, "." and "-",
 * 1–128 characters, starting and ending with a letter or digit: so "." and ".." (which would
 * move the request path once the URL is normalised) are refused, and so are slashes, spaces,
 * percent signs and the empty string.
 */
export function isTenant(v: string): boolean {
  return /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,126}[A-Za-z0-9])?$/.test(v);
}

export interface OAuthClient {
  provider: OAuthProvider;
  clientId: string;
  clientSecret: string;
  /** onedrive */
  tenant?: string;
}

/**
 * The `default` arm of every switch on the provider. Its parameter is `never` while the switch
 * names every provider, so a new provider fails to compile until each switch has its arm; at run
 * time (a value from outside the type) it is Fatal, without the value.
 */
export function unknownProvider(_provider: never): never {
  throw new Fatal("oauth: unknown provider");
}

/** The callback route of `provider`: "/api/oauth/callback/gdrive". */
export function callbackPath(provider: OAuthProvider): string {
  return `/api/oauth/callback/${provider}`;
}

/** `<origin>/api/oauth/callback/<provider>`; `origin` is reduced to its scheme, host and port (D2). */
export function redirectUri(origin: string, provider: OAuthProvider): string {
  return `${new URL(origin).origin}${callbackPath(provider)}`;
}

/** The tenant path segment of a OneDrive client; Fatal (no value in the text) when it is not valid. */
function tenantOf(c: OAuthClient): string {
  const tenant = c.tenant ?? DEFAULT_TENANT;
  if (!isTenant(tenant)) throw new Fatal("onedrive: the tenant is not valid");
  return tenant;
}

/** The scopes asked for, space-separated. */
export function scopeOf(c: OAuthClient): string {
  switch (c.provider) {
    case "gdrive":
      return GOOGLE_SCOPE;
    case "onedrive":
      return MICROSOFT_SCOPE;
    case "dropbox":
      return DROPBOX_SCOPE;
    case "pcloud":
      // pCloud has no scopes: the app's access is set where the app is registered.
      return "";
    default:
      return unknownProvider(c.provider);
  }
}

/**
 * The URL the browser is sent to. Google: `access_type=offline` and `prompt=select_account
 * consent` (one space-delimited value, as Google documents it): the account chooser and the
 * consent screen on every connect and reconnect; `consent` is what returns a refresh token every
 * time, `select_account` stops Google from silently using the browser's current account. Microsoft:
 * `response_mode=query`, `prompt=select_account`. Dropbox: `token_access_type=offline` and
 * `force_reapprove=true`, no `prompt`. These three: `response_type=code`, the scope and an S256
 * `code_challenge`. pCloud: a query of its own with exactly `client_id`, `response_type=code`,
 * `redirect_uri`, `state` and `force_reapprove=1` (R2): no scope and no challenge (`p.challenge`
 * is not used).
 */
export function authorizeUrl(c: OAuthClient, p: { redirectUri: string; state: string; challenge: string }): string {
  /** The query the three PKCE providers share. */
  const pkceQuery = () =>
    new URLSearchParams({
      client_id: c.clientId,
      response_type: "code",
      redirect_uri: p.redirectUri,
      scope: scopeOf(c),
      state: p.state,
      code_challenge: p.challenge,
      code_challenge_method: "S256",
    });
  switch (c.provider) {
    case "gdrive": {
      const q = pkceQuery();
      q.set("access_type", "offline");
      q.set("prompt", "select_account consent");
      return `${GOOGLE_AUTHORIZE_URL}?${q.toString()}`;
    }
    case "onedrive": {
      const q = pkceQuery();
      q.set("response_mode", "query");
      q.set("prompt", "select_account");
      return `${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(tenantOf(c))}/oauth2/v2.0/authorize?${q.toString()}`;
    }
    case "dropbox": {
      const q = pkceQuery();
      q.set("token_access_type", "offline");
      q.set("force_reapprove", "true");
      return `${DROPBOX_AUTHORIZE_URL}?${q.toString()}`;
    }
    case "pcloud": {
      // Built on its own, never by deleting from the shared query: nothing of it can leak in.
      const q = new URLSearchParams({
        client_id: c.clientId,
        response_type: "code",
        redirect_uri: p.redirectUri,
        state: p.state,
        force_reapprove: "1",
      });
      return `${PCLOUD_AUTHORIZE_URL}?${q.toString()}`;
    }
    default:
      return unknownProvider(c.provider);
  }
}

/**
 * The token endpoint: a fixed host; the Microsoft tenant is the one path-encoded value. pCloud:
 * Fatal, never called (its endpoint depends on the region; `exchangePcloudCode` has its own).
 */
export function tokenEndpoint(c: OAuthClient): string {
  switch (c.provider) {
    case "gdrive":
      return GOOGLE_TOKEN_URL;
    case "onedrive":
      return `${MICROSOFT_LOGIN_ORIGIN}/${encodeURIComponent(tenantOf(c))}/oauth2/v2.0/token`;
    case "dropbox":
      return DROPBOX_TOKEN_URL;
    case "pcloud":
      throw new Fatal("pcloud: the token endpoint depends on the region");
    default:
      return unknownProvider(c.provider);
  }
}

/**
 * True when every scope asked for (`offline_access` aside, which is not an API permission) is in
 * the token response's `scope`. Google and Dropbox compare exactly (users can untick Google's
 * scopes, so `drive.file` alone does not satisfy `drive`; for both, extra scopes in the answer
 * are allowed); Microsoft compares without case and without
 * the Graph resource prefix it puts on each granted scope. A response without `scope` grants
 * nothing. pCloud: always true (it has no scopes; the app's access is set where the app is
 * registered).
 */
export function scopeGranted(c: OAuthClient, granted: string | undefined): boolean {
  const asked = () =>
    scopeOf(c)
      .split(" ")
      .filter((s) => s !== "offline_access");
  const items = (g: string) => g.split(/\s+/).filter((s) => s !== "");
  switch (c.provider) {
    case "gdrive":
    case "dropbox": {
      if (granted === undefined) return false;
      const have = new Set(items(granted));
      return asked().every((s) => have.has(s));
    }
    case "onedrive": {
      if (granted === undefined) return false;
      const norm = (s: string) =>
        (s.toLowerCase().startsWith(GRAPH_RESOURCE_PREFIX) ? s.slice(GRAPH_RESOURCE_PREFIX.length) : s).toLowerCase();
      const have = new Set(items(granted).map(norm));
      return asked().every((s) => have.has(norm(s)));
    }
    case "pcloud":
      return true;
    default:
      return unknownProvider(c.provider);
  }
}
