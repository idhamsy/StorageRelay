// The OAuth providers' fixed endpoints, scopes and authorize URLs (src/oauth/providers.ts).
import { describe, expect, it } from "vitest";
import {
  DROPBOX_SCOPE,
  GOOGLE_SCOPE,
  MICROSOFT_SCOPE,
  authorizeUrl,
  callbackPath,
  isTenant,
  redirectUri,
  scopeGranted,
  scopeOf,
  tokenEndpoint,
  type OAuthClient,
} from "../../../src/oauth/providers.js";
import { Fatal } from "../../../src/providers/types.js";

const GOOGLE: OAuthClient = { provider: "gdrive", clientId: "cid.apps.googleusercontent.com", clientSecret: "g-secret" };
const MICROSOFT: OAuthClient = {
  provider: "onedrive",
  clientId: "00000000-1111-2222-3333-444444444444",
  clientSecret: "m-secret",
  tenant: "consumers",
};
const DROPBOX: OAuthClient = { provider: "dropbox", clientId: "dbx-app-key-1", clientSecret: "dbx-app-secret-Q4" };
const PCLOUD: OAuthClient = { provider: "pcloud", clientId: "pc-client-id-7", clientSecret: "pc-client-secret-K2" };
const P = { redirectUri: "https://sync.example.com/api/oauth/callback/gdrive", state: "st_ate-1", challenge: "ch-al_lenge" };

describe("oauth providers", () => {
  it("authorizeUrl(gdrive) has the pinned host, access_type=offline, prompt=select_account consent, S256 challenge and the exact redirect URI", () => {
    const u = new URL(authorizeUrl(GOOGLE, P));
    expect(`${u.origin}${u.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = u.searchParams;
    expect(q.get("client_id")).toBe(GOOGLE.clientId);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("redirect_uri")).toBe(P.redirectUri);
    expect(q.get("scope")).toBe(GOOGLE_SCOPE);
    expect(q.get("state")).toBe(P.state);
    expect(q.get("code_challenge")).toBe(P.challenge);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("select_account consent");
    // Sent as one space-delimited value, as Google documents it.
    expect(q.getAll("prompt")).toHaveLength(1);
    // The client secret never goes to the browser.
    expect(u.toString()).not.toContain(GOOGLE.clientSecret);
  });

  it("authorizeUrl(onedrive) puts the tenant in the path and asks Files.ReadWrite offline_access", () => {
    const redirect = "https://sync.example.com/api/oauth/callback/onedrive";
    const u = new URL(authorizeUrl(MICROSOFT, { ...P, redirectUri: redirect }));
    expect(u.origin).toBe("https://login.microsoftonline.com");
    expect(u.pathname).toBe("/consumers/oauth2/v2.0/authorize");
    const q = u.searchParams;
    expect(q.get("scope")).toBe("Files.ReadWrite offline_access");
    expect(q.get("scope")).toBe(MICROSOFT_SCOPE);
    expect(q.get("response_mode")).toBe("query");
    expect(q.get("prompt")).toBe("select_account");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBe(P.challenge);
    expect(q.get("redirect_uri")).toBe(redirect);
    expect(q.get("access_type")).toBeNull();
    expect(u.toString()).not.toContain(MICROSOFT.clientSecret);

    const contoso = new URL(authorizeUrl({ ...MICROSOFT, tenant: "contoso.onmicrosoft.com" }, P));
    expect(contoso.pathname).toBe("/contoso.onmicrosoft.com/oauth2/v2.0/authorize");
    const noTenant: OAuthClient = { provider: "onedrive", clientId: "c", clientSecret: "s" };
    expect(new URL(authorizeUrl(noTenant, P)).pathname).toBe("/common/oauth2/v2.0/authorize");
  });

  it("isTenant refuses slashes, spaces and empty values", () => {
    for (const ok of ["consumers", "organizations", "common", "contoso.onmicrosoft.com", "9188040d-6c67-4c5b-b112-36a304b66dad"]) {
      expect(isTenant(ok), ok).toBe(true);
    }
    for (const bad of ["", " ", "a b", "a/b", "/common", "common/", ".", "..", "a%2Fb", "x?y", "a#b", "a\\b", "x".repeat(129)]) {
      expect(isTenant(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(isTenant("x".repeat(128))).toBe(true);
    // An invalid tenant never reaches a URL.
    expect(() => tokenEndpoint({ ...MICROSOFT, tenant: ".." })).toThrow(Fatal);
    expect(() => authorizeUrl({ ...MICROSOFT, tenant: "a/b" }, P)).toThrow(Fatal);
  });

  it("scopeGranted is false when drive was asked and only drive.file (or nothing) was granted", () => {
    expect(scopeGranted(GOOGLE, "https://www.googleapis.com/auth/drive.file")).toBe(false);
    expect(scopeGranted(GOOGLE, undefined)).toBe(false);
    expect(scopeGranted(GOOGLE, "")).toBe(false);
    expect(scopeGranted(GOOGLE, GOOGLE_SCOPE)).toBe(true);
    expect(scopeGranted(GOOGLE, `openid ${GOOGLE_SCOPE} https://www.googleapis.com/auth/userinfo.email`)).toBe(true);
    // Microsoft: offline_access aside, compared without case and without the Graph prefix.
    expect(scopeGranted(MICROSOFT, "Files.ReadWrite")).toBe(true);
    expect(scopeGranted(MICROSOFT, "https://graph.microsoft.com/Files.ReadWrite https://graph.microsoft.com/User.Read")).toBe(true);
    expect(scopeGranted(MICROSOFT, "files.readwrite offline_access")).toBe(true);
    expect(scopeGranted(MICROSOFT, "Files.Read offline_access")).toBe(false);
    expect(scopeGranted(MICROSOFT, undefined)).toBe(false);
  });

  it("callbackPath, redirectUri, tokenEndpoint and scopeOf are the pinned values", () => {
    expect(callbackPath("gdrive")).toBe("/api/oauth/callback/gdrive");
    expect(callbackPath("onedrive")).toBe("/api/oauth/callback/onedrive");
    expect(redirectUri("https://sync.example.com", "gdrive")).toBe("https://sync.example.com/api/oauth/callback/gdrive");
    expect(redirectUri("https://sync.example.com:8443/some/path?q=1", "onedrive")).toBe(
      "https://sync.example.com:8443/api/oauth/callback/onedrive",
    );
    expect(tokenEndpoint(GOOGLE)).toBe("https://oauth2.googleapis.com/token");
    expect(tokenEndpoint(MICROSOFT)).toBe("https://login.microsoftonline.com/consumers/oauth2/v2.0/token");
    expect(scopeOf(GOOGLE)).toBe(GOOGLE_SCOPE);
    expect(scopeOf(MICROSOFT)).toBe(MICROSOFT_SCOPE);
  });

  it("(Dropbox) authorizeUrl has the pinned host and exactly the documented parameters: offline, force_reapprove, S256, no prompt", () => {
    const redirect = "https://sync.example.com/api/oauth/callback/dropbox";
    const u = new URL(authorizeUrl(DROPBOX, { ...P, redirectUri: redirect }));
    expect(`${u.origin}${u.pathname}`).toBe("https://www.dropbox.com/oauth2/authorize");
    const q = u.searchParams;
    const all: Record<string, string> = {};
    q.forEach((value, key) => {
      all[key] = value;
    });
    expect(all).toEqual({
      client_id: DROPBOX.clientId,
      response_type: "code",
      redirect_uri: redirect,
      scope: "account_info.read files.metadata.read files.content.read files.content.write",
      state: P.state,
      code_challenge: P.challenge,
      code_challenge_method: "S256",
      token_access_type: "offline",
      force_reapprove: "true",
    });
    // Each parameter once; no prompt (force_reapprove already does what prompt=consent does), nothing of the others.
    expect([...q.keys()]).toHaveLength(9);
    for (const absent of ["prompt", "include_granted_scopes", "access_type", "response_mode", "force_reauthentication", "client_secret"]) {
      expect(q.get(absent), absent).toBeNull();
    }
    expect(q.get("scope")).toBe(DROPBOX_SCOPE);
    // The app secret never goes to the browser.
    expect(u.toString()).not.toContain(DROPBOX.clientSecret);
  });

  it("(Dropbox) tokenEndpoint, scopeOf, callbackPath and redirectUri are the pinned values; nothing names a Google or Microsoft host", () => {
    expect(tokenEndpoint(DROPBOX)).toBe("https://api.dropboxapi.com/oauth2/token");
    expect(scopeOf(DROPBOX)).toBe(DROPBOX_SCOPE);
    expect(callbackPath("dropbox")).toBe("/api/oauth/callback/dropbox");
    expect(redirectUri("https://sync.example.com:8443/x", "dropbox")).toBe("https://sync.example.com:8443/api/oauth/callback/dropbox");
    // A tenant on a Dropbox client is never used.
    const withTenant: OAuthClient = { ...DROPBOX, tenant: "consumers" };
    expect(tokenEndpoint(withTenant)).toBe("https://api.dropboxapi.com/oauth2/token");
    for (const url of [tokenEndpoint(DROPBOX), authorizeUrl(withTenant, P)]) {
      const host = new URL(url).hostname;
      expect(["api.dropboxapi.com", "www.dropbox.com"], url).toContain(host);
    }
  });

  it("(Dropbox) scopeGranted compares exactly: extra scopes allowed, one missing or none → false", () => {
    expect(scopeGranted(DROPBOX, DROPBOX_SCOPE)).toBe(true);
    expect(scopeGranted(DROPBOX, `${DROPBOX_SCOPE} files.metadata.write`)).toBe(true);
    expect(scopeGranted(DROPBOX, "files.content.write files.content.read  files.metadata.read account_info.read")).toBe(true);
    expect(scopeGranted(DROPBOX, "account_info.read files.metadata.read files.content.read")).toBe(false);
    expect(scopeGranted(DROPBOX, DROPBOX_SCOPE.toUpperCase())).toBe(false);
    expect(scopeGranted(DROPBOX, "")).toBe(false);
    expect(scopeGranted(DROPBOX, undefined)).toBe(false);
  });

  it("(pCloud) authorizeUrl has the pinned host and exactly client_id, response_type=code, redirect_uri, state, force_reapprove=1: no scope, no challenge", () => {
    const redirect = "https://sync.example.com/api/oauth/callback/pcloud";
    const u = new URL(authorizeUrl(PCLOUD, { ...P, redirectUri: redirect }));
    expect(`${u.origin}${u.pathname}`).toBe("https://my.pcloud.com/oauth2/authorize");
    const q = u.searchParams;
    const all: Record<string, string> = {};
    q.forEach((value, key) => {
      all[key] = value;
    });
    expect(all).toEqual({
      client_id: PCLOUD.clientId,
      response_type: "code",
      redirect_uri: redirect,
      state: P.state,
      force_reapprove: "1",
    });
    // Each parameter once, nothing else: the shared PKCE parameters and the scope are not on a pCloud URL.
    expect([...q.keys()]).toHaveLength(5);
    for (const absent of ["scope", "code_challenge", "code_challenge_method", "prompt", "access_type", "token_access_type", "client_secret"]) {
      expect(q.get(absent), absent).toBeNull();
    }
    expect(u.toString()).not.toContain(P.challenge);
    // The client secret never goes to the browser.
    expect(u.toString()).not.toContain(PCLOUD.clientSecret);
    // A tenant on a pCloud client is never used.
    expect(new URL(authorizeUrl({ ...PCLOUD, tenant: "consumers" }, P)).hostname).toBe("my.pcloud.com");
  });

  it("(pCloud) scopeOf is empty, scopeGranted is always true, tokenEndpoint is Fatal (it depends on the region), the callback is /api/oauth/callback/pcloud", () => {
    expect(scopeOf(PCLOUD)).toBe("");
    for (const granted of [undefined, "", "anything at all"]) expect(scopeGranted(PCLOUD, granted), String(granted)).toBe(true);
    expect(() => tokenEndpoint(PCLOUD)).toThrow(Fatal);
    expect(() => tokenEndpoint(PCLOUD)).toThrow("pcloud: the token endpoint depends on the region");
    expect(callbackPath("pcloud")).toBe("/api/oauth/callback/pcloud");
    expect(redirectUri("https://sync.example.com:8443/x?y=1", "pcloud")).toBe("https://sync.example.com:8443/api/oauth/callback/pcloud");
  });

  it("a provider outside the type is Fatal in every switch, without its value", () => {
    const unknown = { provider: "box-x7", clientId: "c", clientSecret: "s" } as unknown as OAuthClient;
    for (const f of [
      () => scopeOf(unknown),
      () => authorizeUrl(unknown, P),
      () => tokenEndpoint(unknown),
      () => scopeGranted(unknown, "x"),
    ]) {
      expect(f).toThrow(Fatal);
      expect(f).toThrow("oauth: unknown provider");
    }
  });
});
