// The fake token endpoint itself (test/fakes/fake-oauth.ts): what the token tests and the data
// fakes (through `isLive`) rely on.
import { describe, expect, it } from "vitest";
import { createFakeOAuth } from "../../fakes/fake-oauth.js";
import { oauthControl } from "../../fakes/oauth-helpers.js";
import { challengeOf } from "../../../src/oauth/pkce.js";

const MS_TOKEN = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const DROPBOX_TOKEN = "https://api.dropboxapi.com/oauth2/token";
const PCLOUD_US_TOKEN = "https://api.pcloud.com/oauth2_token";
const PCLOUD_EU_TOKEN = "https://eapi.pcloud.com/oauth2_token";
const REDIRECT = "https://sync.example.com/api/oauth/callback/onedrive";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

const form = (url: string, fields: Record<string, string>, type = "application/x-www-form-urlencoded") =>
  new Request(url, { method: "POST", headers: { "content-type": type }, body: new URLSearchParams(fields).toString() });

describe("fake oauth", () => {
  it("Microsoft rotates the refresh token on every refresh, Google never; tokens live until expired or revoked", async () => {
    let clock = 1_000_000;
    const fake = createFakeOAuth({ now: () => clock, lifetimeSec: 60 });
    const ctl = oauthControl(fake);
    const client = { client_id: "c1", client_secret: "s1" };
    await ctl.code({ code: "k1", clientId: "c1", clientSecret: "s1", redirectUri: REDIRECT, challenge: await challengeOf(VERIFIER), scope: "Files.ReadWrite" });
    const first = await (
      await fake.handle(form(MS_TOKEN, { ...client, grant_type: "authorization_code", code: "k1", redirect_uri: REDIRECT, code_verifier: VERIFIER }))
    ).json<Record<string, unknown>>();
    expect(first).toMatchObject({ token_type: "Bearer", expires_in: 60, scope: "Files.ReadWrite" });
    const at1 = first.access_token as string;
    const rt1 = first.refresh_token as string;
    expect(fake.isLive(at1)).toBe(true);

    const second = await (await fake.handle(form(MS_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: rt1 }))).json<Record<string, unknown>>();
    expect(second.refresh_token).toMatch(/^rt-/);
    expect(second.refresh_token).not.toBe(rt1);
    clock += 60_000;
    expect(fake.isLive(at1)).toBe(false); // past its lifetime
    const viaGoogle = await (await fake.handle(form(GOOGLE_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: rt1 }))).json<Record<string, unknown>>();
    expect(viaGoogle.refresh_token).toBeUndefined();
    const at2 = viaGoogle.access_token as string;
    expect(fake.isLive(at2)).toBe(true);
    await ctl.expire(at2);
    expect(fake.isLive(at2)).toBe(false);

    // An old Microsoft refresh token still works after rotation, as Microsoft's do.
    const third = await (await fake.handle(form(MS_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: rt1 }))).json<Record<string, unknown>>();
    const at3 = third.access_token as string;
    expect(fake.isLive(at3)).toBe(true);
    await ctl.revoke(rt1); // the whole grant
    expect(fake.isLive(at3)).toBe(false);
    const refused = await fake.handle(form(MS_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: second.refresh_token as string }));
    expect(refused.status).toBe(400);
    expect(await refused.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_grant" });
  });

  it("refuses a JSON body, an unknown grant type and a code used twice", async () => {
    const fake = createFakeOAuth();
    const ctl = oauthControl(fake);
    const fields = { client_id: "c", client_secret: "s", grant_type: "authorization_code", code: "k", redirect_uri: REDIRECT, code_verifier: VERIFIER };
    await ctl.code({ code: "k", clientId: "c", clientSecret: "s", redirectUri: REDIRECT, challenge: await challengeOf(VERIFIER) });
    expect((await fake.handle(form(GOOGLE_TOKEN, fields, "application/json"))).status).toBe(400);
    expect((await fake.handle(form(GOOGLE_TOKEN, { ...fields, grant_type: "password" }))).status).toBe(400);
    const ok = await fake.handle(form(GOOGLE_TOKEN, fields));
    expect(ok.status).toBe(200);
    expect((await ok.json<Record<string, unknown>>()).scope).toBeUndefined(); // none registered
    const twice = await fake.handle(form(GOOGLE_TOKEN, fields));
    expect(twice.status).toBe(400);
    expect((await ctl.dump()).requests.authorization_code).toBe(2);
  });

  it("a guarded instance refuses an unscoped reset and a fault without clientId; a scoped reset drops only that client", async () => {
    const fake = createFakeOAuth({ guardControl: true });
    const ctl = oauthControl(fake);
    const post = async (path: string, body: unknown) =>
      (await fake.handle(new Request(`${GOOGLE_TOKEN.replace("/token", "")}${path}`, { method: "POST", body: JSON.stringify(body) }))).status;
    expect(await post("/__reset", {})).toBe(400);
    expect(await post("/__fault", { method: "POST", pathPrefix: "/token", status: 503, count: 1 })).toBe(400);
    expect(await post("/__fault", { method: "POST", pathPrefix: "/token", status: 503, count: 1, clientId: "a" })).toBe(204);

    await ctl.code({ code: "ka", clientId: "a", clientSecret: "s", redirectUri: REDIRECT, challenge: "x" });
    await ctl.code({ code: "kb", clientId: "b", clientSecret: "s", redirectUri: REDIRECT, challenge: "x" });
    // The fault matches client a only.
    const b = await fake.handle(form(GOOGLE_TOKEN, { client_id: "b", client_secret: "s", grant_type: "refresh_token", refresh_token: "nope" }));
    expect(b.status).toBe(400);
    await ctl.reset({ clientId: "a" });
    expect((await ctl.dump()).codes).toBe(1);
    const a = await fake.handle(form(GOOGLE_TOKEN, { client_id: "a", client_secret: "s", grant_type: "refresh_token", refresh_token: "nope" }));
    expect(a.status).toBe(400); // the fault went with the reset: an ordinary invalid_grant
    expect(await a.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_grant" });
  });

  it("(Dropbox) /oauth2/token: lower-case bearer, 4 h, account_id and uid; a refresh rotates nothing and no refresh expiry is ever sent", async () => {
    let clock = 2_000_000;
    // A refresh lifetime on the instance: Google and Microsoft would send it, Dropbox never does.
    const fake = createFakeOAuth({ now: () => clock, refreshLifetimeSec: 3600 });
    const ctl = oauthControl(fake);
    const redirect = "https://sync.example.com/api/oauth/callback/dropbox";
    const client = { client_id: "dbx-c1", client_secret: "dbx-s1" };
    const scope = "account_info.read files.metadata.read files.content.read files.content.write files.metadata.write";
    await ctl.code({ code: "d1", clientId: "dbx-c1", clientSecret: "dbx-s1", redirectUri: redirect, challenge: await challengeOf(VERIFIER), scope, account: "dbid:fake-1" });
    const exchange = { ...client, grant_type: "authorization_code", code: "d1", redirect_uri: redirect, code_verifier: VERIFIER };

    // A scope on a code exchange is refused before the code is used.
    const scoped = await fake.handle(form(DROPBOX_TOKEN, { ...exchange, scope: "files.content.read" }));
    expect(scoped.status).toBe(400);
    expect(await scoped.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_request" });

    const res = await fake.handle(form(DROPBOX_TOKEN, exchange));
    expect(res.status).toBe(200);
    const first = await res.json<Record<string, unknown>>();
    expect(first).toMatchObject({ token_type: "bearer", expires_in: 14_400, scope, account_id: "dbid:fake-1" });
    expect(first.uid).toMatch(/^\d+$/);
    expect(first.refresh_token).toMatch(/^rt-/);
    expect(first).not.toHaveProperty("refresh_token_expires_in");
    const at1 = first.access_token as string;
    expect(fake.isLive(at1)).toBe(true);
    clock += 14_400_000;
    expect(fake.isLive(at1)).toBe(false);

    // A refresh: a new access token, no refresh token, no account_id or uid; `scope` only when
    // the request carried one ("Only returned when the scope parameter was set").
    for (const extra of [{}, { scope: "files.content.read" }]) {
      const r = await fake.handle(form(DROPBOX_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: first.refresh_token as string, ...extra }));
      expect(r.status).toBe(200);
      const body = await r.json<Record<string, unknown>>();
      expect(body).toMatchObject({ token_type: "bearer", expires_in: 14_400 });
      if ("scope" in extra) expect(body.scope).toBe("files.content.read");
      else expect(body).not.toHaveProperty("scope");
      for (const absent of ["refresh_token", "refresh_token_expires_in", "account_id", "uid"]) {
        expect(body, absent).not.toHaveProperty(absent);
      }
      expect(fake.isLive(body.access_token as string)).toBe(true);
    }
    expect((await ctl.dump()).grants[0]!.refreshTokens).toHaveLength(1);

    // A wrong client is 400 with the description inside `error` (as Dropbox is reported to
    // answer), checked before the refresh token; an unknown or revoked refresh token sent by the
    // right client is invalid_grant.
    const badClientBody = { error: "invalid_client: Invalid client_id or client_secret" };
    for (const refreshToken of [first.refresh_token as string, "rt-unknown"]) {
      const wrongClient = await fake.handle(
        form(DROPBOX_TOKEN, { client_id: "dbx-c1", client_secret: "nope", grant_type: "refresh_token", refresh_token: refreshToken }),
      );
      expect(wrongClient.status).toBe(400);
      expect(await wrongClient.json<Record<string, unknown>>()).toEqual(badClientBody);
    }
    const unknownClient = await fake.handle(
      form(DROPBOX_TOKEN, { client_id: "dbx-other", client_secret: "dbx-s1", grant_type: "refresh_token", refresh_token: "rt-unknown" }),
    );
    expect(unknownClient.status).toBe(400);
    expect(await unknownClient.json<Record<string, unknown>>()).toEqual(badClientBody);
    const unknown = await fake.handle(form(DROPBOX_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: "rt-unknown" }));
    expect(unknown.status).toBe(400);
    expect(await unknown.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_grant" });
    await ctl.revoke(first.refresh_token as string);
    const revoked = await fake.handle(form(DROPBOX_TOKEN, { ...client, grant_type: "refresh_token", refresh_token: first.refresh_token as string }));
    expect(revoked.status).toBe(400);
    expect(await revoked.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_grant" });
  });

  it("(Dropbox) a code exchange: wrong client 400 with the description in `error`, wrong redirect URI or verifier invalid_grant; the lifetimeSec option wins", async () => {
    const fake = createFakeOAuth({ lifetimeSec: 60 });
    const ctl = oauthControl(fake);
    const redirect = "https://sync.example.com/api/oauth/callback/dropbox";
    const register = async (code: string) =>
      ctl.code({ code, clientId: "dbx-c", clientSecret: "dbx-s", redirectUri: redirect, challenge: await challengeOf(VERIFIER) });
    const fields = (code: string, extra: Record<string, string> = {}) => ({
      client_id: "dbx-c",
      client_secret: "dbx-s",
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      code_verifier: VERIFIER,
      ...extra,
    });
    const errorOf = async (r: Response) => ({ status: r.status, error: (await r.json<Record<string, unknown>>()).error });

    await register("a");
    expect(await errorOf(await fake.handle(form(DROPBOX_TOKEN, fields("a", { client_secret: "nope" }))))).toEqual({
      status: 400,
      error: "invalid_client: Invalid client_id or client_secret",
    });
    await register("b");
    expect(await errorOf(await fake.handle(form(DROPBOX_TOKEN, fields("b", { redirect_uri: "https://other.example.com/cb" }))))).toEqual({
      status: 400,
      error: "invalid_grant",
    });
    await register("c");
    expect(await errorOf(await fake.handle(form(DROPBOX_TOKEN, fields("c", { code_verifier: `${VERIFIER}x` }))))).toEqual({ status: 400, error: "invalid_grant" });
    await register("d");
    const ok = await fake.handle(form(DROPBOX_TOKEN, fields("d")));
    expect(ok.status).toBe(200);
    expect(await ok.json<Record<string, unknown>>()).toMatchObject({ token_type: "bearer", expires_in: 60 });
  });

  it("(Dropbox) pkceWithSecret: accepted by default; 'refused' answers invalid_request to the secret with the verifier", async () => {
    const redirect = "https://sync.example.com/api/oauth/callback/dropbox";
    const fields = { client_id: "dbx-c", client_secret: "dbx-s", grant_type: "authorization_code", code: "p", redirect_uri: redirect, code_verifier: VERIFIER };
    for (const [opts, status] of [[{}, 200], [{ pkceWithSecret: "accepted" as const }, 200], [{ pkceWithSecret: "refused" as const }, 400]] as const) {
      const fake = createFakeOAuth(opts);
      await oauthControl(fake).code({ code: "p", clientId: "dbx-c", clientSecret: "dbx-s", redirectUri: redirect, challenge: await challengeOf(VERIFIER) });
      const r = await fake.handle(form(DROPBOX_TOKEN, fields));
      expect(r.status, JSON.stringify(opts)).toBe(status);
      if (status === 400) expect(await r.json<Record<string, unknown>>()).toMatchObject({ error: "invalid_request" });
      else await r.body?.cancel();
    }
  });

  it("(pCloud) /oauth2_token: HTTP 200, the keys Gate 0 printed in that order, tabs and newlines, a 20-digit bare userid, no uid; locationid by host", async () => {
    const fake = createFakeOAuth();
    const ctl = oauthControl(fake);
    await ctl.pcloudCode({ code: "pu1", clientId: "pc-c", clientSecret: "pc-s", region: "us" });
    await ctl.pcloudCode({ code: "pe1", clientId: "pc-c", clientSecret: "pc-s", region: "eu", userid: "12345678901234567891" });
    const us = await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "pu1" }));
    expect(us.status).toBe(200);
    expect(us.headers.get("x-error")).toBeNull();
    const text = await us.text();
    const m = /^\{\n\t"result": 0,\n\t"userid": ([1-9][0-9]{19}),\n\t"locationid": 1,\n\t"token_type": "bearer",\n\t"access_token": "([^"]+)"\n\}$/.exec(text);
    expect(m, text).not.toBeNull();
    expect(text).not.toContain('"uid"');
    const eu = await (await fake.handle(form(PCLOUD_EU_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "pe1" }))).text();
    expect(eu).toContain('\n\t"userid": 12345678901234567891,\n\t"locationid": 2,\n');
    const dump = await ctl.dump();
    expect(dump.pcloud.codes).toBe(0);
    expect(dump.pcloud.tokens).toEqual([
      { clientId: "pc-c", region: "us", userid: m![1] },
      { clientId: "pc-c", region: "eu", userid: "12345678901234567891" },
    ]);
    expect(dump.pcloud.requests).toBe(2);
    // The docs' shape, for one test of the reader: `uid` instead of `userid`.
    await ctl.pcloudCode({ code: "pu2", clientId: "pc-c", clientSecret: "pc-s", region: "us", userid: "77", idKey: "uid" });
    const docs = await (await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "pu2" }))).text();
    expect(docs).toContain('\n\t"uid": 77,\n');
    expect(docs).not.toContain('"userid"');
  });

  it("(pCloud) the secret is checked first (2093, X-Error), then the code: used, never issued, another client's or the other region's → 2074; a code is single use", async () => {
    const fake = createFakeOAuth();
    const ctl = oauthControl(fake);
    const refusal = async (r: Response) => ({ status: r.status, xError: r.headers.get("x-error"), body: await r.json<Record<string, unknown>>() });
    const badSecret = { status: 200, xError: "2093", body: { result: 2093, error: "Invalid 'client_secret' provided." } };
    const badCode = { status: 200, xError: "2074", body: { result: 2074, error: "Expired 'code' provided." } };
    await ctl.pcloudCode({ code: "k1", clientId: "pc-c", clientSecret: "pc-s", region: "us" });
    await ctl.pcloudCode({ code: "k2", clientId: "pc-other", clientSecret: "pc-s2", region: "us" });
    await ctl.pcloudCode({ code: "k3", clientId: "pc-c", clientSecret: "pc-s", region: "eu" });
    // A wrong secret, with a made-up code and with a real one: 2093, and the real code is not used up.
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "nope", code: "made-up" })))).toEqual(badSecret);
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "nope", code: "k1" })))).toEqual(badSecret);
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-unknown", client_secret: "pc-s", code: "k1" })))).toEqual(badSecret);
    const ok = await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "k1" }));
    expect(ok.status).toBe(200);
    expect((await ok.text()).startsWith('{\n\t"result": 0,')).toBe(true);
    // The used code, a code never issued, another client's code: 2074.
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "k1" })))).toEqual(badCode);
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "never" })))).toEqual(badCode);
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "k2" })))).toEqual(badCode);
    // The other region's code at this host: 2074, and it is used up (its own host refuses it after).
    expect(await refusal(await fake.handle(form(PCLOUD_US_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "k3" })))).toEqual(badCode);
    expect(await refusal(await fake.handle(form(PCLOUD_EU_TOKEN, { client_id: "pc-c", client_secret: "pc-s", code: "k3" })))).toEqual(badCode);
    expect((await ctl.dump()).pcloud.tokens).toHaveLength(1);
  });

  it("(pCloud) stricter than pCloud: a GET, a query, a body that is not a form, a missing parameter or another flow's parameter → 400; no other host serves /oauth2_token", async () => {
    const fake = createFakeOAuth();
    const ctl = oauthControl(fake);
    await ctl.pcloudCode({ code: "k", clientId: "pc-c", clientSecret: "pc-s", region: "us" });
    const fields = { client_id: "pc-c", client_secret: "pc-s", code: "k" };
    const statusOf = async (r: Response) => {
      await r.body?.cancel();
      return r.status;
    };
    expect(await statusOf(await fake.handle(new Request(`${PCLOUD_US_TOKEN}?${new URLSearchParams(fields)}`)))).toBe(400);
    expect(await statusOf(await fake.handle(form(`${PCLOUD_US_TOKEN}?code=k`, fields)))).toBe(400);
    expect(await statusOf(await fake.handle(form(PCLOUD_US_TOKEN, fields, "application/json")))).toBe(400);
    for (const missing of ["client_id", "client_secret", "code"]) {
      const partial = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== missing));
      expect(await statusOf(await fake.handle(form(PCLOUD_US_TOKEN, partial))), missing).toBe(400);
    }
    for (const extra of ["code_verifier", "redirect_uri", "grant_type"]) {
      expect(await statusOf(await fake.handle(form(PCLOUD_US_TOKEN, { ...fields, [extra]: "x" }))), extra).toBe(400);
    }
    // None of these reached the code: it still works.
    expect((await ctl.dump()).pcloud).toMatchObject({ codes: 1, requests: 0 });
    for (const other of ["https://oauth2.googleapis.com/oauth2_token", "https://api.dropboxapi.com/oauth2_token", "https://pcloud.com/oauth2_token"]) {
      expect(await statusOf(await fake.handle(form(other, fields))), other).toBe(404);
    }
    const ok = await fake.handle(form(PCLOUD_US_TOKEN, fields));
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
    // A scoped reset drops the client's pCloud codes, tokens and secret.
    await ctl.pcloudCode({ code: "k9", clientId: "pc-c", clientSecret: "pc-s", region: "eu" });
    await ctl.reset({ clientId: "pc-c" });
    expect((await ctl.dump()).pcloud).toMatchObject({ codes: 0, tokens: [] });
  });
});
