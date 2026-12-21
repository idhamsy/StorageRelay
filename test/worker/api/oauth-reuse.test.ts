// Connecting a new Google Drive or OneDrive remote with the OAuth app of an existing one
// (`appFrom` on POST /api/oauth/start, Ruling R2–R4, R8): the Worker copies the source remote's
// client id, client secret and (OneDrive) tenant into the sealed draft; the secret never reaches
// the browser, a URL, the state row, an audit row or an error body. And a reconnect with
// `sameApp: true` (Ruling R7, R8): once its sign-in succeeded, its client secret is written into
// the other remotes of the same type and client id (`shareClientSecret`). Through the Worker's
// real fetch handler (Access JWT, CSRF guard), D1 and the routed fakes; each test has its own
// OAuth client id at the shared fake token endpoint (reset in afterAll).
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { markReconnect } from "../../../src/db/oauth.js";
import { loadRemote, shareClientSecret, updateRemote } from "../../../src/db/remotes.js";
import { stateHash } from "../../../src/oauth/pkce.js";
import type { DropboxConfig } from "../../../src/providers/dropbox.js";
import type { GdriveConfig } from "../../../src/providers/gdrive.js";
import type { OnedriveConfig } from "../../../src/providers/onedrive.js";
import type { PcloudConfig } from "../../../src/providers/pcloud.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import { getAppKeys, seal } from "../../../src/secrets.js";
import { hookedDb } from "../d1-hooks.js";
import {
  ACTOR,
  APP,
  api,
  call,
  connect,
  connectPcloud,
  finish,
  finishPcloud,
  newClient,
  newPcloudUserid,
  oauthFake,
  parseAuthorize,
  resetClients,
  start,
  storedTokens,
  unique,
  type OAuthKind,
} from "./oauth-flow.js";

afterAll(resetClients);

async function stateRow(state: string) {
  return env.DB.prepare("SELECT * FROM oauth_states WHERE state_hash = ?")
    .bind(await stateHash(state))
    .first<{ state_hash: string; provider: string; actor: string; draft_sealed: string; created_at: number; expires_at: number }>();
}

async function remotesNamed(name: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM remotes WHERE name = ?").bind(name).first<{ n: number }>())!.n;
}

/** The highest audit row id now: rows written after it are this test's. */
async function lastAuditId(): Promise<number> {
  return (await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM audit").first<{ id: number }>())!.id;
}

async function auditAfter(id: number): Promise<{ action: string; actor: string; target: string | null }[]> {
  const { results } = await env.DB.prepare("SELECT action, actor, target FROM audit WHERE id > ? ORDER BY id")
    .bind(id)
    .all<{ action: string; actor: string; target: string | null }>();
  return results;
}

/** POST /api/oauth/start through `call`, so the raw text is at hand. */
const startRaw = (body: unknown) => call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body });

describe("POST /api/oauth/start with appFrom", () => {
  it("gdrive: the whole flow copies the source's client into a new, separate remote; no secret leaves", async () => {
    const src = await connect("gdrive", "reuse-src");
    const name = `t9 ${unique("reuse-new")}`;
    const res = await startRaw({ type: "gdrive", name, appFrom: src.id, config: { encodeNames: true } });
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["authorizeUrl"]);
    expect(res.text).not.toContain(src.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.clientId).toBe(src.clientId);
    expect(a.url.searchParams.get("client_secret")).toBeNull();
    expect(a.url.toString()).not.toContain(src.clientSecret);

    // The state row holds the draft sealed: neither the secret nor the client id in any column.
    const row = await stateRow(a.state);
    expect(row).not.toBeNull();
    for (const value of Object.values(row!)) {
      expect(String(value)).not.toContain(src.clientSecret);
      expect(String(value)).not.toContain(src.clientId);
    }
    expect(await remotesNamed(name)).toBe(0);

    // The fake token endpoint redeems the code only with the source's client id AND secret: a
    // `connected` answer proves the Worker sent both.
    const r = await finish("gdrive", a, { clientSecret: src.clientSecret });
    expect(r.status).toBe(303);
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;
    expect(id).not.toBeNull();
    expect(id).not.toBe(src.id);
    expect(await remotesNamed(name)).toBe(1);

    const keys = await getAppKeys(env);
    const made = await loadRemote(env.DB, keys, id);
    expect(made.type).toBe("gdrive");
    const cfg = made.config as GdriveConfig;
    const source = (await loadRemote(env.DB, keys, src.id)).config as GdriveConfig;
    expect(cfg.clientId).toBe(src.clientId);
    expect(cfg.clientSecret).toBe(src.clientSecret);
    expect(cfg.encodeNames).toBe(true);
    // Its own sign-in: its own refresh token, not the source's.
    expect(cfg.refreshToken).toMatch(/^rt-/);
    expect(cfg.refreshToken).not.toBe(source.refreshToken);
    expect((await storedTokens(id))?.refreshToken).toBe(cfg.refreshToken);

    const all = await api<{ id: string; config: Record<string, unknown> | null }[]>("GET", "/api/remotes");
    expect(all.status, all.text).toBe(200);
    const shown = all.json.find((x) => x.id === id);
    expect(shown).toBeDefined();
    expect(shown!.config).toMatchObject({ clientId: src.clientId, clientSecret: null, refreshToken: null, encodeNames: true });
    expect(all.text).not.toContain(src.clientSecret);
  });

  it("audits oauth.start (target null) and oauth.app_reuse (target the source's id), and no audit row holds the secret", async () => {
    const src = await connect("gdrive", "reuse-audit");
    const mark = await lastAuditId();
    const res = await startRaw({ type: "gdrive", name: `t9 ${unique("reuse-audit-new")}`, appFrom: src.id });
    expect(res.status, res.text).toBe(200);
    const rows = (await auditAfter(mark)).filter((r) => r.action.startsWith("oauth."));
    expect(rows).toEqual([
      { action: "oauth.start", actor: ACTOR, target: null },
      { action: "oauth.app_reuse", actor: ACTOR, target: src.id },
    ]);
    const { results } = await env.DB.prepare("SELECT action, target FROM audit").all<{ action: string; target: string | null }>();
    for (const r of results) {
      expect(r.action).not.toContain(src.clientSecret);
      expect(String(r.target)).not.toContain(src.clientSecret);
    }
  });

  it("onedrive: the tenant (account type) is copied from the source remote", async () => {
    const src = await connect("onedrive", "reuse-od", { tenant: "organizations" });
    const name = `t9 ${unique("reuse-od-new")}`;
    const res = await startRaw({ type: "onedrive", name, appFrom: src.id });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(src.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
    expect(a.clientId).toBe(src.clientId);
    expect(a.url.searchParams.get("client_secret")).toBeNull();

    const r = await finish("onedrive", a, { clientSecret: src.clientSecret });
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;
    expect(id).not.toBe(src.id);
    const made = (await loadRemote(env.DB, await getAppKeys(env), id)).config as OnedriveConfig;
    expect(made.tenant).toBe("organizations");
    expect(made.clientId).toBe(src.clientId);
    expect(made.clientSecret).toBe(src.clientSecret);
    expect(made.encodeNames).toBe(false);
  });

  it("(Dropbox plan Task 7) dropbox: the app key and secret are copied from a Dropbox source; a OneDrive source, or encodeNames true, is refused", async () => {
    const src = await connect("dropbox", "reuse-dbx");
    const name = `t9 ${unique("reuse-dbx-new")}`;
    const res = await startRaw({ type: "dropbox", name, appFrom: src.id });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(src.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://www.dropbox.com/oauth2/authorize");
    expect(a.clientId).toBe(src.clientId);
    expect(a.url.toString()).not.toContain(src.clientSecret);

    // The fake token endpoint redeems the code only with the source's app key AND secret.
    const r = await finish("dropbox", a, { clientSecret: src.clientSecret });
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;
    expect(id).not.toBe(src.id);
    const keys = await getAppKeys(env);
    const made = (await loadRemote(env.DB, keys, id)).config as DropboxConfig;
    const source = (await loadRemote(env.DB, keys, src.id)).config as DropboxConfig;
    expect(made).toMatchObject({ clientId: src.clientId, clientSecret: src.clientSecret, accountId: source.accountId });
    expect(made.refreshToken).not.toBe(source.refreshToken);
    expect("encodeNames" in made).toBe(false);

    const od = await connect("onedrive", "reuse-dbx-od");
    for (const [body, message] of [
      [{ type: "dropbox", name: `t9 ${unique("reuse-dbx-bad")}`, appFrom: od.id }, "appFrom must be a remote of the same type"],
      [{ type: "onedrive", name: `t9 ${unique("reuse-dbx-bad")}`, appFrom: src.id }, "appFrom must be a remote of the same type"],
      [{ type: "dropbox", name: `t9 ${unique("reuse-dbx-bad")}`, appFrom: src.id, config: { encodeNames: true } }, "encodeNames is not available for Dropbox"],
    ] as const) {
      const bad = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, { body });
      expect(bad.status, bad.text).toBe(400);
      expect(bad.json.error).toEqual({ code: "invalid_config", message });
      for (const s of [src.clientSecret, od.clientSecret]) expect(bad.text).not.toContain(s);
      expect(await remotesNamed(body.name)).toBe(0);
    }
  });

  it("(pCloud plan Task 7) pcloud: the client is copied from a pCloud source, for a second pCloud account of the app; a Dropbox source, or encodeNames true, is refused", async () => {
    const src = await connectPcloud("reuse-pc", { region: "eu" });
    const name = `t9 ${unique("reuse-pc-new")}`;
    const res = await call<{ authorizeUrl: string }>("POST", `${APP}/api/oauth/start`, { body: { type: "pcloud", name, appFrom: src.id } });
    expect(res.status, res.text).toBe(200);
    expect(res.text).not.toContain(src.clientSecret);
    const a = parseAuthorize(res.json.authorizeUrl);
    expect(a.url.origin + a.url.pathname).toBe("https://my.pcloud.com/oauth2/authorize");
    expect(a.clientId).toBe(src.clientId);
    expect(a.url.toString()).not.toContain(src.clientSecret);

    // The fake token endpoint redeems the code only with the source's client id AND secret.
    const userid = newPcloudUserid();
    const r = await finishPcloud(a, { clientSecret: src.clientSecret }, { region: "eu", userid });
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;
    expect(id).not.toBe(src.id);
    const keys = await getAppKeys(env);
    const made = (await loadRemote(env.DB, keys, id)).config as PcloudConfig;
    const source = (await loadRemote(env.DB, keys, src.id)).config as PcloudConfig;
    expect(made).toMatchObject({ clientId: src.clientId, clientSecret: src.clientSecret, region: "eu", userId: userid });
    expect(made.userId).not.toBe(source.userId);
    expect(made.accessToken).not.toBe(source.accessToken);
    expect("encodeNames" in made).toBe(false);

    const dbx = await connect("dropbox", "reuse-pc-dbx");
    for (const [body, message] of [
      [{ type: "pcloud", name: `t9 ${unique("reuse-pc-bad")}`, appFrom: dbx.id }, "appFrom must be a remote of the same type"],
      [{ type: "dropbox", name: `t9 ${unique("reuse-pc-bad")}`, appFrom: src.id }, "appFrom must be a remote of the same type"],
      [{ type: "pcloud", name: `t9 ${unique("reuse-pc-bad")}`, appFrom: src.id, config: { encodeNames: true } }, "encodeNames is not available for pCloud"],
    ] as const) {
      const bad = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, { body });
      expect(bad.status, bad.text).toBe(400);
      expect(bad.json.error).toEqual({ code: "invalid_config", message });
      for (const s of [src.clientSecret, dbx.clientSecret]) expect(bad.text).not.toContain(s);
      expect(await remotesNamed(body.name)).toBe(0);
    }
  });

  it("refuses a bad appFrom, another type, a client sent along, and appFrom on a reconnect, without echoing the secret", async () => {
    const src = await connect("gdrive", "reuse-refuse");
    const od = await connect("onedrive", "reuse-refuse-od");
    const bad = async (body: Record<string, unknown>, status: number, code: string, messageStart: string) => {
      const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, { body });
      expect(res.status, res.text).toBe(status);
      expect(res.json.error.code, res.text).toBe(code);
      expect(res.json.error.message.startsWith(messageStart), res.text).toBe(true);
      expect(res.text).not.toContain(src.clientSecret);
      expect(res.text).not.toContain(od.clientSecret);
      if (typeof body.name === "string") expect(await remotesNamed(body.name)).toBe(0);
    };
    const named = (extra: Record<string, unknown>) => ({ type: "gdrive", name: `t9 ${unique("reuse-bad")}`, ...extra });

    await bad(named({ appFrom: 7 }), 400, "invalid_config", "appFrom must be the id of a remote");
    await bad(named({ appFrom: "" }), 400, "invalid_config", "appFrom must be the id of a remote");
    await bad(named({ appFrom: "a".repeat(65) }), 400, "invalid_config", "appFrom must be the id of a remote");
    await bad(named({ appFrom: crypto.randomUUID() }), 400, "invalid_config", "appFrom is not one of your remotes");
    await bad(named({ appFrom: src.id, config: "x" }), 400, "invalid_config", "config must be an object");

    // A remote of another kind: S3 (no client at all), and the other OAuth type.
    const s3 = await api<{ id: string }>("POST", "/api/remotes", {
      name: `t9 ${unique("reuse-s3")}`,
      type: "s3",
      config: { endpoint: "https://s3.fake.test", region: "us-east-1", bucket: "t9-oauth", accessKeyId: "k", secretAccessKey: "s", pathStyle: true },
    });
    expect(s3.status, s3.text).toBe(201);
    await bad(named({ appFrom: s3.json.id }), 400, "invalid_config", "appFrom must be a remote of the same type");
    await bad({ type: "onedrive", name: `t9 ${unique("reuse-bad")}`, appFrom: src.id }, 400, "invalid_config", "appFrom must be a remote of the same type");
    await bad({ type: "gdrive", name: `t9 ${unique("reuse-bad")}`, appFrom: od.id }, 400, "invalid_config", "appFrom must be a remote of the same type");

    // A client sent along is refused, not merged.
    const combined = "appFrom cannot be combined with clientId, clientSecret or tenant";
    await bad(named({ appFrom: src.id, config: { clientId: "other.apps.example" } }), 400, "invalid_config", combined);
    await bad(named({ appFrom: src.id, config: { clientSecret: "typed-secret" } }), 400, "invalid_config", combined);
    await bad({ type: "onedrive", name: `t9 ${unique("reuse-bad")}`, appFrom: od.id, config: { tenant: "consumers" } }, 400, "invalid_config", combined);

    // A reconnect keeps its own client.
    await bad({ remoteId: src.id, appFrom: src.id }, 400, "invalid_config", "appFrom is only for a new remote");

    // A taken name with a valid appFrom: 409, and still one remote of that name.
    const taken = await call<{ error: { code: string } }>("POST", `${APP}/api/oauth/start`, {
      body: { type: "gdrive", name: src.name, appFrom: src.id },
    });
    expect(taken.status, taken.text).toBe(409);
    expect(taken.json.error.code).toBe("name_taken");
    expect(taken.text).not.toContain(src.clientSecret);
    expect(await remotesNamed(src.name)).toBe(1);
  });

  it("a source whose stored settings do not open → 409 remote_credentials_unreadable", async () => {
    const src = await connect("gdrive", "reuse-unreadable");
    const keys = await getAppKeys(env);
    await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
      .bind(await seal(keys.credentialKey, {}, "remote:other"), src.id)
      .run();
    const name = `t9 ${unique("reuse-unreadable-new")}`;
    const mark = await lastAuditId();
    const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, {
      body: { type: "gdrive", name, appFrom: src.id },
    });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("remote_credentials_unreadable");
    expect(res.json.error.message).toBe(
      "the stored settings of the chosen remote cannot be read — enter the client ID and secret instead",
    );
    expect(res.text).not.toContain(src.clientSecret);
    expect(await remotesNamed(name)).toBe(0);
    expect((await auditAfter(mark)).map((r) => r.action)).not.toContain("oauth.app_reuse");
    // Gone again: "reconnect with sameApp" below counts every unreadable Drive remote as failed.
    expect((await api("DELETE", `/api/remotes/${src.id}`)).status).toBe(204);
  });

  it("the copy is independent: after the source is deleted, the new remote still opens and refreshes with the copied secret", async () => {
    const src = await connect("gdrive", "reuse-indep");
    const res = await startRaw({ type: "gdrive", name: `t9 ${unique("reuse-indep-new")}`, appFrom: src.id });
    expect(res.status, res.text).toBe(200);
    const r = await finish("gdrive", parseAuthorize(res.json.authorizeUrl), { clientSecret: src.clientSecret });
    expect(r.error, r.location ?? "").toBeNull();
    const id = r.connected!;

    const del = await api("DELETE", `/api/remotes/${src.id}`);
    expect(del.status, del.text).toBe(204);

    const keys = await getAppKeys(env);
    const made = (await loadRemote(env.DB, keys, id)).config as GdriveConfig;
    expect(made.clientId).toBe(src.clientId);
    expect(made.clientSecret).toBe(src.clientSecret);

    // The cached access token is expired at the provider: Drive answers 401 and the remote
    // refreshes, which the fake token endpoint grants only with the copied client id and secret.
    const before = await storedTokens(id);
    expect(before).not.toBeNull();
    await oauthFake.expire(before!.accessToken);
    const test = await api<{ ok: boolean; detail?: string }>("POST", `/api/remotes/${id}/test`);
    expect(test.status, test.text).toBe(200);
    expect(test.json, test.text).toEqual({ ok: true });
    const after = await storedTokens(id);
    expect(after?.accessToken).not.toBe(before!.accessToken);
  });

  it("the CSRF rule holds: a start with appFrom needs the Origin and JSON content type", async () => {
    const src = await connect("gdrive", "reuse-csrf");
    const name = `t9 ${unique("reuse-csrf-new")}`;
    const body = { type: "gdrive", name, appFrom: src.id };
    const mark = await lastAuditId();
    for (const headers of [
      { origin: "https://evil.example", "content-type": "application/json" },
      { origin: APP, "content-type": "text/plain" },
      { origin: APP, "content-type": "application/x-www-form-urlencoded" },
    ]) {
      const res = await call<{ error: { code: string } }>("POST", `${APP}/api/oauth/start`, { body, headers });
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.json.error.code).toBe("csrf");
      expect(res.text).not.toContain(src.clientSecret);
    }
    // A cross-site POST is refused too (the callback exemption is for GET only).
    const cross = await call<{ error: { code: string } }>("POST", `${APP}/api/oauth/start`, {
      body,
      headers: { origin: "https://accounts.google.com", "content-type": "application/json", "sec-fetch-site": "cross-site" },
    });
    expect(cross.status).toBe(403);
    expect(cross.text).not.toContain(src.clientSecret);
    // Refused before the route: no state, no audit row of a reuse, no remote.
    expect((await auditAfter(mark)).map((r) => r.action)).not.toContain("oauth.app_reuse");
    expect(await remotesNamed(name)).toBe(0);
  });
});

/* ------------------------------------------------------------------ reconnect with sameApp (Task 4) */

async function tokenRow(remoteId: string) {
  return env.DB.prepare("SELECT token_sealed, reconnect FROM oauth_tokens WHERE remote_id = ?")
    .bind(remoteId)
    .first<{ token_sealed: string | null; reconnect: string | null }>();
}

async function sealedConfig(remoteId: string): Promise<string | null> {
  return (await env.DB.prepare("SELECT config_sealed FROM remotes WHERE id = ?").bind(remoteId).first<{ config_sealed: string }>())
    ?.config_sealed ?? null;
}

async function secretOf(remoteId: string): Promise<string> {
  return ((await loadRemote(env.DB, await getAppKeys(env), remoteId)).config as { clientSecret: string }).clientSecret;
}

/** Another writer stores remote `id`'s settings again unchanged: a new sealed value, so a compare-and-set on the old one is lost. */
async function reseal(id: string): Promise<void> {
  const keys = await getAppKeys(env);
  const same = await loadRemote(env.DB, keys, id);
  await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
    .bind(await seal(keys.credentialKey, same, `remote:${id}`), id)
    .run();
}

/** A new remote with the app of `src` (`appFrom`), through the whole flow: its id. */
async function reuse(type: OAuthKind, src: { id: string; clientSecret: string }, config: { encodeNames?: boolean } = {}) {
  const a = await start({ type, name: `t9 ${unique("same-app")}`, appFrom: src.id, config });
  const r = await finish(type, a, { clientSecret: src.clientSecret });
  expect(r.error, r.location ?? "").toBeNull();
  return r.connected!;
}

/** A remote connected with `client` typed (OneDrive: with `tenant`), through the whole flow: its id. */
async function connectWith(type: "gdrive" | "onedrive", client: { clientId: string; clientSecret: string }, tenant?: string) {
  const config: Record<string, unknown> = { ...client };
  if (tenant !== undefined) config.tenant = tenant;
  const a = await start({ type, name: `t9 ${unique("same-app")}`, config });
  const r = await finish(type, a, client);
  expect(r.error, r.location ?? "").toBeNull();
  return r.connected!;
}

/**
 * A reconnect of `id` with the new client secret `secret` and the extra body fields `extra`,
 * signed in at the fake with `signIn` (default `secret`; another value makes the exchange fail).
 */
async function reconnect(type: OAuthKind, id: string, secret: string, extra: Record<string, unknown>, signIn = secret) {
  const a = await start({ remoteId: id, config: { clientSecret: secret }, ...extra });
  const r = await finish(type, a, { clientSecret: signIn });
  const q = r.location === null ? null : new URL(r.location, APP).searchParams;
  return { ...r, updated: q?.get("secret_updated") ?? null, failed: q?.get("secret_failed") ?? null };
}

const rotated = () => `t9-rotated-${unique("s")}-NeverLeak`;

describe("reconnect with sameApp", () => {
  it("sameApp without a sent client secret is ignored: the saved secret is never shared", async () => {
    const a = await connect("gdrive", "same-untyped");
    const b = await reuse("gdrive", a);
    const before = await sealedConfig(b);
    const mark = await lastAuditId();
    const saved = await secretOf(a.id);
    const s = await start({ remoteId: a.id, sameApp: true });
    const r = await finish("gdrive", s, { clientSecret: saved });
    expect(r.status).toBe(303);
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a.id);
    const q = new URL(r.location ?? "", APP).searchParams;
    expect(q.get("secret_updated")).toBeNull();
    expect(q.get("secret_failed")).toBeNull();
    expect(await sealedConfig(b)).toBe(before);
    expect((await auditAfter(mark)).map((x) => x.action)).not.toContain("remote.client_secret");
  });

  it("gdrive: the new secret is written into the other remotes of the app only; refresh tokens, accounts and options stay; audited per remote", async () => {
    const a = await connect("gdrive", "same-a");
    const b = await reuse("gdrive", a, { encodeNames: true });
    const c = await connect("gdrive", "same-c"); // its own app
    const keys = await getAppKeys(env);
    const bBefore = await loadRemote(env.DB, keys, b);
    const cBefore = await loadRemote(env.DB, keys, c.id);
    const bToken = (await tokenRow(b))!.token_sealed;
    const next = rotated();
    const mark = await lastAuditId();

    const r = await reconnect("gdrive", a.id, next, { sameApp: true });
    expect(r.status).toBe(303);
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a.id);
    expect(r.updated).toBe("1");
    expect(r.failed).toBeNull();
    expect(r.location).not.toContain(next);

    expect(await secretOf(a.id)).toBe(next);
    // Only the secret changed: B's refresh token, account, account id and encodeNames stay.
    const bAfter = await loadRemote(env.DB, keys, b);
    expect(bAfter).toEqual({ ...bBefore, config: { ...bBefore.config, clientSecret: next } });
    expect((bAfter.config as GdriveConfig).encodeNames).toBe(true);
    // No token row is written for B.
    expect((await tokenRow(b))!.token_sealed).toBe(bToken);
    // Another app: untouched.
    expect(await loadRemote(env.DB, keys, c.id)).toEqual(cBefore);

    const rows = await auditAfter(mark);
    expect(rows.filter((x) => x.action === "remote.client_secret")).toEqual([{ action: "remote.client_secret", actor: ACTOR, target: b }]);
    for (const row of rows) for (const v of Object.values(row)) expect(String(v)).not.toContain(next);
    const all = await api("GET", "/api/remotes");
    expect(all.status, all.text).toBe(200);
    expect(all.text).not.toContain(next);
  });

  it("(Dropbox plan Task 7) dropbox: the new app secret is written into the other Dropbox remotes of the app only; account and refresh token stay", async () => {
    const a = await connect("dropbox", "same-dbx-a");
    const b = await reuse("dropbox", a);
    const c = await connect("dropbox", "same-dbx-c"); // its own app
    const keys = await getAppKeys(env);
    const bBefore = await loadRemote(env.DB, keys, b);
    const cBefore = await loadRemote(env.DB, keys, c.id);
    const bToken = (await tokenRow(b))!.token_sealed;
    const next = rotated();
    const mark = await lastAuditId();

    const r = await reconnect("dropbox", a.id, next, { sameApp: true });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a.id);
    expect(r.updated).toBe("1");
    expect(r.failed).toBeNull();
    expect(r.location).not.toContain(next);

    expect(await secretOf(a.id)).toBe(next);
    const bAfter = await loadRemote(env.DB, keys, b);
    expect(bAfter).toEqual({ ...bBefore, config: { ...bBefore.config, clientSecret: next } });
    expect((bAfter.config as DropboxConfig).accountId).toBe((bBefore.config as DropboxConfig).accountId);
    expect((await tokenRow(b))!.token_sealed).toBe(bToken);
    expect(await loadRemote(env.DB, keys, c.id)).toEqual(cBefore);
    const rows = await auditAfter(mark);
    expect(rows.filter((x) => x.action === "remote.client_secret")).toEqual([{ action: "remote.client_secret", actor: ACTOR, target: b }]);
  });

  it("(pCloud plan Task 7) pcloud: the new client secret is written into the other pCloud remotes of the app only; their tokens, accounts and regions stay", async () => {
    const a = await connectPcloud("same-pc-a", { region: "us" });
    // A second account of the same app, in the other region.
    const b = await connectPcloud("same-pc-b", { region: "eu", client: { clientId: a.clientId, clientSecret: a.clientSecret } });
    const c = await connectPcloud("same-pc-c"); // its own app
    const keys = await getAppKeys(env);
    const bBefore = await loadRemote(env.DB, keys, b.id);
    const cBefore = await loadRemote(env.DB, keys, c.id);
    const bToken = (await tokenRow(b.id))!.token_sealed;
    const next = rotated();
    const mark = await lastAuditId();

    const s = await start({ remoteId: a.id, config: { clientSecret: next }, sameApp: true });
    const r = await finishPcloud(s, { clientSecret: next }, { region: "us", userid: a.userid });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(a.id);
    const q = new URL(r.location!, APP).searchParams;
    expect(q.get("secret_updated")).toBe("1");
    expect(q.get("secret_failed")).toBeNull();
    expect(r.location).not.toContain(next);

    expect(await secretOf(a.id)).toBe(next);
    const bAfter = await loadRemote(env.DB, keys, b.id);
    expect(bAfter).toEqual({ ...bBefore, config: { ...bBefore.config, clientSecret: next } });
    expect((bAfter.config as PcloudConfig).accessToken).toBe((bBefore.config as PcloudConfig).accessToken);
    expect((await tokenRow(b.id))!.token_sealed).toBe(bToken);
    expect(await loadRemote(env.DB, keys, c.id)).toEqual(cBefore);
    const rows = await auditAfter(mark);
    expect(rows.filter((x) => x.action === "remote.client_secret")).toEqual([{ action: "remote.client_secret", actor: ACTOR, target: b.id }]);
  });

  it("a client_rejected flag on a sharer is cleared; a revoked flag stays, though the secret is written; a sharer that already holds it only loses its flag", async () => {
    const a = await connect("gdrive", "same-flag");
    const b = await reuse("gdrive", a);
    const d = await reuse("gdrive", a);
    const e = await reuse("gdrive", a);
    const keys = await getAppKeys(env);
    const next = rotated();
    // E already holds the new secret (saved by hand earlier, say).
    const eStored = await loadRemote(env.DB, keys, e);
    const eName = (await env.DB.prepare("SELECT name FROM remotes WHERE id = ?").bind(e).first<{ name: string }>())!.name;
    await updateRemote(env.DB, keys, e, eName, { ...eStored, config: { ...eStored.config, clientSecret: next } } as RemoteConfig, ACTOR);
    const eSealed = await sealedConfig(e);
    const rowB = await tokenRow(b);
    expect(await markReconnect(env.DB, b, "client_rejected", rowB!.token_sealed, Date.now())).toBe(true);
    expect(await markReconnect(env.DB, d, "revoked", (await tokenRow(d))!.token_sealed, Date.now())).toBe(true);
    expect(await markReconnect(env.DB, e, "client_rejected", (await tokenRow(e))!.token_sealed, Date.now())).toBe(true);
    const mark = await lastAuditId();

    const r = await reconnect("gdrive", a.id, next, { sameApp: true });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.updated).toBe("2"); // B and D; E held it already
    expect(r.failed).toBeNull();

    expect(await tokenRow(b)).toEqual({ token_sealed: rowB!.token_sealed, reconnect: null });
    expect(await secretOf(b)).toBe(next);
    expect((await tokenRow(d))!.reconnect).toBe("revoked");
    expect(await secretOf(d)).toBe(next);
    expect((await tokenRow(e))!.reconnect).toBeNull();
    expect(await sealedConfig(e)).toBe(eSealed);
    const targets = (await auditAfter(mark)).filter((x) => x.action === "remote.client_secret").map((x) => x.target);
    expect(targets).toHaveLength(2);
    expect(targets).toEqual(expect.arrayContaining([b, d]));
  });

  it("without sameApp, or with sameApp false, the other remotes keep their secret and the redirect is just connected=<id>", async () => {
    for (const extra of [{}, { sameApp: false }]) {
      const a = await connect("gdrive", "same-off");
      const b = await reuse("gdrive", a);
      const before = await sealedConfig(b);
      const next = rotated();
      const r = await reconnect("gdrive", a.id, next, extra);
      expect(r.location, JSON.stringify(extra)).toBe(`/remotes?connected=${a.id}`);
      expect(await secretOf(a.id)).toBe(next);
      expect(await sealedConfig(b), JSON.stringify(extra)).toBe(before);
      expect(await secretOf(b)).toBe(a.clientSecret);
    }
  });

  it("a failed exchange (the new secret is wrong) changes no remote", async () => {
    const a = await connect("gdrive", "same-exchange");
    const b = await reuse("gdrive", a);
    const before = await sealedConfig(b);
    const aBefore = await sealedConfig(a.id);
    const mistyped = rotated();
    // The provider's client holds another secret: the code is redeemed only with that one.
    const r = await reconnect("gdrive", a.id, mistyped, { sameApp: true }, rotated());
    expect(r).toMatchObject({ status: 303, error: "exchange", connected: null, updated: null, failed: null });
    expect(await sealedConfig(b)).toBe(before);
    expect(await sealedConfig(a.id)).toBe(aBefore);
  });

  it("account_mismatch on the reconnect changes no other remote", async () => {
    const a = await connect("gdrive", "same-mismatch");
    const b = await reuse("gdrive", a);
    const keys = await getAppKeys(env);
    // A belongs to another Google account than the one the fake signs in.
    const stored = await loadRemote(env.DB, keys, a.id);
    await updateRemote(env.DB, keys, a.id, a.name, { ...stored, config: { ...stored.config, accountId: "another-permission-id" } } as RemoteConfig, ACTOR);
    const before = await sealedConfig(b);
    const mark = await lastAuditId();
    const r = await reconnect("gdrive", a.id, rotated(), { sameApp: true });
    expect(r).toMatchObject({ status: 303, error: "account_mismatch", connected: null, updated: null });
    expect(await sealedConfig(b)).toBe(before);
    expect((await auditAfter(mark)).map((x) => x.action)).not.toContain("remote.client_secret");
  });

  it("sameApp that is not a boolean → 400 invalid_config; on a connect body it is ignored", async () => {
    const a = await connect("gdrive", "same-bad");
    for (const sameApp of ["yes", 1, null]) {
      const res = await call<{ error: { code: string; message: string } }>("POST", `${APP}/api/oauth/start`, {
        body: { remoteId: a.id, config: { clientSecret: "t9-typed-NeverLeak" }, sameApp },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message: "sameApp must be a boolean" });
      expect(res.text).not.toContain("t9-typed-NeverLeak");
      expect(res.text).not.toContain(a.clientSecret);
    }
    for (const sameApp of [true, "yes"]) {
      const client = newClient("same-connect");
      const s = await start({ type: "gdrive", name: `t9 ${unique("same-connect")}`, config: client, sameApp });
      const r = await finish("gdrive", s, client);
      expect(r.error, r.location ?? "").toBeNull();
      expect(r.location).toBe(`/remotes?connected=${r.connected}`);
    }
  });

  it("onedrive: remotes of one client id and different tenants all get the secret, each keeping its tenant", async () => {
    const client = newClient("same-od");
    const r0 = await connectWith("onedrive", client, "consumers");
    const s1 = await connectWith("onedrive", client, "organizations");
    const s2 = await connectWith("onedrive", client, "common");
    const keys = await getAppKeys(env);
    const before1 = (await loadRemote(env.DB, keys, s1)).config as OnedriveConfig;
    const next = rotated();
    const r = await reconnect("onedrive", r0, next, { sameApp: true });
    expect(r.error, r.location ?? "").toBeNull();
    expect(r.connected).toBe(r0);
    expect(r.updated).toBe("2");
    expect(r.failed).toBeNull();
    for (const [id, tenant] of [[s1, "organizations"], [s2, "common"]] as const) {
      const cfg = (await loadRemote(env.DB, keys, id)).config as OnedriveConfig;
      expect(cfg.clientSecret, tenant).toBe(next);
      expect(cfg.tenant, tenant).toBe(tenant);
      expect(cfg.clientId, tenant).toBe(client.clientId);
    }
    const after1 = (await loadRemote(env.DB, keys, s1)).config as OnedriveConfig;
    expect(after1).toEqual({ ...before1, clientSecret: next });
    expect(((await loadRemote(env.DB, keys, r0)).config as OnedriveConfig).tenant).toBe("consumers");
  });

  it("shareClientSecret: a lost compare-and-set is read again and then counts as updated; one lost every time counts as failed and writes nothing", async () => {
    const keys = await getAppKeys(env);
    // One lost attempt (B is the only other remote of A's app).
    const a = await connect("gdrive", "same-cas");
    const b = await reuse("gdrive", a);
    const next = rotated();
    let batches = 0;
    const once = hookedDb(env.DB, {
      // A sharer's batch (config, audit, flag): another writer stores B again before the first.
      beforeBatch: async (size) => {
        if (size !== 3) return;
        if (++batches === 1) await reseal(b);
      },
    });
    const mark = await lastAuditId();
    expect(await shareClientSecret(once, keys, { type: "gdrive", clientId: a.clientId, clientSecret: next, except: a.id }, ACTOR)).toEqual({
      updated: 1,
      failed: 0,
    });
    expect(batches).toBe(2);
    expect(await secretOf(b)).toBe(next);
    expect((await auditAfter(mark)).filter((x) => x.action === "remote.client_secret")).toEqual([
      { action: "remote.client_secret", actor: ACTOR, target: b },
    ]);

    // Every attempt lost: failed, and neither the config nor an audit row is written.
    const a2 = await connect("gdrive", "same-cas-all");
    const c = await reuse("gdrive", a2);
    const before = await loadRemote(env.DB, keys, c);
    let tries = 0;
    const always = hookedDb(env.DB, {
      beforeBatch: async (size) => {
        if (size !== 3) return;
        tries++;
        await reseal(c);
      },
    });
    const mark2 = await lastAuditId();
    expect(
      await shareClientSecret(always, keys, { type: "gdrive", clientId: a2.clientId, clientSecret: rotated(), except: a2.id }, ACTOR),
    ).toEqual({ updated: 0, failed: 1 });
    expect(tries).toBe(3);
    expect(await loadRemote(env.DB, keys, c)).toEqual(before);
    expect((await auditAfter(mark2)).map((x) => x.action)).not.toContain("remote.client_secret");
  });

  it("an unreadable remote of the type counts as failed; the reconnect itself and the other sharers succeed", async () => {
    const a = await connect("gdrive", "same-unreadable");
    const b = await reuse("gdrive", a);
    const c = await reuse("gdrive", a);
    const keys = await getAppKeys(env);
    await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
      .bind(await seal(keys.credentialKey, {}, "remote:other"), b)
      .run();
    try {
      const next = rotated();
      const r = await reconnect("gdrive", a.id, next, { sameApp: true });
      expect(r.error, r.location ?? "").toBeNull();
      expect(r.connected).toBe(a.id);
      expect(r.updated).toBe("1");
      expect(r.failed).toBe("1");
      expect(await secretOf(a.id)).toBe(next);
      expect(await secretOf(c)).toBe(next);
    } finally {
      // Gone again, so no later test counts it.
      await api("DELETE", `/api/remotes/${b}`);
    }
  });
});
