// A failed Google Drive or OneDrive sign-in kept for one retry (connect-retry Task 1, Rulings
// R1–R8, R11): the callback seals a start request rebuilt from the failed sign-in's draft under a
// new random token (`retry:<sha256>` in oauth_states, AAD `oauth-retry:<hash>`, 15 minutes) and
// adds `&retry=<token>` to the error redirect; POST /api/oauth/retry runs it through the same code
// as /start (single use, bound to the Access identity and the origin); POST /api/oauth/retry/discard
// deletes it. Through the Worker's real fetch handler (Access JWT, CSRF guard), D1, the routed fake
// token endpoint and the routed Drive and Graph fakes; each test has its own OAuth client id at the
// shared fake token endpoint (reset in afterAll).
import { env } from "cloudflare:workers";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OAUTH_RETRY_TTL_MS, retryKey } from "../../../src/db/oauth.js";
import { loadRemote, updateRemote } from "../../../src/db/remotes.js";
import type { Env } from "../../../src/env.js";
import { app } from "../../../src/index.js";
import { stateHash } from "../../../src/oauth/pkce.js";
import type { DropboxConfig } from "../../../src/providers/dropbox.js";
import type { GdriveConfig } from "../../../src/providers/gdrive.js";
import type { OnedriveConfig } from "../../../src/providers/onedrive.js";
import type { PcloudConfig } from "../../../src/providers/pcloud.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import { getAppKeys, open, seal } from "../../../src/secrets.js";
import { authedRequest } from "../access-token.js";
import { hookedDb } from "../d1-hooks.js";
import {
  ACTOR,
  APP,
  GOOGLE_SCOPE,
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
  unique,
  type Authorize,
  type OAuthKind,
} from "./oauth-flow.js";

const OTHER_ORIGIN = "https://other.example.com";
const MALLORY = "mallory@example.com";
/** A retry token: 32 random bytes, base64url without padding. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const GONE = { code: "retry_gone", message: "this sign-in can no longer be tried again — fill in the form and connect again" };
const BAD_TOKEN = { code: "invalid_config", message: "retry must be the token of a sign-in that failed" };
const S3_CONFIG = { endpoint: "https://s3.fake.test", region: "us-east-1", bucket: "t9-oauth", accessKeyId: "k", secretAccessKey: "s", pathStyle: true };

afterAll(resetClients);

/** Every test starts with no kept sign-in, so counts are its own (one per person: a kept row outlives its test). */
beforeEach(async () => {
  await env.DB.prepare("DELETE FROM oauth_states WHERE substr(state_hash, 1, 6) = 'retry:'").run();
});

async function stateRow(state: string) {
  return env.DB.prepare("SELECT * FROM oauth_states WHERE state_hash = ?")
    .bind(await stateHash(state))
    .first<{ state_hash: string; provider: string; actor: string; draft_sealed: string; created_at: number; expires_at: number }>();
}

async function remotesNamed(name: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM remotes WHERE name = ?").bind(name).first<{ n: number }>())!.n;
}

/** How many kept sign-ins `actor` has. */
async function keptRows(actor = ACTOR): Promise<number> {
  return (
    await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE substr(state_hash, 1, 6) = 'retry:' AND actor = ?")
      .bind(actor)
      .first<{ n: number }>()
  )!.n;
}

/** The kept row of `token`, or null. */
async function keptRow(token: string) {
  return env.DB.prepare("SELECT * FROM oauth_states WHERE state_hash = ?")
    .bind(retryKey(await stateHash(token)))
    .first<{ state_hash: string; provider: string; actor: string; draft_sealed: string; created_at: number; expires_at: number }>();
}

/** The kept request of `token`, opened as the Worker would (AAD `oauth-retry:<hash>`). */
async function keptRequest(token: string): Promise<unknown> {
  const row = await keptRow(token);
  expect(row, "kept row").not.toBeNull();
  return open<unknown>((await getAppKeys(env)).credentialKey, row!.draft_sealed, `oauth-retry:${await stateHash(token)}`);
}

/** The highest audit row id now: rows written after it are this test's. */
async function lastAuditId(): Promise<number> {
  return (await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM audit").first<{ id: number }>())!.id;
}

async function auditAfter(id: number): Promise<{ at: number; action: string; actor: string; target: string | null }[]> {
  const { results } = await env.DB.prepare("SELECT at, action, actor, target FROM audit WHERE id > ? ORDER BY id")
    .bind(id)
    .all<{ at: number; action: string; actor: string; target: string | null }>();
  return results;
}

/** The outcome of a callback's 303. */
function outcome(location: string | null) {
  const q = new URL(location ?? "/", APP).searchParams;
  return { location: location ?? "", error: q.get("oauth_error"), retry: q.get("retry"), connected: q.get("connected") };
}

/** The callback of `a` with `query` (e.g. the provider's `error`): the redirect's outcome. */
async function failed(type: OAuthKind | "pcloud", a: Authorize, query: Record<string, string>, opts: { email?: string; origin?: string } = {}) {
  const r = await callback(type, { state: a.state, ...query }, opts);
  expect(r.status).toBe(303);
  expect(r.body).toBe("");
  return outcome(r.location);
}

type Answer = { authorizeUrl?: string; error?: { code: string; message: string } };

/** POST /api/oauth/retry or /retry/discard with `body` (default origin APP, signed in as ACTOR). */
function post(path: "retry" | "retry/discard", body: unknown, opts: { email?: string; origin?: string; headers?: Record<string, string> } = {}) {
  return call<Answer>("POST", `${opts.origin ?? APP}/api/oauth/${path}`, {
    body,
    ...(opts.email === undefined ? {} : { email: opts.email }),
    ...(opts.headers === undefined ? {} : { headers: opts.headers }),
  });
}

const retry = (token: unknown, opts: { email?: string; origin?: string } = {}) => post("retry", { retry: token }, opts);
const discard = (token: unknown, opts: { email?: string } = {}) => post("retry/discard", { retry: token }, opts);

/** A 404 retry_gone, the one answer of every refused token. */
function expectGone(res: { status: number; text: string; json: Answer }, ...secrets: string[]) {
  expect(res.status, res.text).toBe(404);
  expect(res.json.error).toEqual(GONE);
  for (const s of secrets) expect(res.text).not.toContain(s);
}

/** `finish`, with the callback served by the app over `db` as its D1. */
async function finishWith(db: D1Database, type: OAuthKind, a: Authorize, client: { clientSecret: string }) {
  const code = `code-${unique("c")}`;
  await oauthFake.code({ code, clientId: a.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope(type) });
  return callbackWith(db, type, { state: a.state, code });
}

/** The callback with `query`, served by the app over `db` as its D1. */
async function callbackWith(db: D1Database, type: OAuthKind, query: Record<string, string>) {
  const req = await authedRequest(`${APP}/api/oauth/callback/${type}?${new URLSearchParams(query)}`, { redirect: "manual" });
  const res = await app.fetch(req, { ...env, DB: db } as unknown as Env);
  await res.text();
  expect(res.status).toBe(303);
  return outcome(res.headers.get("location"));
}

/** Another writer stores remote `id`'s settings again unchanged: a new sealed value, so a compare-and-set on the old one is lost. */
async function reseal(id: string): Promise<void> {
  const keys = await getAppKeys(env);
  const same = await loadRemote(env.DB, keys, id);
  await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
    .bind(await seal(keys.credentialKey, same, `remote:${id}`), id)
    .run();
}

async function secretOf(remoteId: string): Promise<string> {
  return ((await loadRemote(env.DB, await getAppKeys(env), remoteId)).config as { clientSecret: string }).clientSecret;
}

/** A whole reconnect of `id` with the new client secret `secret`, by `email` (not ACTOR: a success drops the signer's kept sign-ins). */
async function reconnectAs(email: string, type: OAuthKind, id: string, secret: string): Promise<void> {
  const a = await start({ remoteId: id, config: { clientSecret: secret } }, APP, email);
  const r = await finish(type, a, { clientSecret: secret }, { email });
  expect(r.error, r.location ?? "").toBeNull();
  expect(r.connected).toBe(id);
}

const rotated = () => `t9-rotated-${unique("s")}-NeverLeak`;

describe("a failed sign-in is kept", () => {
  it("gdrive, denied, then Try again: a new sign-in with the same client, and the remote it makes holds what was typed", async () => {
    const client = newClient("retry-denied");
    const name = `t9 ${unique("retry-denied")}`;
    const a = await start({ type: "gdrive", name, config: { ...client, encodeNames: true } });
    const before = Date.now();
    const f = await failed("gdrive", a, { error: "access_denied" });
    expect(f.error).toBe("denied");
    expect(f.retry).toMatch(TOKEN);
    expect(f.retry).not.toBe(a.state);
    const token = f.retry!;
    expect(f.location).toBe(`/remotes?oauth_error=denied&retry=${token}`);
    for (const s of [client.clientSecret, client.clientId, a.state]) expect(f.location).not.toContain(s);

    // The kept row: the token's hash only, sealed, this actor's, 15 minutes from the failure.
    const row = await keptRow(token);
    expect(row).not.toBeNull();
    expect(row!.state_hash).toBe(retryKey(await stateHash(token)));
    expect(row).toMatchObject({ provider: "gdrive", actor: ACTOR });
    for (const value of Object.values(row!)) {
      for (const s of [client.clientSecret, client.clientId, a.state, token]) expect(String(value)).not.toContain(s);
    }
    expect(row!.expires_at - row!.created_at).toBe(OAUTH_RETRY_TTL_MS);
    expect(row!.created_at).toBeGreaterThanOrEqual(before);
    // What is kept is a start request (Ruling R3): no verifier, redirect URI or state.
    expect(await keptRequest(token)).toEqual({
      v: 1,
      origin: APP,
      start: { type: "gdrive", name, config: { clientId: client.clientId, clientSecret: client.clientSecret, encodeNames: true } },
    });

    const res = await retry(token);
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["authorizeUrl"]);
    expect(res.text).not.toContain(client.clientSecret);
    const b = parseAuthorize(res.json.authorizeUrl!);
    expect(b.state).toMatch(TOKEN);
    expect(b.state).not.toBe(a.state);
    expect(b.challenge).not.toBe(a.challenge);
    expect(b.clientId).toBe(client.clientId);
    expect(b.redirectUri).toBe(a.redirectUri);
    expect(b.url.toString()).not.toContain(client.clientSecret);
    expect(await keptRows()).toBe(0);
    expect(await stateRow(b.state)).not.toBeNull();

    const r = await finish("gdrive", b, client);
    expect(r.error, r.location ?? "").toBeNull();
    const cfg = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as GdriveConfig;
    expect(cfg).toMatchObject({ clientId: client.clientId, clientSecret: client.clientSecret, encodeNames: true });
    expect(await remotesNamed(name)).toBe(1);
  });

  it("onedrive, a provider error, then Try again: the tenant is kept", async () => {
    const client = newClient("retry-od");
    const name = `t9 ${unique("retry-od")}`;
    const a = await start({ type: "onedrive", name, config: { ...client, tenant: "consumers" } });
    const f = await failed("onedrive", a, { error: "server_error", error_description: "boom" });
    expect(f.error).toBe("provider");
    expect(f.retry).toMatch(TOKEN);
    expect(await keptRequest(f.retry!)).toEqual({
      v: 1,
      origin: APP,
      start: { type: "onedrive", name, config: { clientId: client.clientId, clientSecret: client.clientSecret, tenant: "consumers", encodeNames: false } },
    });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    const b = parseAuthorize(res.json.authorizeUrl!);
    expect(b.url.origin + b.url.pathname).toBe("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize");
    const r = await finish("onedrive", b, client);
    expect(r.error, r.location ?? "").toBeNull();
    const cfg = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as OnedriveConfig;
    expect(cfg).toMatchObject({ clientId: client.clientId, clientSecret: client.clientSecret, tenant: "consumers", encodeNames: false });
  });

  it("(Dropbox plan Task 7) dropbox, a failed exchange, then Try again: the app key and secret are kept, and the remote it makes has no encodeNames", async () => {
    const client = newClient("retry-dbx");
    const name = `t9 ${unique("retry-dbx")}`;
    const a = await start({ type: "dropbox", name, config: client });
    // A code the token endpoint does not know: invalid_grant → oauth_error=exchange, which keeps.
    const f = await failed("dropbox", a, { code: `code-${unique("unknown")}` });
    expect(f.error).toBe("exchange");
    expect(f.retry).toMatch(TOKEN);
    for (const s of [client.clientSecret, client.clientId, a.state]) expect(f.location).not.toContain(s);
    expect(await keptRow(f.retry!)).toMatchObject({ provider: "dropbox", actor: ACTOR });
    // encodeNames false travels with every kept connect; the Dropbox form accepts false.
    expect(await keptRequest(f.retry!)).toEqual({
      v: 1,
      origin: APP,
      start: { type: "dropbox", name, config: { clientId: client.clientId, clientSecret: client.clientSecret, encodeNames: false } },
    });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(client.clientSecret);
    const b = parseAuthorize(res.json.authorizeUrl!);
    expect(b.url.origin + b.url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(b.url.searchParams.get("token_access_type")).toBe("offline");
    expect(b.clientId).toBe(client.clientId);
    expect(b.redirectUri).toBe(`${APP}/api/oauth/callback/dropbox`);
    const r = await finish("dropbox", b, client);
    expect(r.error, r.location ?? "").toBeNull();
    const cfg = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as DropboxConfig;
    expect(cfg).toMatchObject({ clientId: client.clientId, clientSecret: client.clientSecret });
    expect("encodeNames" in cfg).toBe(false);
    expect(await remotesNamed(name)).toBe(1);
  });

  it("(pCloud plan Task 7) pcloud, a failed exchange, then Try again: the client is kept, the retried sign-in is pCloud's own (no scope, no challenge), and the remote it makes has no encodeNames", async () => {
    const client = newClient("retry-pc");
    const name = `t9 ${unique("retry-pc")}`;
    const a = await start({ type: "pcloud", name, config: client });
    // A code issued to the app with another secret: result 2093 → oauth_error=exchange, which keeps.
    const code = `code-${unique("pc")}`;
    await pcloudFake.code({ code, clientId: client.clientId, clientSecret: `${client.clientSecret}-other`, region: "eu", userid: newPcloudUserid() });
    const f = await failed("pcloud", a, { code, ...PCLOUD_REGION_QUERY.eu });
    expect(f.error).toBe("exchange");
    expect(f.retry).toMatch(TOKEN);
    for (const s of [client.clientSecret, client.clientId, a.state, code]) expect(f.location).not.toContain(s);
    expect(await keptRow(f.retry!)).toMatchObject({ provider: "pcloud", actor: ACTOR });
    expect(await keptRequest(f.retry!)).toEqual({
      v: 1,
      origin: APP,
      start: { type: "pcloud", name, config: { clientId: client.clientId, clientSecret: client.clientSecret, encodeNames: false } },
    });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(client.clientSecret);
    const b = parseAuthorize(res.json.authorizeUrl!);
    expect(b.url.origin + b.url.pathname).toBe("https://my.pcloud.com/oauth2/authorize");
    expect([...b.url.searchParams.keys()].sort()).toEqual(["client_id", "force_reapprove", "redirect_uri", "response_type", "state"]);
    expect(b.clientId).toBe(client.clientId);
    expect(b.redirectUri).toBe(`${APP}/api/oauth/callback/pcloud`);
    const userid = newPcloudUserid();
    const r = await finishPcloud(b, client, { region: "eu", userid });
    expect(r.error, r.location ?? "").toBeNull();
    const cfg = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as PcloudConfig;
    expect(cfg).toMatchObject({ clientId: client.clientId, clientSecret: client.clientSecret, region: "eu", userId: userid });
    expect("encodeNames" in cfg).toBe(false);
    expect(await remotesNamed(name)).toBe(1);
  });

  it("(pCloud plan Task 7) a pCloud callback refused for its region parameters (provider) keeps; a pCloud reconnect of another account (account_mismatch) keeps the remote id only", async () => {
    const client = newClient("retry-pc-codes");
    const a = await start({ type: "pcloud", name: `t9 ${unique("retry-pc-codes")}`, config: client });
    const p = await failed("pcloud", a, { code: `code-${unique("pc")}`, hostname: "evil.example", locationid: "1" });
    expect(p.error).toBe("provider");
    expect(p.retry).toMatch(TOKEN);

    const remote = await connectPcloud("retry-pc-mismatch", { region: "us" });
    const b = await start({ remoteId: remote.id });
    const r = await finishPcloud(b, remote, { region: "us", userid: newPcloudUserid() });
    const m = outcome(r.location);
    expect(m.error).toBe("account_mismatch");
    expect(m.retry).toMatch(TOKEN);
    expect(await keptRequest(m.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: remote.id } });
  });

  it("each code that keeps: provider, exchange, scope_missing, no_refresh_token, account_mismatch, conflict", async () => {
    const client = newClient("retry-codes");
    const connectStart = () => start({ type: "gdrive", name: `t9 ${unique("retry-codes")}`, config: client });
    const kept = async (o: { error: string | null; retry: string | null }, code: string) => {
      expect(o.error).toBe(code);
      expect(o.retry, code).toMatch(TOKEN);
      expect(await keptRows(), code).toBe(1);
      expect(await keptRow(o.retry!), code).not.toBeNull();
    };

    // provider: another error from the provider.
    await kept(await failed("gdrive", await connectStart(), { error: "server_error" }), "provider");
    // exchange: no code.
    await kept(await failed("gdrive", await connectStart(), {}), "exchange");
    // scope_missing: only drive.file was granted.
    await kept(outcome((await finish("gdrive", await connectStart(), client, { scope: "https://www.googleapis.com/auth/drive.file" })).location), "scope_missing");

    // no_refresh_token: the token answer's refresh token is taken out (as oauth.test.ts does).
    const c = await connectStart();
    const code = `code-${unique("nr")}`;
    await oauthFake.code({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: c.redirectUri, challenge: c.challenge, scope: GOOGLE_SCOPE });
    const real = globalThis.fetch.bind(globalThis);
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const res = await real(req);
      if (new URL(req.url).hostname !== "oauth2.googleapis.com" || res.status !== 200) return res;
      const body = (await res.json()) as Record<string, unknown>;
      delete body.refresh_token;
      return Response.json(body);
    });
    let location: string | null = null;
    try {
      const res = await app.fetch(await authedRequest(`${APP}/api/oauth/callback/gdrive?${new URLSearchParams({ state: c.state, code })}`), env);
      expect(res.status).toBe(303);
      location = res.headers.get("location");
      await res.text();
    } finally {
      spy.mockRestore();
    }
    await kept(outcome(location), "no_refresh_token");

    // account_mismatch: the remote belongs to another Google account than the one signed in.
    const m = await connect("gdrive", "retry-mismatch");
    const keys = await getAppKeys(env);
    const stored = await loadRemote(env.DB, keys, m.id);
    await updateRemote(env.DB, keys, m.id, m.name, { ...stored, config: { ...stored.config, accountId: "another-permission-id" } } as RemoteConfig, ACTOR);
    const mismatch = outcome((await finish("gdrive", await start({ remoteId: m.id }), m)).location);
    await kept(mismatch, "account_mismatch");
    expect(await keptRequest(mismatch.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: m.id } });

    // conflict: every compare-and-set of the reconnect is lost.
    const first = await connect("gdrive", "retry-conflict");
    const a = await start({ remoteId: first.id });
    let tries = 0;
    const db = hookedDb(env.DB, {
      // The reconnect's batch (config, audit, token row): another writer stores the settings again before each.
      beforeBatch: async (size) => {
        if (size !== 3 || tries >= 3) return;
        tries++;
        await reseal(first.id);
      },
    });
    const conflict = await finishWith(db, "gdrive", a, first);
    expect(tries).toBe(3);
    await kept(conflict, "conflict");
    expect(await keptRequest(conflict.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: first.id } });
  });

  it("nothing is kept after state, name_taken, remote_gone or the late state: the redirect is the bare code", async () => {
    const bare = (o: { location: string }, code: string) => expect(o.location, code).toBe(`/remotes?oauth_error=${code}`);
    const client = newClient("retry-none");

    // state: unknown, used twice, another actor's.
    bare(outcome((await callback("gdrive", { state: "x".repeat(43), code: "c" })).location), "state");
    const once = await start({ type: "gdrive", name: `t9 ${unique("retry-once")}`, config: client });
    expect((await finish("gdrive", once, client)).connected).not.toBeNull();
    bare(outcome((await finish("gdrive", once, client)).location), "state");
    const theirs = await start({ type: "gdrive", name: `t9 ${unique("retry-theirs")}`, config: client });
    bare(outcome((await finish("gdrive", theirs, client, { email: MALLORY })).location), "state");
    expect(await keptRows(MALLORY)).toBe(0);

    // name_taken: a remote of that name was created between start and callback.
    const name = `t9 ${unique("retry-taken")}`;
    const taken = await start({ type: "gdrive", name, config: client });
    const s3 = await api("POST", "/api/remotes", { name, type: "s3", config: S3_CONFIG });
    expect(s3.status, s3.text).toBe(201);
    bare(outcome((await finish("gdrive", taken, client)).location), "name_taken");

    // remote_gone: the remote was deleted between a reconnect's start and callback.
    const gone = await connect("gdrive", "retry-gone-cb");
    const g = await start({ remoteId: gone.id });
    expect((await api("DELETE", `/api/remotes/${gone.id}`)).status).toBe(204);
    bare(outcome((await finish("gdrive", g, gone)).location), "remote_gone");

    // The late state: the stored client id changed between a reconnect's start and callback.
    const late = await connect("gdrive", "retry-late");
    const l = await start({ remoteId: late.id });
    const keys = await getAppKeys(env);
    const stored = await loadRemote(env.DB, keys, late.id);
    await updateRemote(env.DB, keys, late.id, late.name, { ...stored, config: { ...stored.config, clientId: newClient("retry-late-other").clientId } } as RemoteConfig, ACTOR);
    bare(outcome((await finish("gdrive", l, late)).location), "state");

    expect(await keptRows()).toBe(0);
  });

  it("single use, bound to the Access identity and the origin, 15 minutes; a state is not a token and a token is not a state", async () => {
    const client = newClient("retry-bind");
    const name = `t9 ${unique("retry-bind")}`;
    const keepOne = async () => {
      const f = await failed("gdrive", await start({ type: "gdrive", name, config: client }), { error: "access_denied" });
      expect(f.retry).toMatch(TOKEN);
      return f.retry!;
    };

    // A second use.
    let token = await keepOne();
    expect((await retry(token)).status).toBe(200);
    expectGone(await retry(token), client.clientSecret);

    // Another Access identity: refused, and the row stays for its owner.
    token = await keepOne();
    expectGone(await retry(token, { email: MALLORY }), client.clientSecret);
    expect(await keptRow(token)).not.toBeNull();
    expect((await retry(token)).status).toBe(200);

    // Another origin: refused, and the row is gone.
    token = await keepOne();
    expectGone(await retry(token, { origin: OTHER_ORIGIN }), client.clientSecret);
    expect(await keptRow(token)).toBeNull();
    expectGone(await retry(token));

    // Expired.
    token = await keepOne();
    await env.DB.prepare("UPDATE oauth_states SET expires_at = ? WHERE state_hash = ?")
      .bind(Date.now() - 1, retryKey(await stateHash(token)))
      .run();
    expectGone(await retry(token));
    expect(await keptRow(token)).toBeNull();

    // A live state presented as a token: refused, and the state still works.
    const live = await start({ type: "gdrive", name, config: client });
    expectGone(await retry(live.state));
    expect(await stateRow(live.state)).not.toBeNull();

    // A token presented as a state: refused as an unknown state, nothing kept, and the token still there.
    token = await keepOne();
    const asState = await callback("gdrive", { state: token, code: "c" });
    expect(asState.location).toBe("/remotes?oauth_error=state");
    expect(await keptRow(token)).not.toBeNull();

    // A kept row sealed under a state's AAD does not open as a kept request.
    const keys = await getAppKeys(env);
    const hash = await stateHash(token);
    const startBody = { type: "gdrive", name, config: client };
    await env.DB.prepare("UPDATE oauth_states SET draft_sealed = ? WHERE state_hash = ?")
      .bind(await seal(keys.credentialKey, { v: 1, origin: APP, start: startBody }, `oauth-state:${hash}`), retryKey(hash))
      .run();
    expectGone(await retry(token), client.clientSecret);
    expect(await keptRow(token)).toBeNull();

    // Opened, but not a kept request.
    token = await keepOne();
    const h2 = await stateHash(token);
    await env.DB.prepare("UPDATE oauth_states SET draft_sealed = ? WHERE state_hash = ?")
      .bind(await seal(keys.credentialKey, { v: 2, origin: APP, start: startBody }, `oauth-retry:${h2}`), retryKey(h2))
      .run();
    expectGone(await retry(token), client.clientSecret);

    // The row's provider is not the kept request's type: refused before a state row is written.
    token = await keepOne();
    await env.DB.prepare("UPDATE oauth_states SET provider = 'onedrive' WHERE state_hash = ?").bind(retryKey(await stateHash(token))).run();
    const states = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_states WHERE length(state_hash) = 64").first<{ n: number }>())!.n;
    const statesBefore = await states();
    expectGone(await retry(token), client.clientSecret);
    expect(await states()).toBe(statesBefore);
    expect(await keptRow(token)).toBeNull();
  });

  it("a token that is not a string, empty or too long → 400 invalid_config for both routes; nothing is deleted", async () => {
    const client = newClient("retry-bad");
    const f = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-bad")}`, config: client }), { error: "access_denied" });
    for (const path of ["retry", "retry/discard"] as const) {
      for (const body of [{}, { retry: 7 }, { retry: "" }, { retry: null }, { retry: ["x"] }, { retry: "a".repeat(257) }]) {
        const res = await post(path, body);
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
        expect(res.json.error).toEqual(BAD_TOKEN);
      }
    }
    expect(await keptRow(f.retry!)).not.toBeNull();
    expect((await retry(f.retry)).status).toBe(200);
  });

  it("both routes need the Origin and JSON content type like every mutating route", async () => {
    const client = newClient("retry-csrf");
    const f = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-csrf")}`, config: client }), { error: "access_denied" });
    const body = { retry: f.retry };
    for (const path of ["retry", "retry/discard"] as const) {
      for (const headers of [
        { origin: "https://evil.example", "content-type": "application/json" },
        { origin: APP, "content-type": "text/plain" },
        { origin: APP, "content-type": "application/x-www-form-urlencoded" },
      ]) {
        const res = await post(path, body, { headers });
        expect(res.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
        expect(res.json.error?.code).toBe("csrf");
      }
      const cross = await post(path, body, {
        headers: { origin: "https://accounts.google.com", "content-type": "application/json", "sec-fetch-site": "cross-site" },
      });
      expect(cross.status, path).toBe(403);
    }
    expect(await keptRow(f.retry!)).not.toBeNull();
  });

  it("a retry checks the name again: taken meanwhile → 409 name_taken, and the kept request is gone", async () => {
    const client = newClient("retry-name");
    const name = `t9 ${unique("retry-name")}`;
    const f = await failed("gdrive", await start({ type: "gdrive", name, config: client }), { error: "access_denied" });
    const s3 = await api("POST", "/api/remotes", { name, type: "s3", config: S3_CONFIG });
    expect(s3.status, s3.text).toBe(201);
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual({ code: "name_taken", message: "a remote with this name already exists" });
    expect(res.text).not.toContain(client.clientSecret);
    expect(await keptRows()).toBe(0);
    expectGone(await retry(f.retry));
  });

  it("a retry with appFrom keeps no secret and copies the source's client again: changed, deleted or unreadable meanwhile", async () => {
    const src = await connect("gdrive", "retry-src");
    const startReuse = (name: string) => start({ type: "gdrive", name, appFrom: src.id, config: { encodeNames: true } });

    // Kept without a secret; the source's secret is changed (by someone else) before the retry,
    // and the retried sign-in is redeemed with the new one only: the retry read the source again.
    const name = `t9 ${unique("retry-reuse")}`;
    const f = await failed("gdrive", await startReuse(name), { error: "access_denied" });
    expect(f.retry).toMatch(TOKEN);
    expect(await keptRequest(f.retry!)).toEqual({ v: 1, origin: APP, start: { type: "gdrive", name, appFrom: src.id, config: { encodeNames: true } } });
    const next = rotated();
    await reconnectAs(MALLORY, "gdrive", src.id, next);
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    for (const s of [src.clientSecret, next]) expect(res.text).not.toContain(s);
    const b = parseAuthorize(res.json.authorizeUrl!);
    expect(b.clientId).toBe(src.clientId);
    const r = await finish("gdrive", b, { clientSecret: next });
    expect(r.error, r.location ?? "").toBeNull();
    const made = (await loadRemote(env.DB, await getAppKeys(env), r.connected!)).config as GdriveConfig;
    expect(made).toMatchObject({ clientId: src.clientId, clientSecret: next, encodeNames: true });

    // The source is deleted before the retry.
    const gone = await connect("gdrive", "retry-src-gone");
    const g = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-reuse")}`, appFrom: gone.id }), { error: "access_denied" });
    expect((await api("DELETE", `/api/remotes/${gone.id}`)).status).toBe(204);
    const deleted = await retry(g.retry);
    expect(deleted.status, deleted.text).toBe(400);
    expect(deleted.json.error).toEqual({ code: "invalid_config", message: "appFrom is not one of your remotes" });
    expect(await keptRows()).toBe(0);

    // The source's stored settings no longer open.
    const bad = await connect("gdrive", "retry-src-unreadable");
    const u = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-reuse")}`, appFrom: bad.id }), { error: "access_denied" });
    const keys = await getAppKeys(env);
    await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
      .bind(await seal(keys.credentialKey, {}, "remote:other"), bad.id)
      .run();
    try {
      const unreadable = await retry(u.retry);
      expect(unreadable.status, unreadable.text).toBe(409);
      expect(unreadable.json.error?.code).toBe("remote_credentials_unreadable");
      expect(unreadable.text).not.toContain(bad.clientSecret);
      expect(await keptRows()).toBe(0);
    } finally {
      await api("DELETE", `/api/remotes/${bad.id}`);
    }
  });

  it("a reconnect without a typed secret keeps none: the retry reads the stored secret again", async () => {
    const r0 = await connect("gdrive", "retry-re");
    const f = await failed("gdrive", await start({ remoteId: r0.id }), { error: "access_denied" });
    expect(await keptRequest(f.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: r0.id } });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(r0.clientSecret);
    const done = await finish("gdrive", parseAuthorize(res.json.authorizeUrl!), r0);
    expect(done.error, done.location ?? "").toBeNull();
    expect(done.connected).toBe(r0.id);

    // The stored secret changes (another person reconnects with a new one) between the failure and
    // the retry: the retried sign-in is redeemed with the new secret.
    const f2 = await failed("gdrive", await start({ remoteId: r0.id }), { error: "access_denied" });
    const next = rotated();
    await reconnectAs(MALLORY, "gdrive", r0.id, next);
    const res2 = await retry(f2.retry);
    expect(res2.status, res2.text).toBe(200);
    const done2 = await finish("gdrive", parseAuthorize(res2.json.authorizeUrl!), { clientSecret: next });
    expect(done2.error, done2.location ?? "").toBeNull();
    expect(done2.connected).toBe(r0.id);
    expect(await secretOf(r0.id)).toBe(next);
  });

  it("a reconnect with a typed secret and sameApp keeps both: the retried sign-in writes the secret into the other remote of the app", async () => {
    const a0 = await connect("gdrive", "retry-same");
    const s = await start({ type: "gdrive", name: `t9 ${unique("retry-same-b")}`, appFrom: a0.id });
    const b0 = (await finish("gdrive", s, a0)).connected!;
    expect(b0).not.toBeNull();
    const next = rotated();
    const f = await failed("gdrive", await start({ remoteId: a0.id, config: { clientSecret: next }, sameApp: true }), { error: "access_denied" });
    expect(f.location).not.toContain(next);
    expect(await keptRequest(f.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: a0.id, config: { clientSecret: next }, sameApp: true } });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(next);
    const r = await finish("gdrive", parseAuthorize(res.json.authorizeUrl!), { clientSecret: next });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a0.id);
    expect(new URL(r.location!, APP).searchParams.get("secret_updated")).toBe("1");
    expect(await secretOf(a0.id)).toBe(next);
    expect(await secretOf(b0)).toBe(next);
  });

  it("a reconnect draft sealed before secretTyped existed, with sameApp, still keeps its typed secret", async () => {
    const a0 = await connect("gdrive", "retry-legacy");
    const next = rotated();
    const a = await start({ remoteId: a0.id, config: { clientSecret: next }, sameApp: true });
    // The draft as this version seals it, then sealed again without `secretTyped` (as before the deploy).
    const keys = await getAppKeys(env);
    const hash = await stateHash(a.state);
    const row = await stateRow(a.state);
    expect(row).not.toBeNull();
    const draft = await open<Record<string, unknown>>(keys.credentialKey, row!.draft_sealed, `oauth-state:${hash}`);
    expect(draft).toMatchObject({ remoteId: a0.id, clientSecret: next, sameApp: true, secretTyped: true });
    delete draft.secretTyped;
    await env.DB.prepare("UPDATE oauth_states SET draft_sealed = ? WHERE state_hash = ?")
      .bind(await seal(keys.credentialKey, draft, `oauth-state:${hash}`), hash)
      .run();

    const f = await failed("gdrive", a, { error: "access_denied" });
    expect(f.retry).toMatch(TOKEN);
    expect(await keptRequest(f.retry!)).toEqual({ v: 1, origin: APP, start: { remoteId: a0.id, config: { clientSecret: next }, sameApp: true } });
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(next);
    const r = await finish("gdrive", parseAuthorize(res.json.authorizeUrl!), { clientSecret: next });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a0.id);
    expect(await secretOf(a0.id)).toBe(next);
  });

  it("a reconnect whose remote was deleted before the retry → 404 not_found, and nothing is kept", async () => {
    const g = await connect("gdrive", "retry-re-gone");
    const f = await failed("gdrive", await start({ remoteId: g.id }), { error: "access_denied" });
    expect(f.retry).toMatch(TOKEN);
    expect((await api("DELETE", `/api/remotes/${g.id}`)).status).toBe(204);
    const res = await retry(f.retry);
    expect(res.status, res.text).toBe(404);
    expect(res.json.error).toEqual({ code: "not_found", message: "remote not found" });
    expect(await keptRows()).toBe(0);
  });

  it("one kept sign-in per person, and a successful sign-in deletes the person's; another person's stays", async () => {
    const client = newClient("retry-one");
    const fresh = () => start({ type: "gdrive", name: `t9 ${unique("retry-one")}`, config: client });
    const theirs = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-one")}`, config: client }, APP, MALLORY), { error: "access_denied" }, { email: MALLORY });
    expect(theirs.retry).toMatch(TOKEN);

    const f1 = await failed("gdrive", await fresh(), { error: "access_denied" });
    const f2 = await failed("gdrive", await fresh(), { error: "access_denied" });
    expect(await keptRows()).toBe(1);
    expect(await keptRows(MALLORY)).toBe(1);
    expectGone(await retry(f1.retry));
    expect((await retry(f2.retry)).status).toBe(200);

    // A failed sign-in, then an unrelated successful connect by the same person.
    const f3 = await failed("gdrive", await fresh(), { error: "access_denied" });
    expect(await keptRows()).toBe(1);
    await connect("gdrive", "retry-unrelated");
    expect(await keptRows()).toBe(0);
    expectGone(await retry(f3.retry));

    expect(await keptRows(MALLORY)).toBe(1);
    expect((await retry(theirs.retry, { email: MALLORY })).status).toBe(200);
  });

  it("discard deletes the kept sign-in: 204 with an empty body, once audited; another person's discard deletes nothing", async () => {
    const client = newClient("retry-discard");
    const fresh = () => start({ type: "gdrive", name: `t9 ${unique("retry-discard")}`, config: client });
    const mark = await lastAuditId();
    const f = await failed("gdrive", await fresh(), { error: "access_denied" });
    const d = await discard(f.retry);
    expect(d.status, d.text).toBe(204);
    expect(d.text).toBe("");
    expect(await keptRow(f.retry!)).toBeNull();
    expectGone(await retry(f.retry));
    const again = await discard(f.retry);
    expect(again.status).toBe(204);
    expect(again.text).toBe("");
    expect((await auditAfter(mark)).filter((r) => r.action === "oauth.retry_discard")).toEqual([
      expect.objectContaining({ action: "oauth.retry_discard", actor: ACTOR, target: null }),
    ]);

    const g = await failed("gdrive", await fresh(), { error: "access_denied" });
    const theirs = await discard(g.retry, { email: MALLORY });
    expect(theirs.status).toBe(204);
    expect(await keptRow(g.retry!)).not.toBeNull();
    expect((await auditAfter(mark)).filter((r) => r.action === "oauth.retry_discard")).toHaveLength(1);
  });

  it("a discard whose audit fails after the row is deleted still answers 204, and logs the class only", async () => {
    const client = newClient("retry-discard-audit");
    const f = await failed("gdrive", await start({ type: "gdrive", name: `t9 ${unique("retry-discard-audit")}`, config: client }), {
      error: "access_denied",
    });
    expect(f.retry).toMatch(TOKEN);
    const mark = await lastAuditId();
    // The first query is the delete; the second, the audit, fails.
    let queries = 0;
    const noAudit = hookedDb(env.DB, {
      before: () => {
        if (++queries === 2) throw new Error("D1_ERROR: audit refused");
      },
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const req = await authedRequest(`${APP}/api/oauth/retry/discard`, {
        method: "POST",
        headers: { origin: APP, "content-type": "application/json" },
        body: JSON.stringify({ retry: f.retry }),
      });
      const res = await app.fetch(req, { ...env, DB: noAudit } as unknown as Env);
      expect(res.status).toBe(204);
      expect(await res.text()).toBe("");
      expect(queries).toBe(2);
      expect(errors.mock.calls).toEqual([["oauth retry: auditing the discard failed:", "Error"]]);
    } finally {
      errors.mockRestore();
    }
    expect(await keptRow(f.retry!)).toBeNull();
    expect((await auditAfter(mark)).map((r) => r.action)).not.toContain("oauth.retry_discard");
  });

  it("audit: oauth.retry_kept, oauth.retry instead of a second oauth.start, oauth.app_reuse again, oauth.retry_discard; no row holds a secret, a token or a state", async () => {
    const r0 = await connect("gdrive", "retry-audit-re");
    const src = await connect("gdrive", "retry-audit-src");
    const client = newClient("retry-audit");
    const mark = await lastAuditId();
    const states: string[] = [];
    const tokens: string[] = [];
    const failRetry = async (body: Record<string, unknown>) => {
      const a = await start(body);
      states.push(a.state);
      const f = await failed("gdrive", a, { error: "access_denied" });
      tokens.push(f.retry!);
      const res = await retry(f.retry);
      expect(res.status, res.text).toBe(200);
      states.push(parseAuthorize(res.json.authorizeUrl!).state);
    };
    await failRetry({ type: "gdrive", name: `t9 ${unique("retry-audit")}`, config: client });
    await failRetry({ remoteId: r0.id });
    await failRetry({ type: "gdrive", name: `t9 ${unique("retry-audit")}`, appFrom: src.id });
    const d = await start({ type: "gdrive", name: `t9 ${unique("retry-audit")}`, config: client });
    states.push(d.state);
    const df = await failed("gdrive", d, { error: "access_denied" });
    tokens.push(df.retry!);
    expect((await discard(df.retry)).status).toBe(204);

    const rows = await auditAfter(mark);
    expect(rows.filter((r) => r.action.startsWith("oauth.")).map(({ action, actor, target }) => ({ action, actor, target }))).toEqual([
      { action: "oauth.start", actor: ACTOR, target: null },
      { action: "oauth.retry_kept", actor: ACTOR, target: null },
      { action: "oauth.retry", actor: ACTOR, target: null },
      { action: "oauth.start", actor: ACTOR, target: r0.id },
      { action: "oauth.retry_kept", actor: ACTOR, target: r0.id },
      { action: "oauth.retry", actor: ACTOR, target: r0.id },
      { action: "oauth.start", actor: ACTOR, target: null },
      { action: "oauth.app_reuse", actor: ACTOR, target: src.id },
      { action: "oauth.retry_kept", actor: ACTOR, target: null },
      { action: "oauth.retry", actor: ACTOR, target: null },
      { action: "oauth.app_reuse", actor: ACTOR, target: src.id },
      { action: "oauth.start", actor: ACTOR, target: null },
      { action: "oauth.retry_kept", actor: ACTOR, target: null },
      { action: "oauth.retry_discard", actor: ACTOR, target: null },
    ]);
    const secrets = [client.clientSecret, r0.clientSecret, src.clientSecret, ...tokens, ...states, ...(await Promise.all(tokens.map((t) => stateHash(t))))];
    for (const row of rows) for (const s of secrets) expect(JSON.stringify(row)).not.toContain(s);
  });

  it("keeping never changes the outcome: a failed insert, a failed audit, a failed delete on success", async () => {
    const client = newClient("retry-hooked");
    const fresh = () => start({ type: "gdrive", name: `t9 ${unique("retry-hooked")}`, config: client });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The kept row's insert fails: still denied, without a retry.
      const a = await fresh();
      const refused = hookedDb(env.DB, {
        beforeBatch: () => {
          throw new Error("D1_ERROR: insert refused");
        },
      });
      const r = await callbackWith(refused, "gdrive", { state: a.state, error: "access_denied" });
      expect(r.location).toBe("/remotes?oauth_error=denied");
      expect(await keptRows()).toBe(0);
      expect(errors.mock.calls).toContainEqual(["oauth callback: keeping the sign-in failed:", "Error"]);

      // The oauth.retry_kept audit fails: the redirect still carries a retry that works.
      const mark = await lastAuditId();
      const b = await fresh();
      let kept = false;
      const noAudit = hookedDb(env.DB, {
        beforeBatch: () => {
          kept = true;
        },
        before: () => {
          if (kept) throw new Error("D1_ERROR: audit refused");
        },
      });
      const r2 = await callbackWith(noAudit, "gdrive", { state: b.state, error: "access_denied" });
      expect(r2.error).toBe("denied");
      expect(r2.retry).toMatch(TOKEN);
      expect(errors.mock.calls).toContainEqual(["oauth callback: auditing the kept sign-in failed:", "Error"]);
      expect((await auditAfter(mark)).map((x) => x.action)).not.toContain("oauth.retry_kept");
      const res = await retry(r2.retry);
      expect(res.status, res.text).toBe(200);

      // A kept sign-in, then a success whose delete of it fails (as does the token cache row,
      // both after the remote's insert): still connected, and the kept row is still there.
      const c = await failed("gdrive", await fresh(), { error: "access_denied" });
      expect(await keptRows()).toBe(1);
      let inserted = false;
      const noDelete = hookedDb(env.DB, {
        beforeBatch: () => {
          inserted = true;
        },
        before: () => {
          if (inserted) throw new Error("D1_ERROR: delete refused");
        },
      });
      const ok = await finishWith(noDelete, "gdrive", await fresh(), client);
      expect(ok.error, ok.location).toBeNull();
      expect(ok.location).toMatch(/^\/remotes\?connected=[0-9a-f-]{36}$/);
      expect(await keptRow(c.retry!)).not.toBeNull();

      // A non-CallbackError after the bindings (insertRemote's batch of two statements fails once):
      // `internal`, logged once by class, and kept (the kept row's batch, also two statements, works).
      let pairs = 0;
      const noInsert = hookedDb(env.DB, {
        beforeBatch: (size) => {
          if (size === 2 && ++pairs === 1) throw new Error("D1_ERROR: insert refused");
        },
      });
      const e = await fresh();
      const internal = await finishWith(noInsert, "gdrive", e, client);
      expect(internal.location).toMatch(/^\/remotes\?oauth_error=internal&retry=[A-Za-z0-9_-]{43}$/);
      expect(pairs).toBe(2);
      expect(errors.mock.calls.filter((args) => args[0] === "oauth callback: failed:")).toEqual([["oauth callback: failed:", "Error"]]);
      expect(await keptRow(internal.retry!)).not.toBeNull();
      expect(await keptRequest(internal.retry!)).toMatchObject({ v: 1, origin: APP, start: { type: "gdrive", config: { clientId: client.clientId } } });

      // Only the fixed lines and an error class were logged: no secret, token or state.
      for (const args of errors.mock.calls) {
        const line = args.map(String).join(" ");
        for (const s of [client.clientSecret, a.state, b.state, e.state, r2.retry!, c.retry!, internal.retry!]) expect(line).not.toContain(s);
      }
    } finally {
      errors.mockRestore();
    }
  });
});
