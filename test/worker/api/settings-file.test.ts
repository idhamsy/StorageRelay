// Settings export and import (Plan 3D Task 4, decision 16): through the Worker's real fetch
// handler (Access JWT, CSRF guard) and D1. S3, WebDAV and SFTP remotes are made with
// POST /api/remotes (nothing is contacted: the configs only have to validate); Google Drive,
// OneDrive, Dropbox and pCloud remotes through the whole OAuth flow against the routed fakes (oauth-flow.ts). Every
// name here is unique, so the tests do not depend on what else the database holds.
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it, vi } from "vitest";
import { OVERLAPPING_PATHS_FOLDED } from "../../../src/api/jobs.js";
import { publicConfig } from "../../../src/api/remotes.js";
import { insertJobIfNameFree, type Job } from "../../../src/db/jobs.js";
import { deleteRemote, insertRemote, loadRemote } from "../../../src/db/remotes.js";
import type { Env } from "../../../src/env.js";
import { app } from "../../../src/index.js";
import {
  buildSettingsFile,
  canonicalPlan,
  DUPLICATE_JOB_NAME,
  LEGACY_SETTINGS_FORMAT,
  MAX_SETTINGS_BYTES,
  NAME_TAKEN,
  parseSettingsFile,
  SETTINGS_FORMAT,
  withoutSecrets,
  type ImportPlan,
  type SettingsFile,
  type SettingsJob,
  type SettingsRemote,
} from "../../../src/engine/settings-file.js";
import { SECRET_FIELDS, type RemoteConfig, type RemoteType } from "../../../src/providers/registry.js";
import { getAppKeys, seal } from "../../../src/secrets.js";
import { VERSION } from "../../../src/version.js";
import { authedRequest } from "../access-token.js";
import { hookedDb } from "../d1-hooks.js";
import {
  ACTOR,
  APP,
  api,
  call,
  connect,
  connectPcloud,
  DRIVE_EMAIL,
  DRIVE_PERMISSION_ID,
  DROPBOX_ACCOUNT_ID,
  DROPBOX_EMAIL,
  GRAPH_DRIVE_ID,
  GRAPH_OWNER,
  PCLOUD_EMAIL,
  finish,
  grantedScope,
  newClient,
  oauthFake,
  resetClients,
  start,
  storedTokens,
  unique,
} from "./oauth-flow.js";

afterAll(resetClients);

interface ErrorBody {
  error: { code: string; message: string };
}
interface ApplyResult {
  created: { index: number; id: string; name: string }[];
  skipped: ImportPlan["jobs"];
}
interface JobView {
  id: string;
  name: string;
  srcRemoteId: string;
  dstRemoteId: string;
  srcPath: string;
  dstPath: string;
  enabled: boolean;
  mirror: boolean;
  schedule: { cron: string; tz: string } | null;
  updatedAt: number;
  [k: string]: unknown;
}

const S3_SECRET = "t4-s3-secret-NeverExport";
const DAV_PASSWORD = "t4-dav-password-NeverExport";
const SFTP_PASSWORD = "t4-sftp-password-NeverExport";
const SFTP_PIN = `SHA256:${"A".repeat(43)}`;
const S3_EXPORTED = {
  endpoint: "https://s3.fake.test",
  region: "us-east-1",
  bucket: "t4-settings",
  accessKeyId: "t4-AKID",
  pathStyle: true,
  prefix: "",
  fixedPartSize: false,
  encodeNames: false,
};

const name = (label: string) => `t4 ${unique(label)}`;
const remoteTypes = () => Object.keys(SECRET_FIELDS) as RemoteType[];

function s3Config(): Record<string, unknown> {
  return {
    endpoint: "https://s3.fake.test",
    region: "us-east-1",
    bucket: "t4-settings",
    accessKeyId: "t4-AKID",
    secretAccessKey: S3_SECRET,
    pathStyle: true,
    prefix: "",
    fixedPartSize: false,
  };
}

const davConfig = (dir: string) => ({ baseUrl: `https://dav.fake.test/dav/${dir}/`, username: "t4-user", password: DAV_PASSWORD });

async function addRemote(type: string, config: unknown, remoteName: string): Promise<{ id: string; name: string }> {
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: remoteName, type, config });
  expect(res.status, res.text).toBe(201);
  return { id: res.json.id, name: remoteName };
}

const addS3 = (remoteName = name("s3")) => addRemote("s3", s3Config(), remoteName);

/** One remote of each type, made the way the app makes them. */
const MAKE: Record<RemoteType, (label: string) => Promise<{ id: string; name: string }>> = {
  s3: (label) => addRemote("s3", s3Config(), name(label)),
  webdav: (label) => addRemote("webdav", davConfig("t4-settings"), name(label)),
  sftp: (label) =>
    addRemote(
      "sftp",
      {
        host: "sftp.example.com",
        port: 22,
        username: "t4-user",
        auth: "password",
        password: SFTP_PASSWORD,
        root: "",
        hostKeySha256: SFTP_PIN,
      },
      name(label),
    ),
  gdrive: (label) => connect("gdrive", label),
  onedrive: (label) => connect("onedrive", label, { tenant: "consumers" }),
  dropbox: (label) => connectDropboxTeam(label),
  // Through the whole OAuth flow (pCloud plan Task 7), in the EU region; its config has no optional field.
  pcloud: (label) => connectPcloud(label, { region: "eu", name: name(label) }),
};

/**
 * A Dropbox remote through the whole OAuth flow (Dropbox plan Task 7), signed in with a team
 * member's account so its one optional field (`team`) is set: the routed Dropbox fake's account,
 * with `users/get_current_account` answering a team root (a spy on `fetch`). The callback runs
 * through `app.fetch` in this isolate, where the spy is.
 */
async function connectDropboxTeam(label: string): Promise<{ id: string; name: string }> {
  const client = newClient(label);
  const remoteName = name(label);
  const a = await start({ type: "dropbox", name: remoteName, config: client });
  const code = `code-${unique("c")}`;
  await oauthFake.code({ code, clientId: a.clientId, clientSecret: client.clientSecret, redirectUri: a.redirectUri, challenge: a.challenge, scope: grantedScope("dropbox") });
  const real = globalThis.fetch.bind(globalThis);
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const res = await real(req);
    const url = new URL(req.url);
    if (url.hostname !== "api.dropboxapi.com" || url.pathname !== "/2/users/get_current_account" || res.status !== 200) return res;
    const b = (await res.json()) as Record<string, unknown>;
    b.root_info = { ".tag": "team", root_namespace_id: "7000000001", home_namespace_id: "7000000002", home_path: "/Fake User" };
    return Response.json(b);
  });
  let location: string | null = null;
  try {
    const req = await authedRequest(`${APP}/api/oauth/callback/dropbox?${new URLSearchParams({ state: a.state, code })}`, { redirect: "manual" });
    const res = await app.fetch(req, env);
    await res.text();
    location = res.headers.get("location");
  } finally {
    spy.mockRestore();
  }
  const id = new URL(location ?? "/", APP).searchParams.get("connected");
  expect(id, location ?? "no redirect").not.toBeNull();
  return { id: id!, name: remoteName };
}

/**
 * The key-set pin's samples: one remote per type, plus SFTP with key login. Each sample must set
 * every optional field of its type (S3 prefix and fixedPartSize, the SFTP port, root and
 * passphrase, the OneDrive tenant, the Dropbox team flag), so a field that is stored only when it
 * is set is pinned too.
 */
const SAMPLES: { type: RemoteType; label: string; make: (label: string) => Promise<{ id: string; name: string }> }[] = [
  ...remoteTypes().map((type) => ({ type, label: `keys-${type}`, make: MAKE[type] })),
  {
    type: "sftp",
    label: "keys-sftp-key",
    make: (label) =>
      addRemote(
        "sftp",
        {
          host: "sftp.example.com",
          port: 2222,
          username: "t4-key-user",
          auth: "key",
          privateKey: env.TEST_SFTP.keys.ed25519Encrypted.key,
          passphrase: env.TEST_SFTP.keys.ed25519Encrypted.passphrase,
          root: "backups",
          hostKeySha256: SFTP_PIN,
        },
        name(label),
      ),
  },
];

/** What GET /api/remotes shows of each type's config (secrets as null): pinned. */
const PUBLIC_KEYS: Record<RemoteType, string[]> = {
  s3: ["accessKeyId", "bucket", "encodeNames", "endpoint", "fixedPartSize", "pathStyle", "prefix", "region", "secretAccessKey"],
  webdav: ["baseUrl", "password", "username"],
  sftp: ["auth", "host", "hostKeySha256", "passphrase", "password", "port", "privateKey", "root", "username"],
  gdrive: ["account", "clientId", "clientSecret", "encodeNames", "refreshToken"],
  onedrive: ["account", "clientId", "clientSecret", "driveType", "encodeNames", "refreshToken", "tenant"],
  dropbox: ["account", "clientId", "clientSecret", "refreshToken", "team"],
  pcloud: ["accessToken", "account", "clientId", "clientSecret", "region"],
};
/** What the settings file holds of each type's config: pinned. */
const EXPORTED_KEYS: Record<RemoteType, string[]> = {
  s3: ["accessKeyId", "bucket", "encodeNames", "endpoint", "fixedPartSize", "pathStyle", "prefix", "region"],
  webdav: ["baseUrl", "username"],
  sftp: ["auth", "host", "hostKeySha256", "port", "root", "username"],
  gdrive: ["account", "clientId", "encodeNames"],
  onedrive: ["account", "clientId", "driveType", "encodeNames", "tenant"],
  dropbox: ["account", "clientId", "team"],
  pcloud: ["account", "clientId", "region"],
};

async function addJob(src: string, dst: string, extra: Record<string, unknown> = {}): Promise<JobView> {
  const res = await api<JobView>("POST", "/api/jobs", {
    name: name("job"),
    srcRemoteId: src,
    srcPath: "photos",
    dstRemoteId: dst,
    dstPath: "backup/photos",
    transform: "encrypt",
    kind: "backup",
    ...extra,
  });
  expect(res.status, res.text).toBe(201);
  return res.json;
}

const fingerprint = async () => (await getAppKeys(env)).subkeys.fingerprint;

function fileJob(jobName: string, srcRemote: string, dstRemote: string, extra: Partial<SettingsJob> = {}): SettingsJob {
  return {
    name: jobName,
    srcRemote,
    srcPath: "photos",
    dstRemote,
    dstPath: "backup/photos",
    transform: "encrypt",
    kind: "backup",
    encryptNames: true,
    includeGlob: null,
    excludeGlob: null,
    concurrency: 2,
    partSizeMib: 256,
    strict: false,
    schedule: null,
    enabled: true,
    mirror: false,
    keepVersions: 0,
    keepVersionDays: null,
    notifyOnSuccess: false,
    ...extra,
  };
}

const s3Remote = (remoteName: string, config: Record<string, unknown> | null = { bucket: "t4-settings" }): SettingsRemote => ({
  name: remoteName,
  type: "s3",
  config,
});

async function settingsFile(remotes: SettingsRemote[], jobs: SettingsJob[]): Promise<SettingsFile> {
  return {
    format: SETTINGS_FORMAT,
    version: 1,
    exportedAt: new Date().toISOString(),
    appVersion: VERSION,
    keyFingerprint: await fingerprint(),
    remotes,
    jobs,
  };
}

async function exportFile(): Promise<{ file: SettingsFile; text: string }> {
  const res = await call("GET", `${APP}/api/settings/export`);
  expect(res.status, res.text).toBe(200);
  return { file: JSON.parse(res.text) as SettingsFile, text: res.text };
}

/** The part of a file about these remotes and jobs. */
function only(file: SettingsFile, remoteNames: string[], jobNames: string[]): SettingsFile {
  return {
    ...file,
    remotes: file.remotes.filter((r) => remoteNames.includes(r.name)),
    jobs: file.jobs.filter((j) => jobNames.includes(j.name)),
  };
}

const plan = (file: unknown) => api<ImportPlan & ErrorBody>("POST", "/api/settings/import/plan", { file });
const apply = (file: unknown, planHash: unknown) =>
  api<ApplyResult & ErrorBody>("POST", "/api/settings/import/apply", { file, planHash });

async function okPlan(file: unknown): Promise<ImportPlan> {
  const res = await plan(file);
  expect(res.status, res.text).toBe(200);
  return res.json;
}

async function okApply(file: unknown): Promise<ApplyResult> {
  const p = await okPlan(file);
  const res = await apply(file, p.planHash);
  expect(res.status, res.text).toBe(200);
  return res.json;
}

async function jobsNamed(jobName: string): Promise<JobView[]> {
  const res = await api<JobView[]>("GET", "/api/jobs");
  expect(res.status, res.text).toBe(200);
  return res.json.filter((j) => j.name === jobName);
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  return (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;
}

const auditCount = (action: string) => count("SELECT COUNT(*) AS n FROM audit WHERE action = ?", action);
const statusByName = (p: ImportPlan) => Object.fromEntries(p.remotes.map((r) => [r.name, r.status]));

const sizeOf = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

/**
 * A valid settings file whose compact JSON is exactly `bytes` long (padded with remote configs of
 * up to 64 ASCII fields each). The size is kept by arithmetic as fields are added; the whole file
 * is stringified once, by the caller's check.
 */
async function fileOfExactly(bytes: number): Promise<SettingsFile> {
  const file = await settingsFile([], []);
  const tag = name("pad");
  let size = sizeOf(file);
  for (let r = 0; ; r++) {
    const config: Record<string, unknown> = {};
    const remote: SettingsRemote = { name: `${tag} ${r}`, type: "s3", config };
    size += sizeOf(remote) + (file.remotes.length > 0 ? 1 : 0); // with an empty config, and its comma
    if (size > bytes) throw new Error("padding overshot");
    file.remotes.push(remote);
    for (let k = 0; k < 64; k++) {
      const key = `p${k}`;
      const field = key.length + 5 + (k > 0 ? 1 : 0); // "pK":"" and its comma
      const room = bytes - size - field;
      if (room < 0) throw new Error("padding overshot");
      if (room <= 2048) {
        config[key] = "x".repeat(room);
        return file;
      }
      // Leave room for the next field or remote.
      const n = Math.min(2048, room - 256);
      config[key] = "x".repeat(n);
      size += field + n;
    }
  }
}

/** A request to `path` handled by the app directly, so its body and headers are exactly these; `db` replaces env.DB. */
async function rawPost(
  path: string,
  body: BodyInit,
  headers: Record<string, string> = {},
  db: D1Database = env.DB,
): Promise<{ status: number; json: ErrorBody }> {
  const req = await authedRequest(`${APP}${path}`, {
    method: "POST",
    headers: { origin: APP, "content-type": "application/json", ...headers },
    body,
  });
  const res = await app.fetch(req, { ...env, DB: db } as unknown as Env);
  return { status: res.status, json: (await res.json()) as ErrorBody };
}

async function sha256Hex(s: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

// -------------------------------------------------------------------------------------- export

describe("GET /api/settings/export", () => {
  it("the export has format, version 1, the fingerprint, every remote without any SECRET_FIELDS key, every job with remotes by name", async () => {
    const a = await addS3();
    const b = await addS3();
    const job = await addJob(a.id, b.id, { schedule: { cron: "0 3 * * *", tz: "Europe/Berlin" }, keepVersions: 3 });
    const { file, text } = await exportFile();
    expect(file).toMatchObject({ format: "storagerelay-settings", version: 1, appVersion: VERSION, keyFingerprint: await fingerprint() });
    expect(Number.isNaN(Date.parse(file.exportedAt))).toBe(false);
    for (const r of file.remotes) {
      expect(Object.keys(r).sort()).toEqual(["config", "name", "type"]);
      for (const k of SECRET_FIELDS[r.type as RemoteType]) expect(Object.hasOwn(r.config ?? {}, k), `${r.type} ${k}`).toBe(false);
    }
    expect(file.remotes.find((r) => r.name === a.name)).toEqual({ name: a.name, type: "s3", config: S3_EXPORTED });
    expect(file.jobs.find((j) => j.name === job.name)).toEqual({
      name: job.name,
      srcRemote: a.name,
      srcPath: "photos",
      dstRemote: b.name,
      dstPath: "backup/photos",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: job.schedule,
      enabled: true,
      mirror: false,
      keepVersions: 3,
      keepVersionDays: null,
      notifyOnSuccess: false,
    });
    // Ids, the creator and secrets stay in this deployment.
    for (const s of [S3_SECRET, a.id, b.id, job.id, ACTOR]) expect(text).not.toContain(s);
  });

  it("for every registered remote type, a stored remote's export contains none of that type's secret values", async () => {
    const keys = await getAppKeys(env);
    const made = new Map<RemoteType, { id: string; name: string }>();
    for (const t of remoteTypes()) made.set(t, await MAKE[t](`walk-${t}`));
    const { file, text } = await exportFile();
    for (const t of remoteTypes()) {
      const r = made.get(t)!;
      const stored = (await loadRemote(env.DB, keys, r.id)).config as unknown as Record<string, unknown>;
      const secrets = (SECRET_FIELDS[t] as readonly string[]).map((f) => stored[f]).filter((v): v is string => typeof v === "string" && v !== "");
      expect(secrets.length, t).toBeGreaterThan(0);
      for (const s of secrets) expect(text, t).not.toContain(s);
      const entry = file.remotes.find((e) => e.name === r.name);
      expect(entry?.type).toBe(t);
      for (const k of SECRET_FIELDS[t]) expect(Object.hasOwn(entry!.config!, k), `${t} ${k}`).toBe(false);
    }
  });

  it("publicConfig's key set and the exported key set are pinned per remote type", async () => {
    // A secret field a type adds without listing it in SECRET_FIELDS would show up here.
    const keys = await getAppKeys(env);
    const made: { type: RemoteType; label: string; id: string; name: string }[] = [];
    for (const s of SAMPLES) made.push({ type: s.type, label: s.label, ...(await s.make(s.label)) });
    const { file } = await exportFile();
    for (const { type: t, label, id, name: remoteName } of made) {
      const stored = await loadRemote(env.DB, keys, id);
      expect(stored.type).toBe(t);
      expect(Object.keys(publicConfig(stored)).sort(), label).toEqual(PUBLIC_KEYS[t]);
      const entry = file.remotes.find((e) => e.name === remoteName)!;
      expect(Object.keys(entry.config!).sort(), label).toEqual(EXPORTED_KEYS[t]);
      expect(entry.config, label).toEqual(withoutSecrets(t, publicConfig(stored)));
    }
    expect(Object.keys(PUBLIC_KEYS).sort()).toEqual(remoteTypes().sort());
  });

  it("an exported Google Drive remote holds clientId, account and encodeNames only; a OneDrive one adds tenant and driveType; neither holds clientSecret, refreshToken, accountId or driveId", async () => {
    const g = await connect("gdrive", "export-g");
    const o = await connect("onedrive", "export-o", { tenant: "consumers" });
    const { file } = await exportFile();
    const ge = file.remotes.find((r) => r.name === g.name)!;
    const oe = file.remotes.find((r) => r.name === o.name)!;
    expect(ge).toEqual({ name: g.name, type: "gdrive", config: { clientId: g.clientId, account: DRIVE_EMAIL, encodeNames: false } });
    expect(oe).toEqual({
      name: o.name,
      type: "onedrive",
      config: { clientId: o.clientId, tenant: "consumers", account: GRAPH_OWNER, driveType: "personal", encodeNames: false },
    });
    for (const e of [ge, oe]) {
      for (const k of ["clientSecret", "refreshToken", "accountId", "driveId"]) expect(Object.hasOwn(e.config!, k), k).toBe(false);
    }
  });

  it("(Dropbox plan Task 7) an exported Dropbox remote holds clientId and account only (team when set); never the app secret, the refresh token, the access token or the account id; it imports as present, and as missing elsewhere", async () => {
    const keys = await getAppKeys(env);
    const src = await addS3();
    const d = await connect("dropbox", "export-dbx");
    const team = await connectDropboxTeam("export-dbx-team");
    const { file, text } = await exportFile();
    const de = file.remotes.find((r) => r.name === d.name)!;
    expect(de).toEqual({ name: d.name, type: "dropbox", config: { clientId: d.clientId, account: DROPBOX_EMAIL } });
    expect(file.remotes.find((r) => r.name === team.name)!.config).toMatchObject({ account: DROPBOX_EMAIL, team: true });
    const tokens = await storedTokens(d.id);
    expect(tokens).not.toBeNull();
    const stored = (await loadRemote(env.DB, keys, d.id)).config as unknown as { refreshToken: string };
    for (const s of [d.clientSecret, stored.refreshToken, tokens!.accessToken, DROPBOX_ACCOUNT_ID]) expect(text).not.toContain(s);

    // Imported here: present; with another account name: present_differs; a Dropbox remote this deployment lacks: missing.
    const jobName = name("job");
    const job = fileJob(jobName, src.name, d.name);
    expect(statusByName(await okPlan(await settingsFile([s3Remote(src.name), de], [job])))[d.name]).toBe("present");
    const otherAccount = { ...de, config: { ...de.config!, account: "someone.else@example.com" } };
    expect(statusByName(await okPlan(await settingsFile([s3Remote(src.name), otherAccount], [job])))[d.name]).toBe("present_differs");
    const missingName = name("missing-dropbox");
    const missing = await okPlan(await settingsFile([{ name: missingName, type: "dropbox", config: { clientId: "t4-missing-app-key", account: "someone@example.com" } }], []));
    expect(missing.remotes).toEqual([{ name: missingName, type: "dropbox", status: "missing", config: { clientId: "t4-missing-app-key", account: "someone@example.com" } }]);
  });

  it("(pCloud plan Task 7) an exported pCloud remote holds clientId, account and region only; never the client secret, the access token or the account id; it imports as present, and as missing elsewhere", async () => {
    const keys = await getAppKeys(env);
    const src = await addS3();
    const p = await connectPcloud("export-pc", { region: "eu", name: name("export-pc") });
    const { file, text } = await exportFile();
    const pe = file.remotes.find((r) => r.name === p.name)!;
    expect(pe).toEqual({ name: p.name, type: "pcloud", config: { clientId: p.clientId, account: PCLOUD_EMAIL.eu, region: "eu" } });
    const tokens = await storedTokens(p.id);
    expect(tokens).not.toBeNull();
    const stored = (await loadRemote(env.DB, keys, p.id)).config as unknown as { accessToken: string; userId: string };
    expect(stored.userId).toBe(p.userid);
    for (const s of [p.clientSecret, stored.accessToken, tokens!.accessToken, p.userid]) expect(text).not.toContain(s);

    const jobName = name("job");
    const job = fileJob(jobName, src.name, p.name);
    expect(statusByName(await okPlan(await settingsFile([s3Remote(src.name), pe], [job])))[p.name]).toBe("present");
    const missingName = name("missing-pcloud");
    const missingConfig = { clientId: "t4-missing-pcloud-client", account: "someone@example.com", region: "us" };
    const missing = await okPlan(await settingsFile([{ name: missingName, type: "pcloud", config: missingConfig }], []));
    expect(missing.remotes).toEqual([{ name: missingName, type: "pcloud", status: "missing", config: missingConfig }]);
  });

  it("the export body contains none of these strings: the client secret, the refresh token, the cached access token, the Drive permission id, the Graph drive id", async () => {
    const keys = await getAppKeys(env);
    const g = await connect("gdrive", "leak-g");
    const o = await connect("onedrive", "leak-o", { tenant: "consumers" });
    const never: string[] = [DRIVE_PERMISSION_ID, GRAPH_DRIVE_ID];
    for (const r of [g, o]) {
      never.push(r.clientSecret);
      never.push(((await loadRemote(env.DB, keys, r.id)).config as unknown as { refreshToken: string }).refreshToken);
      const tokens = await storedTokens(r.id);
      expect(tokens).not.toBeNull();
      never.push(tokens!.accessToken);
      if (tokens!.refreshToken !== null) never.push(tokens!.refreshToken);
    }
    const { text } = await exportFile();
    for (const s of never) {
      expect(s.length).toBeGreaterThan(0);
      expect(text).not.toContain(s);
    }
  });

  it("a remote flagged for reconnect is present, and the export does not mention the flag", async () => {
    const src = await addS3();
    const g = await connect("gdrive", "flagged");
    const flagged = await env.DB.prepare("UPDATE oauth_tokens SET reconnect = 'revoked' WHERE remote_id = ?").bind(g.id).run();
    expect(flagged.meta.changes).toBe(1);
    const listed = await api<{ id: string; auth?: string }[]>("GET", "/api/remotes");
    expect(listed.json.find((r) => r.id === g.id)?.auth).toBe("reconnect");

    const { file } = await exportFile();
    const entry = file.remotes.find((r) => r.name === g.name)!;
    expect(Object.keys(entry).sort()).toEqual(["config", "name", "type"]);
    expect(Object.keys(entry.config!).sort()).toEqual(["account", "clientId", "encodeNames"]);
    expect(JSON.stringify(entry)).not.toMatch(/reconnect|revoked/);

    const jobName = name("job");
    const p = await okPlan(await settingsFile([s3Remote(src.name), entry], [fileJob(jobName, src.name, g.name)]));
    expect(statusByName(p)[g.name]).toBe("present");
    expect(p.jobs).toEqual([{ index: 0, name: jobName, status: "create" }]);
  });

  it("the export carries encodeNames for s3, gdrive and onedrive remotes", async () => {
    const s3On = await addRemote("s3", { ...s3Config(), encodeNames: true }, name("enc-s3"));
    const s3Off = await addS3();
    const client = newClient("enc-export");
    const g = { name: name("enc-gdrive") };
    const a = await start({ type: "gdrive", name: g.name, config: { ...client, encodeNames: true } });
    expect((await finish("gdrive", a, client)).connected).not.toBeNull();
    const o = await connect("onedrive", "enc-export-o", { tenant: "consumers" });
    const dav = await MAKE.webdav("enc-export-dav");
    const { file } = await exportFile();
    const entry = (n: string) => file.remotes.find((r) => r.name === n)!.config!;
    expect(entry(s3On.name)).toEqual({ ...S3_EXPORTED, encodeNames: true });
    expect(entry(s3Off.name)).toEqual(S3_EXPORTED);
    expect(entry(g.name)).toMatchObject({ encodeNames: true });
    expect(entry(o.name)).toMatchObject({ encodeNames: false });
    // WebDAV (and SFTP) have no name encoding.
    expect(Object.hasOwn(entry(dav.name), "encodeNames")).toBe(false);
  });

  it("HEAD /api/settings/export is 405 and writes no audit row", async () => {
    const before = await auditCount("settings.export");
    const head = await call("HEAD", `${APP}/api/settings/export`);
    expect(head.status).toBe(405);
    // Any other method too.
    const post = await call("POST", `${APP}/api/settings/export`, { body: {} });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET");
    expect(await auditCount("settings.export")).toBe(before);
  });

  it("the export answers attachment, application/json, no-store, and writes a settings.export audit row", async () => {
    const before = await auditCount("settings.export");
    const res = await call("GET", `${APP}/api/settings/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="storagerelay-settings-\d{8}\.json"$/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await auditCount("settings.export")).toBe(before + 1);
    const row = await env.DB.prepare("SELECT actor, target FROM audit WHERE action = 'settings.export' ORDER BY id DESC LIMIT 1").first();
    expect(row).toEqual({ actor: ACTOR, target: null });
  });

  it("an export the import would refuse is 409 settings_too_large, naming the limit, and writes no audit row", async () => {
    // 201 more remotes, written around the API (their configs do not open: exported as null).
    const now = Date.now();
    const ids = Array.from({ length: 201 }, () => crypto.randomUUID());
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at) VALUES (?, ?, 's3', 'x', 'test', ?, ?)",
        ).bind(id, name("bulk"), now, now),
      ),
    );
    try {
      const before = await auditCount("settings.export");
      const res = await call<ErrorBody>("GET", `${APP}/api/settings/export`);
      expect(res.status, res.text).toBe(409);
      expect(res.json.error.code).toBe("settings_too_large");
      expect(res.json.error.message).toMatch(/: \d+ remotes \(at most 200\)$/);
      expect(await auditCount("settings.export")).toBe(before);
    } finally {
      await env.DB.batch(ids.map((id) => env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(id)));
    }
    expect((await call("GET", `${APP}/api/settings/export`)).status).toBe(200);
  });

  it("notes: exactly 200 export; 201 (left-out jobs count) is 409 settings_too_large with the notes text and no audit row", async () => {
    // Notes already in this deployment's export (unreadable remotes of other tests), then one remote
    // of a type this build does not know and enough jobs on it for exactly 200 notes.
    const base = (await exportFile()).file.warnings?.length ?? 0;
    expect(base).toBeLessThan(199);
    const keys = await getAppKeys(env);
    const now = Date.now();
    const remoteId = crypto.randomUUID();
    const src = await addS3();
    const jobIds = Array.from({ length: 200 - 1 - base }, () => crypto.randomUUID());
    const insertJobs = (ids: string[]) =>
      env.DB.batch(
        ids.map((id) =>
          env.DB.prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
               created_by, created_at, updated_at) VALUES (?, ?, ?, '', ?, '', 'plain', 'migrate', 'test', ?, ?)`,
          ).bind(id, name("bulk-job"), src.id, remoteId, now, now),
        ),
      );
    await env.DB.prepare(
      "INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at) VALUES (?, ?, 'ftpx', ?, 'test', ?, ?)",
    )
      .bind(remoteId, name("foreign"), await seal(keys.credentialKey, { type: "ftpx", config: {} }, `remote:${remoteId}`), now, now)
      .run();
    try {
      await insertJobs(jobIds);
      const { file } = await exportFile();
      expect(file.warnings).toHaveLength(200);

      const one = crypto.randomUUID();
      jobIds.push(one);
      await insertJobs([one]);
      const before = await auditCount("settings.export");
      const res = await call<ErrorBody>("GET", `${APP}/api/settings/export`);
      expect(res.status, res.text).toBe(409);
      expect(res.json.error).toEqual({
        code: "settings_too_large",
        message:
          "The settings file would hold 201 notes about left-out or unreadable items, and a file can hold at most 200. Delete the remote that cannot be read, or the jobs that use it, then export again.",
      });
      expect(await auditCount("settings.export")).toBe(before);
    } finally {
      await env.DB.batch(jobIds.map((id) => env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(id)));
      await deleteRemote(env.DB, remoteId, ACTOR);
    }
    expect((await call("GET", `${APP}/api/settings/export`)).status).toBe(200);
  });

  it("a left-out remote's type is shown as it is stored only when it has the shape of a type id, else \"?\"", () => {
    const remote = (type: string) => ({ id: `id-${type.length}`, name: `r${type.length}`, type, config: null, unknownType: true as const });
    const file = buildSettingsFile({
      remotes: [remote("P Cloud\n<x>"), remote("a".repeat(33)), remote("a".repeat(32))],
      jobs: [],
      fingerprint: "0".repeat(16),
      now: new Date(0),
    });
    expect(file.remotes).toEqual([]);
    expect(file.warnings).toEqual([
      "remote r11: left out, because this app does not know its type (?)",
      "remote r33: left out, because this app does not know its type (?)",
      `remote r32: left out, because this app does not know its type (${"a".repeat(32)})`,
    ]);
  });

  it("(D1 hooks) a remote deleted after the listing, before its config is read: the export is 409 export_changed with no audit row; a plan shows it missing", async () => {
    for (const route of ["export", "plan"] as const) {
      const gone = await addS3(name(`gone-${route}`));
      let listed = false;
      let deleted = false;
      const db = hookedDb(env.DB, {
        rows: (rows) => {
          if (rows.some((r) => r.id === gone.id)) listed = true;
        },
        before: async () => {
          if (!listed || deleted) return;
          deleted = true;
          await env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(gone.id).run();
        },
      });
      if (route === "export") {
        const before = await auditCount("settings.export");
        const res = await app.fetch(await authedRequest(`${APP}/api/settings/export`), { ...env, DB: db } as unknown as Env);
        expect(res.status).toBe(409);
        expect(((await res.json()) as ErrorBody).error.code).toBe("export_changed");
        expect(await auditCount("settings.export")).toBe(before);
      } else {
        const file = await settingsFile([s3Remote(gone.name)], []);
        const res = await rawPost("/api/settings/import/plan", JSON.stringify({ file }), {}, db);
        expect(res.status).toBe(200);
        expect(statusByName(res.json as unknown as ImportPlan)).toEqual({ [gone.name]: "missing" });
      }
      expect(deleted, route).toBe(true);
    }
  });
});

// --------------------------------------------------------------------------------- remotes

describe("import plan: remotes", () => {
  it("plan: a Google Drive remote of the file that this deployment lacks is missing and carries clientId for the pre-fill; apply creates no remote and no oauth_tokens row, and the jobs on it stay blocked_remote", async () => {
    const src = await addS3();
    const gName = name("missing-gdrive");
    const gConfig = { clientId: "t4-missing.apps.example", account: "someone@example.com" };
    const jobName = name("job");
    const file = await settingsFile([s3Remote(src.name), { name: gName, type: "gdrive", config: gConfig }], [fileJob(jobName, src.name, gName)]);
    const remotesBefore = await count("SELECT COUNT(*) AS n FROM remotes");
    const tokensBefore = await count("SELECT COUNT(*) AS n FROM oauth_tokens");
    const p = await okPlan(file);
    expect(p.remotes).toEqual([
      { name: src.name, type: "s3", status: "present", config: { bucket: "t4-settings" } },
      { name: gName, type: "gdrive", status: "missing", config: gConfig },
    ]);
    expect(p.jobs).toEqual([{ index: 0, name: jobName, status: "blocked_remote", reason: "the destination remote is not in this deployment" }]);
    expect(p.create).toBe(0);

    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ created: [], skipped: p.jobs });
    expect(await count("SELECT COUNT(*) AS n FROM remotes WHERE name = ?", gName)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM remotes")).toBe(remotesBefore);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_tokens")).toBe(tokensBefore);
    expect(await jobsNamed(jobName)).toEqual([]);
    // Still blocked on the next plan.
    expect((await okPlan(file)).jobs[0]!.status).toBe("blocked_remote");
  });

  it("plan: the same name connected with the same client and account is present; connected to another account name is present_differs, and its jobs are still created", async () => {
    const keys = await getAppKeys(env);
    const src = await addS3();
    const g = await connect("gdrive", "same-account");
    const { file: exported } = await exportFile();
    const entry = exported.remotes.find((r) => r.name === g.name)!;
    const jobName = name("job");
    const job = fileJob(jobName, src.name, g.name);

    const same = await okPlan(await settingsFile([s3Remote(src.name), entry], [job]));
    expect(statusByName(same)[g.name]).toBe("present");
    expect(same.jobs[0]!.status).toBe("create");

    const otherClient = await okPlan(
      await settingsFile([s3Remote(src.name), { ...entry, config: { ...entry.config!, clientId: "t4-other.apps.example" } }], [job]),
    );
    expect(statusByName(otherClient)[g.name]).toBe("present_differs");

    const otherAccount = await settingsFile(
      [s3Remote(src.name), { ...entry, config: { ...entry.config!, account: "someone.else@example.com" } }],
      [job],
    );
    const differs = await okPlan(otherAccount);
    expect(statusByName(differs)[g.name]).toBe("present_differs");
    expect(differs.jobs[0]!.status).toBe("create");
    const res = await apply(otherAccount, differs.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toHaveLength(1);
    const [created] = await jobsNamed(jobName);
    expect(created).toMatchObject({ srcRemoteId: src.id, dstRemoteId: g.id, enabled: false, mirror: false });
    // The remote itself is not changed.
    expect((await loadRemote(env.DB, keys, g.id)).config).toMatchObject({ clientId: g.clientId, account: DRIVE_EMAIL });
  });

  it("a remote with the same name but another endpoint is present_differs and is not updated", async () => {
    const keys = await getAppKeys(env);
    const a = await addS3();
    const before = await loadRemote(env.DB, keys, a.id);
    const updatedAt = () => count("SELECT updated_at AS n FROM remotes WHERE id = ?", a.id);
    const stamp = await updatedAt();
    const exported = withoutSecrets("s3", publicConfig(before));
    const file = await settingsFile([{ name: a.name, type: "s3", config: { ...exported, endpoint: "https://other-s3.fake.test" } }], []);
    const p = await okPlan(file);
    expect(p.remotes).toEqual([
      { name: a.name, type: "s3", status: "present_differs", config: { ...exported, endpoint: "https://other-s3.fake.test" } },
    ]);
    // Another type under the same name differs too.
    const otherType = await okPlan(await settingsFile([{ name: a.name, type: "webdav", config: { username: "t4-user" } }], []));
    expect(otherType.remotes[0]!.status).toBe("present_differs");

    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(await loadRemote(env.DB, keys, a.id)).toEqual(before);
    expect(await updatedAt()).toBe(stamp);
  });
});

describe("import plan: the encodeNames option", () => {
  /** An S3 remote sealed as this app stored it before the option existed: no `encodeNames` field. */
  async function legacyS3(): Promise<{ id: string; name: string }> {
    const keys = await getAppKeys(env);
    const id = crypto.randomUUID();
    const remoteName = name("legacy");
    const now = Date.now();
    const config = { type: "s3", config: s3Config() } as unknown as RemoteConfig;
    await insertRemote(env.DB, keys, { id, name: remoteName, type: "s3", createdAt: now, updatedAt: now, createdBy: ACTOR }, config);
    expect(Object.hasOwn((await loadRemote(env.DB, keys, id)).config, "encodeNames")).toBe(false);
    return { id, name: remoteName };
  }

  /** S3_EXPORTED without the option: a file written before it existed. */
  const { encodeNames: _none, ...BEFORE_OPTION } = S3_EXPORTED;

  it("a file without encodeNames matches a remote with it off or absent", async () => {
    const off = await addS3();
    const legacy = await legacyS3();
    const p = await okPlan(
      await settingsFile(
        [
          { name: off.name, type: "s3", config: BEFORE_OPTION },
          { name: legacy.name, type: "s3", config: BEFORE_OPTION },
        ],
        [],
      ),
    );
    expect(statusByName(p)).toEqual({ [off.name]: "present", [legacy.name]: "present" });
  });

  it("encodeNames true in the file against off here", async () => {
    const off = await addS3();
    const legacy = await legacyS3();
    const g = await connect("gdrive", "enc-plan-g");
    const { file: exported } = await exportFile();
    const gEntry = exported.remotes.find((r) => r.name === g.name)!;
    const p = await okPlan(
      await settingsFile(
        [
          { name: off.name, type: "s3", config: { ...S3_EXPORTED, encodeNames: true } },
          { name: legacy.name, type: "s3", config: { ...S3_EXPORTED, encodeNames: true } },
          { ...gEntry, config: { ...gEntry.config!, encodeNames: true } },
        ],
        [],
      ),
    );
    expect(statusByName(p)).toEqual({ [off.name]: "present_differs", [legacy.name]: "present_differs", [g.name]: "present_differs" });
  });

  it("encodeNames false in the file against a remote stored without the field", async () => {
    const legacy = await legacyS3();
    const p = await okPlan(await settingsFile([{ name: legacy.name, type: "s3", config: { ...S3_EXPORTED, encodeNames: false } }], []));
    expect(statusByName(p)).toEqual({ [legacy.name]: "present" });
    // And a remote with the option on matches a file that has it on.
    const on = await addRemote("s3", { ...s3Config(), encodeNames: true }, name("enc-on"));
    const q = await okPlan(await settingsFile([{ name: on.name, type: "s3", config: { ...S3_EXPORTED, encodeNames: true } }], []));
    expect(statusByName(q)).toEqual({ [on.name]: "present" });
  });
});

describe("import plan: the wholeFiles option (SFTP)", () => {
  const SFTP_FORM = {
    host: "sftp.example.com",
    port: 22,
    username: "t4-user",
    auth: "password",
    password: SFTP_PASSWORD,
    root: "",
    hostKeySha256: SFTP_PIN,
  };
  const addSftp = (label: string, extra: Record<string, unknown> = {}) => addRemote("sftp", { ...SFTP_FORM, ...extra }, name(label));

  /** The remote's config as the settings file holds it, without `wholeFiles`. */
  async function exportedWithout(id: string): Promise<Record<string, unknown>> {
    const stored = await loadRemote(env.DB, await getAppKeys(env), id);
    const { wholeFiles: _option, ...rest } = withoutSecrets("sftp", publicConfig(stored));
    return rest;
  }

  /** The plan's status for one remote of the file. */
  const statusOf = async (remote: { name: string }, type: string, config: Record<string, unknown>) =>
    statusByName(await okPlan(await settingsFile([{ name: remote.name, type, config }], [])))[remote.name];

  it("the export holds wholeFiles: true for a remote with the option on and no field for one without it", async () => {
    const off = await addSftp("whole-exp-off");
    const on = await addSftp("whole-exp-on", { wholeFiles: true });
    const { file } = await exportFile();
    const offEntry = file.remotes.find((r) => r.name === off.name)!;
    const onEntry = file.remotes.find((r) => r.name === on.name)!;
    expect(Object.hasOwn(offEntry.config!, "wholeFiles")).toBe(false);
    expect(onEntry.config).toEqual({ ...(await exportedWithout(on.id)), wholeFiles: true });
    // Each imports as present.
    expect(await statusOf(off, "sftp", offEntry.config!)).toBe("present");
    expect(await statusOf(on, "sftp", onEntry.config!)).toBe("present");
  });

  it("absent and false are the same value on either side: true against off and absent against on differ; false against on differs", async () => {
    const off = await addSftp("whole-plan-off");
    const on = await addSftp("whole-plan-on", { wholeFiles: true });
    const offBase = await exportedWithout(off.id);
    const onBase = await exportedWithout(on.id);
    // Without the field in the file.
    expect(await statusOf(off, "sftp", offBase)).toBe("present");
    expect(await statusOf(on, "sftp", onBase)).toBe("present_differs");
    // With it on in the file.
    expect(await statusOf(off, "sftp", { ...offBase, wholeFiles: true })).toBe("present_differs");
    expect(await statusOf(on, "sftp", { ...onBase, wholeFiles: true })).toBe("present");
    // A hand-written false.
    expect(await statusOf(off, "sftp", { ...offBase, wholeFiles: false })).toBe("present");
    expect(await statusOf(on, "sftp", { ...onBase, wholeFiles: false })).toBe("present_differs");
    // The other fields are still compared when the option matches.
    expect(await statusOf(on, "sftp", { ...onBase, wholeFiles: true, root: "elsewhere" })).toBe("present_differs");
  });

  it("for a WebDAV or S3 remote a wholeFiles key is an ordinary field: a stray one, false or true, reads present_differs", async () => {
    const s3 = await addS3();
    const dav = await addRemote("webdav", davConfig("t4-settings"), name("whole-dav"));
    const { file } = await exportFile();
    for (const [remote, type] of [
      [s3, "s3"],
      [dav, "webdav"],
    ] as const) {
      const entry = file.remotes.find((r) => r.name === remote.name)!;
      expect(entry.type).toBe(type);
      expect(await statusOf(remote, type, entry.config!), type).toBe("present");
      for (const wholeFiles of [false, true]) {
        expect(await statusOf(remote, type, { ...entry.config!, wholeFiles }), `${type} ${wholeFiles}`).toBe("present_differs");
      }
    }
  });
});

describe("import plan: the host key's type (SFTP, plan 2026-12-15)", () => {
  const SFTP_FORM = {
    host: "sftp.example.com",
    port: 22,
    username: "t4-user",
    auth: "password",
    password: SFTP_PASSWORD,
    root: "",
    hostKeySha256: SFTP_PIN,
  };
  const OTHER_PIN = `SHA256:${"B".repeat(43)}`;
  const addSftp = (label: string, extra: Record<string, unknown> = {}) => addRemote("sftp", { ...SFTP_FORM, ...extra }, name(label));

  /** The remote's config as the settings file holds it, without `hostKeyType`. */
  async function exportedWithout(id: string): Promise<Record<string, unknown>> {
    const stored = await loadRemote(env.DB, await getAppKeys(env), id);
    const { hostKeyType: _type, ...rest } = withoutSecrets("sftp", publicConfig(stored));
    return rest;
  }

  /** The plan's status for one remote of the file. */
  const statusOf = async (remote: { name: string }, type: string, config: Record<string, unknown>) =>
    statusByName(await okPlan(await settingsFile([{ name: remote.name, type, config }], [])))[remote.name];

  it("the export holds hostKeyType for a remote saved with it and no field for one without; each imports as present", async () => {
    const typed = await addSftp("type-exp-typed", { hostKeyType: "ssh-rsa" });
    const untyped = await addSftp("type-exp-untyped");
    const { file } = await exportFile();
    const typedEntry = file.remotes.find((r) => r.name === typed.name)!;
    const untypedEntry = file.remotes.find((r) => r.name === untyped.name)!;
    expect(typedEntry.config).toEqual({ ...(await exportedWithout(typed.id)), hostKeyType: "ssh-rsa" });
    expect(Object.hasOwn(untypedEntry.config!, "hostKeyType")).toBe(false);
    expect(await statusOf(typed, "sftp", typedEntry.config!)).toBe("present");
    expect(await statusOf(untyped, "sftp", untypedEntry.config!)).toBe("present");
  });

  it("hostKeyType is left out of the comparison on both sides; a different pin still differs", async () => {
    const typed = await addSftp("type-plan-typed", { hostKeyType: "ssh-rsa" });
    const untyped = await addSftp("type-plan-untyped");
    // The remote here holds its type.
    expect((await loadRemote(env.DB, await getAppKeys(env), typed.id)).config).toMatchObject({ hostKeyType: "ssh-rsa" });
    const typedBase = await exportedWithout(typed.id);
    const untypedBase = await exportedWithout(untyped.id);
    // A file with a type, here without one.
    expect(await statusOf(untyped, "sftp", { ...untypedBase, hostKeyType: "ssh-ed25519" })).toBe("present");
    // A file without a type, here with one.
    expect(await statusOf(typed, "sftp", typedBase)).toBe("present");
    // Two different types; and a value of another kind (a file's config takes any scalar).
    expect(await statusOf(typed, "sftp", { ...typedBase, hostKeyType: "ecdsa-sha2-nistp384" })).toBe("present");
    expect(await statusOf(typed, "sftp", { ...typedBase, hostKeyType: 7 })).toBe("present");
    // The pin is still compared.
    expect(await statusOf(typed, "sftp", { ...typedBase, hostKeyType: "ssh-rsa", hostKeySha256: OTHER_PIN })).toBe("present_differs");
    expect(await statusOf(untyped, "sftp", { ...untypedBase, hostKeySha256: OTHER_PIN })).toBe("present_differs");
  });

  it("for an S3 remote a hostKeyType key is an ordinary field: present_differs", async () => {
    const s3 = await addS3();
    const { file } = await exportFile();
    const entry = file.remotes.find((r) => r.name === s3.name)!;
    expect(await statusOf(s3, "s3", entry.config!)).toBe("present");
    expect(await statusOf(s3, "s3", { ...entry.config!, hostKeyType: "ssh-rsa" })).toBe("present_differs");
  });
});

// ------------------------------------------------------------------------------------ jobs

describe("import plan and apply: jobs", () => {
  it("plan on a fresh deployment: remotes missing, jobs blocked_remote, create 0", async () => {
    const a = name("fresh-a");
    const b = name("fresh-b");
    const j1 = name("job");
    const j2 = name("job");
    const file = await settingsFile([s3Remote(a), s3Remote(b)], [fileJob(j1, a, b), fileJob(j2, b, a, { srcPath: "x", dstPath: "y" })]);
    const p = await okPlan(file);
    expect(p.keyMatches).toBe(true);
    expect(p.remotes.map((r) => r.status)).toEqual(["missing", "missing"]);
    expect(p.jobs.map((j) => j.status)).toEqual(["blocked_remote", "blocked_remote"]);
    expect(p.jobs[0]!.reason).toBe("the source and destination remotes are not in this deployment");
    expect(p.create).toBe(0);
    // The hash covers the statuses in file order.
    const canonical = `v1\nr\t${a}\tmissing\nr\t${b}\tmissing\nj\t0\tblocked_remote\nj\t1\tblocked_remote\n`;
    expect(canonicalPlan(p)).toBe(canonical);
    expect(p.planHash).toBe(await sha256Hex(canonical));
    // A plan writes nothing.
    expect(await jobsNamed(j1)).toEqual([]);
    // Another key's file still plans; the UI warns before apply.
    expect((await okPlan({ ...file, keyFingerprint: "0123456789abcdef" })).keyMatches).toBe(false);
  });

  it("plan after the remotes were added by name: jobs create", async () => {
    const a = name("added-a");
    const b = name("added-b");
    const j1 = name("job");
    const j2 = name("job");
    const file = await settingsFile([s3Remote(a), s3Remote(b)], [fileJob(j1, a, b), fileJob(j2, b, a, { srcPath: "x", dstPath: "y" })]);
    expect((await okPlan(file)).create).toBe(0);
    await addS3(a);
    await addS3(b);
    const p = await okPlan(file);
    expect(p.remotes.map((r) => r.status)).toEqual(["present", "present"]);
    expect(p.jobs).toEqual([
      { index: 0, name: j1, status: "create" },
      { index: 1, name: j2, status: "create" },
    ]);
    expect(p.create).toBe(2);
  });

  it("apply creates the jobs disabled and with mirror off, whatever the file says", async () => {
    const a = await addS3();
    const b = await addS3();
    const jobName = name("job");
    const schedule = { cron: "15 2 * * *", tz: "Europe/Berlin" };
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name)],
      [
        fileJob(jobName, a.name, b.name, {
          enabled: true,
          mirror: true,
          schedule,
          keepVersions: 5,
          keepVersionDays: 30,
          includeGlob: "*.jpg",
          strict: true,
          concurrency: 3,
        }),
      ],
    );
    const auditsBefore = await auditCount("settings.import");
    const result = await okApply(file);
    expect(result).toEqual({ created: [{ index: 0, id: expect.any(String), name: jobName }], skipped: [] });
    const [job] = await jobsNamed(jobName);
    expect(job).toMatchObject({
      id: result.created[0]!.id,
      srcRemoteId: a.id,
      dstRemoteId: b.id,
      srcPath: "photos",
      dstPath: "backup/photos",
      enabled: false,
      mirror: false,
      schedule,
      keepVersions: 5,
      keepVersionDays: 30,
      includeGlob: "*.jpg",
      strict: true,
      concurrency: 3,
      createdBy: ACTOR,
    });
    expect(await auditCount("settings.import")).toBe(auditsBefore + 1);
    expect(await count("SELECT COUNT(*) AS n FROM audit WHERE action = 'job.create' AND target = ?", job!.id)).toBe(1);
  });

  it("apply twice: the second plan says already_there and creates nothing", async () => {
    const a = await addS3();
    const b = await addS3();
    const jobName = name("job");
    const file = await settingsFile([s3Remote(a.name), s3Remote(b.name)], [fileJob(jobName, a.name, b.name)]);
    expect((await okApply(file)).created).toHaveLength(1);
    const again = await okPlan(file);
    expect(again.jobs).toEqual([{ index: 0, name: jobName, status: "already_there" }]);
    expect(again.create).toBe(0);
    const res = await apply(file, again.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ created: [], skipped: again.jobs });
    expect(await jobsNamed(jobName)).toHaveLength(1);
  });

  it("a job in the file with the name of a different existing job is name_taken and the existing job is unchanged", async () => {
    const a = await addS3();
    const b = await addS3();
    const existing = await addJob(a.id, b.id);
    const file = await settingsFile([s3Remote(a.name), s3Remote(b.name)], [fileJob(existing.name, a.name, b.name, { srcPath: "other" })]);
    const p = await okPlan(file);
    expect(p.jobs).toEqual([{ index: 0, name: existing.name, status: "name_taken", reason: "another job already has this name" }]);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ created: [], skipped: p.jobs });
    expect(await jobsNamed(existing.name)).toEqual([existing]);
  });

  it("the same job name twice in one file: both are invalid and neither is created, while the other jobs are", async () => {
    const a = await addS3();
    const b = await addS3();
    const dup = name("dup");
    const other = name("job");
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name)],
      [fileJob(dup, a.name, b.name), fileJob(other, a.name, b.name, { srcPath: "o" }), fileJob(dup, b.name, a.name, { srcPath: "z", dstPath: "w" })],
    );
    const p = await okPlan(file);
    expect(p.jobs).toEqual([
      { index: 0, name: dup, status: "invalid", reason: DUPLICATE_JOB_NAME },
      { index: 1, name: other, status: "create" },
      { index: 2, name: dup, status: "invalid", reason: DUPLICATE_JOB_NAME },
    ]);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toEqual([{ index: 1, id: expect.any(String), name: other }]);
    expect(res.json.skipped.map((s) => s.index)).toEqual([0, 2]);
    expect(await jobsNamed(dup)).toEqual([]);
    expect(await jobsNamed(other)).toHaveLength(1);
  });

  it("two existing jobs share a name and one is identical to the file's job → already_there", async () => {
    const a = await addS3();
    const b = await addS3();
    const shared = name("shared");
    await addJob(a.id, b.id, { name: shared, srcPath: "first" });
    await addJob(a.id, b.id, { name: shared, srcPath: "second" });
    const remotes = [s3Remote(a.name), s3Remote(b.name)];
    const identical = await okPlan(await settingsFile(remotes, [fileJob(shared, a.name, b.name, { srcPath: "second" })]));
    expect(identical.jobs[0]!.status).toBe("already_there");
    const neither = await okPlan(await settingsFile(remotes, [fileJob(shared, a.name, b.name, { srcPath: "third" })]));
    expect(neither.jobs[0]!.status).toBe("name_taken");
  });

  it("an imported mirror job with plaintext names to a type without case-sensitive names is created with mirror off, not refused", async () => {
    const src = await addS3();
    const dst = await addRemote("webdav", davConfig("t4-mirror"), name("dav"));
    // The jobs API refuses this job as written.
    const direct = await api<ErrorBody>("POST", "/api/jobs", {
      name: name("direct"),
      srcRemoteId: src.id,
      srcPath: "photos",
      dstRemoteId: dst.id,
      dstPath: "plain",
      transform: "plain",
      kind: "backup",
      mirror: true,
    });
    expect(direct.status).toBe(400);
    expect(direct.json.error.code).toBe("mirror_unsupported");

    const jobName = name("job");
    const file = await settingsFile(
      [s3Remote(src.name), { name: dst.name, type: "webdav", config: { username: "t4-user" } }],
      [fileJob(jobName, src.name, dst.name, { transform: "plain", mirror: true, dstPath: "plain" })],
    );
    const result = await okApply(file);
    expect(result.created).toHaveLength(1);
    expect(await jobsNamed(jobName)).toEqual([expect.objectContaining({ transform: "plain", mirror: false, enabled: false })]);
  });

  it("a job that fails validateJob is invalid with the message and does not stop the others", async () => {
    const a = await addS3();
    const b = await addS3();
    const bad = name("bad");
    const good = name("good");
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name)],
      [fileJob(bad, a.name, b.name, { keepVersions: 101 }), fileJob(good, a.name, b.name, { srcPath: "g" })],
    );
    const p = await okPlan(file);
    expect(p.create).toBe(2);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toEqual([{ index: 1, id: expect.any(String), name: good }]);
    expect(res.json.skipped).toEqual([{ index: 0, name: bad, status: "invalid", reason: "keepVersions must be an integer from 0 to 100" }]);
    expect(await jobsNamed(bad)).toEqual([]);
  });

  it("(audit 2, A2 L1) a job whose folders overlap only once case is folded, on one WebDAV remote, is invalid with the folded overlap message", async () => {
    const dav = await addRemote("webdav", davConfig("t4-overlap"), name("dav"));
    const jobName = name("overlap");
    const file = await settingsFile(
      [{ name: dav.name, type: "webdav", config: { username: "t4-user" } }],
      [fileJob(jobName, dav.name, dav.name, { srcPath: "Photos", dstPath: "photos/backup" })],
    );
    const p = await okPlan(file);
    expect(p.create).toBe(1);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toEqual([]);
    expect(res.json.skipped).toEqual([{ index: 0, name: jobName, status: "invalid", reason: OVERLAPPING_PATHS_FOLDED }]);
    expect(await jobsNamed(jobName)).toEqual([]);
  });
});

// ------------------------------------------------- email notifications v1, Task 5: notifyOnSuccess

describe("the settings file: notifyOnSuccess (R17)", () => {
  it("exported with each job", async () => {
    const a = await addS3();
    const b = await addS3();
    const on = await addJob(a.id, b.id, { notifyOnSuccess: true });
    const off = await addJob(b.id, a.id, { srcPath: "b-side", dstPath: "a-side" });
    const { file } = await exportFile();
    expect(file.version).toBe(1);
    expect(file.jobs.find((j) => j.name === on.name)!.notifyOnSuccess).toBe(true);
    expect(file.jobs.find((j) => j.name === off.name)!.notifyOnSuccess).toBe(false);
    for (const j of file.jobs) expect(typeof j.notifyOnSuccess, j.name).toBe("boolean");
  });

  it("a file without the field imports as false; a file with it true imports it as true", async () => {
    const a = await addS3();
    const b = await addS3();
    const without = name("job");
    const withIt = name("job");
    const { notifyOnSuccess: _absent, ...older } = fileJob(without, a.name, b.name);
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name)],
      [older as SettingsJob, fileJob(withIt, a.name, b.name, { srcPath: "other", notifyOnSuccess: true })],
    );
    expect(Object.hasOwn(file.jobs[0]!, "notifyOnSuccess")).toBe(false);
    expect(parseSettingsFile(file).jobs.map((j) => j.notifyOnSuccess)).toEqual([false, true]);
    const result = await okApply(file);
    expect(result.created).toHaveLength(2);
    expect(await jobsNamed(without)).toEqual([expect.objectContaining({ notifyOnSuccess: false })]);
    expect(await jobsNamed(withIt)).toEqual([expect.objectContaining({ notifyOnSuccess: true, enabled: false })]);
    // When the switch was turned on (migration 0017, server-only): the import's own time, so no
    // run that ended before the import is mailed; none for the job without it.
    const notifyAt = async (id: string) =>
      (await env.DB.prepare("SELECT notify_success_at AS v FROM jobs WHERE id = ?").bind(id).first<{ v: number | null }>())!.v;
    const [imported] = await jobsNamed(withIt);
    expect(await notifyAt(imported!.id)).toBe(imported!["createdAt"]);
    expect(await notifyAt((await jobsNamed(without))[0]!.id)).toBeNull();
  });

  it("when the switch was turned on is not exported", async () => {
    const a = await addS3();
    const b = await addS3();
    const on = await addJob(a.id, b.id, { notifyOnSuccess: true });
    const { file, text } = await exportFile();
    const exported = file.jobs.find((j) => j.name === on.name)!;
    expect(Object.keys(exported).filter((k) => /notify/i.test(k))).toEqual(["notifyOnSuccess"]);
    expect(text).not.toMatch(/notify_success_at|notifySuccessAt/);
  });

  it("a value that is not a boolean is refused like the other booleans", async () => {
    const rn = name("notify-checked");
    const base = await settingsFile([s3Remote(rn)], []);
    for (const v of ["yes", 1, null]) {
      const res = await plan({ ...base, jobs: [{ ...fileJob("j", rn, rn), notifyOnSuccess: v }] });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_settings_file", message: "jobs[0].notifyOnSuccess must be true or false" });
    }
  });

  it("a job that differs only in it is not already_there", async () => {
    const a = await addS3();
    const b = await addS3();
    const existing = await addJob(a.id, b.id);
    const remotes = [s3Remote(a.name), s3Remote(b.name)];
    const same = await okPlan(await settingsFile(remotes, [fileJob(existing.name, a.name, b.name)]));
    expect(same.jobs[0]!.status).toBe("already_there");
    const differs = await okPlan(await settingsFile(remotes, [fileJob(existing.name, a.name, b.name, { notifyOnSuccess: true })]));
    expect(differs.jobs).toEqual([{ index: 0, name: existing.name, status: "name_taken", reason: NAME_TAKEN }]);
  });
});

// ------------------------------------------------------------------------------ round trips

describe("round trips", () => {
  it("round trip: the export of a deployment (one remote unreadable, so config null and a warning) parses, plans and applies on a second database where the remotes exist by name", async () => {
    const a = await addS3();
    const b = await addS3();
    const c = await addS3();
    const j1 = await addJob(a.id, b.id);
    const j2 = await addJob(c.id, a.id, { srcPath: "c-side", dstPath: "a-side" });
    // c's sealed config no longer opens (a value moved between rows does not).
    await env.DB.prepare("UPDATE remotes SET config_sealed = (SELECT config_sealed FROM remotes WHERE id = ?) WHERE id = ?")
      .bind(a.id, c.id)
      .run();

    const { file: full } = await exportFile();
    expect(full.remotes.find((r) => r.name === c.name)).toEqual({ name: c.name, type: "s3", config: null });
    expect(full.warnings).toContain(`remote ${c.name}: stored settings could not be read`);
    const file = only(full, [a.name, b.name, c.name], [j1.name, j2.name]);
    expect(file.jobs).toHaveLength(2);
    expect(parseSettingsFile(file)).toEqual(file);

    // The second database: the jobs and remotes are gone, then the remotes are added again by name.
    for (const j of [j1, j2]) expect((await api("DELETE", `/api/jobs/${j.id}`)).status).toBe(204);
    for (const r of [a, b, c]) expect((await api("DELETE", `/api/remotes/${r.id}`)).status).toBe(204);
    const a2 = await addS3(a.name);
    const b2 = await addS3(b.name);
    const c2 = await addS3(c.name);

    const p = await okPlan(file);
    expect(statusByName(p)).toEqual({ [a.name]: "present", [b.name]: "present", [c.name]: "present" });
    expect(p.jobs.map((j) => j.status)).toEqual(["create", "create"]);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toHaveLength(2);
    expect(await jobsNamed(j1.name)).toEqual([
      expect.objectContaining({ srcRemoteId: a2.id, dstRemoteId: b2.id, srcPath: j1.srcPath, dstPath: j1.dstPath, enabled: false }),
    ]);
    expect(await jobsNamed(j2.name)).toEqual([
      expect.objectContaining({ srcRemoteId: c2.id, dstRemoteId: a2.id, srcPath: "c-side", dstPath: "a-side", enabled: false }),
    ]);
  });

  it("a remote with a 2048-character prefix (the remotes API's limit) exports, parses and plans as present", async () => {
    const prefix = "p".repeat(2048);
    const r = await addRemote("s3", { ...s3Config(), prefix }, name("long-prefix"));
    const { file: full } = await exportFile();
    const file = only(full, [r.name], []);
    expect(file.remotes).toEqual([{ name: r.name, type: "s3", config: { ...S3_EXPORTED, prefix } }]);
    const p = await okPlan(file);
    expect(p.remotes).toEqual([{ name: r.name, type: "s3", status: "present", config: { ...S3_EXPORTED, prefix } }]);
    const res = await apply(file, p.planHash);
    expect(res.status, res.text).toBe(200);
    // One character more than the API takes is refused.
    const tooLong = await plan(await settingsFile([s3Remote(name("longer"), { prefix: `${prefix}p` })], []));
    expect(tooLong.status).toBe(400);
    expect(tooLong.json.error.message).toMatch(/^remotes\[0\]\.config values must be strings of at most 2048 /);
  });

  it("an export imported into the deployment it came from creates nothing: every job is already_there", async () => {
    const a = await addS3();
    const b = await addS3();
    const j1 = await addJob(a.id, b.id);
    const j2 = await addJob(b.id, a.id, { srcPath: "b-side", dstPath: "a-side", mirror: true });
    const { file: full } = await exportFile();
    const p = await okPlan(only(full, [a.name, b.name], [j1.name, j2.name]));
    expect(p.remotes.map((r) => r.status)).toEqual(["present", "present"]);
    expect(p.jobs.map((j) => j.status)).toEqual(["already_there", "already_there"]);
    expect(p.create).toBe(0);

    // The whole export too: every job is already there, or named twice in this deployment.
    const whole = await okPlan(full);
    expect(whole.create).toBe(0);
    for (const j of whole.jobs) {
      expect(j.status === "already_there" || (j.status === "invalid" && j.reason === DUPLICATE_JOB_NAME), JSON.stringify(j)).toBe(true);
    }
    expect(whole.remotes.every((r) => r.status === "present")).toBe(true);
    const res = await apply(full, whole.planHash);
    expect(res.status, res.text).toBe(200);
    expect(res.json.created).toEqual([]);
  });
});

// --------------------------------------------------------------------------- plan binding

describe("apply is bound to the plan", () => {
  it("two applies of one plan at the same time create each job once; the other reports name_taken", async () => {
    const a = await addS3();
    const b = await addS3();
    const names = Array.from({ length: 3 }, () => name("race"));
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name)],
      names.map((n, i) => fileJob(n, a.name, b.name, { srcPath: `race-${i}` })),
    );
    const p = await okPlan(file);
    expect(p.create).toBe(3);
    const results = await Promise.all([apply(file, p.planHash), apply(file, p.planHash)]);
    for (const n of names) expect(await jobsNamed(n), n).toHaveLength(1);
    const done = results.filter((r) => r.status === 200);
    expect(done.length).toBeGreaterThan(0);
    expect(done.flatMap((r) => r.json.created.map((c) => c.name)).sort()).toEqual([...names].sort());
    for (const r of results) {
      if (r.status === 200) {
        // What this apply did not create, the other one did: name_taken, never a second copy.
        for (const skipped of r.json.skipped) expect(skipped).toMatchObject({ status: "name_taken", reason: "another job already has this name" });
      } else {
        // Or it planned after the other had finished: the statuses changed.
        expect(r.status, r.text).toBe(409);
        expect(r.json.error.code).toBe("import_changed");
      }
    }
  });

  it("insertJobIfNameFree: of two inserts racing on one name, exactly one lands, audited once", async () => {
    const a = await addS3();
    const b = await addS3();
    const now = Date.now();
    const base: Omit<Job, "id"> = {
      name: name("race-db"),
      srcRemoteId: a.id,
      srcPath: "photos",
      dstRemoteId: b.id,
      dstPath: "backup/photos",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: null,
      enabled: false,
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
      notifyOnSuccess: false,
      createdBy: ACTOR,
      createdAt: now,
      updatedAt: now,
    };
    const jobs: Job[] = [{ id: crypto.randomUUID(), ...base }, { id: crypto.randomUUID(), ...base }];
    const landed = await Promise.all(jobs.map((j) => insertJobIfNameFree(env.DB, j)));
    expect([...landed].sort()).toEqual([false, true]);
    expect(await jobsNamed(base.name)).toEqual([expect.objectContaining({ id: jobs[landed.indexOf(true)]!.id })]);
    for (const [i, j] of jobs.entries()) {
      expect(await count("SELECT COUNT(*) AS n FROM audit WHERE action = 'job.create' AND target = ?", j.id)).toBe(landed[i] ? 1 : 0);
    }
  });

  it("(D1 hooks) a job of the same name inserted between the plan check and the insert: apply reports it name_taken and creates nothing", async () => {
    const a = await addS3();
    const b = await addS3();
    const jobName = name("late");
    const file = await settingsFile([s3Remote(a.name), s3Remote(b.name)], [fileJob(jobName, a.name, b.name)]);
    const p = await okPlan(file);
    expect(p.create).toBe(1);
    const now = Date.now();
    const other: Job = {
      id: crypto.randomUUID(),
      name: jobName,
      srcRemoteId: a.id,
      srcPath: "elsewhere",
      dstRemoteId: b.id,
      dstPath: "backup/elsewhere",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: null,
      enabled: false,
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
      notifyOnSuccess: false,
      createdBy: ACTOR,
      createdAt: now,
      updatedAt: now,
    };
    let raced = false;
    // The apply's only batch is the insert (insertJobIfNameFree): the other job lands just before it.
    const db = hookedDb(env.DB, {
      beforeBatch: async () => {
        if (raced) return;
        raced = true;
        expect(await insertJobIfNameFree(env.DB, other)).toBe(true);
      },
    });
    const res = await rawPost("/api/settings/import/apply", JSON.stringify({ file, planHash: p.planHash }), {}, db);
    expect(raced).toBe(true);
    expect(res.status).toBe(200);
    const result = res.json as unknown as ApplyResult;
    expect(result.created).toEqual([]);
    expect(result.skipped).toEqual([{ index: 0, name: jobName, status: "name_taken", reason: NAME_TAKEN }]);
    expect((await jobsNamed(jobName)).map((j) => j.id)).toEqual([other.id]);
  });

  it("apply with a stale planHash → 409 import_changed and nothing is created", async () => {
    const a = name("stale-a");
    const b = name("stale-b");
    const jobName = name("job");
    const file = await settingsFile([s3Remote(a), s3Remote(b)], [fileJob(jobName, a, b)]);
    const p = await okPlan(file);
    await addS3(a);
    await addS3(b);
    const res = await apply(file, p.planHash);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("import_changed");
    expect(await jobsNamed(jobName)).toEqual([]);
    // A malformed hash is refused before anything else.
    for (const planHash of [undefined, "", "abc", "g".repeat(64), 42]) {
      const malformed = await apply(file, planHash);
      expect(malformed.status).toBe(400);
      expect(malformed.json.error.code).toBe("invalid_plan_hash");
    }
  });

  it("a plan whose statuses changed but whose create count did not (one job became name_taken, another became creatable) is refused by the hash", async () => {
    const a = await addS3();
    const b = await addS3();
    const later = name("later");
    const j1 = name("job");
    const j2 = name("job");
    const file = await settingsFile(
      [s3Remote(a.name), s3Remote(b.name), s3Remote(later)],
      [fileJob(j1, a.name, b.name), fileJob(j2, a.name, later, { dstPath: "later-side" })],
    );
    const first = await okPlan(file);
    expect(first.jobs.map((j) => j.status)).toEqual(["create", "blocked_remote"]);

    await addJob(a.id, b.id, { name: j1, srcPath: "something-else" });
    await addS3(later);
    const second = await okPlan(file);
    expect(second.jobs.map((j) => j.status)).toEqual(["name_taken", "create"]);
    expect(second.create).toBe(first.create);
    expect(second.planHash).not.toBe(first.planHash);

    const res = await apply(file, first.planHash);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("import_changed");
    expect(await jobsNamed(j2)).toEqual([]);
    expect(await jobsNamed(j1)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------- file checks

describe("the settings file is checked", () => {
  it("version 2, a missing format, 1001 jobs, a job with an unknown transform → 400 invalid_settings_file naming the field", async () => {
    const rn = name("checked");
    const base = await settingsFile([s3Remote(rn)], []);
    const { format: _format, ...noFormat } = base;
    const cases: [unknown, RegExp][] = [
      [{ ...base, version: 2 }, /^version /],
      [noFormat, /^format /],
      [{ ...base, jobs: Array.from({ length: 1001 }, (_, i) => fileJob(`j${i}`, rn, rn)) }, /^jobs .*1000/],
      [{ ...base, jobs: [{ ...fileJob("j", rn, rn), transform: "rot13" }] }, /^jobs\[0\]\.transform /],
      [{ ...base, jobs: [fileJob("j", rn, name("unlisted"))] }, /^jobs\[0\]\.dstRemote /],
      [{ ...base, remotes: [s3Remote(rn), s3Remote(rn)] }, /^remotes\[1\]\.name /],
      [{ ...base, remotes: [{ name: rn, type: "ftp", config: null }] }, /^remotes\[0\]\.type /],
      [null, /settings file/],
    ];
    for (const [file, message] of cases) {
      for (const res of [await plan(file), await apply(file, "0".repeat(64))]) {
        expect(res.status, res.text).toBe(400);
        expect(res.json.error.code).toBe("invalid_settings_file");
        expect(res.json.error.message).toMatch(message);
        expect(res.text).not.toContain("rot13");
      }
    }
  });

  it("a file with the former format id is read like one with the current id", async () => {
    const a = await addS3();
    const missing = name("legacy-missing");
    const file = await settingsFile([s3Remote(a.name), s3Remote(missing)], [fileJob(name("job"), a.name, missing)]);
    const current = await plan({ ...file, format: SETTINGS_FORMAT });
    const legacy = await plan({ ...file, format: LEGACY_SETTINGS_FORMAT });
    expect(current.status, current.text).toBe(200);
    expect(legacy.status, legacy.text).toBe(current.status);
    expect(legacy.json).toEqual(current.json);
    // Read under the former id, the file is the current one: the format it carries on is the new id.
    expect(parseSettingsFile({ ...file, format: LEGACY_SETTINGS_FORMAT }).format).toBe(SETTINGS_FORMAT);
  });

  it("any other format id is refused", async () => {
    expect(SETTINGS_FORMAT).toBe("storagerelay-settings");
    expect(LEGACY_SETTINGS_FORMAT).toBe("edgecrypt-sync-settings");
    const base = await settingsFile([s3Remote(name("other-format"))], []);
    const { format: _format, ...noFormat } = base;
    const files: unknown[] = [{ ...base, format: "edgecrypt-sync" }, { ...base, format: "storagerelay" }, { ...base, format: "" }, noFormat];
    for (const file of files) {
      for (const res of [await plan(file), await apply(file, "0".repeat(64))]) {
        expect(res.status, res.text).toBe(400);
        expect(res.json.error.code).toBe("invalid_settings_file");
        expect(res.json.error.message).toBe("format must be storagerelay-settings");
      }
    }
  });

  it("a file that carries a secret field anyway is accepted and the secret is ignored and never stored", async () => {
    const SECRET = "t4-file-secret-NeverStore";
    const keys = await getAppKeys(env);
    const a = await addS3();
    const missing = name("with-secret");
    const jobName = name("job");
    const exported = withoutSecrets("s3", publicConfig(await loadRemote(env.DB, keys, a.id)));
    const typed = await settingsFile(
      [
        { name: a.name, type: "s3", config: { ...exported, secretAccessKey: SECRET } },
        { name: missing, type: "s3", config: { bucket: "t4-b", secretAccessKey: SECRET } },
      ],
      [fileJob(jobName, a.name, a.name, { dstPath: "elsewhere" })],
    );
    const file = { ...typed, jobs: typed.jobs.map((j) => ({ ...j, password: SECRET })) };

    const planned = await plan(file);
    expect(planned.status, planned.text).toBe(200);
    expect(planned.text).not.toContain(SECRET);
    // The secret is not compared: the remote is present.
    expect(planned.json.remotes).toEqual([
      { name: a.name, type: "s3", status: "present", config: exported },
      { name: missing, type: "s3", status: "missing", config: { bucket: "t4-b" } },
    ]);
    const applied = await apply(file, planned.json.planHash);
    expect(applied.status, applied.text).toBe(200);
    expect(applied.text).not.toContain(SECRET);
    expect(applied.json.created).toHaveLength(1);

    expect((await loadRemote(env.DB, keys, a.id)).config).toMatchObject({ secretAccessKey: S3_SECRET });
    expect(await count("SELECT COUNT(*) AS n FROM remotes WHERE name = ?", missing)).toBe(0);
    const like = `%${SECRET}%`;
    expect(
      await count(
        `SELECT COUNT(*) AS n FROM jobs WHERE name LIKE ?1 OR src_path LIKE ?1 OR dst_path LIKE ?1
           OR include_glob LIKE ?1 OR exclude_glob LIKE ?1`,
        like,
      ),
    ).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM audit WHERE target LIKE ?1 OR action LIKE ?1", like)).toBe(0);
  });

  it("hostile files: 201 remotes, a nested config value and a __proto__ config field are refused; a __proto__ job field is ignored", async () => {
    const rn = name("hostile");
    const base = await settingsFile([s3Remote(rn)], []);
    const cases: [unknown, RegExp][] = [
      [{ ...base, remotes: Array.from({ length: 201 }, (_, i) => s3Remote(`${rn} ${i}`)) }, /^remotes must hold at most 200 /],
      [{ ...base, remotes: [s3Remote(rn, { bucket: { nested: true } })] }, /^remotes\[0\]\.config values /],
      [
        { ...base, remotes: [{ name: rn, type: "s3", config: JSON.parse('{"bucket":"b","__proto__":"x"}') as Record<string, unknown> }] },
        /^remotes\[0\]\.config must not have a field named __proto__$/,
      ],
    ];
    for (const [file, message] of cases) {
      const res = await plan(file);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error.code).toBe("invalid_settings_file");
      expect(res.json.error.message).toMatch(message);
    }

    // In a job, __proto__ is an unknown field like any other: dropped, nothing inherits from it.
    const a = await addS3();
    const jobName = name("proto");
    const typed = await settingsFile([s3Remote(a.name)], [fileJob(jobName, a.name, a.name, { dstPath: "proto-dst" })]);
    const hostileJob: unknown = JSON.parse(JSON.stringify(typed.jobs[0]).replace(/^\{/, '{"__proto__":{"mirror":true,"enabled":true,"name":"x"},'));
    const result = await okApply({ ...typed, jobs: [hostileJob] });
    expect(result.created).toEqual([{ index: 0, id: expect.any(String), name: jobName }]);
    expect(await jobsNamed(jobName)).toEqual([expect.objectContaining({ mirror: false, enabled: false, dstPath: "proto-dst" })]);
    expect(({} as Record<string, unknown>).mirror).toBeUndefined();
  });

  it("a file nested too deeply to stringify is 400 invalid_settings_file, not 500 (plan and apply)", async () => {
    const depth = 100_000; // 200 KB of brackets: under the body limit, JSON.parse takes it
    const deep = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    const inConfig = `{"format":"${SETTINGS_FORMAT}","version":1,"remotes":[{"name":"x","type":"s3","config":{"bucket":${deep}}}],"jobs":[]}`;
    for (const [path, body] of [
      ["/api/settings/import/plan", `{"file":${deep}}`],
      ["/api/settings/import/plan", `{"file":${inConfig}}`],
      ["/api/settings/import/apply", `{"planHash":"${"0".repeat(64)}","file":${deep}}`],
    ] as const) {
      const res = await rawPost(path, body);
      expect(res.status, path).toBe(400);
      expect(res.json.error.code, path).toBe("invalid_settings_file");
    }
  });

  it("a compact file of exactly 1 MiB is accepted; one byte more is 413", async () => {
    const exact = await fileOfExactly(MAX_SETTINGS_BYTES);
    expect(sizeOf(exact)).toBe(MAX_SETTINGS_BYTES);
    const p = await okPlan(exact);
    expect(p.remotes.every((r) => r.status === "missing")).toBe(true);
    // One more character in the last value: one byte over (the size is checked before the fields).
    const over = structuredClone(exact);
    const last = over.remotes.at(-1)!.config!;
    const lastKey = Object.keys(last).at(-1)!;
    last[lastKey] = `${last[lastKey] as string}x`;
    expect(sizeOf(over)).toBe(MAX_SETTINGS_BYTES + 1);
    const res = await plan(over);
    expect(res.status).toBe(413);
    expect(res.json.error.code).toBe("too_large");
  });

  it("the body limit holds by the declared length and by the bytes counted while reading", async () => {
    const limit = MAX_SETTINGS_BYTES + 4096;
    // Declared too long: refused before the (short) body is read.
    const short = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
        controller.close();
      },
    });
    const declared = await rawPost("/api/settings/import/plan", short, { "content-length": String(limit + 1) });
    expect(declared.status).toBe(413);
    expect(declared.json.error.code).toBe("too_large");
    // No length declared: refused once the count passes the limit.
    const CHUNK = 64 * 1024;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent > limit) {
          controller.close();
          return;
        }
        sent += CHUNK;
        controller.enqueue(new Uint8Array(CHUNK).fill(0x20));
      },
    });
    const streamed = await rawPost("/api/settings/import/plan", stream);
    expect(streamed.status).toBe(413);
    expect(streamed.json.error.code).toBe("too_large");
  });

  it("a body over 1 MiB → 413", async () => {
    const pad = "x".repeat(MAX_SETTINGS_BYTES);
    for (const res of [
      await api<ErrorBody>("POST", "/api/settings/import/plan", { file: { pad } }),
      await api<ErrorBody>("POST", "/api/settings/import/apply", { file: { pad }, planHash: "0".repeat(64) }),
    ]) {
      expect(res.status).toBe(413);
      expect(res.json.error.code).toBe("too_large");
    }
  });
});

describe("a stored remote of a type this build does not know", () => {
  /** A remote row as a newer build writes it (its sealed config names the same type). */
  async function insertForeign(type: string): Promise<{ id: string; name: string }> {
    const id = crypto.randomUUID();
    const remoteName = name(type);
    const now = Date.now();
    const keys = await getAppKeys(env);
    const sealed = await seal(keys.credentialKey, { type, config: { clientId: "t4-foreign" } }, `remote:${id}`);
    await env.DB.prepare(
      "INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, remoteName, type, sealed, ACTOR, now, now)
      .run();
    return { id, name: remoteName };
  }

  it("the export leaves out the remote and every job that uses it, names them in warnings, and the file imports", async () => {
    const a = await addS3();
    const b = await addS3();
    const keptJob = await addJob(a.id, b.id);
    const foreign = await insertForeign("ftpx");
    // Jobs on it as a newer build made them (this build's job validation does not know the type).
    const fromIt = name("job-from");
    const toIt = name("job-to");
    const now = Date.now();
    const jobIds = [crypto.randomUUID(), crypto.randomUUID()];
    try {
      await env.DB.batch(
        [
          [jobIds[0]!, fromIt, foreign.id, a.id],
          [jobIds[1]!, toIt, a.id, foreign.id],
        ].map(([id, jobName, src, dst]) =>
          env.DB.prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
               created_by, created_at, updated_at) VALUES (?, ?, ?, '', ?, '', 'plain', 'migrate', ?, ?, ?)`,
          ).bind(id, jobName, src, dst, ACTOR, now, now),
        ),
      );

      const { file, text } = await exportFile();
      expect(text).not.toContain("t4-foreign");
      expect(file.remotes.some((r) => r.name === foreign.name)).toBe(false);
      expect(file.remotes.some((r) => r.type === "ftpx")).toBe(false);
      expect(file.jobs.map((j) => j.name)).not.toContain(fromIt);
      expect(file.jobs.map((j) => j.name)).not.toContain(toIt);
      expect(file.remotes.find((r) => r.name === a.name)).toEqual({ name: a.name, type: "s3", config: S3_EXPORTED });
      expect(file.jobs.find((j) => j.name === keptJob.name)).toMatchObject({ srcRemote: a.name, dstRemote: b.name });
      expect(file.warnings).toEqual(
        expect.arrayContaining([
          `remote ${foreign.name}: left out, because this app does not know its type (ftpx)`,
          `job ${fromIt}: left out, because it uses remote ${foreign.name}, which was left out`,
          `job ${toIt}: left out, because it uses remote ${foreign.name}, which was left out`,
        ]),
      );

      // The file imports: it parses, plans and applies (its jobs are here already).
      expect(parseSettingsFile(JSON.parse(text))).toMatchObject({ warnings: file.warnings });
      const p = await okPlan(file);
      expect(p.jobs.find((j) => j.name === keptJob.name)?.status).toBe("already_there");
      const res = await apply(file, p.planHash);
      expect(res.status, res.text).toBe(200);

      // A file naming it: matched by name, of another type (present_differs), without reading it.
      const named = await okPlan(await settingsFile([s3Remote(a.name), s3Remote(foreign.name)], []));
      expect(statusByName(named)).toEqual({ [a.name]: "present", [foreign.name]: "present_differs" });
    } finally {
      for (const id of jobIds) await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(id).run();
      await deleteRemote(env.DB, foreign.id, ACTOR);
    }
  });
});
