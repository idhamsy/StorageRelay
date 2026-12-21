// SFTP remotes through the remotes API (Plan 3B, Task 8): the Worker's real fetch handler (Access
// JWT, CSRF guard), D1, and the test SFTP server on 127.0.0.1 (test/fakes/fake-sftp.ts, reached
// over cloudflare:sockets; ALLOW_LOCAL_HTTP="true" lets 127.0.0.1 and localhost pass the host
// rules). The fake is shared with other test files: every folder here is under this file's own
// prefix (reset in afterAll), and every test that reads the fake's log or counts uses its own
// tagged listener (closed in afterAll).
import { env, exports } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { HOST_KEY_CHANGED } from "../../../shared/run-errors.js";
import { __testing, HOST_KEY_NOTICE, HOST_NOT_ALLOWED, PASSPHRASE_WITHOUT_KEY } from "../../../src/api/remotes.js";
import { insertRemote, loadRemote } from "../../../src/db/remotes.js";
import { app } from "../../../src/index.js";
import type { SftpConfig } from "../../../src/providers/sftp.js";
import { HOST_KEY_FETCH_TIMEOUT_MS } from "../../../src/providers/sftp-conn.js";
import { getAppKeys } from "../../../src/secrets.js";
import type { FakeSftpServerName } from "../../fakes/fake-sftp.js";
import { authedRequest } from "../access-token.js";
import { type FakeHostKey, type SftpListenerOptions, sftpTestListener, type SftpTestTarget } from "../sftp-dial.js";

const APP = "https://app.example.com";
const ACTOR = "alice@example.com";
const CONTROL = "http://sftp.fake.test";
/** The fake's accounts (test/fakes/fake-sftp.ts; that module is Node-only). */
const PASSWORD_USER = "test";
const PASSWORD = "test-password";
const KEY_USER = "key";
const HOME = "/home/test";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every folder this file makes is under BASE (prefixes match whole segments). */
const BASE = `${HOME}/t8s-${RUN}`;
const WRONG_PIN = `SHA256:${"A".repeat(43)}`;
/** The fake's servers (read when a test runs, not at module load). */
const fake = () => env.TEST_SFTP.servers;
const SECRETS_AGAIN = "password, privateKey, passphrase must be entered again when the host, port or host key changes";
const UNREACHABLE = "the server could not be reached — Workers cannot connect to private, local or Cloudflare-proxied addresses";

interface ApiResult<T = unknown> {
  status: number;
  text: string;
  json: T;
}
interface ApiErrorBody {
  error: { code: string; message: string };
}
interface PublicRemote {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown> | null;
  hasSecret: boolean;
}
interface LogEntry {
  seq: number;
  conn: number;
  tag?: string;
  op: string;
  path?: string;
}

/** Every response body this file saw: the hygiene test checks them all for secrets. */
const seen: string[] = [];

function request(method: string, path: string, body?: unknown): Promise<Request> {
  const init: RequestInit = { method };
  if (method !== "GET") {
    init.headers = { origin: APP, "content-type": "application/json" };
    init.body = JSON.stringify(body ?? {});
  }
  return authedRequest(`${APP}${path}`, init);
}

async function result<T>(res: Response): Promise<ApiResult<T>> {
  const text = await res.text();
  seen.push(text);
  return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
}

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  return result<T>(await exports.default.fetch(await request(method, path, body)));
}

/** The same request through `app` imported here, so the `__testing` hooks set here apply. */
async function appApi<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  return result<T>(await app.fetch(await request(method, path, body), env));
}

// ------------------------------------------------------------------------------------- the fake

async function post(server: FakeSftpServerName, endpoint: string, body: unknown): Promise<void> {
  const res = await fetch(`${CONTROL}/${server}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
}

async function get<T>(server: FakeSftpServerName, endpointAndQuery: string): Promise<T> {
  const res = await fetch(`${CONTROL}/${server}/${endpointAndQuery}`);
  if (!res.ok) throw new Error(`fake SFTP ${endpointAndQuery}: ${res.status} ${await res.text()}`);
  return res.json<T>();
}

const log = (server: FakeSftpServerName, tag: string) => get<LogEntry[]>(server, `__log?tag=${encodeURIComponent(tag)}`);
const stats = (server: FakeSftpServerName, tag: string) =>
  get<{ openConnections: number; openHandles: number }>(server, `__stats?tag=${encodeURIComponent(tag)}`);
const ops = (entries: LogEntry[]) => entries.map((e) => e.op);
const authOps = (entries: LogEntry[]) => ops(entries).filter((op) => op.startsWith("auth:"));

/** Polls `read` until `done` holds. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The log of listener `tag` once `connections` connections have closed. */
const closedLog = (server: FakeSftpServerName, tag: string, connections = 1) =>
  waitFor(
    () => log(server, tag),
    (entries) => entries.filter((e) => e.op === "close").length >= connections,
    `${connections} close(s) on ${server}/${tag}`,
  );

const listeners: Array<{ server: FakeSftpServerName; tag: string }> = [];

/** A tagged listener of the fake for one test, with its `kex` / `hostKeys` options (closed in afterAll). */
async function listener(
  server: FakeSftpServerName,
  options: SftpListenerOptions = {},
): Promise<SftpTestTarget & { tag: string; hostKeys?: FakeHostKey[] }> {
  const target = await sftpTestListener(server, undefined, options);
  listeners.push({ server, tag: target.tag });
  return target;
}

let rootCount = 0;

/** A new, empty folder on `main`'s tree for one test. */
async function freshRoot(name: string): Promise<string> {
  const root = `${BASE}/${name}-${++rootCount}`;
  await post("main", "__seed", { dirs: [root] });
  return root;
}

afterAll(async () => {
  await post("main", "__reset", { pathPrefix: BASE });
  for (const { server, tag } of listeners) await post(server, "__unlisten", { tag });
  __testing.reset();
});

// ------------------------------------------------------------------------------------- remotes

let seq = 0;
const uniqueName = (label: string) => `t8s ${label} ${Date.now()}-${++seq}`;

/** A password remote for the fake's `main` (or `server`) at `target`, as the form sends it. */
function sftpConfig(target: { host: string; port: number }, root: string, extra: Record<string, unknown> = {}) {
  return {
    host: target.host,
    port: target.port,
    username: PASSWORD_USER,
    auth: "password",
    password: PASSWORD,
    root,
    hostKeySha256: fake().main.hostKeySha256,
    ...extra,
  };
}

/** The same config without any secret field: a PUT that keeps the stored ones. */
function withoutSecrets(config: Record<string, unknown>): Record<string, unknown> {
  const { password: _p, privateKey: _k, passphrase: _pp, ...rest } = config;
  return rest;
}

async function createSftp(config: unknown, name = uniqueName("sftp")): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", { name, type: "sftp", config });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

async function stored(id: string): Promise<SftpConfig> {
  const remote = await loadRemote(env.DB, await getAppKeys(env), id);
  expect(remote.type).toBe("sftp");
  return remote.config as SftpConfig;
}

const put = (id: string, name: string, config: unknown) => api<ApiErrorBody>("PUT", `/api/remotes/${id}`, { name, config });
const testRemote = (id: string) => api<{ ok: boolean; detail?: string; note?: string }>("POST", `/api/remotes/${id}/test`);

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

async function seedIndex(jobId: string): Promise<void> {
  await env.DB.batch(
    ["f0", "f1"].map((path) =>
      env.DB.prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
         VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
      ).bind(jobId, path, path),
    ),
  );
}

async function indexCount(jobId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ?").bind(jobId).first<{ n: number }>();
  return row?.n ?? 0;
}

// ------------------------------------------------------------------------------------- tests

describe("POST /api/remotes/sftp-host-key", () => {
  it("POST /sftp-host-key returns the fake's fingerprint and the server saw no login", async () => {
    const t = await listener("main");
    const res = await api<{ sha256: string; type: string; notice: string }>("POST", "/api/remotes/sftp-host-key", {
      host: t.host,
      port: t.port,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ sha256: fake().main.hostKeySha256, type: fake().main.hostKeyType, notice: HOST_KEY_NOTICE });
    // The response tells the user to compare it out of band before trusting it.
    expect(res.json.notice).toMatch(/^Compare this fingerprint with the server's real one, obtained another way/);

    // One connection, refused during the key exchange: no login, nothing secret sent.
    const entries = await closedLog("main", t.tag);
    expect(ops(entries)).toEqual(["connect", "kex-failed", "close"]);

    // The plain server's ECDSA host key, too.
    const p = await listener("plain");
    const plain = await api<{ sha256: string; type: string }>("POST", "/api/remotes/sftp-host-key", { host: p.host, port: p.port });
    expect(plain.status, plain.text).toBe(200);
    expect(plain.json).toMatchObject({ sha256: fake().plain.hostKeySha256, type: fake().plain.hostKeyType });

    // Audited without a target: the host is not recorded.
    const { results } = await env.DB.prepare("SELECT actor, target FROM audit WHERE action = 'remote.hostkey' ORDER BY id DESC LIMIT 2")
      .all<{ actor: string; target: string | null }>();
    expect(results).toEqual([
      { actor: ACTOR, target: null },
      { actor: ACTOR, target: null },
    ]);
  });

  it("POST /sftp-host-key refuses 10.0.0.1 and port 25 with 400, and a closed port with 502", async () => {
    const refused = async (body: unknown, message: string) => {
      const res = await api<ApiErrorBody>("POST", "/api/remotes/sftp-host-key", body);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message });
    };
    await refused({ host: "10.0.0.1", port: 22 }, "host must be a public address — a Worker cannot reach private, local or loopback hosts");
    await refused({ host: "127.0.0.1", port: 25 }, "port must not be 25 — a Worker cannot connect to port 25");
    await refused({ host: "127.0.0.1", port: "22" }, "port must be a number");
    await refused({ port: 22 }, "host is required");

    // CSRF: a cross-site POST never reaches the handler.
    const csrf = await exports.default.fetch(
      await authedRequest(`${APP}/api/remotes/sftp-host-key`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ host: "127.0.0.1", port: fake().main.port }),
      }),
    );
    expect(csrf.status).toBe(403);
    await csrf.text();
    // Access: no token, no answer.
    const anonymous = await exports.default.fetch(
      new Request(`${APP}/api/remotes/sftp-host-key`, {
        method: "POST",
        headers: { origin: APP, "content-type": "application/json" },
        body: JSON.stringify({ host: "127.0.0.1", port: fake().main.port }),
      }),
    );
    expect(anonymous.status).toBe(401);
    await anonymous.text();

    // A port nobody listens on any more.
    const gone = await sftpTestListener("main");
    await post("main", "__unlisten", { tag: gone.tag });
    const closed = await api<ApiErrorBody>("POST", "/api/remotes/sftp-host-key", { host: gone.host, port: gone.port });
    expect(closed.status, closed.text).toBe(502);
    expect(closed.json.error).toEqual({ code: "remote_error", message: UNREACHABLE });
    expect(closed.text).not.toContain(String(gone.port));
    expect(closed.text).not.toContain("127.0.0.1");

    // No cipher in common.
    const g = await listener("gcm");
    const gcm = await api<ApiErrorBody>("POST", "/api/remotes/sftp-host-key", { host: g.host, port: g.port });
    expect(gcm.status, gcm.text).toBe(502);
    expect(gcm.json.error.code).toBe("remote_error");
    expect(gcm.json.error.message).toMatch(/^no encryption method in common/);
  });

  it("POST /sftp-host-key against a host that never answers returns 502 in about 10 s after one connection", async () => {
    // The real limit is 10 s; it is lowered here so the test stays short.
    expect(HOST_KEY_FETCH_TIMEOUT_MS).toBe(10_000);
    const t = await listener("main");
    await post("main", "__fault", { op: "connect", status: "stall", tag: t.tag });
    __testing.hostKeyFetchMs = 1_000;
    try {
      const started = Date.now();
      const res = await appApi<ApiErrorBody>("POST", "/api/remotes/sftp-host-key", { host: t.host, port: t.port });
      const elapsed = Date.now() - started;
      expect(res.status, res.text).toBe(502);
      expect(res.json.error).toEqual({ code: "remote_error", message: UNREACHABLE });
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      __testing.reset();
    }
    // One attempt: one connection, never a retry.
    const entries = await closedLog("main", t.tag);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
  });

  it("POST /sftp-host-key with savedType asks for the saved key's type first; without it the app's order; any other savedType is 400 before any connection", async () => {
    const t = await listener("plain", { hostKeys: ["ed25519", "rsa", "ecdsa384"] });
    const served = (type: string): string => {
      const key = t.hostKeys?.find((k) => k.type === type);
      if (key === undefined) throw new Error(`the listener serves no ${type} key`);
      return key.sha256;
    };
    const fetchWith = (extra: Record<string, unknown>) =>
      api<{ sha256: string; type: string; bits?: number; notice: string }>("POST", "/api/remotes/sftp-host-key", {
        host: t.host,
        port: t.port,
        ...extra,
      });

    // Beside a pin of that type, or a pin saved without a type (""): the Ed25519 key it was pinned to.
    for (const savedType of ["ssh-ed25519", ""]) {
      const res = await fetchWith({ savedType });
      expect(res.status, res.text).toBe(200);
      expect(res.json, savedType).toEqual({ sha256: served("ssh-ed25519"), type: "ssh-ed25519", notice: HOST_KEY_NOTICE });
    }
    // No pin to compare with: the list's order, P-384 first.
    const fresh = await fetchWith({});
    expect(fresh.status, fresh.text).toBe(200);
    expect(fresh.json).toEqual({ sha256: served("ecdsa-sha2-nistp384"), type: "ecdsa-sha2-nistp384", notice: HOST_KEY_NOTICE });
    // An RSA pin: the RSA key, with its size.
    const rsa = await fetchWith({ savedType: "ssh-rsa" });
    expect(rsa.status, rsa.text).toBe(200);
    expect(rsa.json).toEqual({ sha256: served("ssh-rsa"), type: "ssh-rsa", bits: 2048, notice: HOST_KEY_NOTICE });
    const fetched = await closedLog("plain", t.tag, 4);
    expect(ops(fetched).filter((op) => op === "connect")).toHaveLength(4);

    // Anything else is refused before any connection is made.
    for (const savedType of ["ssh-dss", "SSH-RSA", "unknown", "constructor", 7, true, null, ["ssh-rsa"], { type: "ssh-rsa" }]) {
      const res = await api<ApiErrorBody>("POST", "/api/remotes/sftp-host-key", { host: t.host, port: t.port, savedType });
      expect(res.status, `${JSON.stringify(savedType)}: ${res.text}`).toBe(400);
      expect(res.json.error, JSON.stringify(savedType)).toEqual({ code: "invalid_config", message: "savedType is not a host key type" });
    }
    expect(ops(await log("plain", t.tag)).filter((op) => op === "connect")).toHaveLength(4);
  });
});

describe("SFTP remotes: create, list, test, edit", () => {
  it("create → list: the three secrets come back null, hostKeySha256 and auth are shown", async () => {
    const root = await freshRoot("create");
    const name = uniqueName("create");
    const id = await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, `${root}/`), name);
    const list = await api<PublicRemote[]>("GET", "/api/remotes");
    expect(list.status).toBe(200);
    expect(list.json.find((r) => r.id === id)).toEqual({
      id,
      name,
      type: "sftp",
      config: {
        host: "127.0.0.1",
        port: fake().main.port,
        username: PASSWORD_USER,
        auth: "password",
        password: null,
        privateKey: null,
        passphrase: null,
        hostKeySha256: fake().main.hostKeySha256,
        root, // the trailing "/" is gone
      },
      hasSecret: true,
    });
    // Stored sealed: D1 has no plain copy of the password.
    const row = await env.DB.prepare("SELECT config_sealed FROM remotes WHERE id = ?").bind(id).first<{ config_sealed: string }>();
    expect(row?.config_sealed).not.toContain(PASSWORD);
    expect(await stored(id)).toMatchObject({ password: PASSWORD, privateKey: "", passphrase: "" });
  });

  it("create without hostKeySha256 is 400", async () => {
    const root = await freshRoot("nopin");
    for (const hostKeySha256 of [undefined, "", "   "]) {
      const res = await api<ApiErrorBody>("POST", "/api/remotes", {
        name: uniqueName("nopin"),
        type: "sftp",
        config: sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root, { hostKeySha256 }),
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({
        code: "invalid_config",
        message: "hostKeySha256 is required — fetch the server's host key and confirm it",
      });
    }
    const malformed = await api<ApiErrorBody>("POST", "/api/remotes", {
      name: uniqueName("badpin"),
      type: "sftp",
      config: sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root, { hostKeySha256: "SHA256:short" }),
    });
    expect(malformed.status).toBe(400);
    expect(malformed.json.error.message).toMatch(/^hostKeySha256 /);
    // A private host is refused when the remote is saved, too.
    const privateHost = await api<ApiErrorBody>("POST", "/api/remotes", {
      name: uniqueName("private"),
      type: "sftp",
      config: sftpConfig({ host: "192.168.1.5", port: 22 }, root),
    });
    expect(privateHost.status).toBe(400);
    expect(privateHost.json.error.message).toMatch(/^host must be a public address/);
  });

  it("test: ok with the right pin; with a wrong pin the detail names the presented fingerprint and nothing was sent", async () => {
    const root = await freshRoot("test");
    const t = await listener("main");
    const good = await createSftp(sftpConfig(t, root));
    expect((await testRemote(good)).json).toEqual({ ok: true });

    const w = await listener("main");
    const wrong = await createSftp(sftpConfig(w, root, { hostKeySha256: WRONG_PIN }));
    const res = await testRemote(wrong);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(false);
    expect(res.json.detail).toContain(`it now presents ${fake().main.hostKeySha256}`);
    expect(res.json.detail).toContain("host key");
    // Refused during the key exchange: no login attempt, so the password never left.
    const entries = await closedLog("main", w.tag);
    expect(authOps(entries)).toEqual([]);
    expect(ops(entries)).toEqual(["connect", "kex-failed", "close"]);
  });

  it("(final review M-2) the folder picker on a remote whose host key changed answers 409 host_key_changed with the run's guidance, not 'could not list this folder (Fatal)'", async () => {
    const root = await freshRoot("list-pin");
    const w = await listener("main");
    const id = await createSftp(sftpConfig(w, root, { hostKeySha256: WRONG_PIN }));
    const res = await api<ApiErrorBody>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual({ code: "host_key_changed", message: HOST_KEY_CHANGED });
    const entries = await closedLog("main", w.tag);
    expect(authOps(entries)).toEqual([]);
  });

  it("(final review M-2) a saved remote whose host the connection layer refuses: Test explains it, and the picker answers 409 host_not_allowed", async () => {
    // Saved around the API (the API refuses such a host), as an older rule set or a direct write could leave it.
    const id = crypto.randomUUID();
    const now = Date.now();
    await insertRemote(
      env.DB,
      await getAppKeys(env),
      { id, name: uniqueName("not-allowed"), type: "sftp", createdAt: now, updatedAt: now, createdBy: ACTOR },
      {
        type: "sftp",
        config: {
          host: "10.0.0.1",
          port: 22,
          username: PASSWORD_USER,
          auth: "password",
          password: PASSWORD,
          privateKey: "",
          passphrase: "",
          hostKeySha256: fake().main.hostKeySha256,
          root: "",
        },
      },
    );
    const tested = await testRemote(id);
    expect(tested.status, tested.text).toBe(200);
    expect(tested.json).toEqual({ ok: false, detail: HOST_NOT_ALLOWED });
    const listed = await api<ApiErrorBody>("POST", `/api/remotes/${id}/list`, { path: "" });
    expect(listed.status, listed.text).toBe(409);
    expect(listed.json.error).toEqual({ code: "host_not_allowed", message: HOST_NOT_ALLOWED });
  });

  it("PUT keeps the stored password when it is absent; a changed host or port needs it again", async () => {
    const root = await freshRoot("keep");
    const t = await listener("main");
    const name = uniqueName("keep");
    const config = sftpConfig(t, root);
    const id = await createSftp(config, name);

    // Absent (or null) secrets keep the stored ones; the fake's login proves the password is right.
    expect((await put(id, name, withoutSecrets(config))).status).toBe(200);
    expect((await put(id, name, { ...withoutSecrets(config), password: null, privateKey: null, passphrase: null })).status).toBe(200);
    expect((await stored(id)).password).toBe(PASSWORD);
    expect((await testRemote(id)).json).toEqual({ ok: true });

    // Another host (localhost: allowed in tests) or another port: the password must come again.
    const t2 = await listener("main");
    for (const change of [{ host: "localhost" }, { port: t2.port }]) {
      const res = await put(id, name, { ...withoutSecrets(config), ...change });
      expect(res.status, `${JSON.stringify(change)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message: SECRETS_AGAIN });
      expect(await stored(id)).toMatchObject({ host: t.host, port: t.port });
    }
    // With the password it saves.
    const moved = await put(id, name, { ...config, port: t2.port });
    expect(moved.status, moved.text).toBe(200);
    expect(await stored(id)).toMatchObject({ port: t2.port, password: PASSWORD });
    expect((await testRemote(id)).json).toEqual({ ok: true });
  });

  it("PUT with a different hostKeySha256 and no password is 400 naming the host key; with the password it saves; with the same pin and no password it saves", async () => {
    const root = await freshRoot("repin");
    const t = await listener("main");
    const name = uniqueName("repin");
    const config = sftpConfig(t, root);
    const id = await createSftp(config, name);

    // Re-pinning to another server's key without the password: refused (I-6), nothing changed.
    const repinned = { ...withoutSecrets(config), hostKeySha256: fake().plain.hostKeySha256 };
    const refused = await put(id, name, repinned);
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json.error).toEqual({ code: "invalid_config", message: SECRETS_AGAIN });
    expect(refused.json.error.message).toContain("host key");
    expect((await stored(id)).hostKeySha256).toBe(fake().main.hostKeySha256);

    // With the password it saves.
    const withPassword = await put(id, name, { ...repinned, password: PASSWORD });
    expect(withPassword.status, withPassword.text).toBe(200);
    expect((await stored(id)).hostKeySha256).toBe(fake().plain.hostKeySha256);

    // The same pin again without the password: the service did not change, so it saves.
    const same = await put(id, uniqueName("repin-renamed"), repinned);
    expect(same.status, same.text).toBe(200);
    expect(await stored(id)).toMatchObject({ hostKeySha256: fake().plain.hostKeySha256, password: PASSWORD });
  });

  it("PUT from password to key needs the key; the old password is gone from the sealed config afterwards", async () => {
    const t = await listener("main");
    const name = uniqueName("switch");
    // root "": the login folder (/home/test, then /home/key).
    const config = sftpConfig(t, "");
    const id = await createSftp(config, name);
    const { keys } = env.TEST_SFTP;

    // auth changed without the new method's secret: the kept "" fails validation.
    const noKey = await put(id, name, { ...withoutSecrets(config), auth: "key", username: KEY_USER });
    expect(noKey.status, noKey.text).toBe(400);
    expect(noKey.json.error).toEqual({ code: "invalid_config", message: "privateKey is required" });

    const switched = await put(id, name, {
      ...withoutSecrets(config),
      auth: "key",
      username: KEY_USER,
      privateKey: keys.ed25519Encrypted.key,
      passphrase: keys.ed25519Encrypted.passphrase,
    });
    expect(switched.status, switched.text).toBe(200);
    expect(await stored(id)).toMatchObject({
      auth: "key",
      username: KEY_USER,
      password: "",
      privateKey: keys.ed25519Encrypted.key,
      passphrase: keys.ed25519Encrypted.passphrase,
    });
    expect((await testRemote(id)).json).toEqual({ ok: true });

    // A key edit that keeps both key secrets.
    expect((await put(id, name, { ...withoutSecrets(config), auth: "key", username: KEY_USER })).status).toBe(200);
    expect((await stored(id)).passphrase).toBe(keys.ed25519Encrypted.passphrase);

    // And back: the password must be sent; afterwards the key and passphrase are gone.
    const noPassword = await put(id, name, withoutSecrets(config));
    expect(noPassword.status, noPassword.text).toBe(400);
    expect(noPassword.json.error).toEqual({ code: "invalid_config", message: "password is required" });
    expect((await put(id, name, config)).status).toBe(200);
    expect(await stored(id)).toMatchObject({ auth: "password", password: PASSWORD, privateKey: "", passphrase: "" });
  });

  it("PUT treats the private key and its passphrase as one secret: no passphrase oracle, no stale passphrase", async () => {
    const { keys } = env.TEST_SFTP;
    const t = await listener("main");
    const name = uniqueName("keypair");
    const config = sftpConfig(t, "", {
      auth: "key",
      username: KEY_USER,
      password: undefined,
      privateKey: keys.ed25519Encrypted.key,
      passphrase: keys.ed25519Encrypted.passphrase,
    });
    const id = await createSftp(config, name);
    const pair = { privateKey: keys.ed25519Encrypted.key, passphrase: keys.ed25519Encrypted.passphrase };
    const unchanged = async () => expect(await stored(id)).toMatchObject({ ...pair, hostKeySha256: fake().main.hostKeySha256 });

    // Neither sent: the stored pair is kept, and it still logs in.
    expect((await put(id, name, withoutSecrets(config))).status).toBe(200);
    await unchanged();
    expect((await testRemote(id)).json).toEqual({ ok: true });

    // The guess attack: a key encrypted under some passphrase, sent without one. The stored
    // passphrase (which WOULD open this key) is never merged in: the key is checked with "", so
    // the answer is the same whatever the stored passphrase is.
    const guess = await put(id, name, { ...withoutSecrets(config), privateKey: keys.ed25519Encrypted.key });
    expect(guess.status, guess.text).toBe(400);
    expect(guess.json.error).toEqual({ code: "invalid_config", message: "passphrase is missing or wrong" });
    await unchanged();

    // A passphrase without its key: refused with one fixed text, right or wrong.
    for (const passphrase of ["a-guess", keys.ed25519Encrypted.passphrase, ""]) {
      const res = await put(id, name, { ...withoutSecrets(config), passphrase });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_config", message: PASSPHRASE_WITHOUT_KEY });
    }
    await unchanged();

    // A re-pin of a key remote needs the key again (I-6); with the pair it saves.
    const repinned = { ...withoutSecrets(config), hostKeySha256: fake().plain.hostKeySha256 };
    const refused = await put(id, name, repinned);
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json.error).toEqual({ code: "invalid_config", message: SECRETS_AGAIN });
    await unchanged();
    expect((await put(id, name, { ...repinned, ...pair })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ ...pair, hostKeySha256: fake().plain.hostKeySha256 });
    expect((await put(id, name, { ...withoutSecrets(config), ...pair })).status).toBe(200); // back to main's pin

    // A new unencrypted key sent alone: its passphrase is "", the old one is not left beside it.
    const plainKey = await put(id, name, { ...withoutSecrets(config), privateKey: keys.ed25519 });
    expect(plainKey.status, plainKey.text).toBe(200);
    expect(await stored(id)).toMatchObject({ privateKey: keys.ed25519, passphrase: "", password: "" });
    expect((await testRemote(id)).json).toEqual({ ok: true });
  });

  it("POST /:id/list lists a folder of the fake and reports a folder link as unsupported 'link'", async () => {
    const root = await freshRoot("list");
    const T = 1_700_000_789;
    await post("main", "__seed", {
      files: [{ path: `${root}/docs/a.txt`, size: 5, seed: 1, mtime: T }],
      dirs: [`${root}/docs/sub`],
      links: [{ path: `${root}/docs/ld`, target: `${root}/docs/sub` }],
    });
    const id = await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root));
    const res = await api<{ segments: string[]; entries: unknown[]; unsupported?: unknown[]; cursor?: string }>("POST", `/api/remotes/${id}/list`, {
      path: "docs",
    });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({
      segments: ["docs"],
      entries: [
        { name: "sub", path: "docs/sub", isDir: true, size: 0, mtime: null },
        { name: "a.txt", path: "docs/a.txt", isDir: false, size: 5, mtime: T * 1000 },
      ],
      unsupported: [{ path: "docs/ld", isDir: true, reason: "link" }],
    });
    // A folder that is not there.
    const missing = await api<ApiErrorBody>("POST", `/api/remotes/${id}/list`, { path: "nothing" });
    expect(missing.status).toBe(404);
    expect(missing.json.error.code).toBe("not_found");
  });

  it("test and list leave no connection open on the fake", async () => {
    const root = await freshRoot("close");
    const t = await listener("main");
    const id = await createSftp(sftpConfig(t, root));
    expect((await testRemote(id)).json).toEqual({ ok: true });
    expect((await api("POST", `/api/remotes/${id}/list`, { path: "" })).status).toBe(200);
    expect((await api("POST", `/api/remotes/${id}/list`, { path: "nothing" })).status).toBe(404);
    await waitFor(() => stats("main", t.tag), (s) => s.openConnections === 0, "no open connection");
    const entries = await closedLog("main", t.tag, 3);
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(3);
  });

  it("a changed root resets the index of a job that uses the remote", async () => {
    const root = await freshRoot("index");
    const other = await freshRoot("index-other");
    const name = uniqueName("index");
    const config = sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root);
    const id = await createSftp(config, name);
    const peer = await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, other));
    const asSrc = await insertJob(uniqueName("as-src"), id, peer);
    const asDst = await insertJob(uniqueName("as-dst"), peer, id);
    const unrelated = await insertJob(uniqueName("unrelated"), peer, peer);
    for (const j of [asSrc, asDst, unrelated]) await seedIndex(j);
    const counts = async () => [await indexCount(asSrc), await indexCount(asDst), await indexCount(unrelated)];

    // A new name, a new password or a new pin (with the password) moves no file: the index stays.
    expect((await put(id, uniqueName("index-renamed"), withoutSecrets(config))).status).toBe(200);
    expect((await put(id, name, { ...config, hostKeySha256: fake().plain.hostKeySha256 })).status).toBe(200);
    expect((await put(id, name, config)).status).toBe(200);
    expect(await counts()).toEqual([2, 2, 2]);

    // A new root: the index of every job using the remote is cleared.
    const moved = await put(id, name, { ...withoutSecrets(config), root: other });
    expect(moved.status, moved.text).toBe(200);
    expect(await counts()).toEqual([0, 0, 2]);
  });

  it("hostKeyType (plan 2026-12-15): saved with the pin and shown in the public config; a PUT without it stores none; changing only it keeps the stored password; the connection asks for that type first", async () => {
    const root = ""; // the login folder: `plain` has its own tree, which freshRoot (on `main`) does not seed
    const t = await listener("plain", { hostKeys: ["ed25519", "rsa", "ecdsa384"] });
    const pinOf = (type: string): string => {
      const key = t.hostKeys?.find((k) => k.type === type);
      if (key === undefined) throw new Error(`the listener serves no ${type} key`);
      return key.sha256;
    };
    const shown = async (id: string) => (await api<PublicRemote[]>("GET", "/api/remotes")).json.find((r) => r.id === id)?.config ?? null;
    const name = uniqueName("type");
    // Pinned to the RSA key, which the untyped order (Ed25519 first) would not ask for.
    const config = sftpConfig(t, root, { hostKeySha256: pinOf("ssh-rsa"), hostKeyType: "ssh-rsa" });
    const id = await createSftp(config, name);
    expect(await stored(id)).toMatchObject({ hostKeySha256: pinOf("ssh-rsa"), hostKeyType: "ssh-rsa" });
    expect(await shown(id)).toMatchObject({ hostKeySha256: pinOf("ssh-rsa"), hostKeyType: "ssh-rsa" });
    // Connects to the RSA key (`plain` has no posix-rename, so the result carries a note).
    expect((await testRemote(id)).json.ok).toBe(true);

    // Only the type changes (no password sent): saved, the password kept.
    const retyped = await put(id, name, { ...withoutSecrets(config), hostKeyType: "ecdsa-sha2-nistp384" });
    expect(retyped.status, retyped.text).toBe(200);
    expect(await stored(id)).toMatchObject({ hostKeyType: "ecdsa-sha2-nistp384", password: PASSWORD });

    // A PUT without the field stores none (like wholeFiles): the pin is then untyped and fails closed.
    const { hostKeyType: _type, ...untypedConfig } = config as typeof config & { hostKeyType?: string };
    const untyped = await put(id, name, withoutSecrets(untypedConfig));
    expect(untyped.status, untyped.text).toBe(200);
    expect(Object.hasOwn(await stored(id), "hostKeyType")).toBe(false);
    expect(Object.hasOwn((await shown(id)) ?? {}, "hostKeyType")).toBe(false);
    const refused = await testRemote(id);
    expect(refused.json.ok).toBe(false);
    expect(refused.json.detail).toContain(pinOf("ssh-ed25519")); // the key the untyped order was shown

    // A new pin with its password and no type: the stored type does not survive it.
    expect((await put(id, name, { ...withoutSecrets(config), hostKeyType: "ssh-rsa" })).status).toBe(200);
    const repinned = await put(id, name, { ...untypedConfig, hostKeySha256: pinOf("ssh-ed25519") });
    expect(repinned.status, repinned.text).toBe(200);
    expect(await stored(id)).toMatchObject({ hostKeySha256: pinOf("ssh-ed25519"), password: PASSWORD });
    expect(Object.hasOwn(await stored(id), "hostKeyType")).toBe(false);
    expect((await testRemote(id)).json.ok).toBe(true); // the untyped order shows the Ed25519 key it is pinned to

    // A value that is not a host-key type is refused, and nothing changes.
    const bad = await put(id, name, { ...withoutSecrets(config), hostKeyType: "ssh-dss" });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.json.error).toEqual({ code: "invalid_config", message: "hostKeyType is not a host key type — fetch the server's host key again" });
    expect(Object.hasOwn(await stored(id), "hostKeyType")).toBe(false);
  });
});

describe("SFTP remotes: whole files only (wholeFiles)", () => {
  const shownConfig = async (id: string) =>
    (await api<PublicRemote[]>("GET", "/api/remotes")).json.find((r) => r.id === id)?.config ?? null;
  const hasOption = async (id: string) => Object.hasOwn(await stored(id), "wholeFiles");

  async function seedVersions(jobId: string): Promise<void> {
    await env.DB.prepare(
      `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, reason, created_at, run_id)
       VALUES (?, 'f0', 'f0', '.ecs-versions/f0', 1, 'replaced', 1, 'earlier-run')`,
    )
      .bind(jobId)
      .run();
  }
  const versionCount = async (jobId: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM file_versions WHERE job_id = ?").bind(jobId).first<{ n: number }>())?.n ?? 0;

  it("PUT with wholeFiles true stores it and the list shows it; PUT with false or without the field stores no field; another value is 400", async () => {
    const root = await freshRoot("whole");
    const name = uniqueName("whole");
    const config = sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root);
    const id = await createSftp(config, name);
    expect(await hasOption(id)).toBe(false);
    expect(Object.hasOwn((await shownConfig(id))!, "wholeFiles")).toBe(false);

    for (const off of [{ wholeFiles: false }, {}]) {
      // Every secret absent: only the option changes, so nothing must be entered again.
      const on = await put(id, name, { ...withoutSecrets(config), wholeFiles: true });
      expect(on.status, on.text).toBe(200);
      expect(await stored(id)).toMatchObject({ wholeFiles: true, password: PASSWORD, root });
      expect(await shownConfig(id)).toMatchObject({ wholeFiles: true, password: null });

      const res = await put(id, name, { ...withoutSecrets(config), ...off });
      expect(res.status, `${JSON.stringify(off)}: ${res.text}`).toBe(200);
      expect(await hasOption(id), JSON.stringify(off)).toBe(false);
      expect(Object.hasOwn((await shownConfig(id))!, "wholeFiles"), JSON.stringify(off)).toBe(false);
      expect(await stored(id)).toMatchObject({ password: PASSWORD });
    }

    for (const wholeFiles of ["yes", 1, null]) {
      const bad = await put(id, name, { ...withoutSecrets(config), wholeFiles });
      expect(bad.status, bad.text).toBe(400);
      expect(bad.json.error).toEqual({ code: "invalid_config", message: "wholeFiles must be true or false" });
      expect(await hasOption(id)).toBe(false);
    }

    // Created with the option on.
    const created = await createSftp({ ...config, wholeFiles: true });
    expect(await stored(created)).toMatchObject({ wholeFiles: true });
  });

  it("switching wholeFiles keeps every index_entries and file_versions row of the jobs using the remote", async () => {
    const root = await freshRoot("whole-index");
    const other = await freshRoot("whole-index-other");
    const name = uniqueName("whole-index");
    const config = sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root);
    const id = await createSftp(config, name);
    const peer = await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, other));
    const asSrc = await insertJob(uniqueName("whole-as-src"), id, peer);
    const asDst = await insertJob(uniqueName("whole-as-dst"), peer, id);
    for (const j of [asSrc, asDst]) {
      await seedIndex(j);
      await seedVersions(j);
    }
    const counts = async () => [await indexCount(asSrc), await indexCount(asDst), await versionCount(asSrc), await versionCount(asDst)];
    const before = await counts();
    expect(before).toEqual([2, 2, 1, 1]);

    expect((await put(id, name, { ...withoutSecrets(config), wholeFiles: true })).status).toBe(200);
    expect(await hasOption(id)).toBe(true);
    expect(await counts()).toEqual(before);
    expect((await put(id, name, withoutSecrets(config))).status).toBe(200);
    expect(await hasOption(id)).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it("while a job using the remote has an active run, a PUT of wholeFiles answers 409 run_active and the stored config is unchanged", async () => {
    const root = await freshRoot("whole-active");
    const other = await freshRoot("whole-active-other");
    const name = uniqueName("whole-active");
    const config = sftpConfig({ host: "127.0.0.1", port: fake().main.port }, root);
    const id = await createSftp(config, name);
    const peer = await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, other));
    const job = await insertJob(uniqueName("whole-active-job"), peer, id);
    const runId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, ?, 'transferring', 'manual', ?, ?)",
    )
      .bind(runId, job, ACTOR, Date.now())
      .run();
    try {
      const sealed = async () =>
        (await env.DB.prepare("SELECT config_sealed AS c FROM remotes WHERE id = ?").bind(id).first<{ c: string }>())?.c;
      const before = await sealed();
      const refused = await put(id, name, { ...withoutSecrets(config), wholeFiles: true });
      expect(refused.status, refused.text).toBe(409);
      expect(refused.json.error.code).toBe("run_active");
      expect(await sealed()).toBe(before);
      expect(await hasOption(id)).toBe(false);
    } finally {
      await env.DB.prepare("UPDATE runs SET status = 'failed' WHERE id = ?").bind(runId).run();
    }
    // Once the run has ended, the same PUT saves.
    expect((await put(id, name, { ...withoutSecrets(config), wholeFiles: true })).status).toBe(200);
    expect(await hasOption(id)).toBe(true);
  });

  it("the settings export carries wholeFiles: true for a remote with the option on and no field for one without it", async () => {
    const onName = uniqueName("whole-export-on");
    const offName = uniqueName("whole-export-off");
    await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, await freshRoot("whole-export-on"), { wholeFiles: true }), onName);
    await createSftp(sftpConfig({ host: "127.0.0.1", port: fake().main.port }, await freshRoot("whole-export-off")), offName);
    const res = await api<{ remotes: { name: string; type: string; config: Record<string, unknown> | null }[] }>(
      "GET",
      "/api/settings/export",
    );
    expect(res.status, res.text).toBe(200);
    const on = res.json.remotes.find((r) => r.name === onName);
    const off = res.json.remotes.find((r) => r.name === offName);
    expect(on?.config).toMatchObject({ wholeFiles: true });
    expect(Object.hasOwn(on!.config!, "password")).toBe(false);
    expect(Object.hasOwn(off!.config!, "wholeFiles")).toBe(false);
  });
});

describe("secret hygiene", () => {
  it("no audit row and no response carries the host's password, key or passphrase", async () => {
    const { keys } = env.TEST_SFTP;
    const DISTINCT_PASSWORD = "t8s-password-do-not-leak";
    const root = await freshRoot("hygiene");
    const t = await listener("main");

    const pw = await createSftp(sftpConfig(t, root));
    const wrongPw = await createSftp(sftpConfig(t, root, { password: DISTINCT_PASSWORD }));
    const key = await createSftp(
      sftpConfig(t, "", {
        auth: "key",
        username: KEY_USER,
        password: undefined,
        privateKey: keys.ed25519Encrypted.key,
        passphrase: keys.ed25519Encrypted.passphrase,
      }),
    );
    const ids = [pw, wrongPw, key];
    await api("GET", "/api/remotes");
    for (const id of ids) {
      await testRemote(id);
      await api("POST", `/api/remotes/${id}/list`, { path: "" });
    }
    expect((await testRemote(wrongPw)).json).toMatchObject({ ok: false });
    // Refused edits and a refused key echo nothing either.
    await put(pw, uniqueName("hygiene"), { ...withoutSecrets(sftpConfig(t, root)), hostKeySha256: WRONG_PIN });
    await put(key, uniqueName("hygiene"), {
      ...withoutSecrets(sftpConfig(t, "")),
      auth: "key",
      privateKey: keys.ed25519Encrypted.key,
      passphrase: "wrong-passphrase-do-not-leak",
    });
    await api("POST", "/api/remotes", {
      name: uniqueName("badkey"),
      type: "sftp",
      config: sftpConfig(t, root, { auth: "key", privateKey: `${keys.ed25519.slice(0, 200)}do-not-leak` }),
    });
    await api("POST", "/api/remotes/sftp-host-key", { host: t.host, port: t.port });

    // Distinctive pieces of every secret: the passwords, the passphrases, and the key's body lines.
    const keyLines = [keys.ed25519Encrypted.key, keys.ed25519]
      .flatMap((k) => k.split("\n"))
      .filter((line) => line.length >= 32 && !line.startsWith("-----"))
      .map((line) => line.slice(0, 32));
    expect(keyLines.length).toBeGreaterThan(0);
    const secrets = [
      PASSWORD,
      DISTINCT_PASSWORD,
      keys.ed25519Encrypted.passphrase,
      "wrong-passphrase-do-not-leak",
      "do-not-leak",
      ...keyLines,
    ];

    const responses = seen.join("\n");
    const { results: auditRows } = await env.DB.prepare(
      `SELECT * FROM audit WHERE target IN (?, ?, ?) OR action = 'remote.hostkey'`,
    )
      .bind(...ids)
      .all();
    expect(auditRows.length).toBeGreaterThan(0);
    const audit = JSON.stringify(auditRows);
    const { results: remoteRows } = await env.DB.prepare("SELECT * FROM remotes WHERE id IN (?, ?, ?)").bind(...ids).all();
    const rows = JSON.stringify(remoteRows);
    for (const secret of secrets) {
      expect(responses.includes(secret), `a response carries ${secret.slice(0, 8)}…`).toBe(false);
      expect(audit.includes(secret), `an audit row carries ${secret.slice(0, 8)}…`).toBe(false);
      expect(rows.includes(secret), `a remotes row carries ${secret.slice(0, 8)}…`).toBe(false);
    }
    // The host-key audit rows record no host (their target is null).
    expect(audit).not.toContain("127.0.0.1");
    expect(auditRows.filter((r) => r.action === "remote.hostkey").every((r) => r.target === null)).toBe(true);
  });
});
