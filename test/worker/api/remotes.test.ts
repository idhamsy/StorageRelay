// The remotes API end to end: through the Worker's real fetch handler (Access JWT, CSRF guard),
// D1 and the routed fake S3 / WebDAV singletons. Those fakes are shared with other test files,
// so this file uses only its own "t8-…" buckets and "/dav/t8-…/" folders, with scoped resets.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { encryptName } from "@storagerelay/crypto";
import { putExportSize } from "../../../src/db/oauth.js";
import { deleteRemote, insertRemote, loadRemote, reconnectRemote, updateRemote } from "../../../src/db/remotes.js";
import { sealTokens } from "../../../src/oauth/store.js";
import { tokenOrigin } from "../../../src/oauth/tokens.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import type { Env } from "../../../src/env.js";
import { app } from "../../../src/index.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { getAppKeys, seal } from "../../../src/secrets.js";
import { authedRequest } from "../access-token.js";
import { hookedDb } from "../d1-hooks.js";
import {
  OAUTH_RECONNECT,
  publicConfig,
  REMOTE_TYPE_UNKNOWN_MESSAGE,
} from "../../../src/api/remotes.js";
import {
  DRIVE,
  DRIVE_EMAIL,
  GRAPH,
  GRAPH_OWNER,
  connect as connectOAuth,
  oauthFake,
  resetClients,
  storedTokens,
} from "./oauth-flow.js";

const APP = "https://app.example.com";
const ACTOR = "alice@example.com";
/** Distinctive, and contains "-", which base64 (the sealed column) never does. */
const SECRET = "t8-secret-access-key-do-not-leak";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";

interface ApiResult<T = unknown> {
  status: number;
  text: string;
  json: T;
}

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  const init: RequestInit = { method };
  if (method !== "GET") {
    init.headers = { origin: APP, "content-type": "application/json" };
    init.body = JSON.stringify(body ?? {});
  }
  const res = await exports.default.fetch(await authedRequest(`${APP}${path}`, init));
  const text = await res.text();
  return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

async function control(origin: string, name: string, body: unknown): Promise<void> {
  const res = await fetch(`${origin}/__${name}`, jsonPost(body));
  const detail = await res.text();
  expect(res.status, detail).toBe(204);
}

const resetS3 = (bucket: string) => control(S3, "reset", { pathPrefix: `/${bucket}/` });
const resetDav = (dir: string) => control(DAV, "reset", { pathPrefix: `/dav/${dir}/` });
const b64 = (s: string) => btoa(s);
const mutateS3 = (path: string, content: string) => control(S3, "mutate", { path, bytes: b64(content) });
const mutateDav = (path: string, content: string) => control(DAV, "mutate", { path, bytes: b64(content) });

let seq = 0;
const uniqueName = (label: string) => `t8 ${label} ${Date.now()}-${++seq}`;

function s3Config(bucket: string, extra: Record<string, unknown> = {}) {
  return {
    endpoint: S3,
    region: "us-east-1",
    bucket,
    accessKeyId: "t8-AKID",
    secretAccessKey: SECRET,
    pathStyle: true,
    ...extra,
  };
}

function davConfig(dir: string, extra: Record<string, unknown> = {}) {
  return { baseUrl: `${DAV}/dav/${dir}/`, username: "user", password: "pass", ...extra };
}

async function createRemote(type: "s3" | "webdav", config: unknown, name = uniqueName(type)): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", { name, type, config });
  expect(res.status, res.text).toBe(201);
  expect(res.json.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  return res.json.id;
}

interface PublicRemote {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  hasSecret: boolean;
}

async function auditRows(target: string): Promise<{ action: string; actor: string }[]> {
  const { results } = await env.DB.prepare("SELECT action, actor FROM audit WHERE target = ? ORDER BY id")
    .bind(target)
    .all<{ action: string; actor: string }>();
  return results;
}

async function insertJob(name: string, src: string, dst: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
       created_by, created_at, updated_at) VALUES (?, ?, ?, '', ?, '', 'plain', 'migrate', ?, ?, ?)`,
  )
    .bind(id, name, src, dst, ACTOR, now, now)
    .run();
  return id;
}

describe("remotes CRUD", () => {
  beforeAll(async () => {
    await resetS3("t8-crud");
    await resetDav("t8-crud");
    await control(DAV, "mutate", { path: "/dav/t8-crud/.keep", bytes: "" });
  });

  it("requires Cloudflare Access", async () => {
    const res = await exports.default.fetch(new Request(`${APP}/api/remotes`));
    expect(res.status).toBe(401);
    await res.text();
  });

  it("creates an S3 remote; GET returns it without the secret, and D1 stores it only sealed", async () => {
    const name = uniqueName("s3");
    const id = await createRemote("s3", s3Config("t8-crud"), name);

    const list = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(SECRET);
    const mine = list.json.find((r) => r.id === id);
    expect(mine).toEqual({
      id,
      name,
      type: "s3",
      config: {
        endpoint: S3,
        region: "us-east-1",
        bucket: "t8-crud",
        accessKeyId: "t8-AKID",
        secretAccessKey: null,
        pathStyle: true,
        prefix: "",
        fixedPartSize: false,
        encodeNames: false,
      },
      hasSecret: true,
    });

    const row = await env.DB.prepare("SELECT * FROM remotes WHERE id = ?").bind(id).first<Record<string, unknown>>();
    expect(row).toMatchObject({ id, name, type: "s3", created_by: ACTOR });
    expect(JSON.stringify(row)).not.toContain(SECRET);
    expect(String(row!.config_sealed)).not.toContain("t8-AKID");

    // Sealed under AAD remote:<id>, readable by the Worker's keys.
    const loaded = await loadRemote(env.DB, await getAppKeys(env), id);
    expect(loaded).toMatchObject({ type: "s3", config: { secretAccessKey: SECRET, bucket: "t8-crud" } });
  });

  it("validates the name and the config without echoing submitted values", async () => {
    const bad = [
      { name: "", type: "s3", config: s3Config("t8-crud") },
      { name: "   ", type: "s3", config: s3Config("t8-crud") },
      { name: "x".repeat(101), type: "s3", config: s3Config("t8-crud") },
      { name: "bad\nname", type: "s3", config: s3Config("t8-crud") },
      { name: 42, type: "s3", config: s3Config("t8-crud") },
    ];
    for (const body of bad) {
      const res = await api<{ error: { code: string } }>("POST", "/api/remotes", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json.error.code).toBe("invalid_name");
    }
    const noSecret = await api<{ error: { code: string; message: string } }>("POST", "/api/remotes", {
      name: uniqueName("nosecret"),
      type: "s3",
      config: s3Config("t8-crud", { secretAccessKey: undefined, endpoint: `http://evil.example/${SECRET}` }),
    });
    expect(noSecret.status).toBe(400);
    expect(noSecret.json.error.code).toBe("invalid_config");
    expect(noSecret.text).not.toContain(SECRET);

    const badType = await api<{ error: { code: string } }>("POST", "/api/remotes", {
      name: uniqueName("type"),
      type: "ftp",
      config: {},
    });
    expect(badType.status).toBe(400);

    const notJson = await exports.default.fetch(
      await authedRequest(`${APP}/api/remotes`, {
        method: "POST",
        headers: { origin: APP, "content-type": "application/json" },
        body: "{not json",
      }),
    );
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toMatchObject({ error: { code: "invalid_json" } });

    // The 100-character limit counts after trimming.
    const hundred = `${Date.now()}-${++seq}`.padStart(100, "n");
    await createRemote("s3", s3Config("t8-crud"), `  ${hundred}  `);
  });

  it("refuses a duplicate name with 409 name_taken, on create and on rename", async () => {
    const name = uniqueName("dup");
    const first = await createRemote("s3", s3Config("t8-crud"), name);
    const dup = await api<{ error: { code: string } }>("POST", "/api/remotes", {
      name: ` ${name} `,
      type: "s3",
      config: s3Config("t8-crud"),
    });
    expect(dup.status).toBe(409);
    expect(dup.json.error.code).toBe("name_taken");

    const second = await createRemote("s3", s3Config("t8-crud"));
    const rename = await api<{ error: { code: string } }>("PUT", `/api/remotes/${second}`, {
      name,
      config: s3Config("t8-crud"),
    });
    expect(rename.status).toBe(409);
    expect(rename.json.error.code).toBe("name_taken");
    expect(first).not.toBe(second);
  });

  it("PUT without (or with a null) secret keeps the stored one; a new secret replaces it", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    const keys = await getAppKeys(env);
    const newName = uniqueName("renamed");

    const { secretAccessKey: _omit, ...withoutSecret } = s3Config("t8-crud", { prefix: "sub" });
    const put1 = await api("PUT", `/api/remotes/${id}`, { name: newName, config: withoutSecret });
    expect(put1.status, put1.text).toBe(200);
    expect(put1.text).not.toContain(SECRET);
    let loaded = await loadRemote(env.DB, keys, id);
    expect(loaded.config).toMatchObject({ secretAccessKey: SECRET, prefix: "sub" });
    expect((await api<{ ok: boolean }>("POST", `/api/remotes/${id}/test`)).json).toEqual({ ok: true });

    const put2 = await api("PUT", `/api/remotes/${id}`, {
      name: newName,
      config: { ...withoutSecret, secretAccessKey: null },
    });
    expect(put2.status, put2.text).toBe(200);
    loaded = await loadRemote(env.DB, keys, id);
    expect(loaded.config).toMatchObject({ secretAccessKey: SECRET });

    const put3 = await api("PUT", `/api/remotes/${id}`, {
      name: newName,
      config: { ...withoutSecret, secretAccessKey: "t8-replaced-secret" },
    });
    expect(put3.status, put3.text).toBe(200);
    loaded = await loadRemote(env.DB, keys, id);
    expect(loaded.config).toMatchObject({ secretAccessKey: "t8-replaced-secret" });

    const row = await env.DB.prepare("SELECT name, updated_at, created_at FROM remotes WHERE id = ?")
      .bind(id)
      .first<{ name: string; updated_at: number; created_at: number }>();
    expect(row!.name).toBe(newName);
    expect(row!.updated_at).toBeGreaterThanOrEqual(row!.created_at);
  });

  it("PUT keeps a WebDAV password (the fake checks it), and a new password replaces it", async () => {
    const id = await createRemote("webdav", davConfig("t8-crud"));
    expect((await api("POST", `/api/remotes/${id}/test`)).json).toEqual({ ok: true });

    const name = uniqueName("dav");
    const kept = await api("PUT", `/api/remotes/${id}`, {
      name,
      config: { baseUrl: `${DAV}/dav/t8-crud/`, username: "user" },
    });
    expect(kept.status, kept.text).toBe(200);
    expect((await api("POST", `/api/remotes/${id}/test`)).json).toEqual({ ok: true });

    const replaced = await api("PUT", `/api/remotes/${id}`, { name, config: davConfig("t8-crud", { password: "t8-wrong" }) });
    expect(replaced.status, replaced.text).toBe(200);
    const test = await api<{ ok: boolean; detail: string }>("POST", `/api/remotes/${id}/test`);
    expect(test.status).toBe(200);
    expect(test.json.ok).toBe(false);
    expect(test.json.detail).toMatch(/password/);
    expect(test.text).not.toContain("t8-wrong");
  });

  it("PUT refuses to send the stored secret to a different host", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    const { secretAccessKey: _omit, ...rest } = s3Config("t8-crud", { endpoint: "https://elsewhere.fake.test" });
    const res = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${id}`, {
      name: uniqueName("moved"),
      config: rest,
    });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("invalid_config");
    expect(res.json.error.message).toMatch(/secretAccessKey/);
    const loaded = await loadRemote(env.DB, await getAppKeys(env), id);
    expect(loaded.config).toMatchObject({ endpoint: S3 });

    // With the secret re-entered, the endpoint may change.
    const ok = await api("PUT", `/api/remotes/${id}`, {
      name: uniqueName("moved"),
      config: { ...rest, secretAccessKey: "t8-other-secret" },
    });
    expect(ok.status, ok.text).toBe(200);
  });

  it("PUT cannot change the type; unknown ids are 404", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    const res = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("t"), type: "webdav", config: davConfig("t8-crud") });
    expect(res.status).toBe(400);
    const missing = crypto.randomUUID();
    expect((await api("PUT", `/api/remotes/${missing}`, { name: uniqueName("m"), config: s3Config("t8-crud") })).status).toBe(404);
    expect((await api("DELETE", `/api/remotes/${missing}`)).status).toBe(404);
    expect((await api("POST", `/api/remotes/${missing}/test`)).status).toBe(404);
    expect((await api("POST", `/api/remotes/${missing}/list`, { path: "" })).status).toBe(404);
  });

  it("DELETE refuses a remote used by a job (409 in_use), then deletes it once the job is gone", async () => {
    const src = await createRemote("s3", s3Config("t8-crud"));
    const dst = await createRemote("webdav", davConfig("t8-crud"));
    const jobName = uniqueName("job");
    const jobId = await insertJob(jobName, src, dst);

    for (const id of [src, dst]) {
      const res = await api<{ error: { code: string; message: string } }>("DELETE", `/api/remotes/${id}`);
      expect(res.status).toBe(409);
      expect(res.json.error).toEqual({ code: "in_use", message: `remote is used by job ${jobName}` });
    }

    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(jobId).run();
    const del = await api("DELETE", `/api/remotes/${src}`);
    expect(del.status).toBe(204);
    expect(del.text).toBe("");
    const list = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(list.json.some((r) => r.id === src)).toBe(false);
    expect(await env.DB.prepare("SELECT id FROM remotes WHERE id = ?").bind(src).first()).toBeNull();
  });

  it("(pCloud plan Task 7) a pCloud remote shows its client id, account and region; the client secret and the access token are null, the account id is not shown; POST / of the type is refused (it is connected through OAuth)", async () => {
    const remote: RemoteConfig = {
      type: "pcloud",
      config: {
        clientId: "t8-pcloud-client",
        clientSecret: SECRET,
        accessToken: `${SECRET}-token`,
        region: "eu",
        userId: "10000000000000067891",
        account: "t8-pcloud@example.com",
      },
    };
    const shown = publicConfig(remote);
    expect(shown).toEqual({ clientId: "t8-pcloud-client", account: "t8-pcloud@example.com", region: "eu", clientSecret: null, accessToken: null });
    expect(JSON.stringify(shown)).not.toContain("10000000000000067891");
    expect(JSON.stringify(shown)).not.toContain(SECRET);
    const res = await api<{ error: { code: string; message: string } }>("POST", "/api/remotes", { name: uniqueName("pc"), type: "pcloud", config: remote.config });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error.code).toBe("invalid_config");
    expect(res.text).not.toContain(SECRET);
  });

  it("writes audit rows for create, update, test and delete with the actor", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    await api("PUT", `/api/remotes/${id}`, { name: uniqueName("audited"), config: s3Config("t8-crud") });
    await api("POST", `/api/remotes/${id}/test`);
    await api("DELETE", `/api/remotes/${id}`);
    expect(await auditRows(id)).toEqual([
      { action: "remote.create", actor: ACTOR },
      { action: "remote.update", actor: ACTOR },
      { action: "remote.test", actor: ACTOR },
      { action: "remote.delete", actor: ACTOR },
    ]);
  });
});

describe("POST /api/remotes/:id/test", () => {
  beforeAll(async () => {
    await resetS3("t8-auth");
  });

  it("returns ok:true against the fake S3", async () => {
    const id = await createRemote("s3", s3Config("t8-auth"));
    const res = await api("POST", `/api/remotes/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true });
  });

  it("returns ok:false with a detail when the fake answers 403", async () => {
    const id = await createRemote("s3", s3Config("t8-auth"));
    await control(S3, "fault", { method: "GET", pathPrefix: "/t8-auth/", status: 403, count: 1 });
    const res = await api<{ ok: boolean; detail: string }>("POST", `/api/remotes/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: false, detail: expect.stringMatching(/access denied/) });
    expect(res.text).not.toContain(SECRET);
  });

  it("returns ok:false (never a 500) when the provider throws", async () => {
    const id = await createRemote("s3", s3Config("t8-auth"));
    await control(S3, "fault", { method: "GET", pathPrefix: "/t8-auth/", status: 400, count: 1 });
    const res = await api<{ ok: boolean; detail: string }>("POST", `/api/remotes/${id}/test`);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(false);
    expect(typeof res.json.detail).toBe("string");
    expect(res.text).not.toContain(SECRET);
    expect(res.text).not.toContain("s3.fake.test");
  });
});

describe("(3B) the test and list handlers close the provider they built", () => {
  it("close is called once per request, also when the remote refuses", async () => {
    await resetS3("t8-close");
    await mutateS3("/t8-close/a.txt", "a");
    const id = await createRemote("s3", s3Config("t8-close"));
    // The S3 adapter has no close(); for this test its prototype gets one that counts. The handlers
    // run through `app` imported here, so they build their providers from this same module.
    const proto = Object.getPrototypeOf(
      createS3Provider({ ...s3Config("t8-close"), prefix: "", fixedPartSize: false } as Parameters<typeof createS3Provider>[0]),
    ) as { close?: () => Promise<void> };
    let closes = 0;
    proto.close = async () => {
      closes++;
    };
    const call = async (method: "POST", path: string): Promise<number> => {
      const init: RequestInit = { method, headers: { origin: APP, "content-type": "application/json" }, body: "{}" };
      const res = await app.fetch(await authedRequest(`${APP}${path}`, init), env);
      await res.text();
      return res.status;
    };
    try {
      expect(await call("POST", `/api/remotes/${id}/test`)).toBe(200);
      expect(closes).toBe(1);
      expect(await call("POST", `/api/remotes/${id}/list`)).toBe(200);
      expect(closes).toBe(2);
      await control(S3, "fault", { method: "GET", pathPrefix: "/t8-close/", status: 403, count: 1 });
      expect(await call("POST", `/api/remotes/${id}/list`)).toBe(409);
      expect(closes).toBe(3);
      await control(S3, "fault", { method: "GET", pathPrefix: "/t8-close/", status: 403, count: 1 });
      expect(await call("POST", `/api/remotes/${id}/test`)).toBe(200); // ok: false, still 200
      expect(closes).toBe(4);
    } finally {
      delete proto.close;
    }
  });
});

interface Listing {
  /** The display name of each segment of the folder listed ([] for the root). */
  segments: string[];
  entries: { name: string; path: string; isDir: boolean; size: number; mtime: number | null }[];
  cursor?: string;
  unsupported?: { path: string; isDir: boolean; reason: string }[];
}

describe("POST /api/remotes/:id/list", () => {
  let s3Id = "";
  let davId = "";

  beforeAll(async () => {
    await resetS3("t8-list");
    await mutateS3("/t8-list/root/zeta.txt", "zz");
    await mutateS3("/t8-list/root/alpha/inner.bin", "inner");
    await mutateS3("/t8-list/root/beta/deep/x", "x");
    await mutateS3("/t8-list/root/Beta.txt", "B");
    await mutateS3("/t8-list/outside.txt", "not under the prefix");
    s3Id = await createRemote("s3", s3Config("t8-list", { prefix: "root" }));

    await resetDav("t8-list");
    await mutateDav("/dav/t8-list/top.txt", "top");
    await mutateDav("/dav/t8-list/sub dir/f.txt", "file");
    await mutateDav("/dav/t8-list/a-folder/g.txt", "g");
    davId = await createRemote("webdav", davConfig("t8-list"));
  });

  it("lists dirs first, then files, by name, for a seeded fake bucket", async () => {
    const res = await api<Listing>("POST", `/api/remotes/${s3Id}/list`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.cursor).toBeUndefined();
    expect(res.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([
      ["alpha", "alpha", true],
      ["beta", "beta", true],
      ["Beta.txt", "Beta.txt", false],
      ["zeta.txt", "zeta.txt", false],
    ]);
    const zeta = res.json.entries.find((e) => e.name === "zeta.txt")!;
    expect(zeta.size).toBe(2);
    expect(typeof zeta.mtime).toBe("number");
    expect(Object.keys(zeta).sort()).toEqual(["isDir", "mtime", "name", "path", "size"]);

    const inner = await api<Listing>("POST", `/api/remotes/${s3Id}/list`, { path: "/beta/" });
    expect(inner.status, inner.text).toBe(200);
    expect(inner.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["deep", "beta/deep", true]]);
  });

  it("lists a seeded WebDAV folder", async () => {
    const res = await api<Listing>("POST", `/api/remotes/${davId}/list`, { path: "" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([
      ["a-folder", "a-folder", true],
      ["sub dir", "sub dir", true],
      ["top.txt", "top.txt", false],
    ]);
    const sub = await api<Listing>("POST", `/api/remotes/${davId}/list`, { path: "sub dir" });
    expect(sub.json.entries).toEqual([
      { name: "f.txt", path: "sub dir/f.txt", isDir: false, size: 4, mtime: expect.any(Number) },
    ]);
  });

  it("reports names the provider cannot represent in `unsupported`, so the folder picker can show them", async () => {
    await resetS3("t8-unsup");
    await mutateS3("/t8-unsup/u/ok.txt", "ok");
    await mutateS3("/t8-unsup/u//x.txt", "under an empty-named folder");
    await mutateS3("/t8-unsup/v/", "a folder marker holding data");
    await mutateS3("/t8-unsup/v/fine.txt", "f");
    const id = await createRemote("s3", s3Config("t8-unsup"));

    const u = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "u" });
    expect(u.status, u.text).toBe(200);
    expect(u.json.entries.map((e) => e.path)).toEqual(["u/ok.txt"]);
    expect(u.json.unsupported).toEqual([{ path: "u/", isDir: true, reason: "name" }]);

    const v = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "v" });
    expect(v.json.entries.map((e) => e.path)).toEqual(["v/fine.txt"]);
    expect(v.json.unsupported).toEqual([{ path: "v/", isDir: false, reason: "name" }]);

    // A folder without such names has no `unsupported` key at all.
    const root = await api<Listing>("POST", `/api/remotes/${id}/list`);
    expect(root.json.unsupported).toBeUndefined();
  });

  it("refuses '.' and '..' segments, empty segments and bad cursors with 400", async () => {
    for (const p of ["..", "a/../b", "./a", "a//b", "a/.", "a\u0000b"]) {
      const res = await api<{ error: { code: string } }>("POST", `/api/remotes/${s3Id}/list`, { path: p });
      expect(res.status, p).toBe(400);
      expect(res.json.error.code).toBe("invalid_path");
    }
    const res = await api<{ error: { code: string } }>("POST", `/api/remotes/${s3Id}/list`, { cursor: "%%%" });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("invalid_cursor");
    // The body holds only `path` and `cursor`, both strings.
    for (const body of [{ path: 1 }, { cursor: null }, { path: "", extra: "x" }, []]) {
      const bad = await api<{ error: { code: string } }>("POST", `/api/remotes/${s3Id}/list`, body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
      expect(bad.json.error.code).toBe("invalid_request");
    }
  });

  it("maps provider errors: auth → 409 remote_auth_failed, missing folder → 404, others → 502", async () => {
    await control(S3, "fault", { method: "GET", pathPrefix: "/t8-list/", status: 403, count: 1 });
    const auth = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${s3Id}/list`);
    expect(auth.status).toBe(409);
    expect(auth.json.error.code).toBe("remote_auth_failed");
    expect(auth.json.error.message).toMatch(/reconnect|credentials/);
    expect(auth.text).not.toContain(SECRET);

    const missing = await api<{ error: { code: string } }>("POST", `/api/remotes/${davId}/list`, { path: "nope" });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("not_found");

    await control(S3, "fault", { method: "GET", pathPrefix: "/t8-list/", status: 400, count: 1 });
    const other = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${s3Id}/list`);
    expect(other.status).toBe(502);
    expect(other.json.error.code).toBe("remote_error");
    expect(other.json.error.message).toBe("the remote could not answer (HTTP 400)");
    expect(other.text).not.toContain(SECRET);
    expect(other.text).not.toContain("fake.test");
  });

  it("POST /api/remotes/:id/list takes path and cursor in the body and pages as the GET did", async () => {
    await resetDav("t8-page");
    const names = Array.from({ length: 1003 }, (_, i) => `f${String(i).padStart(4, "0")}.txt`);
    for (let i = 0; i < names.length; i += 100) {
      await Promise.all(names.slice(i, i + 100).map((n) => mutateDav(`/dav/t8-page/${n}`, "")));
    }
    await mutateDav("/dav/t8-page/zdir/inner", "");
    const id = await createRemote("webdav", davConfig("t8-page"));

    const first = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(first.status, first.text.slice(0, 200)).toBe(200);
    expect(first.json.entries).toHaveLength(1000);
    expect(first.json.entries[0]).toMatchObject({ name: "zdir", isDir: true });
    expect(first.json.cursor).toEqual(expect.any(String));

    const second = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "", cursor: first.json.cursor });
    expect(second.status, second.text).toBe(200);
    expect(second.json.cursor).toBeUndefined();
    const all = [...first.json.entries, ...second.json.entries].map((e) => e.name);
    expect(all).toEqual(["zdir", ...names]);
  });

  it("the picker lists a folder of encrypted names in stored-name order, under their stored names (nothing decrypted)", async () => {
    await resetS3("t8-enc");
    const { subkeys } = await getAppKeys(env);
    const plainNames = ["alpha.txt", "Bravo.pdf", "charlie", "delta 2.txt", "echo.bin", "foxtrot", "golf.md", "hotel"];
    const stored = await Promise.all(plainNames.map((n) => encryptName(subkeys, n)));
    for (const name of stored) await mutateS3(`/t8-enc/${name}`, "x");
    await mutateS3(`/t8-enc/${stored[0]}-dir/inner`, "x"); // a folder: listed first
    const id = await createRemote("s3", s3Config("t8-enc"));

    const res = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(res.status, res.text).toBe(200);
    const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
    const pickerOrder = [...stored].sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
    expect(res.json.entries.map((e) => [e.name, e.isDir])).toEqual([
      [`${stored[0]}-dir`, true],
      ...pickerOrder.map((n) => [n, false]),
    ]);
    for (const e of res.json.entries) expect(e.name).toBe(e.path);
    expect(res.text).not.toContain("alpha.txt");
  });

  it("/list of a WebDAV remote: segments are the path's own segments; the root answers []", async () => {
    await resetDav("t10-seg");
    await mutateDav("/dav/t10-seg/a b/inner/f.txt", "f");
    const id = await createRemote("webdav", davConfig("t10-seg"));

    const root = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.segments).toEqual([]);
    expect(Object.keys(root.json).sort()).toEqual(["entries", "segments"]);

    const inner = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "/a b/inner/" });
    expect(inner.status, inner.text).toBe(200);
    expect(inner.json.segments).toEqual(["a b", "inner"]);
    expect(inner.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["f.txt", "a b/inner/f.txt", false]]);
  });

  it("/list of an S3 remote with the option on, inside the empty-named folder: segments [\"‛\"]", async () => {
    await resetS3("t10-seg");
    // A key that starts with / holds an empty name at the bucket's root: the standard name ‛.
    await mutateS3("/t10-seg//backups/db.tar", "db");
    const id = await createRemote("s3", s3Config("t10-seg", { encodeNames: true }));

    const root = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(root.status, root.text).toBe(200);
    expect(root.json.segments).toEqual([]);
    expect(root.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["‛", "‛", true]]);

    const lead = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "‛" });
    expect(lead.status, lead.text).toBe(200);
    expect(lead.json.segments).toEqual(["‛"]);
    expect(lead.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["backups", "‛/backups", true]]);

    const deep = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: "‛/backups" });
    expect(deep.status, deep.text).toBe(200);
    expect(deep.json.segments).toEqual(["‛", "backups"]);
    expect(deep.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["db.tar", "‛/backups/db.tar", false]]);
  });

  it("GET /api/remotes/:id/list is gone (404 not_found)", async () => {
    for (const path of [`/api/remotes/${s3Id}/list`, `/api/remotes/${s3Id}/list?path=alpha`]) {
      const res = await api<{ error: { code: string } }>("GET", path);
      expect(res.status, path).toBe(404);
      expect(res.json.error.code).toBe("not_found");
    }
  });
});

describe("PUT host guard", () => {
  beforeAll(async () => {
    await resetDav("t8-host");
    await mutateDav("/dav/t8-host/sub/.keep", "");
  });

  const guardError = async (id: string, config: unknown) => {
    const res = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${id}`, {
      name: uniqueName("host"),
      config,
    });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error.code).toBe("invalid_config");
    return res.json.error.message;
  };

  it("refuses a WebDAV baseUrl origin change without the password", async () => {
    const id = await createRemote("webdav", davConfig("t8-host"));
    const message = await guardError(id, { baseUrl: "https://other.fake.test/dav/t8-host/", username: "user" });
    expect(message).toBe("password must be entered again when the baseUrl host changes");
    expect((await loadRemote(env.DB, await getAppKeys(env), id)).config).toMatchObject({ baseUrl: `${DAV}/dav/t8-host/` });
  });

  it("refuses an S3 endpoint port or scheme change without the secret", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    const { secretAccessKey: _omit, ...rest } = s3Config("t8-crud");
    for (const endpoint of ["https://s3.fake.test:8443", "http://s3.fake.test"]) {
      const message = await guardError(id, { ...rest, endpoint });
      expect(message, endpoint).toBe("secretAccessKey must be entered again when the endpoint host changes");
    }
    expect((await loadRemote(env.DB, await getAppKeys(env), id)).config).toMatchObject({ endpoint: S3 });
  });

  it("keeps the secret on a same-origin path change", async () => {
    const id = await createRemote("webdav", davConfig("t8-host"));
    const res = await api("PUT", `/api/remotes/${id}`, {
      name: uniqueName("path"),
      config: { baseUrl: `${DAV}/dav/t8-host/sub/`, username: "user", password: null },
    });
    expect(res.status, res.text).toBe(200);
    const loaded = await loadRemote(env.DB, await getAppKeys(env), id);
    expect(loaded.config).toEqual({ baseUrl: `${DAV}/dav/t8-host/sub/`, username: "user", password: "pass" });
    expect((await api("POST", `/api/remotes/${id}/test`)).json).toEqual({ ok: true });
  });
});

describe("unreadable stored credentials", () => {
  const GUIDANCE = "the stored credentials cannot be read — edit the remote and enter them again";

  /** Moves another remote's sealed value into this row: it no longer opens under AAD remote:<id>. */
  async function corrupt(id: string): Promise<void> {
    const donor = await createRemote("s3", s3Config("t8-crud"));
    await env.DB.prepare("UPDATE remotes SET config_sealed = (SELECT config_sealed FROM remotes WHERE id = ?) WHERE id = ?")
      .bind(donor, id)
      .run();
  }

  it("GET shows the row without a config; PUT without the secret asks for it; /test and /list guide re-entry", async () => {
    const id = await createRemote("s3", s3Config("t8-crud"));
    await corrupt(id);

    const list = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(list.json.find((r) => r.id === id)).toMatchObject({ id, config: null, hasSecret: false });

    const { secretAccessKey: _omit, ...rest } = s3Config("t8-crud");
    for (const config of [rest, { ...rest, secretAccessKey: null }]) {
      const put = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${id}`, {
        name: uniqueName("unreadable"),
        config,
      });
      expect(put.status, put.text).toBe(400);
      expect(put.json.error).toEqual({
        code: "invalid_config",
        message: "the stored credentials cannot be read — enter secretAccessKey again",
      });
    }

    const test = await api("POST", `/api/remotes/${id}/test`);
    expect(test.status).toBe(200);
    expect(test.json).toEqual({ ok: false, detail: GUIDANCE });

    const listing = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${id}/list`);
    expect(listing.status).toBe(409);
    expect(listing.json.error).toEqual({ code: "remote_credentials_unreadable", message: GUIDANCE });

    // Re-entering the secret repairs the row.
    const fixed = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("fixed"), config: s3Config("t8-crud") });
    expect(fixed.status, fixed.text).toBe(200);
    expect((await api("POST", `/api/remotes/${id}/test`)).json).toEqual({ ok: true });
    const after = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(after.json.find((r) => r.id === id)).toMatchObject({ hasSecret: true, config: { secretAccessKey: null } });
  });

  it("a WebDAV row asks for the password", async () => {
    const id = await createRemote("webdav", davConfig("t8-crud"));
    await corrupt(id);
    const put = await api<{ error: { message: string } }>("PUT", `/api/remotes/${id}`, {
      name: uniqueName("dav-unreadable"),
      config: { baseUrl: `${DAV}/dav/t8-crud/`, username: "user" },
    });
    expect(put.status).toBe(400);
    expect(put.json.error.message).toBe("the stored credentials cannot be read — enter password again");
  });
});

describe("a stored remote of a type this build does not know (a database written by a newer build)", () => {
  /**
   * Writes a remote row as a newer build would: plain type `type`, its config sealed under this
   * deployment's key with the same type inside, and (as an OAuth type would have) a token row
   * flagged for a reconnect. Nothing here goes through this build's validation.
   */
  async function insertForeign(type: string, name = uniqueName(type)): Promise<{ id: string; name: string; sealed: string }> {
    const id = crypto.randomUUID();
    const now = Date.now();
    const keys = await getAppKeys(env);
    const sealed = await seal(keys.credentialKey, { type, config: { clientId: "t8-foreign", refreshToken: SECRET } }, `remote:${id}`);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, name, type, sealed, ACTOR, now, now),
      env.DB.prepare(
        "INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, reconnect_at) VALUES (?, NULL, 0, 'revoked', ?, ?)",
      ).bind(id, now, now),
    ]);
    return { id, name, sealed };
  }

  const storedOf = (id: string) =>
    env.DB.prepare("SELECT name, type, config_sealed, updated_at FROM remotes WHERE id = ?").bind(id).first();

  /**
   * Runs `body` with a foreign row present and deletes the row right after, so no other test (or
   * test file, if they share the database) meets it, e.g. in a settings export.
   */
  async function withForeign(body: (foreign: { id: string; name: string; sealed: string }) => Promise<void>): Promise<void> {
    const foreign = await insertForeign("ftpx");
    try {
      await body(foreign);
    } finally {
      await env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(foreign.id).run();
    }
  }

  it("GET lists every other remote and marks the unknown one, without reading or changing it", async () => {
    const known = await createRemote("s3", s3Config("t8-crud"));
    await withForeign(async (foreign) => {
      const before = await storedOf(foreign.id);

      const list = await api<PublicRemote[]>("GET", "/api/remotes");
      expect(list.status, list.text).toBe(200);
      expect(list.json.find((r) => r.id === known)).toMatchObject({ type: "s3", hasSecret: true, config: { secretAccessKey: null } });
      expect(list.json.find((r) => r.id === known)).not.toHaveProperty("unknown");
      // Only the id, the name and the stored type: no config, no access fields.
      expect(list.json.find((r) => r.id === foreign.id)).toEqual({
        id: foreign.id,
        name: foreign.name,
        type: "ftpx",
        config: null,
        hasSecret: false,
        unknown: true,
      });
      expect(list.text).not.toContain(SECRET);
      expect(list.text).not.toContain("t8-foreign");
      expect(await storedOf(foreign.id)).toEqual(before);
    });
  });

  it("GET /attention still answers and leaves the flagged unknown remote out (its row offers no Reconnect)", async () => {
    await withForeign(async (foreign) => {
      const res = await api<{ remotes: { id: string; name: string; type: string; why: string }[] }>("GET", "/api/remotes/attention");
      expect(res.status, res.text).toBe(200);
      expect(res.json.remotes.some((r) => r.id === foreign.id)).toBe(false);
    });
  });

  it("GET shows a stored type of an unusual shape as \"?\" (a type id is 1–32 of a-z, 0-9, _ and -)", async () => {
    for (const [type, shown] of [
      ["P Cloud\n<x>", "?"],
      ["a".repeat(33), "?"],
      ["a".repeat(32), "a".repeat(32)],
      ["new_type-2", "new_type-2"],
    ] as const) {
      const foreign = await insertForeign(type);
      try {
        const list = await api<PublicRemote[]>("GET", "/api/remotes");
        expect(list.status, list.text).toBe(200);
        expect(list.json.find((r) => r.id === foreign.id)).toMatchObject({ type: shown, unknown: true });
      } finally {
        await env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(foreign.id).run();
      }
    }
  });

  it("PUT, /test, /list and a remote browse answer 409 remote_type_unknown before anything is opened; the row is unchanged", async () => {
    await withForeign(async (foreign) => {
      const before = await storedOf(foreign.id);
      const expected = { code: "remote_type_unknown", message: REMOTE_TYPE_UNKNOWN_MESSAGE };
      const put = await api<{ error: unknown }>("PUT", `/api/remotes/${foreign.id}`, { name: uniqueName("renamed"), config: {} });
      expect(put.status, put.text).toBe(409);
      expect(put.json.error).toEqual(expected);
      for (const path of [`/api/remotes/${foreign.id}/test`, `/api/remotes/${foreign.id}/list`]) {
        const res = await api<{ error: unknown }>("POST", path, {});
        expect(res.status, `${path} ${res.text}`).toBe(409);
        expect(res.json.error).toEqual(expected);
      }
      const browse = await api<{ error: unknown }>("POST", "/api/browse/list", { remoteId: foreign.id, path: "" });
      expect(browse.status, browse.text).toBe(409);
      expect(browse.json.error).toEqual(expected);
      expect(await storedOf(foreign.id)).toEqual(before);
      expect((await auditRows(foreign.id)).map((r) => r.action)).not.toContain("remote.test");
    });
  });

  it("DELETE removes it (with its token row) without reading its config", async () => {
    await withForeign(async (foreign) => {
      const del = await api("DELETE", `/api/remotes/${foreign.id}`);
      expect(del.status, del.text).toBe(204);
      expect(await storedOf(foreign.id)).toBeNull();
      expect(await env.DB.prepare("SELECT 1 FROM oauth_tokens WHERE remote_id = ?").bind(foreign.id).first()).toBeNull();
      expect(await auditRows(foreign.id)).toEqual([{ action: "remote.delete", actor: ACTOR }]);
      const list = await api<PublicRemote[]>("GET", "/api/remotes");
      expect(list.json.some((r) => r.id === foreign.id)).toBe(false);
    });
  });

  it("a known type whose value does not open stays 'unreadable' (config null), not unknown", async () => {
    // Sealed under another key (as after a changed APP_SECRET), and a known plain type whose sealed
    // type is one this build does not know: both are values that do not open, as before.
    const otherKey = (await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])) as CryptoKey;
    const wrongKey = await createRemote("s3", s3Config("t8-crud"));
    await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
      .bind(await seal(otherKey, { type: "s3", config: s3Config("t8-crud") }, `remote:${wrongKey}`), wrongKey)
      .run();
    const sealedOther = await createRemote("s3", s3Config("t8-crud"));
    const keys = await getAppKeys(env);
    await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
      .bind(await seal(keys.credentialKey, { type: "ftpx", config: {} }, `remote:${sealedOther}`), sealedOther)
      .run();

    const list = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(list.status, list.text).toBe(200);
    for (const id of [wrongKey, sealedOther]) {
      const row = list.json.find((r) => r.id === id);
      expect(row).toMatchObject({ id, type: "s3", config: null, hasSecret: false });
      expect(row).not.toHaveProperty("unknown");
    }
    await expect(loadRemote(env.DB, keys, wrongKey)).rejects.toMatchObject({ status: 500, code: "sealed_data_invalid" });
  });
});

describe("audit rows are written atomically with the change", () => {
  /** env.DB, except that every audit insert targets a table that does not exist, so it fails. */
  function envWithFailingAudit(): Env {
    const db = env.DB;
    const failing = {
      prepare: (sql: string) => db.prepare(sql.replace(/INSERT INTO audit\b/, "INSERT INTO t8_no_such_table")),
      batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
    } as unknown as D1Database;
    return { ...env, DB: failing } as unknown as Env;
  }

  async function failingCall(method: string, path: string, body: unknown): Promise<number> {
    const req = await authedRequest(`${APP}${path}`, {
      method,
      headers: { origin: APP, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    // The failed batch reaches jsonError, which logs it; keep it out of the test output.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await app.fetch(req, envWithFailingAudit());
      await res.text();
      return res.status;
    } finally {
      logged.mockRestore();
    }
  }

  it("a failed audit insert leaves no created, updated or deleted remote", async () => {
    const name = uniqueName("atomic-create");
    expect(await failingCall("POST", "/api/remotes", { name, type: "s3", config: s3Config("t8-crud") })).toBe(500);
    expect(await env.DB.prepare("SELECT id FROM remotes WHERE name = ?").bind(name).first()).toBeNull();

    const original = uniqueName("atomic-update");
    const id = await createRemote("s3", s3Config("t8-crud"), original);
    expect(await failingCall("PUT", `/api/remotes/${id}`, { name: uniqueName("x"), config: s3Config("t8-crud") })).toBe(500);
    const row = await env.DB.prepare("SELECT name FROM remotes WHERE id = ?").bind(id).first<{ name: string }>();
    expect(row?.name).toBe(original);

    expect(await failingCall("DELETE", `/api/remotes/${id}`, {})).toBe(500);
    expect(await env.DB.prepare("SELECT id FROM remotes WHERE id = ?").bind(id).first()).not.toBeNull();
    expect(await auditRows(id)).toEqual([{ action: "remote.create", actor: ACTOR }]);
  });

  it("an update or delete that matches no row writes no audit row", async () => {
    const keys = await getAppKeys(env);
    const missing = crypto.randomUUID();
    const config = { type: "s3" as const, config: { ...s3Config("t8-crud"), prefix: "", fixedPartSize: false } };
    await expect(updateRemote(env.DB, keys, missing, uniqueName("ghost"), config, ACTOR)).rejects.toMatchObject({
      status: 404,
    });
    await expect(deleteRemote(env.DB, missing, ACTOR)).rejects.toMatchObject({ status: 404 });
    expect(await auditRows(missing)).toEqual([]);
  });
});

/**
 * An active run of `jobId` whose one item holds an upload session, as the engine leaves it between
 * parts (the column is opaque to the API: an S3 envelope with its native key). `end` fails the run.
 */
async function activeRunHoldingSession(jobId: string) {
  const runId = crypto.randomUUID();
  const sealed = JSON.stringify({
    v: 1,
    upload: { kind: "s3", path: "out/‛/f.bin", uploadId: "t8-upload", key: "out//f.bin" },
    counted: 0,
    partMib: 16,
    sealed: "AAAA",
  });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
    ).bind(runId, jobId, ACTOR, Date.now()),
    env.DB.prepare(
      `INSERT INTO run_items (run_id, path, size, action, status, dst_path, parts_total, parts_done, session_sealed)
       VALUES (?, '‛/f.bin', ?, 'copy', 'pending', 'out/‛/f.bin', 2, 1, ?)`,
    ).bind(runId, 32 * 1024 * 1024, sealed),
  ]);
  const column = async () =>
    (await env.DB.prepare("SELECT session_sealed AS s FROM run_items WHERE run_id = ?").bind(runId).first<{ s: string | null }>())?.s;
  const end = async () => {
    await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
  };
  return { runId, sealed, column, end };
}

describe("editing a remote that jobs use", () => {
  /** Index rows a finished run of `jobId` would have left. */
  async function seedIndex(jobId: string, n = 2): Promise<void> {
    await env.DB.batch(
      Array.from({ length: n }, (_, i) =>
        env.DB.prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
           VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
        ).bind(jobId, `f${i}`, `f${i}`),
      ),
    );
  }

  async function indexCount(jobId: string): Promise<number> {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ?").bind(jobId).first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** A remote used as the source of one job and the destination of another, plus an unrelated job. */
  async function setup(type: "s3" | "webdav", config: Record<string, unknown>) {
    const name = uniqueName(`${type}-used`);
    const id = await createRemote(type, config, name);
    const otherA = await createRemote("s3", s3Config("t8-other"));
    const otherB = await createRemote("s3", s3Config("t8-other"));
    const asSrc = await insertJob(uniqueName("as-src"), id, otherA);
    const asDst = await insertJob(uniqueName("as-dst"), otherA, id);
    const unrelated = await insertJob(uniqueName("unrelated"), otherA, otherB);
    for (const j of [asSrc, asDst, unrelated]) await seedIndex(j);
    return { id, name, asSrc, asDst, unrelated };
  }

  it("a new S3 bucket, prefix, region, endpoint, path style or access key id clears the index of every job using it", async () => {
    for (const change of [
      { bucket: "t8-moved" },
      { prefix: "elsewhere" },
      { region: "eu-west-1" },
      { endpoint: "https://s3.fake.test/other" },
      { pathStyle: false },
      { accessKeyId: "t8-AKID-other-tenant" },
    ]) {
      const { id, name, asSrc, asDst, unrelated } = await setup("s3", s3Config("t8-used"));
      const res = await api("PUT", `/api/remotes/${id}`, { name, config: s3Config("t8-used", change) });
      expect(res.status, `${JSON.stringify(change)} ${res.text}`).toBe(200);
      expect([await indexCount(asSrc), await indexCount(asDst), await indexCount(unrelated)], JSON.stringify(change)).toEqual([0, 0, 2]);
    }
  });

  it("a new S3 secret key or a new name keeps the index", async () => {
    const { id, asSrc, asDst } = await setup("s3", s3Config("t8-used"));
    const creds = await api("PUT", `/api/remotes/${id}`, {
      name: uniqueName("renamed"),
      config: s3Config("t8-used", { secretAccessKey: "t8-new-secret" }),
    });
    expect(creds.status, creds.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst)]).toEqual([2, 2]);
  });

  it("a new WebDAV base URL or user clears the index; a new password keeps it", async () => {
    const kept = await setup("webdav", davConfig("t8-used"));
    const pw = await api("PUT", `/api/remotes/${kept.id}`, { name: kept.name, config: davConfig("t8-used", { password: "pass2" }) });
    expect(pw.status, pw.text).toBe(200);
    expect([await indexCount(kept.asSrc), await indexCount(kept.asDst)]).toEqual([2, 2]);

    const otherUser = await setup("webdav", davConfig("t8-used"));
    const user = await api("PUT", `/api/remotes/${otherUser.id}`, {
      name: otherUser.name,
      config: davConfig("t8-used", { username: "someone-else" }),
    });
    expect(user.status, user.text).toBe(200);
    expect([await indexCount(otherUser.asSrc), await indexCount(otherUser.asDst)]).toEqual([0, 0]);

    const moved = await setup("webdav", davConfig("t8-used"));
    const url = await api("PUT", `/api/remotes/${moved.id}`, { name: moved.name, config: davConfig("t8-moved") });
    expect(url.status, url.text).toBe(200);
    expect([await indexCount(moved.asSrc), await indexCount(moved.asDst), await indexCount(moved.unrelated)]).toEqual([0, 0, 2]);
  });

  it("is refused (409 run_active) while a job using the remote has an active run, changing nothing", async () => {
    const { id, name, asDst } = await setup("s3", s3Config("t8-used"));
    await env.DB.prepare(
      "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
    )
      .bind(crypto.randomUUID(), asDst, ACTOR, Date.now())
      .run();
    const res = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, {
      name: uniqueName("blocked"),
      config: s3Config("t8-moved"),
    });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("run_active");
    const remote = await loadRemote(env.DB, await getAppKeys(env), id);
    expect((remote.config as { bucket: string }).bucket).toBe("t8-used");
    expect((await getRemoteRowName(id))).toBe(name);
    expect(await indexCount(asDst)).toBe(2);
  });

  async function getRemoteRowName(id: string): Promise<string | undefined> {
    return (await env.DB.prepare("SELECT name FROM remotes WHERE id = ?").bind(id).first<{ name: string }>())?.name;
  }

  // ------------------------------------------------------------------ encodeNames (name encoding)

  /** An S3 remote sealed as this app stored it before the option existed: no `encodeNames` field. */
  async function legacyS3(bucket: string): Promise<{ id: string; name: string }> {
    const keys = await getAppKeys(env);
    const id = crypto.randomUUID();
    const name = uniqueName("legacy");
    const now = Date.now();
    const config = { type: "s3", config: { ...s3Config(bucket), prefix: "", fixedPartSize: false } } as RemoteConfig;
    await insertRemote(env.DB, keys, { id, name, type: "s3", createdAt: now, updatedAt: now, createdBy: ACTOR }, config);
    return { id, name };
  }

  /** `id` as the source of one job and the destination of another, plus an unrelated job; each with 2 index rows and 1 version row. */
  async function jobsOn(id: string) {
    const other = await createRemote("s3", s3Config("t8-other"));
    const otherB = await createRemote("s3", s3Config("t8-other"));
    const asSrc = await insertJob(uniqueName("as-src"), id, other);
    const asDst = await insertJob(uniqueName("as-dst"), other, id);
    const unrelated = await insertJob(uniqueName("unrelated"), other, otherB);
    for (const j of [asSrc, asDst, unrelated]) {
      await seedIndex(j);
      await env.DB.prepare(
        `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, reason, created_at, run_id)
         VALUES (?, 'f0', 'f0', '.ecs-versions/f0', 1, 'replaced', 1, 'earlier-run')`,
      )
        .bind(j)
        .run();
    }
    return { asSrc, asDst, unrelated };
  }

  async function versionCount(jobId: string): Promise<number> {
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM file_versions WHERE job_id = ?").bind(jobId).first<{ n: number }>();
    return row?.n ?? 0;
  }

  const shownConfig = async (id: string) => (await api<PublicRemote[]>("GET", "/api/remotes")).json.find((r) => r.id === id)!.config;
  const storedConfig = async (id: string) =>
    (await loadRemote(env.DB, await getAppKeys(env), id)).config as unknown as Record<string, unknown>;

  it("a remote stored before the option shows encodeNames false", async () => {
    const { id } = await legacyS3("t8-used");
    expect(Object.hasOwn(await storedConfig(id), "encodeNames")).toBe(false);
    expect(await shownConfig(id)).toMatchObject({ encodeNames: false });
  });

  it("editing a remote stored before the option keeps the index", async () => {
    const { id } = await legacyS3("t8-used");
    const { asSrc, asDst } = await jobsOn(id);
    const res = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("legacy-renamed"), config: s3Config("t8-used") });
    expect(res.status, res.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst), await versionCount(asDst)]).toEqual([2, 2, 1]);
    // An explicit false is the same as absent: still nothing cleared.
    const off = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("legacy-off"), config: s3Config("t8-used", { encodeNames: false }) });
    expect(off.status, off.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst), await versionCount(asDst)]).toEqual([2, 2, 1]);
    expect(await storedConfig(id)).toMatchObject({ encodeNames: false });
  });

  it("(final review I-3) turning the option on clears the index of every job using the remote and keeps the version rows", async () => {
    const { id, name } = await legacyS3("t8-used");
    const { asSrc, asDst, unrelated } = await jobsOn(id);
    const res = await api("PUT", `/api/remotes/${id}`, { name, config: s3Config("t8-used", { encodeNames: true }) });
    expect(res.status, res.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst), await indexCount(unrelated)]).toEqual([0, 0, 2]);
    // Ruling (a): the files and .ecs-versions stay where they are; the version rows stay listed.
    expect([await versionCount(asDst), await versionCount(unrelated)]).toEqual([1, 1]);
    expect(await shownConfig(id)).toMatchObject({ encodeNames: true });
    expect(await storedConfig(id)).toMatchObject({ encodeNames: true });
  });

  it("a PUT without encodeNames keeps it on and keeps the index", async () => {
    const id = await createRemote("s3", s3Config("t8-used", { encodeNames: true }));
    const { asSrc, asDst } = await jobsOn(id);
    // A new name and a new secret, no encodeNames in the body.
    const res = await api("PUT", `/api/remotes/${id}`, {
      name: uniqueName("still-on"),
      config: s3Config("t8-used", { secretAccessKey: "t8-other-secret" }),
    });
    expect(res.status, res.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst), await versionCount(asDst)]).toEqual([2, 2, 1]);
    expect(await shownConfig(id)).toMatchObject({ encodeNames: true });
    // Without the secret too (the stored one is kept).
    const { secretAccessKey: _kept, ...noSecret } = s3Config("t8-used");
    const again = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("still-on"), config: noSecret });
    expect(again.status, again.text).toBe(200);
    expect(await storedConfig(id)).toMatchObject({ encodeNames: true, secretAccessKey: "t8-other-secret" });
    expect([await indexCount(asSrc), await indexCount(asDst)]).toEqual([2, 2]);
    // Not a boolean → 400, nothing changed.
    const bad = await api<{ error: { code: string; message: string } }>("PUT", `/api/remotes/${id}`, {
      name: uniqueName("bad"),
      config: s3Config("t8-used", { encodeNames: "yes" }),
    });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.json.error).toEqual({ code: "invalid_config", message: "encodeNames must be true or false" });
    expect(await storedConfig(id)).toMatchObject({ encodeNames: true });
  });

  it("turning it off clears the index again and keeps the version rows", async () => {
    const id = await createRemote("s3", s3Config("t8-used", { encodeNames: true }));
    const { asSrc, asDst, unrelated } = await jobsOn(id);
    const res = await api("PUT", `/api/remotes/${id}`, { name: uniqueName("off"), config: s3Config("t8-used", { encodeNames: false }) });
    expect(res.status, res.text).toBe(200);
    expect([await indexCount(asSrc), await indexCount(asDst), await indexCount(unrelated)]).toEqual([0, 0, 2]);
    expect([await versionCount(asDst), await versionCount(unrelated)]).toEqual([1, 1]);
    expect(await shownConfig(id)).toMatchObject({ encodeNames: false });
  });

  it("(final review I-3) a real location change clears the index and the version rows, with or without a flip of the option", async () => {
    for (const encodeNames of [false, true]) {
      const { id, name } = await legacyS3("t8-used");
      const { asSrc, asDst, unrelated } = await jobsOn(id);
      const res = await api("PUT", `/api/remotes/${id}`, { name, config: s3Config("t8-moved", { encodeNames }) });
      expect(res.status, res.text).toBe(200);
      expect([await indexCount(asSrc), await indexCount(asDst), await indexCount(unrelated)], String(encodeNames)).toEqual([0, 0, 2]);
      expect([await versionCount(asDst), await versionCount(unrelated)], String(encodeNames)).toEqual([0, 1]);
    }
  });

  it("an active run on a job using the remote → 409 run_active", async () => {
    const { id, name } = await legacyS3("t8-used");
    const { asSrc, asDst } = await jobsOn(id);
    const runId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
    )
      .bind(runId, asSrc, ACTOR, Date.now())
      .run();
    try {
      const res = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, {
        name: uniqueName("blocked"),
        config: s3Config("t8-used", { encodeNames: true }),
      });
      expect(res.status, res.text).toBe(409);
      expect(res.json.error.code).toBe("run_active");
      expect(Object.hasOwn(await storedConfig(id), "encodeNames")).toBe(false);
      expect(await getRemoteRowName(id)).toBe(name);
      expect([await indexCount(asSrc), await indexCount(asDst), await versionCount(asDst)]).toEqual([2, 2, 1]);
    } finally {
      await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
    }
  });

  // Task 7 (fixes after the R2 run): an upload session persisted under one name form is never
  // resumed under the other. The flip itself is refused while the session's run is active.
  it("flipping encodeNames is 409 run_active while a run of a job using the remote holds an upload session; config, index and session column are unchanged (S3 PUT)", async () => {
    for (const [from, to] of [
      [false, true],
      [true, false],
    ] as const) {
      const name = uniqueName("flip-held");
      const id = await createRemote("s3", s3Config("t8-used", { encodeNames: from }), name);
      const { asSrc, asDst } = await jobsOn(id);
      const held = await activeRunHoldingSession(asDst);
      try {
        const res = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, {
          name,
          config: s3Config("t8-used", { encodeNames: to }),
        });
        expect(res.status, res.text).toBe(409);
        expect(res.json.error.code).toBe("run_active");
        expect(await storedConfig(id), String(from)).toMatchObject({ encodeNames: from });
        expect(await shownConfig(id), String(from)).toMatchObject({ encodeNames: from });
        expect([await indexCount(asSrc), await indexCount(asDst), await versionCount(asDst)], String(from)).toEqual([2, 2, 1]);
        expect(await held.column(), String(from)).toBe(held.sealed);
      } finally {
        await held.end();
      }
    }
  });
});

describe("(3C) OAuth remotes (Google Drive, OneDrive)", () => {
  const TOP = `t9r-${crypto.randomUUID().slice(0, 8)}`;
  afterAll(async () => {
    await resetClients();
    await control(GRAPH, "reset", { pathPrefix: `/${TOP}/` });
  });

  interface OAuthPublic extends PublicRemote {
    auth?: string;
    reconnectReason?: string;
  }
  const shown = async (id: string): Promise<OAuthPublic> => {
    const res = await api<OAuthPublic[]>("GET", "/api/remotes");
    expect(res.status, res.text).toBe(200);
    return res.json.find((r) => r.id === id)!;
  };

  it("GET /api/remotes shows an OAuth remote with null secrets, its account, and auth: 'reconnect' after a revoked refresh", async () => {
    const { id, clientId, clientSecret } = await connectOAuth("gdrive", "t8-shown");
    const before = await shown(id);
    expect(before).toMatchObject({
      type: "gdrive",
      hasSecret: true,
      config: { clientId, account: DRIVE_EMAIL, clientSecret: null, refreshToken: null },
      auth: "ok",
    });
    expect(before.reconnectReason).toBeUndefined();
    // S3 and WebDAV rows carry no auth field.
    const all = await api<OAuthPublic[]>("GET", "/api/remotes");
    for (const r of all.json.filter((x) => x.type === "s3" || x.type === "webdav")) expect(r.auth, r.id).toBeUndefined();
    expect(all.text).not.toContain(clientSecret);

    // The user revokes the app's access: the next refresh is refused and the remote is flagged.
    const config = (await loadRemote(env.DB, await getAppKeys(env), id)).config as { refreshToken: string };
    expect(all.text).not.toContain(config.refreshToken);
    await oauthFake.revoke(config.refreshToken);
    const list = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${id}/list`);
    expect(list.status, list.text).toBe(409);
    expect(list.json.error).toEqual({ code: "remote_auth_failed", message: OAUTH_RECONNECT });
    expect(await shown(id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
  });

  it("an OAuth remote lists accessExpiresAt; a remote without a token row, and an S3 remote, do not", async () => {
    interface WithExpiry extends OAuthPublic {
      accessExpiresAt?: number | null;
    }
    const listedOf = async () => {
      const res = await api<WithExpiry[]>("GET", "/api/remotes");
      expect(res.status, res.text).toBe(200);
      return res.json;
    };
    const { id } = await connectOAuth("gdrive", "t8-expiry");
    const { id: plain } = await connectOAuth("onedrive", "t8-expiry-none");
    const { id: noRow } = await connectOAuth("gdrive", "t8-expiry-norow");
    const s3 = await createRemote("s3", s3Config("t8-expiry"));
    const expiresAt = Date.now() + 2 * 86_400_000 + 3 * 3_600_000;
    await env.DB.prepare("UPDATE oauth_tokens SET refresh_expires_at = ? WHERE remote_id = ?").bind(expiresAt, id).run();
    await env.DB.prepare("DELETE FROM oauth_tokens WHERE remote_id = ?").bind(noRow).run();

    const all = await listedOf();
    const byId = (x: string) => all.find((r) => r.id === x)!;
    expect(byId(id)).toMatchObject({ auth: "ok", accessExpiresAt: expiresAt });
    // A token row without a reported expiry: listed as null (nothing to show).
    expect(byId(plain).accessExpiresAt).toBeNull();
    expect(byId(noRow)).not.toHaveProperty("accessExpiresAt");
    expect(byId(noRow).auth).toBe("ok");
    expect(byId(s3)).not.toHaveProperty("accessExpiresAt");
    for (const r of all.filter((x) => x.type === "s3" || x.type === "webdav")) expect(r, r.id).not.toHaveProperty("accessExpiresAt");

    // A flagged remote keeps its expiry in the list, and its reconnect fields as before.
    const config = (await loadRemote(env.DB, await getAppKeys(env), id)).config as { refreshToken: string };
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = 'revoked', reconnect_at = ? WHERE remote_id = ?").bind(Date.now(), id).run();
    expect((await listedOf()).find((r) => r.id === id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked", accessExpiresAt: expiresAt });
    // Nothing of the token is listed.
    const text = (await api("GET", "/api/remotes")).text;
    expect(text).not.toContain(config.refreshToken);
    expect(text).not.toContain("connected_at");
    expect(text).not.toContain("connectedAt");
    expect(text).not.toContain("reconnectAt");
  });

  it("(email v1 Task 2) GET /attention lists a flagged remote as reconnect and an expired one as expired, by name; a healthy OAuth remote and an S3 remote are absent; the response holds no config", async () => {
    interface Attention {
      remotes: { id: string; name: string; type: string; why: string }[];
    }
    const flagged = await connectOAuth("gdrive", "t2-attn-flagged");
    const expired = await connectOAuth("onedrive", "t2-attn-expired");
    const both = await connectOAuth("gdrive", "t2-attn-both");
    const soon = await connectOAuth("gdrive", "t2-attn-soon");
    const healthy = await connectOAuth("onedrive", "t2-attn-healthy");
    const s3 = await createRemote("s3", s3Config("t2-attn"));
    const now = Date.now();
    const set = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
    await set("UPDATE oauth_tokens SET reconnect = 'revoked', reconnect_at = ? WHERE remote_id = ?", now, flagged.id);
    await set("UPDATE oauth_tokens SET refresh_expires_at = ? WHERE remote_id = ?", now - 60_000, expired.id);
    // Flagged and past its expiry: "expired" (needsReconnect), listed once.
    await set("UPDATE oauth_tokens SET reconnect = 'client_rejected', reconnect_at = ?, refresh_expires_at = ? WHERE remote_id = ?", now, now - 1, both.id);
    // Within the warning window but not yet expired: a warning on the jobs, not a banner.
    await set("UPDATE oauth_tokens SET refresh_expires_at = ? WHERE remote_id = ?", now + 3_600_000, soon.id);

    const res = await api<Attention>("GET", "/api/remotes/attention");
    expect(res.status, res.text).toBe(200);
    expect(Object.keys(res.json)).toEqual(["remotes"]);
    const ids = new Set([flagged.id, expired.id, both.id, soon.id, healthy.id, s3]);
    const ours = res.json.remotes.filter((r) => ids.has(r.id));
    // ORDER BY name: the labels sort as both < expired < flagged.
    expect(ours).toEqual([
      { id: both.id, name: both.name, type: "gdrive", why: "expired" },
      { id: expired.id, name: expired.name, type: "onedrive", why: "expired" },
      { id: flagged.id, name: flagged.name, type: "gdrive", why: "reconnect" },
    ]);
    for (const r of res.json.remotes) expect(Object.keys(r).sort(), r.id).toEqual(["id", "name", "type", "why"]);
    // No config, no client, no token, no times.
    for (const c of [flagged, expired, both]) {
      expect(res.text).not.toContain(c.clientId);
      expect(res.text).not.toContain(c.clientSecret);
    }
    expect(res.text).not.toContain("config");
    expect(res.text).not.toContain(String(now - 60_000));
    const config = (await loadRemote(env.DB, await getAppKeys(env), flagged.id)).config as { refreshToken: string };
    expect(res.text).not.toContain(config.refreshToken);
  });

  it("DELETE of an OAuth remote with a token row and an export-size row answers 204 and removes all three, audited once", async () => {
    // D1 counts the cascaded rows in meta.changes: the delete must not read that as "not found".
    const { id } = await connectOAuth("gdrive", "t8-delete");
    await putExportSize(env.DB, id, "file-t8-delete", "2026-11-13T00:00:00.000Z", 1234, Date.now());
    const count = async (table: string) =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${table === "remotes" ? "id" : "remote_id"} = ?`).bind(id).first<{ n: number }>())!.n;
    expect([await count("remotes"), await count("oauth_tokens"), await count("gdoc_export_sizes")]).toEqual([1, 1, 1]);

    const res = await api("DELETE", `/api/remotes/${id}`);
    expect(res.status, res.text).toBe(204);
    expect([await count("remotes"), await count("oauth_tokens"), await count("gdoc_export_sizes")]).toEqual([0, 0, 0]);
    expect((await auditRows(id)).filter((r) => r.action === "remote.delete")).toEqual([{ action: "remote.delete", actor: ACTOR }]);
    // A second delete is a 404 and writes no audit row.
    expect((await api("DELETE", `/api/remotes/${id}`)).status).toBe(404);
    expect((await auditRows(id)).filter((r) => r.action === "remote.delete")).toHaveLength(1);
  });

  it("(F7) a failure that is not the remote's while building the provider is a 500 on /test, not ok:false", async () => {
    // A stored S3 config without `prefix` (written around the API; every other field, the
    // required `fixedPartSize` included, is valid): the adapter's constructor throws a TypeError,
    // as any bug or D1 failure in providerFor would surface.
    const keys = await getAppKeys(env);
    const id = crypto.randomUUID();
    const now = Date.now();
    const broken = { type: "s3", config: { ...s3Config("t8-broken"), fixedPartSize: false } } as unknown as RemoteConfig;
    await insertRemote(env.DB, keys, { id, name: uniqueName("broken"), type: "s3", createdAt: now, updatedAt: now, createdBy: ACTOR }, broken);
    // The deliberate TypeError reaches jsonError, which logs it; keep it out of the test output.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await api<{ error: { code: string } }>("POST", `/api/remotes/${id}/test`);
      expect(res.status, res.text).toBe(500);
      expect(res.json.error.code).toBe("internal");
      const list = await api<{ error: { code: string } }>("POST", `/api/remotes/${id}/list`);
      expect(list.status, list.text).toBe(500);
    } finally {
      logged.mockRestore();
    }
    await deleteRemote(env.DB, id, ACTOR);
  });

  it("POST /api/remotes with type gdrive is 400; PUT renames an OAuth remote and ignores a config", async () => {
    for (const type of ["gdrive", "onedrive"]) {
      const res = await api<{ error: { code: string; message: string } }>("POST", "/api/remotes", {
        name: uniqueName(type),
        type,
        config: { clientId: "x", clientSecret: "t8-oauth-secret-do-not-leak", refreshToken: "rt" },
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message: "type is connected with POST /api/oauth/start" });
      expect(res.text).not.toContain("t8-oauth-secret-do-not-leak");
    }

    const { id } = await connectOAuth("onedrive", "t8-rename");
    const sealed = async () =>
      (await env.DB.prepare("SELECT config_sealed FROM remotes WHERE id = ?").bind(id).first<{ config_sealed: string }>())!.config_sealed;
    const configBefore = await sealed();
    const newName = uniqueName("renamed");
    const put = await api<{ id: string }>("PUT", `/api/remotes/${id}`, {
      name: newName,
      config: { clientId: "evil", clientSecret: "evil", refreshToken: "evil", driveId: "evil", tenant: "evil" },
    });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toEqual({ id });
    expect(await sealed()).toBe(configBefore);
    expect(await shown(id)).toMatchObject({ name: newName, config: { account: GRAPH_OWNER, tenant: "common" } });
    expect((await auditRows(id)).map((r) => r.action)).toEqual(["remote.connect", "remote.update"]);

    const typed = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, { name: newName, type: "s3" });
    expect(typed.status).toBe(400);
    const empty = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, { name: " " });
    expect(empty.status).toBe(400);
  });

  it("POST /api/remotes/:id/list works for a connected Google Drive and a connected OneDrive remote (the folder picker on a stored OAuth remote)", async () => {
    const PICK = `t9p-${crypto.randomUUID().slice(0, 8)}`;
    /** Drive's /__mutate answers 200 { id } (not 204). */
    const driveMutate = async (body: Record<string, unknown>) => {
      const res = await fetch(`${DRIVE}/__mutate`, jsonPost(body));
      expect(res.status, await res.text()).toBe(200);
    };
    try {
      await driveMutate({ parent: `/${PICK}/picker`, name: "d.txt", bytes: b64("drive") });
      await driveMutate({ parent: `/${PICK}/picker/inner`, name: "keep.txt", bytes: b64("k") });
      await control(GRAPH, "mutate", { path: `/${PICK}/picker/o.txt`, bytes: b64("onedrive") });
      await control(GRAPH, "mutate", { path: `/${PICK}/picker/sub/x.txt`, bytes: b64("x") });

      const drive = await connectOAuth("gdrive", "t8-picker");
      const d = await api<Listing>("POST", `/api/remotes/${drive.id}/list`, { path: `${PICK}/picker` });
      expect(d.status, d.text).toBe(200);
      expect(d.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([
        ["inner", `${PICK}/picker/inner`, true],
        ["d.txt", `${PICK}/picker/d.txt`, false],
      ]);

      const one = await connectOAuth("onedrive", "t8-picker");
      const o = await api<Listing>("POST", `/api/remotes/${one.id}/list`, { path: `${PICK}/picker` });
      expect(o.status, o.text).toBe(200);
      expect(o.json.entries.map((e) => [e.name, e.path, e.isDir, e.size])).toEqual([
        ["sub", `${PICK}/picker/sub`, true, 0],
        ["o.txt", `${PICK}/picker/o.txt`, false, 8],
      ]);
      for (const text of [d.text, o.text]) expect(text).not.toMatch(/at-\d|rt-\d/);
    } finally {
      await control(GRAPH, "reset", { pathPrefix: `/${PICK}/` });
      await control(DRIVE, "reset", { pathPrefix: `/${PICK}/` });
    }
  });

  it("/list of a Google Drive remote with the option on: entries show display names, path stays standard, segments are the folder's display names", async () => {
    const PICK = `t10s-${crypto.randomUUID().slice(0, 8)}`;
    const FOLDER_MIME = "application/vnd.google-apps.folder";
    /** Drive's /__mutate answers 200 { id } (not 204). */
    const driveMutate = async (body: Record<string, unknown>): Promise<string> => {
      const res = await fetch(`${DRIVE}/__mutate`, jsonPost(body));
      const text = await res.text();
      expect(res.status, text).toBe(200);
      return (JSON.parse(text) as { id: string }).id;
    };
    try {
      // A folder Drive names 2023/24 (the standard name 2023／24) holding a file a/b.txt (a／b.txt);
      // the file is placed by the folder's id (a path parent would split 2023/24 in two).
      const folderId = await driveMutate({ parent: `/${PICK}/seg`, name: "2023/24", mimeType: FOLDER_MIME });
      await driveMutate({ parent: folderId, name: "a/b.txt", bytes: b64("ab") });
      const drive = await connectOAuth("gdrive", "t10-segments");
      const on = await api("PUT", `/api/remotes/${drive.id}`, { name: drive.name, config: { encodeNames: true } });
      expect(on.status, on.text).toBe(200);

      const top = await api<Listing>("POST", `/api/remotes/${drive.id}/list`, { path: `${PICK}/seg` });
      expect(top.status, top.text).toBe(200);
      expect(top.json.segments).toEqual([PICK, "seg"]);
      expect(top.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["2023/24", `${PICK}/seg/2023／24`, true]]);

      // The standard path opens the folder; its breadcrumb holds the name as Drive has it.
      const inside = await api<Listing>("POST", `/api/remotes/${drive.id}/list`, { path: `${PICK}/seg/2023／24` });
      expect(inside.status, inside.text).toBe(200);
      expect(inside.json.segments).toEqual([PICK, "seg", "2023/24"]);
      expect(inside.json.entries.map((e) => [e.name, e.path, e.isDir])).toEqual([["a/b.txt", `${PICK}/seg/2023／24/a／b.txt`, false]]);
    } finally {
      await control(DRIVE, "reset", { pathPrefix: `/${PICK}/` });
    }
  });

  it("list and test of an OAuth remote use the stored tokens; a revoked token → 409 remote_auth_failed / the reconnect detail", async () => {
    const { id, clientId } = await connectOAuth("onedrive", "t8-list");
    await control(GRAPH, "mutate", { path: `/${TOP}/a.txt`, bytes: b64("hello") });
    await control(GRAPH, "mutate", { path: `/${TOP}/sub/b.txt`, bytes: b64("b") });
    const tokenBefore = await storedTokens(id);

    const list = await api<Listing>("POST", `/api/remotes/${id}/list`, { path: TOP });
    expect(list.status, list.text).toBe(200);
    expect(list.json.entries.map((e) => [e.name, e.isDir, e.size])).toEqual([
      ["sub", true, 0],
      ["a.txt", false, 5],
    ]);
    const test = await api<{ ok: boolean }>("POST", `/api/remotes/${id}/test`);
    expect(test.json).toEqual({ ok: true });
    // Both used the token stored at connect: no refresh (Microsoft would have rotated the refresh token).
    const grant = (await oauthFake.dump()).grants.find((g) => g.clientId === clientId)!;
    expect(grant.refreshTokens).toHaveLength(1);
    expect((await storedTokens(id))?.accessToken).toBe(tokenBefore?.accessToken);

    await oauthFake.revoke(grant.refreshTokens[0]!);
    const refused = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${id}/list`, { path: TOP });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error.code).toBe("remote_auth_failed");
    expect(refused.json.error.message).toMatch(/reconnect/);
    const failedTest = await api<{ ok: boolean; detail: string }>("POST", `/api/remotes/${id}/test`);
    expect(failedTest.status).toBe(200);
    // The adapter words a refused authorization itself (onedrive.ts testConnection).
    expect(failedTest.json).toEqual({ ok: false, detail: "Microsoft access was revoked or expired — reconnect" });
    expect(await shown(id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
    // The run-facing texts never carry a token.
    for (const text of [refused.text, JSON.stringify(failedTest.json)]) expect(text).not.toMatch(/at-\d|rt-\d/);
  });

  // ------------------------------------------------- a PUT racing a reconnect (compare-and-set)

  /** PUT /api/remotes/:id through the app, with `db` as its D1. */
  async function putWith<T = unknown>(db: D1Database, id: string, body: unknown): Promise<ApiResult<T>> {
    const req = await authedRequest(`${APP}/api/remotes/${id}`, {
      method: "PUT",
      headers: { origin: APP, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const res = await app.fetch(req, { ...env, DB: db } as unknown as Env);
    const text = await res.text();
    return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
  }

  /** A reconnect landing now, as the callback writes it: a new client secret and refresh token, and their token row. */
  async function reconnectNow(id: string): Promise<void> {
    const keys = await getAppKeys(env);
    const expiresAt = Date.now() + 3600_000;
    await reconnectRemote(
      env.DB,
      keys,
      id,
      (s) => ({ ...s, config: { ...s.config, clientSecret: "new-secret", refreshToken: "new-refresh" } }) as RemoteConfig,
      async () => ({
        sealed: await sealTokens(keys, id, { accessToken: "at-new", refreshToken: "new-refresh", expiresAt, origin: await tokenOrigin("new-refresh") }),
        expiresAt,
        refreshExpiresAt: null,
      }),
      ACTOR,
    );
  }

  /** A job reading from `id`, with 2 index rows. */
  async function indexedJobOn(id: string): Promise<string> {
    const jobId = await insertJob(uniqueName("race-job"), id, await createRemote("s3", s3Config("t8-other")));
    await env.DB.batch(
      [0, 1].map((i) =>
        env.DB.prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
           VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
        ).bind(jobId, `f${i}`, `f${i}`),
      ),
    );
    return jobId;
  }

  const indexRows = async (jobId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ?").bind(jobId).first<{ n: number }>())!.n;
  const storedOAuth = async (id: string) =>
    (await loadRemote(env.DB, await getAppKeys(env), id)).config as unknown as Record<string, unknown>;

  it("an OAuth PUT that flips encodeNames after a concurrent reconnect keeps the reconnect's client secret and refresh token", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const { id, name } = await connectOAuth(type, `t8-race-${type}`);
      const jobId = await indexedJobOn(id);
      let batches = 0;
      // The reconnect lands between the PUT's read and its write.
      const db = hookedDb(env.DB, {
        beforeBatch: async () => {
          if (++batches === 1) await reconnectNow(id);
        },
      });
      const res = await putWith(db, id, { name, config: { encodeNames: true } });
      expect(res.status, res.text).toBe(200);
      expect(batches, type).toBe(2); // the lost compare-and-set, then the write onto the reconnect's config
      expect(await storedOAuth(id), type).toMatchObject({ clientSecret: "new-secret", refreshToken: "new-refresh", encodeNames: true });
      expect((await storedTokens(id))?.refreshToken, type).toBe("new-refresh");
      expect(await indexRows(jobId), type).toBe(0);
      expect((await shown(id)).config, type).toMatchObject({ encodeNames: true });
    }
  });

  it("an OAuth PUT with the stored encodeNames is a rename even when a reconnect lands in between, and is not refused by an active run", async () => {
    const { id } = await connectOAuth("onedrive", "t8-race-same");
    const jobId = await indexedJobOn(id);
    const runId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
    )
      .bind(runId, jobId, ACTOR, Date.now())
      .run();
    try {
      let batches = 0;
      const db = hookedDb(env.DB, {
        beforeBatch: async () => {
          if (++batches === 1) await reconnectNow(id);
        },
      });
      const newName = uniqueName("race-renamed");
      const res = await putWith(db, id, { name: newName, config: { encodeNames: false } });
      expect(res.status, res.text).toBe(200);
      expect(batches).toBe(1);
      expect(await shown(id)).toMatchObject({ name: newName, config: { encodeNames: false } });
      expect(await storedOAuth(id)).toMatchObject({ clientSecret: "new-secret", refreshToken: "new-refresh", encodeNames: false });
      expect(await indexRows(jobId)).toBe(2);
    } finally {
      await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
    }
  });

  it("flipping encodeNames is 409 run_active while a run of a job using the remote holds an upload session; config, index and session column are unchanged (OAuth PUT)", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const { id, name } = await connectOAuth(type, `t8-flip-held-${type}`);
      // The OAuth remote is the destination of the job whose run holds the session.
      const jobId = await insertJob(uniqueName("flip-held-job"), await createRemote("s3", s3Config("t8-other")), id);
      await env.DB.batch(
        [0, 1].map((i) =>
          env.DB.prepare(
            `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
             VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
          ).bind(jobId, `f${i}`, `f${i}`),
        ),
      );
      const before = await storedOAuth(id);
      expect(before, type).toMatchObject({ encodeNames: false });
      const held = await activeRunHoldingSession(jobId);
      try {
        const res = await api<{ error: { code: string } }>("PUT", `/api/remotes/${id}`, { name, config: { encodeNames: true } });
        expect(res.status, res.text).toBe(409);
        expect(res.json.error.code, type).toBe("run_active");
        expect(await storedOAuth(id), type).toEqual(before);
        expect((await shown(id)).config, type).toMatchObject({ encodeNames: false });
        expect(await indexRows(jobId), type).toBe(2);
        expect(await held.column(), type).toBe(held.sealed);
      } finally {
        await held.end();
      }
    }
  });

  it("three lost compare-and-sets answer 409 conflict and change nothing", async () => {
    const { id, name } = await connectOAuth("gdrive", "t8-race-lost");
    const keys = await getAppKeys(env);
    const jobId = await indexedJobOn(id);
    const before = await loadRemote(env.DB, keys, id);
    let batches = 0;
    const db = hookedDb(env.DB, {
      // Before every write, another writer stores the same settings again: a new sealed value.
      beforeBatch: async () => {
        batches++;
        const now = await loadRemote(env.DB, keys, id);
        await env.DB.prepare("UPDATE remotes SET config_sealed = ? WHERE id = ?")
          .bind(await seal(keys.credentialKey, now, `remote:${id}`), id)
          .run();
      },
    });
    const res = await putWith<{ error: { code: string } }>(db, id, { name: uniqueName("race-lost"), config: { encodeNames: true } });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("conflict");
    expect(batches).toBe(3);
    expect(await loadRemote(env.DB, keys, id)).toEqual(before);
    expect((await shown(id)).name).toBe(name);
    expect(await indexRows(jobId)).toBe(2);
    expect((await auditRows(id)).map((r) => r.action)).not.toContain("remote.update");
  });
});
