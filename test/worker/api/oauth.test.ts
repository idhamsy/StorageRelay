// The OAuth connect and reconnect flow (Plan 3C Task 9, D1–D7): POST /api/oauth/start and
// GET /api/oauth/callback/:type through the Worker's real fetch handler (Access JWT, CSRF guard),
// D1, the routed fake token endpoint and the routed Drive and Graph fakes. Each test has its own
// OAuth client id at the shared fake token endpoint (reset in afterAll).
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it, vi } from "vitest";
import { exchangeFailure, PCLOUD_TOKEN_SPAN_MS, __testing as oauthTesting } from "../../../src/api/oauth.js";
import { markReconnect, putOAuthToken } from "../../../src/db/oauth.js";
import { insertRemote, loadRemote, reconnectRemote, updateRemote } from "../../../src/db/remotes.js";
import type { Env } from "../../../src/env.js";
import { app } from "../../../src/index.js";
import { stateHash } from "../../../src/oauth/pkce.js";
import { d1TokenStore, sealTokens } from "../../../src/oauth/store.js";
import { accessTokens, tokenOrigin } from "../../../src/oauth/tokens.js";
import type { DropboxConfig } from "../../../src/providers/dropbox.js";
import type { GdriveConfig } from "../../../src/providers/gdrive.js";
import type { OnedriveConfig } from "../../../src/providers/onedrive.js";
import type { PcloudConfig } from "../../../src/providers/pcloud.js";
import { parsePcloudJson } from "../../../src/providers/pcloud-json.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import { Fatal, Transient } from "../../../src/providers/types.js";
import { getAppKeys, open, seal } from "../../../src/secrets.js";
import { ENDED_RESULT } from "../../fakes/fake-pcloud.js";
import { authedRequest } from "../access-token.js";
import { hookedDb } from "../d1-hooks.js";
import {
  ACTOR,
  APP,
  DRIVE_EMAIL,
  DRIVE_PERMISSION_ID,
  DROPBOX_ACCOUNT_ID,
  DROPBOX_EMAIL,
  DROPBOX_GRANTED,
  GRAPH_DRIVE_ID,
  GRAPH_OWNER,
  OAUTH_CONTROL,
  PCLOUD_EMAIL,
  PCLOUD_ORIGIN,
  PCLOUD_REGION_QUERY,
  api,
  call,
  callback,
  connect,
  connectPcloud,
  finish,
  finishPcloud,
  grantedScope,
  newClient,
  newPcloudUserid,
  oauthFake,
  parseAuthorize,
  pcloudFake,
  resetClients,
  start,
  storedTokens,
  unique,
  type Authorize,
  type OAuthKind,
  type PcloudKind,
} from "./oauth-flow.js";

const OTHER_ORIGIN = "https://other.example.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterAll(resetClients);

async function stateRow(state: string) {
  return env.DB.prepare("SELECT * FROM oauth_states WHERE state_hash = ?")
    .bind(await stateHash(state))
    .first<{ state_hash: string; provider: string; actor: string; draft_sealed: string; created_at: number; expires_at: number }>();
}

async function tokenRow(remoteId: string) {
  return env.DB.prepare("SELECT token_sealed, expires_at, reconnect FROM oauth_tokens WHERE remote_id = ?")
    .bind(remoteId)
    .first<{ token_sealed: string | null; expires_at: number; reconnect: string | null }>();
}

async function sealedConfig(remoteId: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT config_sealed FROM remotes WHERE id = ?").bind(remoteId).first<{ config_sealed: string }>())
    ?.config_sealed ?? null;
}

async function remotesNamed(name: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM remotes WHERE name = ?").bind(name).first<{ n: number }>())!.n;
}

async function auditOf(target: string): Promise<{ action: string; actor: string }[]> {
  const { results } = await env.DB.prepare("SELECT action, actor FROM audit WHERE target = ? ORDER BY id")
    .bind(target)
    .all<{ action: string; actor: string }>();
  return results;
}

interface PublicRemote {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown> | null;
  auth?: string;
  reconnectReason?: string;
}

async function listed(id: string): Promise<PublicRemote> {
  const res = await api<PublicRemote[]>("GET", "/api/remotes");
  expect(res.status, res.text).toBe(200);
  const r = res.json.find((x) => x.id === id);
  expect(r, id).toBeDefined();
  return r!;
}

/** A Drive or OneDrive remote written straight to D1 (as a connect would have), with a token row. */
async function seededRemote(remote: RemoteConfig): Promise<{ id: string; name: string; tokenSealed: string }> {
  const keys = await getAppKeys(env);
  const id = crypto.randomUUID();
  const name = `t9 ${unique("seeded")}`;
  const now = Date.now();
  await insertRemote(env.DB, keys, { id, name, type: remote.type, createdAt: now, updatedAt: now, createdBy: ACTOR }, remote, "remote.connect");
  const refreshToken = (remote.config as { refreshToken: string }).refreshToken;
  const tokenSealed = await sealTokens(keys, id, {
    accessToken: "at-seeded-old",
    refreshToken,
    expiresAt: now + 3600_000,
    origin: await tokenOrigin(refreshToken),
  });
  await putOAuthToken(env.DB, id, tokenSealed, now + 3600_000, now, { force: true });
  return { id, name, tokenSealed };
}

function driveConfig(client: { clientId: string; clientSecret: string }, extra: Partial<GdriveConfig> = {}): RemoteConfig {
  return {
    type: "gdrive",
    config: { ...client, refreshToken: `rt-seeded-${unique("r")}`, account: "old.name@example.com", accountId: DRIVE_PERMISSION_ID, ...extra },
  };
}

function graphConfig(client: { clientId: string; clientSecret: string }, extra: Partial<OnedriveConfig> = {}): RemoteConfig {
  return {
    type: "onedrive",
    config: {
      ...client,
      refreshToken: `rt-seeded-${unique("r")}`,
      tenant: "common",
      driveId: GRAPH_DRIVE_ID,
      driveType: "personal",
      account: "Old Name",
      ...extra,
    },
  };
}

function dropboxConfig(client: { clientId: string; clientSecret: string }, extra: Partial<DropboxConfig> = {}): RemoteConfig {
  return {
    type: "dropbox",
    config: { ...client, refreshToken: `rt-seeded-${unique("r")}`, accountId: DROPBOX_ACCOUNT_ID, account: "old.dropbox@example.com", ...extra },
  };
}

/** `finish`, with the callback served by the app over `db` as its D1. */
async function finishWith(db: D1Database, type: "gdrive" | "onedrive", a: Authorize, client: { clientSecret: string }) {
  const code = `code-${unique("c")}`;
  await oauthFake.code({
    code,
    clientId: a.clientId,
    clientSecret: client.clientSecret,
    redirectUri: a.redirectUri,
    challenge: a.challenge,
    scope: grantedScope(type),
  });
  const req = await authedRequest(`${APP}/api/oauth/callback/${type}?${new URLSearchParams({ state: a.state, code })}`, { redirect: "manual" });
  const res = await app.fetch(req, { ...env, DB: db } as unknown as Env);
  await res.text();
  const location = res.headers.get("location");
  const params = location === null ? null : new URL(location, APP).searchParams;
  return { status: res.status, connected: params?.get("connected") ?? null, error: params?.get("oauth_error") ?? null };
}

/** Another writer stores remote `id`'s settings again unchanged: a new sealed value, so a compare-and-set on the old one is lost. */
async function reseal(id: string): Promise<void> {
  const keys = await getAppKeys(env);
  const same = await loadRemote(env.DB, keys, id);
  await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
    .bind(await seal(keys.credentialKey, same, `remote:${id}`), id)
    .run();
}

describe("POST /api/oauth/start", () => {
  it("start stores only the state's hash and a sealed draft; the response and the audit row hold no secret", async () => {
    const client = newClient("start");
    const name = `t9 ${unique("start")}`;
    const before = Date.now();
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body: { type: "gdrive", name, config: client } });
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["authorizeUrl"]);
    expect(res.text).not.toContain(client.clientSecret);

    const url = new URL(res.json.authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = url.searchParams;
    expect(q.get("client_id")).toBe(client.clientId);
    expect(q.get("redirect_uri")).toBe(`${APP}/api/oauth/callback/gdrive`);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("client_secret")).toBeNull();
    const state = q.get("state")!;
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const row = await stateRow(state);
    expect(row).not.toBeNull();
    expect(row).toMatchObject({ provider: "gdrive", actor: ACTOR });
    expect(row!.expires_at - row!.created_at).toBe(10 * 60 * 1000);
    expect(row!.created_at).toBeGreaterThanOrEqual(before);
    // Only the hash is a key; nothing in the row is the state, the secret, the client id or the name.
    expect(row!.state_hash).not.toBe(state);
    for (const value of Object.values(row!)) {
      for (const secret of [state, client.clientSecret, client.clientId, name, q.get("code_challenge")!]) {
        expect(String(value)).not.toContain(secret);
      }
    }
    const byState = await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE state_hash = ?").bind(state).first<{ n: number }>();
    expect(byState!.n).toBe(0);

    const audit = await env.DB.prepare("SELECT action, actor, target FROM audit WHERE action = 'oauth.start' AND at >= ? ORDER BY id DESC LIMIT 1")
      .bind(before)
      .first<{ action: string; actor: string; target: string | null }>();
    expect(audit).toEqual({ action: "oauth.start", actor: ACTOR, target: null });
    // Nothing was created yet.
    expect(await remotesNamed(name)).toBe(0);
  });

  it("validates the type, the name and the client without echoing values; a taken name is 409", async () => {
    const client = newClient("validate");
    const bad = async (body: unknown, status: number, code: string) => {
      const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, { body });
      expect(res.status, res.text).toBe(status);
      expect(res.json.error.code).toBe(code);
      expect(res.text).not.toContain(client.clientSecret);
    };
    await bad({ type: "s3", name: "x", config: client }, 400, "invalid_config");
    await bad({ type: "gdrive", name: "", config: client }, 400, "invalid_name");
    await bad({ type: "gdrive", name: "x", config: { clientSecret: client.clientSecret } }, 400, "invalid_config");
    await bad({ type: "onedrive", name: "x", config: { ...client, tenant: "../x" } }, 400, "invalid_config");
    await bad({ remoteId: crypto.randomUUID() }, 404, "not_found");
    const taken = await connect("gdrive", "taken");
    await bad({ type: "onedrive", name: taken.name, config: client }, 409, "name_taken");
    // An S3 remote cannot be reconnected.
    const s3 = await api<{ id: string }>("POST", "/api/remotes", {
      name: `t9 ${unique("s3")}`,
      type: "s3",
      config: { endpoint: "https://s3.fake.test", region: "us-east-1", bucket: "t9-oauth", accessKeyId: "k", secretAccessKey: "s", pathStyle: true },
    });
    expect(s3.status, s3.text).toBe(201);
    await bad({ remoteId: s3.json.id }, 400, "invalid_config");
  });

  it("POST /api/oauth/start needs the Origin and JSON content type like every mutating route", async () => {
    const client = newClient("csrf");
    const body = { type: "gdrive", name: `t9 ${unique("csrf")}`, config: client };
    for (const headers of [
      { origin: "https://evil.example", "content-type": "application/json" },
      { origin: APP, "content-type": "text/plain" },
      { origin: APP, "content-type": "application/x-www-form-urlencoded" },
    ]) {
      const res = await call<{ error: { code: string } }>("POST", `${APP}/api/oauth/start`, { body, headers });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.json.error.code).toBe("csrf");
    }
    // A cross-site POST is refused too (the callback exemption is for GET only).
    const cross = await call<{ error: { code: string } }>("POST", `${APP}/api/oauth/start`, {
      body,
      headers: { origin: "https://accounts.google.com", "content-type": "application/json", "sec-fetch-site": "cross-site" },
    });
    expect(cross.status).toBe(403);
  });
});

describe("GET /api/oauth/callback/:type", () => {
  it("start → callback creates a gdrive remote, stores sealed tokens and redirects 303 to /remotes?connected=<id>", async () => {
    const client = newClient("gd-connect");
    const name = `t9 ${unique("gd-connect")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const r = await finish("gdrive", a, client);
    expect(r.status).toBe(303);
    expect(r.body).toBe("");
    expect(r.location).toMatch(/^\/remotes\?connected=[0-9a-f-]{36}$/);
    const id = r.connected!;
    expect(id).toMatch(UUID);

    const keys = await getAppKeys(env);
    const remote = await loadRemote(env.DB, keys, id);
    expect(remote.type).toBe("gdrive");
    const cfg = remote.config as GdriveConfig;
    expect(cfg).toEqual({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      refreshToken: expect.stringMatching(/^rt-/),
      account: DRIVE_EMAIL,
      accountId: DRIVE_PERMISSION_ID,
      encodeNames: false,
    });

    // The token row: sealed (no token in clear), with the connect refresh token's origin.
    const row = await tokenRow(id);
    expect(row).toMatchObject({ reconnect: null });
    expect(row!.token_sealed).not.toBeNull();
    // Sealed under this remote's AAD: the value does not open as another remote's row.
    await expect(open(keys.credentialKey, row!.token_sealed!, `oauth-token:${crypto.randomUUID()}`)).rejects.toThrow();
    const t = await storedTokens(id);
    expect(t).toMatchObject({ accessToken: expect.stringMatching(/^at-/), refreshToken: cfg.refreshToken });
    expect(t!.origin).toBe(await tokenOrigin(cfg.refreshToken));
    expect(t!.expiresAt).toBe(row!.expires_at);
    expect(t!.expiresAt).toBeGreaterThan(Date.now() + 30 * 60 * 1000);
    // Sealed under this remote's id: the value does not open as another remote's.
    const sealedConfigValue = await sealedConfig(id);
    expect(sealedConfigValue).not.toContain(client.clientSecret);

    expect(await auditOf(id)).toEqual([{ action: "remote.connect", actor: ACTOR }]);
    const shown = await listed(id);
    expect(shown).toMatchObject({
      name,
      type: "gdrive",
      config: { clientId: client.clientId, account: DRIVE_EMAIL, clientSecret: null, refreshToken: null },
      auth: "ok",
    });
    expect(Object.keys(shown.config!).sort()).toEqual(["account", "clientId", "clientSecret", "encodeNames", "refreshToken"]);
    const all = await api("GET", "/api/remotes");
    for (const secret of [client.clientSecret, cfg.refreshToken, t!.accessToken]) expect(all.text).not.toContain(secret);
  });

  it("the same for onedrive: driveId and driveType come from /me/drive", async () => {
    const client = newClient("od-connect");
    const name = `t9 ${unique("od-connect")}`;
    const a = await start({ type: "onedrive", name, config: { ...client, tenant: "consumers" } });
    expect(a.url.origin + a.url.pathname).toBe("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize");
    expect(a.url.searchParams.get("scope")).toBe("Files.ReadWrite offline_access");
    expect(a.redirectUri).toBe(`${APP}/api/oauth/callback/onedrive`);
    const r = await finish("onedrive", a, client);
    expect(r.error).toBeNull();
    const id = r.connected!;
    const remote = await loadRemote(env.DB, await getAppKeys(env), id);
    expect(remote).toEqual({
      type: "onedrive",
      config: {
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        refreshToken: expect.stringMatching(/^rt-/),
        tenant: "consumers",
        driveId: GRAPH_DRIVE_ID,
        driveType: "personal",
        account: GRAPH_OWNER,
        encodeNames: false,
      },
    });
    expect((await storedTokens(id))?.refreshToken).toBe((remote.config as OnedriveConfig).refreshToken);
    expect(await listed(id)).toMatchObject({
      type: "onedrive",
      config: {
        clientId: client.clientId,
        tenant: "consumers",
        account: GRAPH_OWNER,
        driveType: "personal",
        encodeNames: false,
        clientSecret: null,
        refreshToken: null,
      },
      auth: "ok",
    });
  });

  it("a OneDrive whose owner has neither an email nor a display name is shown as \"OneDrive\"", async () => {
    const client = newClient("no-owner");
    const name = `t9 ${unique("no-owner")}`;
    const a = await start({ type: "onedrive", name, config: client });
    const code = `code-${unique("no")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope("onedrive") });
    // The routed Graph fake always names its owner: the owner is taken out of /me/drive here.
    // Requests go through `app.fetch` in this isolate, so the identity request meets the spy.
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const res = await real(req);
      const url = new URL(req.url);
      if (url.hostname !== "graph.microsoft.com" || url.pathname !== "/v1.0/me/drive" || res.status !== 200) return res;
      const body = (await res.json()) as Record<string, unknown>;
      delete body.owner;
      return Response.json(body);
    });
    let id: string | null = null;
    try {
      const res = await app.fetch(await authedRequest(`${APP}/api/oauth/callback/onedrive?${new URLSearchParams({ state: a.state, code })}`), env);
      expect(res.status).toBe(303);
      id = new URL(res.headers.get("location")!, APP).searchParams.get("connected");
      await res.text();
    } finally {
      spy.mockRestore();
    }
    expect(id).toMatch(UUID);
    expect((await loadRemote(env.DB, await getAppKeys(env), id!)).config).toMatchObject({ account: "OneDrive", driveId: GRAPH_DRIVE_ID });
  });

  it("the connect's identity request (a GET) never goes through Cloudflare's cache (cache: no-store; bug 2026-11-30); its token request (a POST) has no cache mode (review 2026-12-01, I1)", async () => {
    const client = newClient("no-store");
    const name = `t9 ${unique("no-store")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const code = `code-${unique("ns")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope("gdrive") });
    // Requests go through `app.fetch` in this isolate, so both requests meet the spy.
    const real = globalThis.fetch.bind(globalThis);
    const asked: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const url = new URL(req.url);
      const cache = init?.cache ?? (input instanceof Request ? input.cache : undefined);
      asked.push(`${req.method} ${url.host}${url.pathname} ${cache ?? "(default)"}`);
      return real(req);
    });
    try {
      const res = await app.fetch(await authedRequest(`${APP}/api/oauth/callback/gdrive?${new URLSearchParams({ state: a.state, code })}`), env);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toMatch(/^\/remotes\?connected=/);
      await res.text();
    } finally {
      spy.mockRestore();
    }
    expect(asked).toEqual(
      expect.arrayContaining(["POST oauth2.googleapis.com/token (default)", "GET www.googleapis.com/drive/v3/about no-store"]),
    );
  });

  it("(final review) an identity request that never answers ends within its time limit as oauth_error=provider: one request, nothing created", async () => {
    const client = newClient("identify-hang");
    const name = `t9 ${unique("identify-hang")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const code = `code-${unique("ih")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope("gdrive") });
    // Drive `about` never answers (it only gives up when its signal aborts); every other request
    // reaches the routed fakes. Requests go through `app.fetch` in this isolate, so they meet the spy.
    const real = globalThis.fetch.bind(globalThis);
    let identities = 0;
    let aborted = false;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const url = new URL(req.url);
      if (url.hostname !== "www.googleapis.com" || url.pathname !== "/drive/v3/about") return real(req);
      identities++;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    });
    // The real limit is HEADERS_TIMEOUT_MS (2 min); it is lowered here so the test stays short.
    oauthTesting.identifyHeadersMs = 300;
    try {
      const started = Date.now();
      const res = await app.fetch(await authedRequest(`${APP}/api/oauth/callback/gdrive?${new URLSearchParams({ state: a.state, code })}`), env);
      const elapsed = Date.now() - started;
      expect(res.status).toBe(303);
      // A kept sign-in adds its retry token (test/worker/api/oauth-retry.test.ts).
      expect(res.headers.get("location")).toMatch(/^\/remotes\?oauth_error=provider&retry=[A-Za-z0-9_-]{43}$/);
      await res.text();
      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      oauthTesting.reset();
      spy.mockRestore();
    }
    expect(identities).toBe(1); // one attempt, never retried
    expect(aborted).toBe(true); // the timer aborted the request's signal
    expect(await remotesNamed(name)).toBe(0);
  });

  it("the redirect URI sent to the token endpoint is the one stored at start, <request origin>/api/oauth/callback/<type>", async () => {
    // The fake token endpoint refuses a code whose redirect URI differs from the registered one,
    // so a success proves the exchange sent exactly the URI the authorize request carried.
    const client = newClient("redirect");
    const a = await start({ type: "gdrive", name: `t9 ${unique("redirect")}`, config: client }, OTHER_ORIGIN);
    expect(a.redirectUri).toBe(`${OTHER_ORIGIN}/api/oauth/callback/gdrive`);
    const r = await finish("gdrive", a, client, { origin: OTHER_ORIGIN });
    expect(r.error).toBeNull();
    expect(r.connected).toMatch(UUID);
  });

  it("a callback on another origin than the flow started on → oauth_error=state", async () => {
    const client = newClient("origin");
    const name = `t9 ${unique("origin")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const r = await finish("gdrive", a, client, { origin: OTHER_ORIGIN });
    expect(r).toMatchObject({ status: 303, error: "state", connected: null, body: "" });
    // The state was consumed by that attempt.
    expect(await stateRow(a.state)).toBeNull();
    expect((await finish("gdrive", a, client)).error).toBe("state");
    expect(await remotesNamed(name)).toBe(0);
  });

  it("a HEAD of the callback acts on nothing: 405, the state stays usable for the GET", async () => {
    const client = newClient("head");
    const name = `t9 ${unique("head")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const code = `code-${unique("h")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: "https://www.googleapis.com/auth/drive" });
    const head = await call("HEAD", `${APP}/api/oauth/callback/gdrive?${new URLSearchParams({ state: a.state, code })}`);
    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("GET");
    expect(head.headers.get("location")).toBeNull();
    // Nothing was taken or created: the state and the code still work for the browser's GET.
    expect(await stateRow(a.state)).not.toBeNull();
    expect(await remotesNamed(name)).toBe(0);
    const r = await callback("gdrive", { state: a.state, code });
    expect(r.connected).toMatch(UUID);
    expect(await remotesNamed(name)).toBe(1);
  });

  it("a state is single use: the second callback → oauth_error=state", async () => {
    const client = newClient("once");
    const name = `t9 ${unique("once")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const first = await finish("gdrive", a, client);
    expect(first.connected).toMatch(UUID);
    const second = await finish("gdrive", a, client);
    expect(second).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await remotesNamed(name)).toBe(1);
  });

  it("(final review A M3) two callbacks with one state at once: exactly one connects, the other is oauth_error=state", async () => {
    const client = newClient("race");
    const name = `t9 ${unique("race")}`;
    const a = await start({ type: "onedrive", name, config: client });
    const results = await Promise.all([finish("onedrive", a, client), finish("onedrive", a, client)]);
    expect(results.map((r) => r.status)).toEqual([303, 303]);
    const connected = results.filter((r) => r.connected !== null);
    expect(connected).toHaveLength(1);
    expect(connected[0]!.connected).toMatch(UUID);
    expect(connected[0]!.error).toBeNull();
    const refused = results.filter((r) => r.connected === null);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.error).toBe("state");
    expect(await remotesNamed(name)).toBe(1);
    expect(await stateRow(a.state)).toBeNull();
  });

  it("an expired state, an unknown state, a state started by another actor, and a gdrive state on the onedrive callback → oauth_error=state; nothing is created", async () => {
    const names: string[] = [];
    const begin = async (label: string) => {
      const client = newClient(label);
      const name = `t9 ${unique(label)}`;
      names.push(name);
      return { client, a: await start({ type: "gdrive", name, config: client }) };
    };

    // Expired: the row is past its 10 minutes.
    const expired = await begin("expired");
    await env.DB.prepare("UPDATE oauth_states SET expires_at = ? WHERE state_hash = ?")
      .bind(Date.now() - 1, await stateHash(expired.a.state))
      .run();
    expect((await finish("gdrive", expired.a, expired.client)).error).toBe("state");

    // Unknown, missing, oversized.
    expect((await callback("gdrive", { state: "x".repeat(43), code: "c" })).error).toBe("state");
    expect((await callback("gdrive", { code: "c" })).error).toBe("state");
    expect((await callback("gdrive", { state: "y".repeat(300), code: "c" })).error).toBe("state");

    // Another Access identity: refused, and the state is consumed.
    const other = await begin("actor");
    expect((await finish("gdrive", other.a, other.client, { email: "mallory@example.com" })).error).toBe("state");
    expect((await finish("gdrive", other.a, other.client)).error).toBe("state");

    // Made for Google, brought to the OneDrive callback.
    const crossed = await begin("crossed");
    expect((await finish("onedrive", crossed.a, crossed.client)).error).toBe("state");
    expect(await stateRow(crossed.a.state)).toBeNull();

    for (const name of names) expect(await remotesNamed(name), name).toBe(0);
    // A type that is not a provider is not a callback at all.
    expect((await callback("ftpx", { state: "s", code: "c" })).status).toBe(404);
  });

  it("error=access_denied → oauth_error=denied and the state is consumed", async () => {
    const client = newClient("denied");
    const name = `t9 ${unique("denied")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const r = await callback("gdrive", { state: a.state, error: "access_denied", error_description: "The <b>user</b> said no" });
    expect(r).toMatchObject({ status: 303, error: "denied", body: "" });
    expect(r.location).toMatch(/^\/remotes\?oauth_error=denied&retry=[A-Za-z0-9_-]{43}$/);
    expect(await stateRow(a.state)).toBeNull();
    expect((await finish("gdrive", a, client)).error).toBe("state");
    // Another error from the provider: a fixed code, never its text.
    const b = await start({ type: "gdrive", name, config: client });
    const other = await callback("gdrive", { state: b.state, error: "server_error", error_description: "boom" });
    expect(other.location).toMatch(/^\/remotes\?oauth_error=provider&retry=[A-Za-z0-9_-]{43}$/);
    expect(await remotesNamed(name)).toBe(0);
  });

  it("a token endpoint refusal → oauth_error=exchange", async () => {
    const client = newClient("exchange");
    const a = await start({ type: "gdrive", name: `t9 ${unique("exchange")}`, config: client });
    // A code registered with another verifier's challenge: the exchange is refused (invalid_grant).
    await oauthFake.code({ code: "code-wrong", clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: "A".repeat(43) });
    expect((await callback("gdrive", { state: a.state, code: "code-wrong" })).error).toBe("exchange");
  });

  it("a token response without the asked scope → scope_missing; without a refresh token → no_refresh_token", async () => {
    const client = newClient("scope");
    const nameA = `t9 ${unique("scope")}`;
    const a = await start({ type: "gdrive", name: nameA, config: client });
    // The user unticked full Drive access: only drive.file was granted.
    const r = await finish("gdrive", a, client, { scope: "https://www.googleapis.com/auth/drive.file" });
    expect(r.error).toBe("scope_missing");
    expect(await remotesNamed(nameA)).toBe(0);

    const od = newClient("scope-od");
    const b = await start({ type: "onedrive", name: `t9 ${unique("scope-od")}`, config: od });
    expect((await finish("onedrive", b, od, { scope: "https://graph.microsoft.com/Files.Read offline_access" })).error).toBe("scope_missing");

    // A token answer without a refresh token (the fake always issues one, so it is taken out here).
    // Requests go through `app.fetch` in this isolate, so the token request meets the spy.
    const nameC = `t9 ${unique("norefresh")}`;
    const c = await start({ type: "gdrive", name: nameC, config: client });
    const code = `code-${unique("nr")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: c.redirectUri, challenge: c.challenge, scope: "https://www.googleapis.com/auth/drive" });
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const res = await real(req);
      if (new URL(req.url).hostname !== "oauth2.googleapis.com" || res.status !== 200) return res;
      const body = (await res.json()) as Record<string, unknown>;
      delete body.refresh_token;
      return Response.json(body);
    });
    try {
      const res = await app.fetch(await authedRequest(`${APP}/api/oauth/callback/gdrive?${new URLSearchParams({ state: c.state, code })}`), env);
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toMatch(/^\/remotes\?oauth_error=no_refresh_token&retry=[A-Za-z0-9_-]{43}$/);
      await res.text();
    } finally {
      spy.mockRestore();
    }
    expect(await remotesNamed(nameC)).toBe(0);
  });

  it("the callback is reachable with Sec-Fetch-Site: cross-site; every other cross-site GET under /api is still refused", async () => {
    const client = newClient("cross");
    const a = await start({ type: "gdrive", name: `t9 ${unique("cross")}`, config: client });
    const r = await finish("gdrive", a, client, { headers: { "sec-fetch-site": "cross-site" } });
    expect(r.status).toBe(303);
    expect(r.connected).toMatch(UUID);

    const crossSite = { headers: { "sec-fetch-site": "cross-site" } };
    for (const path of [
      "/api/remotes",
      "/api/oauth/callback/ftpx",
      "/api/oauth/callback/gdrive/",
      "/api/oauth/callback/gdrive/x",
      "/api/oauth/callbackx/gdrive",
      "/api/oauth/start",
    ]) {
      const res = await call<{ error: { code: string } }>("GET", `${APP}${path}`, crossSite);
      expect(res.status, path).toBe(403);
      expect(res.json.error.code, path).toBe("cross_site");
    }
    const head = await call("HEAD", `${APP}/api/oauth/callback/gdrive?state=s`, crossSite);
    expect(head.status).toBe(403);
  });
});

describe("the refresh token's expiry and the token generation (migration 0015)", () => {
  const DAY = 86_400_000;

  /** The fake token endpoint answers `refresh_token_expires_in: sec` to this client from now on (null: no field). */
  async function refreshLifetime(clientId: string, refreshLifetimeSec: number | null): Promise<void> {
    const res = await fetch(`${OAUTH_CONTROL}/__refresh_lifetime`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId, refreshLifetimeSec }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(204);
  }

  const expiryRow = (remoteId: string) =>
    env.DB.prepare("SELECT refresh_expires_at, connected_at, reconnect, reconnect_at FROM oauth_tokens WHERE remote_id = ?")
      .bind(remoteId)
      .first<{ refresh_expires_at: number | null; connected_at: number | null; reconnect: string | null; reconnect_at: number | null }>();

  /** A connect through the whole flow, with the fake set to `sec` for the new client first. */
  async function connectWith(type: "gdrive" | "onedrive", label: string, sec: number | null) {
    const client = newClient(label);
    await refreshLifetime(client.clientId, sec);
    const a = await start({ type, name: `t9 ${unique(label)}`, config: client });
    const r = await finish(type, a, client);
    expect(r.error, r.location ?? "").toBeNull();
    return { id: r.connected!, ...client };
  }

  /** A reconnect of `id` through the whole flow. */
  async function reconnect(type: "gdrive" | "onedrive", id: string, client: { clientSecret: string }) {
    const a = await start({ remoteId: id });
    const r = await finish(type, a, client);
    expect(r).toMatchObject({ connected: id, error: null });
  }

  it("with the fake's refreshLifetimeSec 604800, a connect stores refresh_expires_at about 7 days ahead and connected_at", async () => {
    const before = Date.now();
    const remote = await connectWith("gdrive", "exp-connect", 604800);
    const after = Date.now();
    const row = await expiryRow(remote.id);
    expect(row!.refresh_expires_at).toBeGreaterThanOrEqual(before + 7 * DAY);
    expect(row!.refresh_expires_at).toBeLessThanOrEqual(after + 7 * DAY);
    expect(row!.connected_at).toBeGreaterThanOrEqual(before);
    expect(row!.connected_at).toBeLessThanOrEqual(after);
    expect(row).toMatchObject({ reconnect: null, reconnect_at: null });
  });

  it("(review I1) a refresh through the real d1TokenStore replaces the column, keeps connected_at, and seals no expiry", async () => {
    const remote = await connectWith("gdrive", "exp-refresh", 604800);
    const first = (await expiryRow(remote.id))!;
    expect(first.refresh_expires_at).not.toBeNull();
    const keys = await getAppKeys(env);
    const config = (await loadRemote(env.DB, keys, remote.id)).config as GdriveConfig;
    const before = (await storedTokens(remote.id))!;

    // The provider now reports 10 days (later than the stored 7: an earlier report would be another
    // chain's and is not taken, email notifications Task 6, src/db/oauth.ts putOAuthToken). The
    // cached access token is refused (a 401), and the row's access-token expiry is moved back so
    // the refresh's save wins whatever the clock says.
    await refreshLifetime(remote.clientId, 10 * 86_400);
    await env.DB.prepare("UPDATE oauth_tokens SET expires_at = 0 WHERE remote_id = ?").bind(remote.id).run();
    const tokens = accessTokens(
      { provider: "gdrive", clientId: remote.clientId, clientSecret: remote.clientSecret },
      config.refreshToken,
      d1TokenStore(env.DB, keys, remote.id),
    );
    tokens.reject(before.accessToken);
    const refreshedFrom = Date.now();
    const fresh = await tokens.get();
    const refreshedTo = Date.now();
    expect(fresh).not.toBe(before.accessToken);

    const after = (await expiryRow(remote.id))!;
    expect(after.refresh_expires_at).toBeGreaterThanOrEqual(refreshedFrom + 10 * DAY);
    expect(after.refresh_expires_at).toBeLessThanOrEqual(refreshedTo + 10 * DAY);
    expect(after.connected_at).toBe(first.connected_at);
    expect(after).toMatchObject({ reconnect: null, reconnect_at: null });
    // The set the token source saved carried `refreshExpiresAt`; the sealed value does not.
    const sealed = (await storedTokens(remote.id))!;
    expect(sealed.accessToken).toBe(fresh);
    expect(sealed).not.toHaveProperty("refreshExpiresAt");
  });

  it("(review I1) d1TokenStore.save: a number replaces the column, null clears it, no key keeps a future value", async () => {
    const remote = await connectWith("gdrive", "exp-save", 604800);
    const first = (await expiryRow(remote.id))!;
    const keys = await getAppKeys(env);
    const store = d1TokenStore(env.DB, keys, remote.id);
    const base = (await storedTokens(remote.id))!;
    // Each save expires later than the one before, so each wins.
    const set = (hours: number) => ({ ...base, accessToken: `at-save-${hours}`, expiresAt: Date.now() + hours * 3_600_000 });

    // Later than the connect's 7 days (an earlier one is kept out, Task 6).
    const reported = Date.now() + 9 * DAY;
    await store.save({ ...set(2), refreshExpiresAt: reported });
    expect(await expiryRow(remote.id)).toMatchObject({ refresh_expires_at: reported, connected_at: first.connected_at });
    expect(await storedTokens(remote.id)).not.toHaveProperty("refreshExpiresAt");

    await store.save(set(3)); // no key: a future value is kept
    expect(await expiryRow(remote.id)).toMatchObject({ refresh_expires_at: reported, connected_at: first.connected_at });
    expect((await storedTokens(remote.id))!.accessToken).toBe("at-save-3");

    await store.save({ ...set(4), refreshExpiresAt: null }); // rotated, none reported: cleared
    expect(await expiryRow(remote.id)).toMatchObject({ refresh_expires_at: null, connected_at: first.connected_at });
    expect((await storedTokens(remote.id))!.accessToken).toBe("at-save-4");
  });

  it("a reconnect replaces both, and clears the flag with its time", async () => {
    const remote = await connectWith("gdrive", "exp-reconnect", 604800);
    const first = (await expiryRow(remote.id))!;
    const row = await tokenRow(remote.id);
    expect(await markReconnect(env.DB, remote.id, "revoked", row!.token_sealed, Date.now())).toBe(true);
    expect((await expiryRow(remote.id))!.reconnect_at).not.toBeNull();

    await refreshLifetime(remote.clientId, 3 * 86_400);
    await new Promise((resolve) => setTimeout(resolve, 5)); // so the new connected_at is later
    const before = Date.now();
    await reconnect("gdrive", remote.id, remote);
    const after = Date.now();
    const next = (await expiryRow(remote.id))!;
    expect(next.refresh_expires_at).toBeGreaterThanOrEqual(before + 3 * DAY);
    expect(next.refresh_expires_at).toBeLessThanOrEqual(after + 3 * DAY);
    expect(next.refresh_expires_at).toBeLessThan(first.refresh_expires_at!);
    expect(next.connected_at).toBeGreaterThanOrEqual(before);
    expect(next.connected_at).toBeGreaterThan(first.connected_at!);
    expect(next).toMatchObject({ reconnect: null, reconnect_at: null });
  });

  it("without the field both connect and reconnect store NULL (connected_at is still set)", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const before = Date.now();
      const plain = await connectWith(type, `exp-none-${type}`, null);
      const row = (await expiryRow(plain.id))!;
      expect(row.refresh_expires_at, type).toBeNull();
      expect(row.connected_at, type).toBeGreaterThanOrEqual(before);

      // A remote that had an expiry, reconnected while the provider sends none: NULL again.
      const dated = await connectWith(type, `exp-then-none-${type}`, 604800);
      expect((await expiryRow(dated.id))!.refresh_expires_at, type).not.toBeNull();
      await refreshLifetime(dated.clientId, null);
      const reconnectedFrom = Date.now();
      await reconnect(type, dated.id, dated);
      const after = (await expiryRow(dated.id))!;
      expect(after.refresh_expires_at, type).toBeNull();
      expect(after.connected_at, type).toBeGreaterThanOrEqual(reconnectedFrom);
    }
  });
});

describe("reconnect", () => {
  it("reconnect matches Google's permissionId: a changed email on the same account is accepted and the shown email is updated", async () => {
    const client = newClient("re-email");
    const seeded = await seededRemote(driveConfig(client));
    const a = await start({ remoteId: seeded.id });
    expect(a.clientId).toBe(client.clientId);
    const r = await finish("gdrive", a, client);
    expect(r).toMatchObject({ status: 303, connected: seeded.id, error: null });
    const remote = await loadRemote(env.DB, await getAppKeys(env), seeded.id);
    expect(remote.config).toMatchObject({ account: DRIVE_EMAIL, accountId: DRIVE_PERMISSION_ID, clientSecret: client.clientSecret });
    expect((await listed(seeded.id)).config).toMatchObject({ account: DRIVE_EMAIL });
    expect(await auditOf(seeded.id)).toEqual([
      { action: "remote.connect", actor: ACTOR },
      { action: "oauth.start", actor: ACTOR },
      { action: "remote.reconnect", actor: ACTOR },
    ]);
  });

  it("reconnect replaces the tokens and clears the reconnect flag, also while a job using the remote has an active run", async () => {
    const first = await connect("gdrive", "re-tokens");
    const keys = await getAppKeys(env);
    const before = await loadRemote(env.DB, keys, first.id);
    const oldRefresh = (before.config as GdriveConfig).refreshToken;
    // A job using the remote, with an active run.
    const jobId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, '', 'plain', 'migrate', ?, ?, ?)`,
    )
      .bind(jobId, `t9 ${unique("re-job")}`, first.id, first.id, ACTOR, now, now)
      .run();
    await env.DB.prepare("INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)")
      .bind(runId, jobId, ACTOR, now)
      .run();
    try {
      const row = await tokenRow(first.id);
      expect(await markReconnect(env.DB, first.id, "revoked", row!.token_sealed, Date.now())).toBe(true);
      expect(await listed(first.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });

      // Reconnect with a new client secret (the Google console rotated it).
      const newSecret = `t9-rotated-${unique("s")}-NeverLeak`;
      const a = await start({ remoteId: first.id, config: { clientSecret: newSecret } });
      const r = await finish("gdrive", a, { clientSecret: newSecret });
      expect(r).toMatchObject({ connected: first.id, error: null });

      const after = await loadRemote(env.DB, keys, first.id);
      const cfg = after.config as GdriveConfig;
      expect(cfg.refreshToken).not.toBe(oldRefresh);
      expect(cfg.clientSecret).toBe(newSecret);
      expect(cfg.clientId).toBe(first.clientId);
      const t = await storedTokens(first.id);
      expect(t).toMatchObject({ refreshToken: cfg.refreshToken, origin: await tokenOrigin(cfg.refreshToken) });
      expect((await tokenRow(first.id))!.reconnect).toBeNull();
      const shown = await listed(first.id);
      expect(shown.auth).toBe("ok");
      expect(shown.reconnectReason).toBeUndefined();
      // The run was not touched.
      expect((await env.DB.prepare("SELECT status FROM runs WHERE id = ?").bind(runId).first<{ status: string }>())!.status).toBe("transferring");
    } finally {
      await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
    }
  });

  it("reconnect with another account → account_mismatch and the stored tokens are unchanged", async () => {
    for (const [type, remote] of [
      ["gdrive", (c: { clientId: string; clientSecret: string }) => driveConfig(c, { accountId: "another-permission-id" })],
      ["onedrive", (c: { clientId: string; clientSecret: string }) => graphConfig(c, { driveId: "0123456789abcdef" })],
      // Dropbox plan Task 7: `account_id` is the account; another one is refused.
      ["dropbox", (c: { clientId: string; clientSecret: string }) => dropboxConfig(c, { accountId: "dbid:AAAnotherFakeAccount000000000000000000" })],
    ] as const) {
      const client = newClient(`mismatch-${type}`);
      const seeded = await seededRemote(remote(client));
      const config = await sealedConfig(seeded.id);
      const a = await start({ remoteId: seeded.id });
      const r = await finish(type, a, client);
      expect(r, type).toMatchObject({ status: 303, error: "account_mismatch", connected: null });
      expect((await tokenRow(seeded.id))!.token_sealed, type).toBe(seeded.tokenSealed);
      expect(await sealedConfig(seeded.id), type).toBe(config);
      expect((await auditOf(seeded.id)).map((x) => x.action), type).not.toContain("remote.reconnect");
    }
  });

  it("(final review A M5) a reconnect whose draft's client id is not the stored one → oauth_error=state; nothing is written", async () => {
    for (const [type, remote] of [
      ["gdrive", (c: { clientId: string; clientSecret: string }) => driveConfig(c)],
      ["onedrive", (c: { clientId: string; clientSecret: string }) => graphConfig(c)],
      ["dropbox", (c: { clientId: string; clientSecret: string }) => dropboxConfig(c)],
    ] as const) {
      const client = newClient(`client-${type}`);
      const seeded = await seededRemote(remote(client));
      const keys = await getAppKeys(env);
      const a = await start({ remoteId: seeded.id });
      expect(a.clientId, type).toBe(client.clientId);
      // The stored client id changes between start and callback (no route does this today).
      const before = await loadRemote(env.DB, keys, seeded.id);
      const other = newClient(`client-other-${type}`);
      await updateRemote(
        env.DB,
        keys,
        seeded.id,
        seeded.name,
        { ...before, config: { ...before.config, clientId: other.clientId } } as RemoteConfig,
        ACTOR,
      );
      const config = await sealedConfig(seeded.id);
      const r = await finish(type, a, client);
      expect(r, type).toMatchObject({ status: 303, error: "state", connected: null });
      expect(await sealedConfig(seeded.id), type).toBe(config);
      expect((await tokenRow(seeded.id))!.token_sealed, type).toBe(seeded.tokenSealed);
      expect((await auditOf(seeded.id)).map((x) => x.action), type).not.toContain("remote.reconnect");
    }
  });

  it("(Task 7 review I-1) a pCloud reconnect whose draft's client id is not the stored one → oauth_error=state; nothing is written (R20)", async () => {
    const remote = await connectPcloud("client-pcloud");
    const keys = await getAppKeys(env);
    const tokenSealed = (await tokenRow(remote.id))!.token_sealed;
    const a = await start({ remoteId: remote.id });
    expect(a.clientId).toBe(remote.clientId);
    // The stored client id changes between start and callback (no route does this today).
    const before = await loadRemote(env.DB, keys, remote.id);
    const other = newClient("client-other-pcloud");
    await updateRemote(env.DB, keys, remote.id, remote.name, { ...before, config: { ...before.config, clientId: other.clientId } } as RemoteConfig, ACTOR);
    const config = await sealedConfig(remote.id);
    // The same account in the same region: only the client id differs.
    const r = await finishPcloud(a, remote, { region: "us", userid: remote.userid });
    expect(r).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await sealedConfig(remote.id)).toBe(config);
    expect((await tokenRow(remote.id))!.token_sealed).toBe(tokenSealed);
    expect((await auditOf(remote.id)).map((x) => x.action)).not.toContain("remote.reconnect");
  });

  it("a remote deleted between start and callback of its reconnect → oauth_error=remote_gone and no remote is created", async () => {
    const first = await connect("gdrive", "gone");
    const a = await start({ remoteId: first.id });
    const del = await api("DELETE", `/api/remotes/${first.id}`);
    expect(del.status, del.text).toBe(204);
    const r = await finish("gdrive", a, first);
    expect(r).toMatchObject({ status: 303, error: "remote_gone", connected: null });
    // Nothing was written back: no remote under its id or name, no token row.
    expect(await sealedConfig(first.id)).toBeNull();
    expect(await tokenRow(first.id)).toBeNull();
    expect(await remotesNamed(first.name)).toBe(0);
  });

  it("a reconnect that races an encodeNames flip keeps the flipped option and stores the new tokens", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const first = await connect(type, `race-flip-${type}`);
      const keys = await getAppKeys(env);
      const oldRefresh = ((await loadRemote(env.DB, keys, first.id)).config as { refreshToken: string }).refreshToken;
      const a = await start({ remoteId: first.id });
      let writes = 0;
      // Asserted after the callback: an expect() failing inside the hook would surface as the
      // callback's own failure (an "internal" redirect), not as this test's message.
      const puts: { status: number; text: string }[] = [];
      const db = hookedDb(env.DB, {
        // The reconnect's batch (config, audit, token row): a PUT flips the option just before the first.
        beforeBatch: async (size) => {
          if (size !== 3 || ++writes > 1) return;
          const put = await api("PUT", `/api/remotes/${first.id}`, { name: first.name, config: { encodeNames: true } });
          puts.push({ status: put.status, text: put.text });
        },
      });
      const r = await finishWith(db, type, a, first);
      expect(puts.map((p) => p.status), puts.map((p) => p.text).join("\n")).toEqual([200]);
      expect(r, type).toMatchObject({ status: 303, connected: first.id, error: null });
      expect(writes, type).toBe(2); // the lost compare-and-set, then the write onto the flipped config
      const after = (await loadRemote(env.DB, keys, first.id)).config as unknown as Record<string, unknown>;
      expect(after.encodeNames, type).toBe(true);
      expect(after.clientSecret, type).toBe(first.clientSecret);
      expect(after.refreshToken, type).not.toBe(oldRefresh);
      expect((await storedTokens(first.id))?.refreshToken, type).toBe(after.refreshToken);
      expect((await listed(first.id)).config, type).toMatchObject({ encodeNames: true });
      expect((await auditOf(first.id)).map((x) => x.action).slice(-2), type).toEqual(["remote.update", "remote.reconnect"]);
    }
  });

  it("a reconnect whose compare-and-set is lost writes no token row for the lost attempt", async () => {
    const keys = await getAppKeys(env);
    const edit = (s: RemoteConfig) => ({ ...s, config: { ...s.config, refreshToken: "rt-race-new" } }) as RemoteConfig;
    const tokensOf = (id: string) => async () => {
      const expiresAt = Date.now() + 3600_000;
      const t = { accessToken: "at-race-new", refreshToken: "rt-race-new", expiresAt, origin: await tokenOrigin("rt-race-new") };
      return { sealed: await sealTokens(keys, id, t), expiresAt, refreshExpiresAt: null };
    };

    // One lost attempt: the second still finds the token row as seeded, then writes the config and the tokens.
    const once = await seededRemote(driveConfig(newClient("race-lost")));
    const seen: (string | null)[] = [];
    const db = hookedDb(env.DB, {
      beforeBatch: async () => {
        seen.push((await tokenRow(once.id))!.token_sealed);
        if (seen.length === 1) await reseal(once.id);
      },
    });
    await reconnectRemote(db, keys, once.id, edit, tokensOf(once.id), ACTOR);
    expect(seen).toEqual([once.tokenSealed, once.tokenSealed]);
    expect(((await loadRemote(env.DB, keys, once.id)).config as GdriveConfig).refreshToken).toBe("rt-race-new");
    expect((await storedTokens(once.id))?.refreshToken).toBe("rt-race-new");
    expect((await auditOf(once.id)).filter((x) => x.action === "remote.reconnect")).toHaveLength(1);

    // Every attempt lost: 409 conflict after three, and neither the config nor the token row is written.
    const lost = await seededRemote(driveConfig(newClient("race-lost-all")));
    const before = await loadRemote(env.DB, keys, lost.id);
    let tries = 0;
    const always = hookedDb(env.DB, {
      beforeBatch: async () => {
        tries++;
        await reseal(lost.id);
      },
    });
    await expect(reconnectRemote(always, keys, lost.id, edit, tokensOf(lost.id), ACTOR)).rejects.toMatchObject({
      status: 409,
      code: "conflict",
    });
    expect(tries).toBe(3);
    expect((await tokenRow(lost.id))!.token_sealed).toBe(lost.tokenSealed);
    expect(await loadRemote(env.DB, keys, lost.id)).toEqual(before);
    expect((await auditOf(lost.id)).map((x) => x.action)).not.toContain("remote.reconnect");
  });

  it("(final review, A13) a reconnect whose every compare-and-set is lost → oauth_error=conflict, not internal; nothing is written", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const first = await connect(type, `race-conflict-${type}`);
      const keys = await getAppKeys(env);
      const before = await loadRemote(env.DB, keys, first.id);
      const tokenBefore = (await tokenRow(first.id))!.token_sealed;
      const a = await start({ remoteId: first.id });
      let tries = 0;
      const db = hookedDb(env.DB, {
        // The reconnect's batch (config, audit, token row): before each, another writer stores the
        // same settings again (a new sealed value), so every compare-and-set is lost.
        beforeBatch: async (size) => {
          if (size !== 3) return;
          tries++;
          await reseal(first.id);
        },
      });
      const r = await finishWith(db, type, a, first);
      expect(r, type).toMatchObject({ status: 303, error: "conflict", connected: null });
      expect(tries, type).toBe(3);
      expect(await loadRemote(env.DB, keys, first.id), type).toEqual(before);
      expect((await tokenRow(first.id))!.token_sealed, type).toBe(tokenBefore);
      expect((await auditOf(first.id)).map((x) => x.action), type).not.toContain("remote.reconnect");
    }
  });

  it("a reconnect of a remote deleted meanwhile still answers remote_gone", async () => {
    const first = await connect("onedrive", "race-gone");
    const a = await start({ remoteId: first.id });
    let deletes = 0;
    const statuses: number[] = [];
    const db = hookedDb(env.DB, {
      // Deleted between the reconnect's read and its write (asserted after the callback).
      beforeBatch: async (size) => {
        if (size !== 3 || ++deletes > 1) return;
        statuses.push((await api("DELETE", `/api/remotes/${first.id}`)).status);
      },
    });
    const r = await finishWith(db, "onedrive", a, first);
    expect(statuses).toEqual([204]);
    expect(r).toMatchObject({ status: 303, error: "remote_gone", connected: null });
    expect(deletes).toBe(1);
    expect(await sealedConfig(first.id)).toBeNull();
    expect(await tokenRow(first.id)).toBeNull();
    expect(await remotesNamed(first.name)).toBe(0);
    expect((await auditOf(first.id)).map((x) => x.action)).not.toContain("remote.reconnect");
  });
});

describe("the encodeNames option of an OAuth remote", () => {
  /** A job reading from and writing to `remoteId`, with `entries` index rows and one file_versions row. */
  async function jobOn(remoteId: string, entries = 2): Promise<string> {
    const jobId = crypto.randomUUID();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by, created_at, updated_at)
       VALUES (?, ?, ?, '', ?, '', 'plain', 'migrate', ?, ?, ?)`,
    )
      .bind(jobId, `t9 ${unique("enc-job")}`, remoteId, remoteId, ACTOR, now, now)
      .run();
    const stmts = Array.from({ length: entries }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
         VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
      ).bind(jobId, `f${i}`, `f${i}`),
    );
    stmts.push(
      env.DB.prepare(
        `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, reason, created_at, run_id)
         VALUES (?, 'f0', 'f0', '.ecs-versions/f0', 1, 'replaced', 1, 'earlier-run')`,
      ).bind(jobId),
    );
    await env.DB.batch(stmts);
    return jobId;
  }

  const rows = async (table: "index_entries" | "file_versions", jobId: string) =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE job_id = ?`).bind(jobId).first<{ n: number }>())!.n;

  const storedOption = async (id: string): Promise<unknown> =>
    ((await loadRemote(env.DB, await getAppKeys(env), id)).config as unknown as Record<string, unknown>).encodeNames;

  it("connect with encodeNames true stores it", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const client = newClient(`enc-on-${type}`);
      const a = await start({ type, name: `t9 ${unique(`enc-on-${type}`)}`, config: { ...client, encodeNames: true } });
      const r = await finish(type, a, client);
      expect(r.error, type).toBeNull();
      expect(await storedOption(r.connected!), type).toBe(true);
      expect((await listed(r.connected!)).config, type).toMatchObject({ encodeNames: true });
    }
  });

  it("connect without it stores false", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const { id } = await connect(type, `enc-off-${type}`);
      const config = (await loadRemote(env.DB, await getAppKeys(env), id)).config as unknown as Record<string, unknown>;
      expect(Object.hasOwn(config, "encodeNames"), type).toBe(true);
      expect(config.encodeNames, type).toBe(false);
      expect((await listed(id)).config, type).toMatchObject({ encodeNames: false });
    }
  });

  it("PUT config.encodeNames flips it and clears the index (the version rows stay)", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const first = await connect(type, `enc-flip-${type}`);
      const keys = await getAppKeys(env);
      const before = (await loadRemote(env.DB, keys, first.id)).config as unknown as Record<string, unknown>;
      const jobId = await jobOn(first.id);

      // The same value again changes no location: the index stays.
      const same = await api("PUT", `/api/remotes/${first.id}`, { name: first.name, config: { encodeNames: false } });
      expect(same.status, same.text).toBe(200);
      expect([await rows("index_entries", jobId), await rows("file_versions", jobId)], type).toEqual([2, 1]);

      const on = await api("PUT", `/api/remotes/${first.id}`, { name: first.name, config: { encodeNames: true, clientId: "evil" } });
      expect(on.status, on.text).toBe(200);
      // Final review I-3, ruling (a): the index is cleared, the version rows are kept.
      expect([await rows("index_entries", jobId), await rows("file_versions", jobId)], type).toEqual([0, 1]);
      expect((await listed(first.id)).config, type).toMatchObject({ encodeNames: true });
      // Every other field is the stored one: the option is all that changed.
      const after = (await loadRemote(env.DB, keys, first.id)).config as unknown as Record<string, unknown>;
      expect(after, type).toEqual({ ...before, encodeNames: true });
      expect((await auditOf(first.id)).map((x) => x.action), type).toContain("remote.update");

      // Turning it off again clears the index again.
      const again = await jobOn(first.id);
      const off = await api("PUT", `/api/remotes/${first.id}`, { name: first.name, config: { encodeNames: false } });
      expect(off.status, off.text).toBe(200);
      expect([await rows("index_entries", again), await rows("file_versions", again)], type).toEqual([0, 1]);
      expect(await storedOption(first.id), type).toBe(false);
    }
  });

  it("(final review) PUT with the stored encodeNames is a rename: no 409 run_active while a job using the remote runs", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const first = await connect(type, `enc-same-${type}`);
      const jobId = await jobOn(first.id);
      const sealed = await sealedConfig(first.id);
      const runId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
      )
        .bind(runId, jobId, ACTOR, Date.now())
        .run();
      try {
        const newName = `t9 ${unique(`enc-same-renamed-${type}`)}`;
        const same = await api("PUT", `/api/remotes/${first.id}`, { name: newName, config: { encodeNames: false } });
        expect(same.status, same.text).toBe(200);
        expect(await sealedConfig(first.id), type).toBe(sealed);
        expect((await listed(first.id)).name, type).toBe(newName);
        expect([await rows("index_entries", jobId), await rows("file_versions", jobId)], type).toEqual([2, 1]);
        // A real flip still waits for the run.
        const flip = await api<{ error: { code: string } }>("PUT", `/api/remotes/${first.id}`, {
          name: newName,
          config: { encodeNames: true },
        });
        expect(flip.status, flip.text).toBe(409);
        expect(flip.json.error.code, type).toBe("run_active");
        expect(await storedOption(first.id), type).toBe(false);
      } finally {
        await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
      }
    }
  });

  it("PUT with the name only changes nothing else", async () => {
    const client = newClient("enc-name");
    const a = await start({ type: "gdrive", name: `t9 ${unique("enc-name")}`, config: { ...client, encodeNames: true } });
    const id = (await finish("gdrive", a, client)).connected!;
    const jobId = await jobOn(id);
    const sealed = await sealedConfig(id);
    const newName = `t9 ${unique("enc-renamed")}`;
    for (const body of [{ name: newName }, { name: newName, config: { clientId: "evil", refreshToken: "evil" } }, { name: newName, config: "x" }]) {
      const res = await api("PUT", `/api/remotes/${id}`, body);
      expect(res.status, res.text).toBe(200);
      expect(await sealedConfig(id), JSON.stringify(body)).toBe(sealed);
    }
    expect([await rows("index_entries", jobId), await rows("file_versions", jobId)]).toEqual([2, 1]);
    expect(await listed(id)).toMatchObject({ name: newName, config: { encodeNames: true } });
  });

  it("reconnect keeps the option", async () => {
    const client = newClient("enc-reconnect");
    const a = await start({ type: "gdrive", name: `t9 ${unique("enc-reconnect")}`, config: { ...client, encodeNames: true } });
    const id = (await finish("gdrive", a, client)).connected!;
    // A reconnect ignores a sent encodeNames.
    const again = await start({ remoteId: id, config: { encodeNames: false } });
    const r = await finish("gdrive", again, client);
    expect(r).toMatchObject({ connected: id, error: null });
    expect(await storedOption(id)).toBe(true);

    // A remote stored before the option existed stays without it (off).
    const legacyClient = newClient("enc-legacy");
    const seeded = await seededRemote(graphConfig(legacyClient));
    const b = await start({ remoteId: seeded.id });
    expect((await finish("onedrive", b, legacyClient)).error).toBeNull();
    expect(await storedOption(seeded.id)).toBeUndefined();
    expect((await listed(seeded.id)).config).toMatchObject({ encodeNames: false });
  });

  it("PUT config.encodeNames: 'x' → 400 invalid_config", async () => {
    const first = await connect("onedrive", "enc-bad");
    const jobId = await jobOn(first.id);
    const sealed = await sealedConfig(first.id);
    for (const encodeNames of ["x", 1, null]) {
      const res = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${first.id}`, {
        name: first.name,
        config: { encodeNames },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message: "encodeNames must be true or false" });
    }
    expect(await sealedConfig(first.id)).toBe(sealed);
    expect(await rows("index_entries", jobId)).toBe(2);

    // The connect form is checked the same way, before anything is stored.
    const client = newClient("enc-bad-start");
    const start400 = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, {
      body: { type: "gdrive", name: `t9 ${unique("enc-bad-start")}`, config: { ...client, encodeNames: "yes" } },
    });
    expect(start400.status, start400.text).toBe(400);
    expect(start400.json.error).toEqual({ code: "invalid_config", message: "encodeNames must be true or false" });
  });

  it("PUT config.encodeNames on a remote whose stored settings do not open → 409 remote_credentials_unreadable, nothing written", async () => {
    const victim = await connect("gdrive", "enc-unreadable");
    const donor = await connect("gdrive", "enc-donor");
    await env.DB.prepare("UPDATE remotes SET config_sealed = (SELECT config_sealed FROM remotes WHERE id = ?) WHERE id = ?")
      .bind(donor.id, victim.id)
      .run();
    const sealed = await sealedConfig(victim.id);
    const res = await api<{ error: { code: string } }>("PUT", `/api/remotes/${victim.id}`, { name: victim.name, config: { encodeNames: true } });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("remote_credentials_unreadable");
    expect(await sealedConfig(victim.id)).toBe(sealed);
  });
});

// Dropbox plan Task 7: connect and reconnect of a Dropbox remote (the Task 4 gate tests, which
// refused both, became these). Identity from `users/get_current_account` on the routed Dropbox
// fake; the token endpoint is the routed fake token endpoint's `/oauth2/token` path.
describe("Dropbox connect and reconnect (Dropbox plan Task 7)", () => {
  const stateCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states").first<{ n: number }>())!.n;

  const tokenRowOf = (remoteId: string) =>
    env.DB.prepare("SELECT token_sealed, refresh_expires_at, connected_at, reconnect, reconnect_at FROM oauth_tokens WHERE remote_id = ?")
      .bind(remoteId)
      .first<{ token_sealed: string | null; refresh_expires_at: number | null; connected_at: number | null; reconnect: string | null; reconnect_at: number | null }>();

  /** The callback served by `app.fetch` in this isolate, so spies on `fetch` and `console` see it. */
  async function callbackHere(type: OAuthKind, query: Record<string, string>) {
    const req = await authedRequest(`${APP}/api/oauth/callback/${type}?${new URLSearchParams(query)}`, { redirect: "manual" });
    const res = await app.fetch(req, env);
    await res.text();
    const location = res.headers.get("location");
    const params = location === null ? null : new URL(location, APP).searchParams;
    return { status: res.status, location, connected: params?.get("connected") ?? null, error: params?.get("oauth_error") ?? null };
  }

  /** Registers `a`'s code at the fake token endpoint (as `finish` does), then `callbackHere`. */
  async function finishHere(type: OAuthKind, a: Authorize, client: { clientSecret: string }) {
    const code = `code-${unique("c")}`;
    await oauthFake.code({ code, clientId: a.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope(type) });
    return callbackHere(type, { state: a.state, code });
  }

  /** While `body` runs (in this isolate), the 200 JSON answers of `host` + `path` are rewritten by `edit`. */
  async function rewriting<T>(host: string, path: string, edit: (b: Record<string, unknown>) => void, body: () => Promise<T>): Promise<T> {
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const res = await real(req);
      const url = new URL(req.url);
      if (url.hostname !== host || url.pathname !== path || res.status !== 200) return res;
      const b = (await res.json()) as Record<string, unknown>;
      edit(b);
      return Response.json(b);
    });
    try {
      return await body();
    } finally {
      spy.mockRestore();
    }
  }

  /** One fault at the fake token endpoint's paths under `/oauth2/token` (Dropbox's), for `clientId` only. */
  async function tokenFault(clientId: string, status: number, error?: string): Promise<void> {
    const res = await fetch(`${OAUTH_CONTROL}/__fault`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "POST", pathPrefix: "/oauth2/token", status, count: 1, clientId, ...(error === undefined ? {} : { error }) }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(204);
  }

  /** The "oauth exchange failed" lines `console.warn` got while `body` ran. */
  async function exchangeLines(body: () => Promise<void>): Promise<unknown[][]> {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await body();
      return spy.mock.calls.filter((args) => args[0] === "oauth exchange failed").map((args) => [...args]);
    } finally {
      spy.mockRestore();
    }
  }

  it("start → callback creates a Dropbox remote: the account from users/get_current_account, a token row without an expiry, no secret in any answer", async () => {
    const client = newClient("dbx-connect");
    const name = `t9 ${unique("dbx-connect")}`;
    const started = Date.now();
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body: { type: "dropbox", name, config: client } });
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["authorizeUrl"]);
    expect(res.text).not.toContain(client.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    const q = a.url.searchParams;
    expect(a.clientId).toBe(client.clientId);
    expect(a.redirectUri).toBe(`${APP}/api/oauth/callback/dropbox`);
    expect(q.get("response_type")).toBe("code");
    expect(q.get("token_access_type")).toBe("offline");
    expect(q.get("force_reapprove")).toBe("true");
    expect(q.get("scope")).toBe(DROPBOX_GRANTED);
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(a.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("prompt")).toBeNull();
    expect(q.get("client_secret")).toBeNull();
    expect(a.url.toString()).not.toContain(client.clientSecret);
    expect(await stateRow(a.state)).toMatchObject({ provider: "dropbox", actor: ACTOR });

    const before = Date.now();
    const r = await finish("dropbox", a, client);
    const after = Date.now();
    expect(r.status).toBe(303);
    expect(r.body).toBe("");
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;
    expect(id).toMatch(UUID);

    const keys = await getAppKeys(env);
    const remote = await loadRemote(env.DB, keys, id);
    expect(remote.type).toBe("dropbox");
    const cfg = remote.config as DropboxConfig;
    // No encodeNames (Dropbox has no name set) and no team (the fake's account is a personal one).
    expect(cfg).toEqual({
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      refreshToken: expect.stringMatching(/^rt-/),
      accountId: DROPBOX_ACCOUNT_ID,
      account: DROPBOX_EMAIL,
    });
    expect(Object.keys(cfg).sort()).toEqual(["account", "accountId", "clientId", "clientSecret", "refreshToken"]);
    expect(await sealedConfig(id)).not.toContain(client.clientSecret);

    // The token row: sealed, no refresh expiry (a Dropbox refresh token lasts until revoked), the connect time.
    const row = (await tokenRowOf(id))!;
    expect(row).toMatchObject({ refresh_expires_at: null, reconnect: null, reconnect_at: null });
    expect(row.token_sealed).not.toBeNull();
    expect(row.connected_at).toBeGreaterThanOrEqual(before);
    expect(row.connected_at).toBeLessThanOrEqual(after);
    const t = await storedTokens(id);
    expect(t).toMatchObject({ accessToken: expect.stringMatching(/^at-/), refreshToken: cfg.refreshToken, origin: await tokenOrigin(cfg.refreshToken) });

    const audit = await env.DB.prepare("SELECT action, actor, target FROM audit WHERE action = 'oauth.start' AND at >= ? ORDER BY id DESC LIMIT 1")
      .bind(started)
      .first<{ action: string; actor: string; target: string | null }>();
    expect(audit).toEqual({ action: "oauth.start", actor: ACTOR, target: null });
    expect(await auditOf(id)).toEqual([{ action: "remote.connect", actor: ACTOR }]);
    const { results: rows } = await env.DB.prepare("SELECT * FROM audit WHERE target = ?").bind(id).all();
    for (const value of rows.flatMap((x) => Object.values(x))) {
      for (const secret of [client.clientSecret, cfg.refreshToken, t!.accessToken]) expect(String(value)).not.toContain(secret);
    }

    const shown = await listed(id);
    expect(shown).toMatchObject({
      name,
      type: "dropbox",
      config: { clientId: client.clientId, account: DROPBOX_EMAIL, clientSecret: null, refreshToken: null },
      auth: "ok",
    });
    expect(Object.keys(shown.config!).sort()).toEqual(["account", "clientId", "clientSecret", "refreshToken"]);
    // No expiry line: the access has no reported end.
    expect((shown as { accessExpiresAt?: number | null }).accessExpiresAt).toBeNull();
    const all = await api("GET", "/api/remotes");
    for (const secret of [client.clientSecret, cfg.refreshToken, t!.accessToken]) {
      expect(all.text).not.toContain(secret);
      expect(r.location).not.toContain(secret);
    }
  });

  it("the refresh lifetime the fake would report elsewhere is never sent by Dropbox: refresh_expires_at stays NULL on connect and reconnect", async () => {
    const client = newClient("dbx-lifetime");
    const res = await fetch(`${OAUTH_CONTROL}/__refresh_lifetime`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientId: client.clientId, refreshLifetimeSec: 604800 }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(204);
    const a = await start({ type: "dropbox", name: `t9 ${unique("dbx-lifetime")}`, config: client });
    const r = await finish("dropbox", a, client);
    expect(r.error, r.location ?? "").toBeNull();
    expect((await tokenRowOf(r.connected!))!.refresh_expires_at).toBeNull();
    const b = await start({ remoteId: r.connected! });
    const from = Date.now();
    expect(await finish("dropbox", b, client)).toMatchObject({ connected: r.connected, error: null });
    const row = (await tokenRowOf(r.connected!))!;
    expect(row.refresh_expires_at).toBeNull();
    expect(row.connected_at).toBeGreaterThanOrEqual(from);
  });

  it("the Dropbox form takes no encodeNames: true and no tenant: 400 invalid_config, no state row, nothing echoed; encodeNames false and an empty tenant are accepted", async () => {
    const client = newClient("dbx-form");
    const before = await stateCount();
    for (const [config, message] of [
      [{ ...client, encodeNames: true }, "encodeNames is not available for Dropbox"],
      [{ ...client, tenant: "common" }, "tenant is not used by Dropbox"],
    ] as const) {
      const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, {
        body: { type: "dropbox", name: `t9 ${unique("dbx-form")}`, config },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message });
      expect(res.text).not.toContain(client.clientSecret);
    }
    expect(await stateCount()).toBe(before);
    const a = await start({ type: "dropbox", name: `t9 ${unique("dbx-form-ok")}`, config: { ...client, encodeNames: false, tenant: "" } });
    expect(a.url.hostname).toBe("www.dropbox.com");
  });

  it("(re-review I3) a failed exchange logs exactly one line, for every provider: the provider, the status, a code-shaped OAuth error or `other`; never a secret, the code, the client id or a description", async () => {
    /** Starts a connect of `type`; `arm` readies the failure and returns the code the callback sends. */
    async function failedExchange(
      type: OAuthKind,
      arm: (client: { clientId: string; clientSecret: string }, a: Authorize) => Promise<string>,
      want: { status: number; error: string },
    ): Promise<void> {
      const client = newClient(`log-${type}`);
      const name = `t9 ${unique(`log-${type}`)}`;
      const a = await start({ type, name, config: client });
      let code = "";
      let error: string | null = null;
      const lines = await exchangeLines(async () => {
        code = await arm(client, a);
        error = (await callbackHere(type, { state: a.state, code })).error;
      });
      const label = `${type} ${want.status} ${want.error}`;
      expect(error, label).toBe("exchange");
      // The whole line is pinned: no other value (the verifier, the redirect URI) can be in it.
      expect(lines, label).toEqual([["oauth exchange failed", { provider: type, status: want.status, error: want.error }]]);
      const text = JSON.stringify(lines);
      // "fake:" starts every description the fake token endpoint sends; the other two are the texts of the cases below.
      for (const s of [client.clientSecret, client.clientId, code, a.state, "fake:", "Invalid client_id", "thing happened"]) {
        expect(text, label).not.toContain(s);
      }
      expect(await remotesNamed(name), label).toBe(0);
    }

    const unknownCode = async () => `code-${unique("unknown")}`;
    // Dropbox's answer to a wrong app secret: 400, the description inside `error` ("invalid_client: Invalid client_id or client_secret").
    await failedExchange(
      "dropbox",
      async (client, a) => {
        const code = `code-${unique("c")}`;
        await oauthFake.code({ code, clientId: client.clientId, clientSecret: `${client.clientSecret}-other`, redirectUri: a.redirectUri, challenge: a.challenge, scope: DROPBOX_GRANTED });
        return code;
      },
      { status: 400, error: "invalid_client" },
    );
    // A code the endpoint does not know.
    await failedExchange("dropbox", unknownCode, { status: 400, error: "invalid_grant" });
    // A 5xx: the status alone, the body is not read.
    await failedExchange(
      "dropbox",
      async (client) => {
        await tokenFault(client.clientId, 500);
        return unknownCode();
      },
      { status: 500, error: "other" },
    );
    // An `error` that is free text (spaces), and one that is a code but not lower-case letters and "_".
    for (const text of ["bad thing happened", "Server.Busy"]) {
      await failedExchange(
        "dropbox",
        async (client) => {
          await tokenFault(client.clientId, 400, text);
          return unknownCode();
        },
        { status: 400, error: "other" },
      );
    }
    // The same line for the other providers.
    await failedExchange("gdrive", unknownCode, { status: 400, error: "invalid_grant" });
    await failedExchange("onedrive", unknownCode, { status: 400, error: "invalid_grant" });
  });

  it("a token answer without every Dropbox scope → scope_missing; without a refresh token → no_refresh_token; nothing is created", async () => {
    const client = newClient("dbx-scope");
    const nameA = `t9 ${unique("dbx-scope")}`;
    const a = await start({ type: "dropbox", name: nameA, config: client });
    // The app's permissions lack files.content.write.
    const r = await finish("dropbox", a, client, { scope: "account_info.read files.metadata.read files.content.read" });
    expect(r).toMatchObject({ status: 303, error: "scope_missing", connected: null });
    expect(await remotesNamed(nameA)).toBe(0);

    // The fake always issues a refresh token (token_access_type=offline), so it is taken out here.
    const nameB = `t9 ${unique("dbx-norefresh")}`;
    const b = await start({ type: "dropbox", name: nameB, config: client });
    const rb = await rewriting(
      "api.dropboxapi.com",
      "/oauth2/token",
      (body) => {
        delete body.refresh_token;
      },
      () => finishHere("dropbox", b, client),
    );
    expect(rb.status).toBe(303);
    expect(rb.location).toMatch(/^\/remotes\?oauth_error=no_refresh_token&retry=[A-Za-z0-9_-]{43}$/);
    expect(await remotesNamed(nameB)).toBe(0);
  });

  it("a team member's account (root_info names a team root) is stored and listed with team: true", async () => {
    const client = newClient("dbx-team");
    const a = await start({ type: "dropbox", name: `t9 ${unique("dbx-team")}`, config: client });
    const r = await rewriting(
      "api.dropboxapi.com",
      "/2/users/get_current_account",
      (b) => {
        b.root_info = { ".tag": "team", root_namespace_id: "7000000001", home_namespace_id: "7000000002", home_path: "/Fake User" };
      },
      () => finishHere("dropbox", a, client),
    );
    expect(r.error, r.location ?? "").toBeNull();
    const cfg = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as DropboxConfig;
    expect(cfg).toMatchObject({ accountId: DROPBOX_ACCOUNT_ID, account: DROPBOX_EMAIL, team: true });
    const shown = await listed(r.connected!);
    expect(shown.config).toMatchObject({ account: DROPBOX_EMAIL, team: true, clientSecret: null, refreshToken: null });
    expect(Object.keys(shown.config!).sort()).toEqual(["account", "clientId", "clientSecret", "refreshToken", "team"]);
  });

  it("a users/get_current_account answer without its account_id or email → oauth_error=provider; nothing is created", async () => {
    const client = newClient("dbx-who");
    for (const field of ["account_id", "email"]) {
      const name = `t9 ${unique("dbx-who")}`;
      const a = await start({ type: "dropbox", name, config: client });
      const r = await rewriting(
        "api.dropboxapi.com",
        "/2/users/get_current_account",
        (b) => {
          delete b[field];
        },
        () => finishHere("dropbox", a, client),
      );
      expect(r, field).toMatchObject({ status: 303, error: "provider", connected: null });
      expect(await remotesNamed(name), field).toBe(0);
    }
  });

  it("reconnect of the same account with a new app secret: tokens replaced, the shown email updated, refresh_expires_at still NULL", async () => {
    const client = newClient("dbx-re");
    const remote = dropboxConfig(client);
    const oldRefresh = (remote.config as DropboxConfig).refreshToken;
    const seeded = await seededRemote(remote);
    const newSecret = `t9-rotated-${unique("s")}-NeverLeak`;
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, {
      body: { remoteId: seeded.id, config: { clientSecret: newSecret } },
    });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(newSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(a.clientId).toBe(client.clientId);
    expect(a.redirectUri).toBe(`${APP}/api/oauth/callback/dropbox`);
    const from = Date.now();
    const r = await finish("dropbox", a, { clientSecret: newSecret });
    expect(r).toMatchObject({ status: 303, connected: seeded.id, error: null });

    const cfg = (await loadRemote(env.DB, await getAppKeys(env), seeded.id)).config as DropboxConfig;
    expect(cfg).toEqual({
      clientId: client.clientId,
      clientSecret: newSecret,
      refreshToken: expect.stringMatching(/^rt-/),
      accountId: DROPBOX_ACCOUNT_ID,
      account: DROPBOX_EMAIL,
    });
    expect(cfg.refreshToken).not.toBe(oldRefresh);
    expect(await storedTokens(seeded.id)).toMatchObject({ refreshToken: cfg.refreshToken, origin: await tokenOrigin(cfg.refreshToken) });
    const row = (await tokenRowOf(seeded.id))!;
    expect(row).toMatchObject({ refresh_expires_at: null, reconnect: null });
    expect(row.token_sealed).not.toBe(seeded.tokenSealed);
    expect(row.connected_at).toBeGreaterThanOrEqual(from);
    expect((await listed(seeded.id)).config).toMatchObject({ account: DROPBOX_EMAIL });
    expect(await auditOf(seeded.id)).toEqual([
      { action: "remote.connect", actor: ACTOR },
      { action: "oauth.start", actor: ACTOR },
      { action: "remote.reconnect", actor: ACTOR },
    ]);
  });

  it("the Dropbox callback is reachable as a cross-site navigation; a Dropbox state on another provider's callback → oauth_error=state", async () => {
    const client = newClient("dbx-cross");
    const a = await start({ type: "dropbox", name: `t9 ${unique("dbx-cross")}`, config: client });
    const r = await finish("dropbox", a, client, { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } });
    expect(r.status).toBe(303);
    expect(r.connected).toMatch(UUID);

    const name = `t9 ${unique("dbx-wrong-callback")}`;
    const b = await start({ type: "dropbox", name, config: client });
    const code = `code-${unique("c")}`;
    await oauthFake.code({ code, clientId: b.clientId, clientSecret: client.clientSecret, redirectUri: b.redirectUri, challenge: b.challenge, scope: DROPBOX_GRANTED });
    expect(await callback("gdrive", { state: b.state, code })).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await remotesNamed(name)).toBe(0);
  });

  it("(review M4) a Google Drive state on the Dropbox callback → oauth_error=state; nothing is created", async () => {
    const client = newClient("dbx-other-state");
    const name = `t9 ${unique("dbx-other-state")}`;
    const a = await start({ type: "gdrive", name, config: client });
    const code = `code-${unique("c")}`;
    await oauthFake.code({ code, clientId: a.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope("gdrive") });
    expect(await callback("dropbox", { state: a.state, code })).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await remotesNamed(name)).toBe(0);
  });

  it("(review I1) PUT encodeNames: true on a Dropbox remote → 400 invalid_config, nothing written; false with a new name is a rename", async () => {
    const remote = await connect("dropbox", "dbx-put");
    const sealed = await sealedConfig(remote.id);
    const res = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${remote.id}`, {
      name: remote.name,
      config: { encodeNames: true },
    });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error).toEqual({ code: "invalid_config", message: "encodeNames is not available for Dropbox" });
    expect(await sealedConfig(remote.id)).toBe(sealed);
    const keys = await getAppKeys(env);
    expect(Object.keys((await loadRemote(env.DB, keys, remote.id)).config).sort()).toEqual(["account", "accountId", "clientId", "clientSecret", "refreshToken"]);

    const renamed = `t9 ${unique("dbx-put-renamed")}`;
    const ok = await api<{ id: string }>("PUT", `/api/remotes/${remote.id}`, { name: renamed, config: { encodeNames: false } });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toEqual({ id: remote.id });
    expect(await sealedConfig(remote.id)).toBe(sealed);
    expect(Object.keys((await loadRemote(env.DB, keys, remote.id)).config).sort()).toEqual(["account", "accountId", "clientId", "clientSecret", "refreshToken"]);
    const shown = await listed(remote.id);
    expect(shown.name).toBe(renamed);
    expect(Object.keys(shown.config!).sort()).toEqual(["account", "clientId", "clientSecret", "refreshToken"]);
  });

  it("(review M1) a reconnect sets team from the identity answer: on when the account is now a team member's, off again when it is not", async () => {
    const client = newClient("dbx-re-team");
    const seeded = await seededRemote(dropboxConfig(client));
    const keys = await getAppKeys(env);
    const teamRoot = (b: Record<string, unknown>) => {
      b.root_info = { ".tag": "team", root_namespace_id: "7000000001", home_namespace_id: "7000000002", home_path: "/Fake User" };
    };
    const a = await start({ remoteId: seeded.id });
    const r = await rewriting("api.dropboxapi.com", "/2/users/get_current_account", teamRoot, () => finishHere("dropbox", a, client));
    expect(r).toMatchObject({ connected: seeded.id, error: null });
    expect((await loadRemote(env.DB, keys, seeded.id)).config).toMatchObject({ accountId: DROPBOX_ACCOUNT_ID, team: true });
    expect((await listed(seeded.id)).config).toMatchObject({ team: true });

    const b = await start({ remoteId: seeded.id });
    expect(await finish("dropbox", b, client)).toMatchObject({ connected: seeded.id, error: null });
    const cfg = (await loadRemote(env.DB, keys, seeded.id)).config as DropboxConfig;
    expect("team" in cfg).toBe(false);
    expect(Object.keys((await listed(seeded.id)).config!).sort()).toEqual(["account", "clientId", "clientSecret", "refreshToken"]);
  });

  it("(review M2) the identity request is POST users/get_current_account with the body null, a JSON content type and the new access token; that token goes to no other host", async () => {
    const client = newClient("dbx-who-form");
    const a = await start({ type: "dropbox", name: `t9 ${unique("dbx-who-form")}`, config: client });
    const seen: { url: string; method: string; auth: string | null; contentType: string | null; body: string }[] = [];
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      seen.push({
        url: req.url,
        method: req.method,
        auth: req.headers.get("authorization"),
        contentType: req.headers.get("content-type"),
        body: await req.clone().text(),
      });
      return real(req);
    });
    const r = await (async () => {
      try {
        return await finishHere("dropbox", a, client);
      } finally {
        spy.mockRestore();
      }
    })();
    expect(r.error, r.location ?? "").toBeNull();
    const t = await storedTokens(r.connected!);
    expect(t).not.toBeNull();
    const bearer = `Bearer ${t!.accessToken}`;
    const accountUrl = "https://api.dropboxapi.com/2/users/get_current_account";
    expect(seen.filter((s) => s.url === accountUrl)).toEqual([
      { url: accountUrl, method: "POST", auth: bearer, contentType: "application/json", body: "null" },
    ]);
    for (const s of seen) {
      if (s.auth === bearer || s.body.includes(t!.accessToken)) expect(new URL(s.url).hostname, s.url).toBe("api.dropboxapi.com");
    }
    const hosts = seen.map((s) => new URL(s.url).hostname);
    expect(hosts).not.toContain("www.googleapis.com");
    expect(hosts).not.toContain("graph.microsoft.com");
  });

  it("(review M3) exchangeFailure: an error that is not a provider's is internal without a status; a provider error keeps its status and a code-shaped code only", () => {
    const secret = "t9-client-secret-NeverLeak";
    expect(exchangeFailure("dropbox", new Error(`boom ${secret}`))).toEqual({ provider: "dropbox", status: null, error: "internal" });
    expect(exchangeFailure("gdrive", secret)).toEqual({ provider: "gdrive", status: null, error: "internal" });
    expect(exchangeFailure("onedrive", new Fatal(`refused ${secret}`, { status: 400, code: "invalid_grant" }))).toEqual({
      provider: "onedrive",
      status: 400,
      error: "invalid_grant",
    });
    expect(exchangeFailure("dropbox", new Transient("dropbox token failed: network error"))).toEqual({ provider: "dropbox", status: null, error: "other" });
    for (const code of ["Invalid_Grant", "a".repeat(41), "invalid-grant", ""]) {
      expect(exchangeFailure("dropbox", new Fatal("refused", { status: 400, code })), code).toEqual({ provider: "dropbox", status: 400, error: "other" });
    }
    expect(exchangeFailure("dropbox", new Fatal("refused", { status: 400, code: "a".repeat(40) }))).toEqual({ provider: "dropbox", status: 400, error: "a".repeat(40) });
  });
});

// pCloud plan Task 7: connect and reconnect through the routed pair (the OAuth fake's
// /oauth2_token on api.pcloud.com and eapi.pcloud.com, the pCloud fake's userinfo behind both).
// Each test has its own client id and its own userid; a fault or an answer change on `userinfo`
// is scoped to one token and reset in a `finally` on that token's region host.
describe("pCloud connect and reconnect (pCloud plan Task 7)", () => {
  const stateCount = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states").first<{ n: number }>())!.n;
  const rotated = () => `t9-rotated-${unique("s")}-NeverLeak`;

  const tokenRowOf = (remoteId: string) =>
    env.DB.prepare("SELECT token_sealed, expires_at, refresh_expires_at, connected_at, reconnect, reconnect_at FROM oauth_tokens WHERE remote_id = ?")
      .bind(remoteId)
      .first<{
        token_sealed: string | null;
        expires_at: number;
        refresh_expires_at: number | null;
        connected_at: number | null;
        reconnect: string | null;
        reconnect_at: number | null;
      }>();

  /** An outbound request of the Worker (the app's own origin, the fakes' control paths and Access's keys aside). */
  interface Out {
    method: string;
    host: string;
    path: string;
    search: string;
    auth: string | null;
    cache: string;
    body: string;
  }
  const line = (o: Out) => `${o.method} ${o.host}${o.path}${o.search}`;

  /**
   * Runs `body` (in this isolate, so the Worker's fetches meet the spy) and records every outbound
   * request. `onToken` runs once a pCloud exchange answered a token, before that answer reaches
   * the Worker (so a test can change or fail that token's `userinfo` first); the token is only
   * handed to it, never logged.
   */
  async function recording<T>(body: () => Promise<T>, onToken?: (token: string) => Promise<void>): Promise<{ result: T; out: Out[] }> {
    const out: Out[] = [];
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const url = new URL(req.url);
      if (url.origin === APP || url.pathname.startsWith("/__") || url.hostname === "access.fake.test") return real(req);
      const cache = init?.cache ?? (input instanceof Request ? input.cache : undefined);
      out.push({
        method: req.method,
        host: url.hostname,
        path: url.pathname,
        search: url.search,
        auth: req.headers.get("authorization"),
        cache: cache ?? "(default)",
        body: req.method === "GET" || req.method === "HEAD" ? "" : await req.clone().text(),
      });
      const res = await real(req);
      if (onToken !== undefined && url.pathname === "/oauth2_token" && res.status === 200) {
        const m = /"access_token":\s*"([^"]+)"/.exec(await res.clone().text());
        if (m !== null) await onToken(m[1]!);
      }
      return res;
    });
    try {
      return { result: await body(), out };
    } finally {
      spy.mockRestore();
    }
  }

  /** The pCloud callback served by `app.fetch` in this isolate. */
  async function callbackHere(query: Record<string, string>) {
    const req = await authedRequest(`${APP}/api/oauth/callback/pcloud?${new URLSearchParams(query)}`, { redirect: "manual" });
    const res = await app.fetch(req, env);
    await res.text();
    const location = res.headers.get("location");
    const params = location === null ? null : new URL(location, APP).searchParams;
    return { status: res.status, location, connected: params?.get("connected") ?? null, error: params?.get("oauth_error") ?? null };
  }

  /** A pCloud code for `client` in `region` with `userid`, registered at the OAuth fake. */
  async function pcloudCode(client: { clientId: string; clientSecret: string }, region: PcloudKind, userid: string): Promise<string> {
    const code = `code-${unique("pc")}`;
    await pcloudFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, region, userid });
    return code;
  }

  /** What pCloud's `userinfo` answers `token` now (straight at the fake of `region`): `result` and `userid` as text. */
  async function userinfoOf(region: PcloudKind, token: string): Promise<{ result: unknown; userid: unknown }> {
    const res = await fetch(`${PCLOUD_ORIGIN[region]}/userinfo`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: "timeformat=timestamp",
    });
    const b = parsePcloudJson(await res.text()) as Record<string, unknown>;
    return { result: b.result, userid: b.userid };
  }

  /** The "oauth exchange failed" lines `console.warn` got while `body` ran. */
  async function exchangeLines(body: () => Promise<void>): Promise<unknown[][]> {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await body();
      return spy.mock.calls.filter((args) => args[0] === "oauth exchange failed").map((args) => [...args]);
    } finally {
      spy.mockRestore();
    }
  }

  it("start: my.pcloud.com's authorize URL with exactly client_id, response_type=code, redirect_uri, state and force_reapprove=1; the state row is pCloud's and its sealed draft still holds a verifier; no secret in the answer", async () => {
    const client = newClient("pc-start");
    const name = `t9 ${unique("pc-start")}`;
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body: { type: "pcloud", name, config: client } });
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["authorizeUrl"]);
    expect(res.text).not.toContain(client.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://my.pcloud.com/oauth2/authorize");
    expect([...a.url.searchParams.keys()].sort()).toEqual(["client_id", "force_reapprove", "redirect_uri", "response_type", "state"]);
    expect(a.clientId).toBe(client.clientId);
    expect(a.redirectUri).toBe(`${APP}/api/oauth/callback/pcloud`);
    expect(a.url.searchParams.get("response_type")).toBe("code");
    expect(a.url.searchParams.get("force_reapprove")).toBe("1");
    expect(a.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await stateRow(a.state);
    expect(row).toMatchObject({ provider: "pcloud", actor: ACTOR });
    // The draft's shape does not change for pCloud: the verifier is made and sealed, and simply not sent.
    const draft = await open<Record<string, unknown>>((await getAppKeys(env)).credentialKey, row!.draft_sealed, `oauth-state:${await stateHash(a.state)}`);
    expect(draft).toMatchObject({ v: 1, type: "pcloud", name, clientId: client.clientId, clientSecret: client.clientSecret, encodeNames: false, redirectUri: a.redirectUri });
    expect(draft.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.url.toString()).not.toContain(draft.verifier as string);
    expect(await remotesNamed(name)).toBe(0);
  });

  for (const region of ["us", "eu"] as const) {
    it(`connect in the ${region} region: the config (a 20-digit userid exact), the token in both slots with a far expiry, the audit rows, no secret in any answer; exactly two requests, both POSTs to that region's API host with the default cache mode`, async () => {
      const client = newClient(`pc-connect-${region}`);
      const name = `t9 ${unique(`pc-connect-${region}`)}`;
      const userid = newPcloudUserid();
      expect(userid).toMatch(/^[1-9][0-9]{19}$/);
      const started = Date.now();
      const a = await start({ type: "pcloud", name, config: client });
      const code = await pcloudCode(client, region, userid);
      const before = Date.now();
      const { result: r, out } = await recording(() => callbackHere({ state: a.state, code, ...PCLOUD_REGION_QUERY[region] }));
      const after = Date.now();
      expect(r.status).toBe(303);
      expect(r.error, r.location ?? "").toBeNull();
      const id = r.connected!;
      expect(id).toMatch(UUID);

      const keys = await getAppKeys(env);
      const remote = await loadRemote(env.DB, keys, id);
      expect(remote.type).toBe("pcloud");
      const cfg = remote.config as PcloudConfig;
      expect(cfg).toEqual({
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        accessToken: expect.stringMatching(/^pc-/),
        region,
        userId: userid,
        account: PCLOUD_EMAIL[region],
      });
      expect(Object.keys(cfg)).toEqual(["clientId", "clientSecret", "accessToken", "region", "userId", "account"]);
      expect(await sealedConfig(id)).not.toContain(client.clientSecret);

      // R3: the fixed token in both slots, a far expiry, no refresh expiry, the connect time.
      const row = (await tokenRowOf(id))!;
      expect(row).toMatchObject({ refresh_expires_at: null, reconnect: null, reconnect_at: null });
      expect(row.connected_at).toBeGreaterThanOrEqual(before);
      expect(row.connected_at).toBeLessThanOrEqual(after);
      expect(PCLOUD_TOKEN_SPAN_MS).toBe(10 * 365 * 86_400_000);
      expect(row.expires_at).toBeGreaterThanOrEqual(before + PCLOUD_TOKEN_SPAN_MS);
      expect(row.expires_at).toBeLessThanOrEqual(after + PCLOUD_TOKEN_SPAN_MS);
      expect(await storedTokens(id)).toEqual({
        accessToken: cfg.accessToken,
        refreshToken: cfg.accessToken,
        expiresAt: row.expires_at,
        origin: await tokenOrigin(cfg.accessToken),
      });

      // The exchange and userinfo, at the region's API host only, through uncachedFetch (a POST keeps the default cache mode).
      const host = new URL(PCLOUD_ORIGIN[region]).hostname;
      expect(out.map((o) => `${line(o)} ${o.cache}`)).toEqual([`POST ${host}/oauth2_token (default)`, `POST ${host}/userinfo (default)`]);
      expect([...new URLSearchParams(out[0]!.body).keys()].sort()).toEqual(["client_id", "client_secret", "code"]);
      expect(out[0]!.auth).toBeNull();
      expect(out[1]!.auth).toBe(`Bearer ${cfg.accessToken}`);
      // The token rides in the header only, never in a URL or a form.
      expect(out[1]!.body).not.toContain(cfg.accessToken);
      for (const o of out) {
        expect(o.search, line(o)).toBe("");
        expect(new URLSearchParams(o.body).has("access_token"), line(o)).toBe(false);
      }

      const audit = await env.DB.prepare("SELECT action, actor, target FROM audit WHERE action = 'oauth.start' AND at >= ? ORDER BY id DESC LIMIT 1")
        .bind(started)
        .first<{ action: string; actor: string; target: string | null }>();
      expect(audit).toEqual({ action: "oauth.start", actor: ACTOR, target: null });
      expect(await auditOf(id)).toEqual([{ action: "remote.connect", actor: ACTOR }]);
      const { results: rows } = await env.DB.prepare("SELECT * FROM audit WHERE target = ?").bind(id).all();
      for (const value of rows.flatMap((x) => Object.values(x))) {
        for (const secret of [client.clientSecret, cfg.accessToken, userid]) expect(String(value)).not.toContain(secret);
      }

      const shown = await listed(id);
      expect(shown).toMatchObject({
        name,
        type: "pcloud",
        config: { clientId: client.clientId, account: PCLOUD_EMAIL[region], region, clientSecret: null, accessToken: null },
        auth: "ok",
      });
      expect(Object.keys(shown.config!).sort()).toEqual(["accessToken", "account", "clientId", "clientSecret", "region"]);
      // No expiry line: pCloud reports none.
      expect((shown as { accessExpiresAt?: number | null }).accessExpiresAt).toBeNull();
      const all = await api("GET", "/api/remotes");
      // The account id stays inside, like the secrets.
      for (const secret of [client.clientSecret, cfg.accessToken, userid]) {
        expect(all.text).not.toContain(secret);
        expect(r.location).not.toContain(secret);
      }
    });
  }

  it("a callback with neither hostname nor locationid connects as us (R1: the documented default host)", async () => {
    const client = newClient("pc-default");
    const a = await start({ type: "pcloud", name: `t9 ${unique("pc-default")}`, config: client });
    const userid = newPcloudUserid();
    const code = await pcloudCode(client, "us", userid);
    const { result: r, out } = await recording(() => callbackHere({ state: a.state, code }));
    expect(r.error, r.location ?? "").toBeNull();
    expect((await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config).toMatchObject({ region: "us", userId: userid, account: PCLOUD_EMAIL.us });
    expect(out.map(line)).toEqual(["POST api.pcloud.com/oauth2_token", "POST api.pcloud.com/userinfo"]);
  });

  it("(Task 7 review M-2) a callback with one region parameter only: hostname=eapi.pcloud.com alone, or locationid=2 alone, connects as eu at eapi.pcloud.com", async () => {
    for (const query of [{ hostname: "eapi.pcloud.com" }, { locationid: "2" }]) {
      const label = JSON.stringify(query);
      const client = newClient("pc-one-param");
      const a = await start({ type: "pcloud", name: `t9 ${unique("pc-one-param")}`, config: client });
      const userid = newPcloudUserid();
      const code = await pcloudCode(client, "eu", userid);
      const { result: r, out } = await recording(() => callbackHere({ state: a.state, code, ...query }));
      expect(r.error, `${label} ${r.location ?? ""}`).toBeNull();
      expect((await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config, label).toMatchObject({
        region: "eu",
        userId: userid,
        account: PCLOUD_EMAIL.eu,
      });
      expect(out.map(line), label).toEqual(["POST eapi.pcloud.com/oauth2_token", "POST eapi.pcloud.com/userinfo"]);
    }
  });

  it("(revision 7.3) a callback whose hostname or locationid is present and empty, an unknown or look-alike host, locationid=3, or a host and an id that disagree: oauth_error=provider before any request; the state is spent and nothing is created", async () => {
    const client = newClient("pc-region");
    const cases: Record<string, string>[] = [
      { hostname: "" },
      { locationid: "" },
      { hostname: "", locationid: "1" },
      { hostname: "api.pcloud.com", locationid: "" },
      { hostname: "evil.example" },
      { hostname: "evil.example", locationid: "1" },
      { hostname: "api.pcloud.com.evil.example", locationid: "1" },
      { hostname: "API.PCLOUD.COM", locationid: "1" },
      { locationid: "3" },
      { locationid: "01" },
      { hostname: "api.pcloud.com", locationid: "2" },
      { hostname: "eapi.pcloud.com", locationid: "1" },
    ];
    for (const query of cases) {
      const label = JSON.stringify(query);
      const name = `t9 ${unique("pc-region")}`;
      const a = await start({ type: "pcloud", name, config: client });
      const code = await pcloudCode(client, "us", newPcloudUserid());
      const { result: r, out } = await recording(() => callbackHere({ state: a.state, code, ...query }));
      expect(r.status, label).toBe(303);
      expect(r.error, label).toBe("provider");
      expect(out, label).toEqual([]);
      expect(await stateRow(a.state), label).toBeNull();
      expect(await remotesNamed(name), label).toBe(0);
      // The state is spent: the same callback with good parameters finds none.
      expect((await callbackHere({ state: a.state, code, ...PCLOUD_REGION_QUERY.us })).error, label).toBe("state");
    }
  });

  it("a failed exchange logs exactly one line: provider pcloud, the status and pCloud's r<result> (a wrong secret r2093, a used code r2074) or `other` (an HTTP 500); never the secret, the code, the client id or pCloud's text", async () => {
    async function failedExchange(arm: (client: { clientId: string; clientSecret: string }) => Promise<string>, want: { status: number; error: string }): Promise<void> {
      const client = newClient("pc-log");
      const name = `t9 ${unique("pc-log")}`;
      const a = await start({ type: "pcloud", name, config: client });
      let code = "";
      let error: string | null = null;
      const lines = await exchangeLines(async () => {
        code = await arm(client);
        error = (await callbackHere({ state: a.state, code, ...PCLOUD_REGION_QUERY.us })).error;
      });
      const label = `${want.status} ${want.error}`;
      expect(error, label).toBe("exchange");
      expect(lines, label).toEqual([["oauth exchange failed", { provider: "pcloud", status: want.status, error: want.error }]]);
      const text = JSON.stringify(lines);
      for (const s of [client.clientSecret, client.clientId, code, a.state, "Invalid", "Expired", "client_secret"]) expect(text, label).not.toContain(s);
      expect(await remotesNamed(name), label).toBe(0);
    }

    // A wrong secret: the code was issued to the app with another secret (HTTP 200, result 2093).
    await failedExchange(async (client) => pcloudCode({ clientId: client.clientId, clientSecret: `${client.clientSecret}-other` }, "us", newPcloudUserid()), {
      status: 200,
      error: "r2093",
    });
    // A used code: redeemed once by another connect of the same app (HTTP 200, result 2074).
    await failedExchange(
      async (client) => {
        const code = await pcloudCode(client, "us", newPcloudUserid());
        const first = await start({ type: "pcloud", name: `t9 ${unique("pc-log-first")}`, config: client });
        expect((await callbackHere({ state: first.state, code, ...PCLOUD_REGION_QUERY.us })).connected).not.toBeNull();
        return code;
      },
      { status: 200, error: "r2074" },
    );
    // An HTTP 500 at the token endpoint: the status alone.
    await failedExchange(
      async (client) => {
        const res = await fetch(`${OAUTH_CONTROL}/__fault`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method: "POST", pathPrefix: "/oauth2_token", status: 500, count: 1, clientId: client.clientId }),
        });
        const text = await res.text();
        expect(res.status, text).toBe(204);
        return `code-${unique("unknown")}`;
      },
      { status: 500, error: "other" },
    );
  });

  it("exchangeFailure keeps pCloud's r<result> code only: r and 1 to 16 digits; the other three providers keep their own pattern, unchanged", () => {
    expect(exchangeFailure("pcloud", new Fatal("pcloud token request failed: HTTP 200 (r2093)", { status: 200, code: "r2093" }))).toEqual({
      provider: "pcloud",
      status: 200,
      error: "r2093",
    });
    expect(exchangeFailure("pcloud", new Fatal("refused", { status: 200, code: "r2074" }))).toEqual({ provider: "pcloud", status: 200, error: "r2074" });
    const sixteen = `r${"1".repeat(16)}`;
    expect(exchangeFailure("pcloud", new Fatal("refused", { status: 200, code: sixteen }))).toEqual({ provider: "pcloud", status: 200, error: sixteen });
    // An OAuth-style word is not pCloud's: `exchangePcloudCode` only ever makes r<result>.
    for (const code of ["2093", "R2093", "r-2093", "r2093 ", "r", "r2093a", `r${"1".repeat(17)}`, "invalid_grant", "other_word", ""]) {
      expect(exchangeFailure("pcloud", new Fatal("refused", { status: 200, code })), code).toEqual({ provider: "pcloud", status: 200, error: "other" });
    }
    // The other three keep `^[a-z_]{1,40}$`: no digit, so an r<result> is "other" for them (M-1 of Task 7's review).
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) {
      for (const code of ["r2093", "invalid_grant2", "a1"]) {
        expect(exchangeFailure(type, new Fatal("refused", { status: 400, code })), `${type} ${code}`).toEqual({ provider: type, status: 400, error: "other" });
      }
      expect(exchangeFailure(type, new Fatal("refused", { status: 400, code: "invalid_grant" }))).toEqual({ provider: type, status: 400, error: "invalid_grant" });
    }
  });

  it("an exchange whose userid userinfo does not confirm, or a userinfo that fails (a refusal, an HTTP 500, no answer, no email): oauth_error=provider after the two requests; nothing is created", async () => {
    const client = newClient("pc-who");
    const cases: [string, (token: string) => Promise<void>][] = [
      // A small number: a plain JSON number that survives any parse, and not the registered userid.
      ["another userid", (t) => pcloudFake.mutateUserinfo("us", t, { userid: 12345 })],
      ["no email", (t) => pcloudFake.mutateUserinfo("us", t, { email: "" })],
      ["a refusal", (t) => pcloudFake.faultUserinfo("us", t, { result: 2000 })],
      ["an HTTP 500", (t) => pcloudFake.faultUserinfo("us", t, { status: 500 })],
      ["no answer", (t) => pcloudFake.faultUserinfo("us", t, { status: 0 })],
    ];
    for (const [label, arm] of cases) {
      const name = `t9 ${unique("pc-who")}`;
      const a = await start({ type: "pcloud", name, config: client });
      const code = await pcloudCode(client, "us", newPcloudUserid());
      const held: { token?: string } = {};
      try {
        const { result: r, out } = await recording(
          () => callbackHere({ state: a.state, code, ...PCLOUD_REGION_QUERY.us }),
          async (token) => {
            held.token = token;
            await arm(token);
          },
        );
        expect(held.token, label).toBeDefined();
        expect(r.status, label).toBe(303);
        expect(r.error, label).toBe("provider");
        expect(out.map(line), label).toEqual(["POST api.pcloud.com/oauth2_token", "POST api.pcloud.com/userinfo"]);
        expect(await remotesNamed(name), label).toBe(0);
      } finally {
        if (held.token !== undefined) await pcloudFake.reset("us", held.token);
      }
    }
  });

  it("reconnect of the same account and region with a new client secret: the token and the shown email replaced, the client id, region and account id kept; only the connect's two requests reach pCloud (no logout, no listtokens); the old token is ended by pCloud's own rule, one live token for each app and account (R22), not by the app (R20)", async () => {
    const remote = await connectPcloud("pc-re", { region: "eu" });
    const keys = await getAppKeys(env);
    const before = (await loadRemote(env.DB, keys, remote.id)).config as PcloudConfig;
    const oldRow = (await tokenRowOf(remote.id))!;
    const newSecret = rotated();
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body: { remoteId: remote.id, config: { clientSecret: newSecret } } });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(newSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://my.pcloud.com/oauth2/authorize");
    expect(a.clientId).toBe(remote.clientId);
    expect(a.redirectUri).toBe(`${APP}/api/oauth/callback/pcloud`);
    const code = await pcloudCode({ clientId: remote.clientId, clientSecret: newSecret }, "eu", remote.userid);
    const from = Date.now();
    const { result: r, out } = await recording(() => callbackHere({ state: a.state, code, ...PCLOUD_REGION_QUERY.eu }));
    expect(r).toMatchObject({ status: 303, connected: remote.id, error: null });
    expect(out.map(line)).toEqual(["POST eapi.pcloud.com/oauth2_token", "POST eapi.pcloud.com/userinfo"]);

    const cfg = (await loadRemote(env.DB, keys, remote.id)).config as PcloudConfig;
    expect(cfg).toEqual({ ...before, clientSecret: newSecret, accessToken: expect.stringMatching(/^pc-/) });
    expect(cfg.accessToken).not.toBe(before.accessToken);
    expect(cfg).toMatchObject({ clientId: remote.clientId, region: "eu", userId: remote.userid, account: PCLOUD_EMAIL.eu });
    const row = (await tokenRowOf(remote.id))!;
    expect(row).toMatchObject({ refresh_expires_at: null, reconnect: null, reconnect_at: null });
    expect(row.token_sealed).not.toBe(oldRow.token_sealed);
    expect(row.connected_at).toBeGreaterThanOrEqual(from);
    expect(row.expires_at).toBeGreaterThanOrEqual(from + PCLOUD_TOKEN_SPAN_MS);
    expect(await storedTokens(remote.id)).toMatchObject({ accessToken: cfg.accessToken, refreshToken: cfg.accessToken, origin: await tokenOrigin(cfg.accessToken) });
    expect(await auditOf(remote.id)).toEqual([
      { action: "remote.connect", actor: ACTOR },
      { action: "oauth.start", actor: ACTOR },
      { action: "remote.reconnect", actor: ACTOR },
    ]);
    // The old token: ended by the new sign-in of the same app and account (R22; the fake's
    // ENDED_RESULT), and the new one works.
    expect(await userinfoOf("eu", before.accessToken)).toEqual({ result: ENDED_RESULT, userid: undefined });
    expect(await userinfoOf("eu", cfg.accessToken)).toEqual({ result: 0, userid: remote.userid });
  });

  it("R22 (10.3): a second pCloud remote of the same app and account ends the first remote's sign-in: the first's Test answers the reconnect text, the second's is connected; a remote of the same app with another account keeps working", async () => {
    const a = await connectPcloud("pc-one-a", { region: "us" });
    const sameApp = { clientId: a.clientId, clientSecret: a.clientSecret };
    const otherAccount = await connectPcloud("pc-one-c", { region: "us", client: sameApp });
    const test = async (id: string) => (await api<{ ok: boolean; detail?: string }>("POST", `/api/remotes/${id}/test`)).json;
    expect(await test(a.id)).toEqual({ ok: true });

    const b = await connectPcloud("pc-one-b", { region: "us", userid: a.userid, client: sameApp });
    expect(await test(a.id)).toEqual({ ok: false, detail: "pCloud refused this remote's access — reconnect" });
    expect(await test(b.id)).toEqual({ ok: true });
    expect(await test(otherAccount.id)).toEqual({ ok: true });
    expect(await userinfoOf("us", (await storedTokens(a.id))!.accessToken)).toEqual({ result: ENDED_RESULT, userid: undefined });
  });

  it("deleting a pCloud remote sends pCloud nothing, no logout and no listtokens, so its token stays valid at pCloud: the app cannot end it (R20)", async () => {
    const remote = await connectPcloud("pc-del");
    const token = (await storedTokens(remote.id))!.accessToken;
    const { result: status, out } = await recording(async () => {
      const req = await authedRequest(`${APP}/api/remotes/${remote.id}`, { method: "DELETE", headers: { origin: APP, "content-type": "application/json" } });
      const res = await app.fetch(req, env);
      await res.text();
      return res.status;
    });
    expect(status).toBe(204);
    expect(out).toEqual([]);
    expect(await remotesNamed(remote.name)).toBe(0);
    expect(await tokenRowOf(remote.id)).toBeNull();
    expect(await userinfoOf("us", token)).toEqual({ result: 0, userid: remote.userid });
  });

  it("a reconnect with another pCloud account, or with the same account id in the other region → account_mismatch; the stored settings and token row are unchanged", async () => {
    const remote = await connectPcloud("pc-mismatch", { region: "us" });
    const sealed = await sealedConfig(remote.id);
    const tokenSealed = (await tokenRowOf(remote.id))!.token_sealed;
    for (const [label, region, userid] of [
      ["another account", "us", newPcloudUserid()],
      ["the other region", "eu", remote.userid],
    ] as const) {
      const a = await start({ remoteId: remote.id });
      const r = await finishPcloud(a, remote, { region, userid });
      expect(r.status, label).toBe(303);
      expect(r.error, label).toBe("account_mismatch");
      expect(await sealedConfig(remote.id), label).toBe(sealed);
      expect((await tokenRowOf(remote.id))!.token_sealed, label).toBe(tokenSealed);
    }
  });

  it("the pCloud form takes no encodeNames: true and no tenant: 400 invalid_config, no state row, nothing echoed; encodeNames false and an empty tenant are accepted", async () => {
    const client = newClient("pc-form");
    const before = await stateCount();
    for (const [config, message] of [
      [{ ...client, encodeNames: true }, "encodeNames is not available for pCloud"],
      [{ ...client, tenant: "common" }, "tenant is not used by pCloud"],
    ] as const) {
      const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, {
        body: { type: "pcloud", name: `t9 ${unique("pc-form")}`, config },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message });
      expect(res.text).not.toContain(client.clientSecret);
    }
    expect(await stateCount()).toBe(before);
    const a = await start({ type: "pcloud", name: `t9 ${unique("pc-form-ok")}`, config: { ...client, encodeNames: false, tenant: "" } });
    expect(a.url.hostname).toBe("my.pcloud.com");
    const bad = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, { body: { type: "ftpx", name: "x", config: client } });
    expect(bad.json.error).toEqual({ code: "invalid_config", message: 'type must be "gdrive", "onedrive", "dropbox" or "pcloud"' });
  });

  it("PUT encodeNames: true on a pCloud remote → 400 invalid_config naming pCloud, nothing written; false with a new name is a rename", async () => {
    const remote = await connectPcloud("pc-put");
    const sealed = await sealedConfig(remote.id);
    const res = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${remote.id}`, { name: remote.name, config: { encodeNames: true } });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error).toEqual({ code: "invalid_config", message: "encodeNames is not available for pCloud" });
    expect(await sealedConfig(remote.id)).toBe(sealed);
    const renamed = `t9 ${unique("pc-put-renamed")}`;
    const ok = await api<{ id: string }>("PUT", `/api/remotes/${remote.id}`, { name: renamed, config: { encodeNames: false } });
    expect(ok.status, ok.text).toBe(200);
    expect(await sealedConfig(remote.id)).toBe(sealed);
    const shown = await listed(remote.id);
    expect(shown.name).toBe(renamed);
    expect(Object.keys(shown.config!).sort()).toEqual(["accessToken", "account", "clientId", "clientSecret", "region"]);
  });

  it("the pCloud callback is reachable as a cross-site navigation; a pCloud state on another provider's callback, and another provider's state on the pCloud callback → oauth_error=state", async () => {
    const client = newClient("pc-cross");
    const a = await start({ type: "pcloud", name: `t9 ${unique("pc-cross")}`, config: client });
    const r = await finishPcloud(a, client, { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" } });
    expect(r.status).toBe(303);
    expect(r.connected).toMatch(UUID);

    const name = `t9 ${unique("pc-wrong-callback")}`;
    const b = await start({ type: "pcloud", name, config: client });
    const code = await pcloudCode(client, "us", newPcloudUserid());
    expect(await callback("dropbox", { state: b.state, code, ...PCLOUD_REGION_QUERY.us })).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await remotesNamed(name)).toBe(0);

    const gname = `t9 ${unique("pc-gdrive-state")}`;
    const g = await start({ type: "gdrive", name: gname, config: newClient("pc-gdrive-state") });
    expect(await callback("pcloud", { state: g.state, code: `code-${unique("c")}`, ...PCLOUD_REGION_QUERY.us })).toMatchObject({ status: 303, error: "state", connected: null });
    expect(await remotesNamed(gname)).toBe(0);
  });
});
