// Plan 3D Task 11: browse, download and verify on every remote type, one parametrised suite.
//
// For every type the registry knows, a stored remote on that type's fake is the destination of an
// encrypt job (names encrypted) whose source is an S3 remote; the backup is made by an ordinary
// run ("Run now"). Browse, download and verify then work from stored ids only, as the app does:
// `/api/browse/*` with the job's or the remote's id, `POST /api/jobs/:id/verify` for a verify run
// (driven to its end with `introspectWorkflow`, sleeps and retry delays disabled), and the run's
// findings through `GET /api/runs/:id/items`. Every provider is built by `providerFor` inside the
// Worker; this file builds providers of its own only to seed or damage objects ("writers").
//
// How each type's remote is made (as test/worker/workflow/cloud-providers.test.ts and
// sftp-run.test.ts make them): S3 and WebDAV through `POST /api/remotes` on the routed fakes; SFTP
// through `POST /api/remotes` on a tagged listener of the test server (its connections are this
// remote's alone), over a root folder made by `privateSftp` (test/worker/engine/helpers.ts, whose
// provider is this file's SFTP writer; `closeSftpProviders` after each test, `cleanUpSftp` after
// all); Google Drive, OneDrive and Dropbox through the OAuth flow (`connect` of
// test/worker/api/oauth-flow.ts); pCloud through its own flow (`connectPcloud`, the routed US
// account; pCloud plan Task 9).
//
// The routed fakes are shared with other test files: every S3 object here is under BUCKET, every
// WebDAV node under DAV_DIR, every Drive, OneDrive, Dropbox and pCloud path under TOP, every SFTP
// folder under a `privateSftp` root, and every OAuth remote has its own client id; all of them are
// reset after the file, and each pCloud remote's token is reset too (its faults and its upload
// sessions on the routed pair). On the routed pCloud pair a test reads only its own folder's
// dump (`/__dump?prefix=`), never an unscoped one, `readCalls`, `maxReadsInFlight` or
// `pendingSessions()`: those hold every test file's calls (test/fakes/fake-pcloud.ts);
// test/worker/workflow/pcloud-run.test.ts counts sessions and reads on private fakes.
//
// This file adds no product code: a failure here is a bug in a provider's `list`, `stat` or
// `read`, or in Plan 3D's use of them, and goes back to the owning task.
import { HEADER_LENGTH } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { getEntry, type IndexEntry } from "../../src/db/index-entries.js";
import { loadRemote, providerFor } from "../../src/db/remotes.js";
import { getRun, type Run, type VerifyMode } from "../../src/db/runs.js";
import { contentDisposition } from "../../src/engine/browse.js";
import { FINDING_TEXT } from "../../src/engine/verify.js";
import { SECRET_FIELDS, staticCapabilitiesOf, type RemoteType } from "../../src/providers/registry.js";
import { createS3Provider } from "../../src/providers/s3.js";
import { closeProviders } from "../../src/providers/scope.js";
import type { Provider, ReadOptions } from "../../src/providers/types.js";
import { createWebdavProvider } from "../../src/providers/webdav.js";
import { getAppKeys } from "../../src/secrets.js";
import { __testing } from "../../src/workflows/transfer-run.js";
import { accessToken } from "./access-token.js";
import {
  APP,
  DRIVE,
  DROPBOX_API,
  GRAPH,
  PCLOUD_ORIGIN,
  api,
  connect,
  connectPcloud,
  oauthFake,
  pcloudFake,
  resetClients,
  storedTokens,
  unique,
  type OAuthKind,
  type PcloudKind,
} from "./api/oauth-flow.js";
import { cleanUpSftp, closeSftpProviders, privateSftp, type SftpLogEntry } from "./engine/helpers.js";
import { b64, controlPost, driveMutate, readAll, sha256Hex, streamOf, testBytes, wrap } from "./provider-helpers.js";
import { sftpTestListener } from "./sftp-dial.js";

const MiB = 1024 * 1024;
/** Whole runs on five types: the timeout of cloud-providers.test.ts. */
const LONG = { timeout: 180_000 };
const noSleep = { sleep: async () => {} };
const RUN = crypto.randomUUID().slice(0, 8);

const S3 = "https://s3.fake.test";
const BUCKET = "t3d11-read";
const DAV = "https://dav.fake.test";
const DAV_DIR = "t3d11-read";
/** Every Drive and OneDrive path of this file is under this top-level folder. */
const TOP = `t3d11-${RUN}`;
const SFTP_CONTROL = "http://sftp.fake.test";
/** The fake's password account (test/fakes/fake-sftp.ts; that module is Node-only). */
const SFTP_USER = "test";
const SFTP_PASSWORD = "test-password";
const WRONG_PASSWORD = "wrong-password";
const DOC = "application/vnd.google-apps.document";
const DST_REFUSED = "destination refused access — reconnect the remote";

/**
 * Types that cannot run here, with the reason (they go to the real-account checks of Task 12).
 * None today: Dropbox runs since its plan's Task 9, pCloud since its plan's Task 9.
 */
const SKIPPED: Readonly<Partial<Record<RemoteType, string>>> = {};

/** Every type the registry knows (SECRET_FIELDS has a row per RemoteType). */
const REGISTRY_TYPES = Object.keys(SECRET_FIELDS);

/** Types whose fixture was built (remote stored, backup made): read by the last test. */
const covered = new Set<string>();

// ------------------------------------------------------------------------------------ helpers

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  const text = await r.text();
  if (r.status !== 200) throw new Error(`${url}: ${r.status} ${text}`);
  return JSON.parse(text) as T;
}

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

// ------------------------------------------------------------------------------------ sides

interface SftpStats {
  openConnections: number;
  openHandles: number;
}

/** The stored SFTP remote's own listener: its connections only. */
interface SftpListener {
  tag: string;
  config: Record<string, unknown>;
  log(since?: number): Promise<SftpLogEntry[]>;
  stats(): Promise<SftpStats>;
}

/** A stored remote of one type on its fake. */
interface Side {
  type: RemoteType;
  id: string;
  name: string;
  /** The folder under the remote's root this file's jobs use ("" when the remote is this file's alone). */
  base: string;
  /** A provider of this file's own on the same storage, to seed or damage objects. */
  writer(): Promise<Provider>;
  /** The fake's contents under this side. */
  dump(): Promise<unknown>;
  /** Upload sessions the fake still holds under this side (none for WebDAV and SFTP). */
  sessions(): Promise<unknown[]>;
  sftp?: SftpListener;
}

/** `rel` under the side's base folder. */
const at = (side: Side, rel: string) => (side.base === "" ? rel : `${side.base}/${rel}`);

async function storeRemote(type: RemoteType, label: string, config: Record<string, unknown>): Promise<{ id: string; name: string }> {
  const name = `t3d11 ${type} ${unique(label)}`;
  const res = await api<{ id: string }>("POST", "/api/remotes", { name, type, config });
  expect(res.status, res.text).toBe(201);
  return { id: res.json.id, name };
}

async function s3Side(label: string): Promise<Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t3d11-AK",
    secretAccessKey: "t3d11-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: false,
  };
  const { id, name } = await storeRemote("s3", label, config);
  const provider = createS3Provider(config, { retry: noSleep });
  const dump = () => getJson<{ objects: unknown[]; uploads: unknown[] }>(`${S3}/__dump?prefix=${encodeURIComponent(`/${BUCKET}/${prefix}/`)}`);
  return { type: "s3", id, name, base: "", writer: async () => provider, dump, sessions: async () => (await dump()).uploads };
}

async function webdavSide(label: string): Promise<Side> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`${DAV_DIR}/${root}`);
  const baseUrl = `${DAV}/dav/${DAV_DIR}/${root}/`;
  const { id, name } = await storeRemote("webdav", label, { baseUrl, ...creds });
  const provider = createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep });
  const dump = () => getJson<{ objects: unknown[]; uploads: unknown[] }>(`${DAV}/__dump?prefix=${encodeURIComponent(`/dav/${DAV_DIR}/${root}/`)}`);
  return { type: "webdav", id, name, base: "", writer: async () => provider, dump, sessions: async () => (await dump()).uploads };
}

/** Tags of the listeners this file opened for stored SFTP remotes (closed after the file). */
const sftpTags: string[] = [];

async function sftpGet<T>(endpointAndQuery: string): Promise<T> {
  return getJson<T>(`${SFTP_CONTROL}/main/${endpointAndQuery}`);
}

async function sftpSide(label: string): Promise<Side> {
  // The root (and the writer over a listener of its own) from privateSftp; the stored remote on a
  // second tagged listener, so its log and counts hold only what the Worker did.
  const priv = await privateSftp(`t3d11-${label}`);
  const target = await sftpTestListener("main");
  sftpTags.push(target.tag);
  const config = {
    host: target.host,
    port: target.port,
    username: SFTP_USER,
    auth: "password",
    password: SFTP_PASSWORD,
    root: priv.root,
    hostKeySha256: env.TEST_SFTP.servers.main.hostKeySha256,
  };
  const { id, name } = await storeRemote("sftp", label, config);
  const q = encodeURIComponent(target.tag);
  return {
    type: "sftp",
    id,
    name,
    base: "",
    writer: async () => priv.provider,
    dump: () => priv.dump(),
    sessions: async () => [],
    sftp: {
      tag: target.tag,
      config,
      log: (since = 0) => sftpGet<SftpLogEntry[]>(`__log?tag=${q}&since=${since}`),
      stats: () => sftpGet<SftpStats>(`__stats?tag=${q}`),
    },
  };
}

/** The routed fake of each OAuth type (vitest.worker.config.ts). */
function fakeOrigin(type: OAuthKind): string {
  switch (type) {
    case "gdrive":
      return DRIVE;
    case "onedrive":
      return GRAPH;
    case "dropbox":
      return DROPBOX_API;
  }
}

async function oauthSide(type: OAuthKind, label: string): Promise<Side> {
  const remote = await connect(type, `t3d11-${label}`);
  const base = `${TOP}/${unique(label)}`;
  const raw = () => getJson<{ sessions: unknown[]; cursors?: unknown }>(`${fakeOrigin(type)}/__dump?prefix=${encodeURIComponent(`/${base}/`)}`);
  // The Dropbox fake's dump also counts the folder cursors its listings made: every browse and
  // verify lists, so the count is left out of what "unchanged" compares (the items, their revs
  // and the sessions stay in).
  const dump = async () => {
    const { cursors: _cursors, ...rest } = await raw();
    return rest;
  };
  return {
    type,
    id: remote.id,
    name: remote.name,
    base,
    writer: async () => providerFor(env.DB, await getAppKeys(env), remote.id),
    dump,
    // Dropbox: with a prefix the dump lists only the sessions committed under it (an unfinished
    // session has no path yet), so this check cannot fail for Dropbox, as for WebDAV and SFTP;
    // test/worker/workflow/dropbox-run.test.ts counts the unfinished ones on a private fake.
    sessions: async () => (await raw()).sessions,
  };
}

/** The token of every pCloud remote this file connected, and its region: reset on the routed pair after the file. */
const pcloudTokens: { region: PcloudKind; token: string }[] = [];

/**
 * A pCloud remote connected through its own flow on the routed US account, its folder under TOP.
 * The dump is the folder's items and how many deleted items the trash holds under it (a number,
 * so `dumpPaths` never takes a deleted copy for a stored one); never the recorded requests, which
 * every browse and verify adds to. `sessions` cannot see an upload session on the routed pair (a
 * session names no path, so a prefixed dump does not show it): it answers [] as WebDAV's does,
 * and test/worker/workflow/pcloud-run.test.ts counts sessions on private fakes.
 */
async function pcloudSide(label: string): Promise<Side> {
  const region: PcloudKind = "us";
  const remote = await connectPcloud(`t3d11-${label}`, { region });
  const tokens = await storedTokens(remote.id);
  expect(tokens, "the pCloud remote's token").not.toBeNull();
  pcloudTokens.push({ region, token: tokens!.accessToken });
  const base = `${TOP}/${unique(label)}`;
  const dump = async () => {
    const d = await getJson<{ items: unknown[]; trash: unknown[] }>(`${PCLOUD_ORIGIN[region]}/__dump?prefix=${encodeURIComponent(`/${base}/`)}`);
    return { items: d.items, trashed: d.trash.length };
  };
  return {
    type: "pcloud",
    id: remote.id,
    name: remote.name,
    base,
    writer: async () => providerFor(env.DB, await getAppKeys(env), remote.id),
    dump,
    sessions: async () => [],
  };
}

/** One factory per RemoteType: the compiler holds this table to the registry's union. */
const SIDES: Record<RemoteType, (label: string) => Promise<Side>> = {
  s3: s3Side,
  webdav: webdavSide,
  sftp: sftpSide,
  gdrive: (label) => oauthSide("gdrive", label),
  onedrive: (label) => oauthSide("onedrive", label),
  dropbox: (label) => oauthSide("dropbox", label),
  pcloud: pcloudSide,
};

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: `t3d11 job ${unique("job")}`,
    kind: "backup",
    concurrency: 2,
    srcPath: "in",
    ...fields,
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

interface Finished {
  runId: string;
  run: Run;
  outputs: { status: string; continuedAs?: string }[];
}

/** The instance's output, copied: the RPC result it came in is disposed (workerd warns otherwise). */
async function outputOf(instance: { getOutput(): Promise<unknown> }): Promise<Finished["outputs"][number]> {
  const raw = (await instance.getOutput()) as Finished["outputs"][number];
  const out = { ...raw };
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined) (raw as unknown as Record<symbol, (() => void) | undefined>)[dispose]?.();
  return out;
}

/** Starts a run with `start` (answers its id), then waits for every Workflow instance it uses. */
async function drive(start: () => Promise<string>): Promise<Finished> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const runId = await start();
    const outputs: Finished["outputs"] = [];
    for (let n = 0; ; n++) {
      const instance = (await intro.get())[n];
      expect(instance, `instance ${n}`).toBeDefined();
      await instance!.waitForStatus("complete");
      const out = await outputOf(instance!);
      outputs.push(out);
      if (out.continuedAs === undefined) break;
    }
    const run = await getRun(env.DB, runId);
    expect(run).not.toBeNull();
    return { runId, run: run!, outputs };
  } finally {
    await intro.dispose();
  }
}

/** "Run now" through the API. */
const transferRun = (jobId: string) =>
  drive(async () => {
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(res.status, res.text).toBe(202);
    return res.json.runId;
  });

/** A verify run through the API (`POST /api/jobs/:id/verify` → 202 { runId }). */
const verifyRun = (jobId: string, mode: VerifyMode) =>
  drive(async () => {
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/verify`, { mode });
    expect(res.status, res.text).toBe(202);
    return res.json.runId;
  });

interface ItemView {
  path: string;
  size: number;
  action: string;
  status: string;
  error: string | null;
  versionAt?: number;
}

/** A run's findings as the API shows them (`GET /api/runs/:id/items`, every page by its cursor). */
async function findingsOf(runId: string): Promise<{ path: string; action: string; status: string; error: string | null }[]> {
  const out: ItemView[] = [];
  let cursor: string | undefined;
  for (;;) {
    const q = cursor === undefined ? "" : `?cursor=${cursor}`;
    const r = await api<{ items: ItemView[]; cursor?: string }>("GET", `/api/runs/${runId}/items${q}`);
    expect(r.status, r.text).toBe(200);
    out.push(...r.json.items);
    if (r.json.cursor === undefined) break;
    cursor = r.json.cursor;
  }
  return out.map((i) => ({ path: i.path, action: i.action, status: i.status, error: i.error }));
}

/** The job's index row of `rel`: where the copy is stored and its stored size. */
async function stored(jobId: string, rel: string): Promise<IndexEntry> {
  const e = await getEntry(env.DB, jobId, rel);
  expect(e, rel).not.toBeNull();
  return e!;
}

interface Range {
  start: number;
  end: number;
}

interface DstCalls {
  stats: string[];
  reads: { path: string; range?: Range }[];
  /** `capabilities.rangeRead` of every provider a verify step built. */
  rangeRead: boolean[];
}

/** Records every stat and read a verify step makes on the destination (through `wrapVerifyDst`). */
function recordDst(): DstCalls {
  const rec: DstCalls = { stats: [], reads: [], rangeRead: [] };
  __testing.wrapVerifyDst = (p) => {
    rec.rangeRead.push(p.capabilities.rangeRead);
    return wrap(p, {
      stat: (path: string) => {
        rec.stats.push(path);
        return p.stat(path);
      },
      read: (path: string, range?: Range, opts?: ReadOptions) => {
        rec.reads.push(range === undefined ? { path } : { path, range: { start: range.start, end: range.end } });
        return p.read(path, range, opts);
      },
    });
  };
  return rec;
}

/** A tree under an S3 source's "in/", backed up by an ordinary run to `type`'s "out" folder. */
async function backedUp(
  type: RemoteType,
  label: string,
  files: Readonly<Record<string, Uint8Array>>,
  job: Record<string, unknown>,
): Promise<{ src: Side; dst: Side; job: string; dstPath: string }> {
  const src = await s3Side(`${label}-src`);
  const w = await src.writer();
  for (const [rel, bytes] of Object.entries(files)) await w.write(`in/${rel}`, streamOf(bytes), bytes.length);
  const dst = await SIDES[type](`${label}-dst`);
  const dstPath = at(dst, "out");
  const id = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath, ...job });
  const done = await transferRun(id);
  const n = Object.keys(files).length;
  expect(done.run, done.run.error ?? "").toMatchObject({ status: "succeeded", filesTotal: n, filesDone: n, filesFailed: 0 });
  return { src, dst, job: id, dstPath };
}

// ------------------------------------------------------------------------------------ browse

interface BrowseEntry {
  name: string;
  storedName: string;
  path: string;
  isDir: boolean;
  size: number;
  mtime: number | null;
  nameDecrypted: boolean;
  reserved: boolean;
  exported: boolean;
}

interface Listing {
  root: string;
  segments: { stored: string; name: string; decrypted: boolean }[];
  entries: BrowseEntry[];
  cursor?: string;
}

interface DownloadAnswer {
  ticket: string;
  name: string;
  size: number;
  decrypted: boolean;
  exported: boolean;
}

async function list(body: Record<string, unknown>): Promise<Listing> {
  const r = await api<Listing>("POST", "/api/browse/list", body);
  expect(r.status, r.text).toBe(200);
  return r.json;
}

const shape = (e: BrowseEntry) => [e.name, e.isDir, e.nameDecrypted] as const;

function entryNamed(l: Listing, name: string): BrowseEntry {
  const e = l.entries.find((x) => x.name === name);
  expect(e, name).toBeDefined();
  return e!;
}

/** The ticket request, then the GET, read to its end. */
async function download(body: Record<string, unknown>): Promise<{ answer: DownloadAnswer; headers: Headers; bytes: Uint8Array }> {
  const asked = await api<DownloadAnswer>("POST", "/api/browse/download", body);
  expect(asked.status, asked.text).toBe(200);
  const headers = new Headers({ "Cf-Access-Jwt-Assertion": await accessToken() });
  const res = await exports.default.fetch(new Request(`${APP}/api/browse/download/${asked.json.ticket}`, { method: "GET", headers }));
  expect(res.status).toBe(200);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { answer: asked.json, headers: res.headers, bytes };
}

// ------------------------------------------------------------------------------------ hooks

afterEach(async () => {
  __testing.reset();
  await closeSftpProviders();
});

afterAll(async () => {
  await cleanUpSftp();
  for (const tag of sftpTags.splice(0)) {
    await controlPost(SFTP_CONTROL, "/main/__reset", { tag }).catch(() => undefined);
    await controlPost(SFTP_CONTROL, "/main/__unlisten", { tag }).catch(() => undefined);
  }
  await controlPost(S3, "/__reset", { pathPrefix: `/${BUCKET}/` }).catch(() => undefined);
  await controlPost(DAV, "/__reset", { pathPrefix: `/dav/${DAV_DIR}/` }).catch(() => undefined);
  await controlPost(DRIVE, "/__reset", { pathPrefix: `/${TOP}/` }).catch(() => undefined);
  await controlPost(GRAPH, "/__reset", { pathPrefix: `/${TOP}/` }).catch(() => undefined);
  for (const origin of Object.values(PCLOUD_ORIGIN)) await controlPost(origin, "/__reset", { pathPrefix: `/${TOP}/` }).catch(() => undefined);
  for (const { region, token } of pcloudTokens.splice(0)) await pcloudFake.reset(region, token).catch(() => undefined);
  await resetClients();
});

// ================================================================================== every type

/** The source tree of every type's backup: a folder, and one file of three chunks (2 MiB + 100). */
const FILES: Readonly<Record<string, Uint8Array>> = {
  "a.txt": testBytes(1000, 1101),
  "sub/b.txt": testBytes(300, 1102),
  "big.bin": testBytes(2 * MiB + 100, 1103),
};

/**
 * Every `path` string of a fake's dump (S3/WebDAV objects, SFTP files, Drive files, Graph items).
 * A Drive file in the trash is left out: it is no longer the stored object, and a replaced or
 * re-written copy must not count twice.
 */
function dumpPaths(dump: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(visit);
      return;
    }
    if (typeof v !== "object" || v === null) return;
    const rec = v as Record<string, unknown>;
    if (rec.trashed === true) return;
    if (typeof rec.path === "string") out.push(rec.path);
    for (const child of Object.values(rec)) if (Array.isArray(child)) visit(child);
  };
  visit(dump);
  return out;
}

/** `dump` holds each stored object of the job's FILES exactly once (paths may carry the fake's prefix). */
async function expectHoldsBackup(dump: unknown, jobId: string): Promise<void> {
  const paths = dumpPaths(dump);
  for (const rel of Object.keys(FILES)) {
    const { dstPath } = await stored(jobId, rel);
    const hits = paths.filter((p) => p === dstPath || p.endsWith(`/${dstPath}`));
    expect(hits, `${rel} (${dstPath}) in the dump`).toHaveLength(1);
  }
}

interface Fixture {
  dst: Side;
  job: string;
  dstPath: string;
}

const fixtures = new Map<string, Promise<Fixture>>();

/** The type's backup (built by the first test that needs it, then shared by the type's tests). */
function fixtureOf(type: RemoteType): Promise<Fixture> {
  let f = fixtures.get(type);
  if (f === undefined) {
    f = (async () => {
      const b = await backedUp(type, `fx-${type}`, FILES, { transform: "encrypt", encryptNames: true });
      covered.add(type);
      return { dst: b.dst, job: b.job, dstPath: b.dstPath };
    })();
    fixtures.set(type, f);
  }
  return f;
}

for (const type of REGISTRY_TYPES as RemoteType[]) {
  if (SKIPPED[type] !== undefined || !Object.hasOwn(SIDES, type)) continue; // the last test reports it

  describe(`${type}: browse, download and verify`, LONG, () => {
    it(`${type}: an encrypt job's destination lists with decrypted names`, async () => {
      const f = await fixtureOf(type);
      const root = await list({ jobId: f.job, path: f.dstPath });
      expect(root.root).toBe(f.dstPath);
      expect(root.entries.map(shape)).toEqual([
        ["sub", true, true],
        ["a.txt", false, true],
        ["big.bin", false, true],
      ]);
      for (const e of root.entries) {
        expect(e.storedName, e.name).not.toBe(e.name);
        expect(e.exported, e.name).toBe(false);
        expect(e.reserved, e.name).toBe(false);
      }
      // The entries carry the stored paths the index holds (what the client sends back).
      expect(entryNamed(root, "a.txt").path).toBe((await stored(f.job, "a.txt")).dstPath);
      expect(entryNamed(root, "big.bin").path).toBe((await stored(f.job, "big.bin")).dstPath);

      // The same folder by the remote's id lists the same.
      const byRemote = await list({ remoteId: f.dst.id, path: f.dstPath });
      expect(byRemote.entries.map((e) => [...shape(e), e.path])).toEqual(root.entries.map((e) => [...shape(e), e.path]));

      const sub = await list({ jobId: f.job, path: entryNamed(root, "sub").path });
      expect(sub.entries.map(shape)).toEqual([["b.txt", false, true]]);
      expect(sub.segments.at(-1)).toMatchObject({ name: "sub", decrypted: true });
      expect(entryNamed(sub, "b.txt").path).toBe((await stored(f.job, "sub/b.txt")).dstPath);
    });

    it(`${type}: a file downloads decrypted and byte-identical to the source`, async () => {
      const f = await fixtureOf(type);
      for (const [rel, plain] of Object.entries(FILES)) {
        const { dstPath } = await stored(f.job, rel);
        const got = await download({ jobId: f.job, path: dstPath });
        const name = basename(rel);
        expect(got.answer, rel).toMatchObject({ name, size: plain.length, decrypted: true, exported: false });
        expect(got.headers.get("content-length"), rel).toBe(String(plain.length));
        expect(got.headers.get("content-type"), rel).toBe("application/octet-stream");
        expect(got.headers.get("content-disposition"), rel).toBe(contentDisposition(name));
        expect(got.bytes.length, rel).toBe(plain.length);
        expect(await sha256Hex(got.bytes), rel).toBe(await sha256Hex(plain));
      }
      // By the remote's id too.
      const a = await stored(f.job, "a.txt");
      const byRemote = await download({ remoteId: f.dst.id, path: a.dstPath });
      expect(byRemote.answer).toMatchObject({ name: "a.txt", decrypted: true });
      expect(byRemote.bytes).toEqual(FILES["a.txt"]);

      // As stored: the ciphertext, exactly the object's bytes, never decrypted.
      const asStored = await download({ jobId: f.job, path: a.dstPath, asStored: true });
      expect(asStored.answer).toMatchObject({ size: a.dstSize, decrypted: false, exported: false });
      expect(asStored.headers.get("content-length")).toBe(String(a.dstSize));
      const w = await f.dst.writer();
      try {
        expect(asStored.bytes).toEqual(await readAll(w, a.dstPath));
      } finally {
        await closeProviders(w);
      }
    });

    it(`${type}: quick and full verify of a clean backup find nothing, and a flipped byte is found by full`, async () => {
      const f = await fixtureOf(type);
      for (const mode of ["quick", "full"] as const) {
        const clean = await verifyRun(f.job, mode);
        expect(clean.outputs.at(-1), mode).toEqual({ status: "succeeded" });
        expect(clean.run, mode).toMatchObject({
          kind: "verify",
          verifyMode: mode,
          status: "succeeded",
          filesTotal: 3,
          filesDone: 3,
          filesFailed: 0,
          filesSkipped: 0,
          error: null,
        });
        if (mode === "full") expect(clean.run.bytesDone).toBe(clean.run.bytesTotal);
        expect(await findingsOf(clean.runId), mode).toEqual([]);
      }

      // One byte of a.txt's first chunk flipped at the destination (the header stays intact).
      const a = await stored(f.job, "a.txt");
      const w = await f.dst.writer();
      const original = await readAll(w, a.dstPath);
      expect(original.length).toBe(a.dstSize);
      const flipped = original.slice();
      flipped[HEADER_LENGTH + 10] = flipped[HEADER_LENGTH + 10]! ^ 0x01;
      try {
        // Inside the try: a write that fails part-way still gets the original back and the writer closed.
        await w.write(a.dstPath, streamOf(flipped), flipped.length);
        const bad = await verifyRun(f.job, "full");
        expect(bad.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
        expect(bad.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 2, filesFailed: 1, filesSkipped: 0, error: null });
        expect(await findingsOf(bad.runId)).toEqual([{ path: "a.txt", action: "verify", status: "failed", error: FINDING_TEXT.corrupt }]);
      } finally {
        // The next tests of this type share the backup. The writer is closed (an SFTP writer
        // would otherwise stay connected until the next afterEach).
        try {
          await w.write(a.dstPath, streamOf(original), original.length);
        } finally {
          await closeProviders(w);
        }
      }
    });

    it(`${type}: a large object is verified in ranges (every type declares rangeRead; the limit is lowered through the test parameter)`, async () => {
      const f = await fixtureOf(type);
      const big = await stored(f.job, "big.bin");
      expect(big.dstSize).toBeGreaterThan(2 * MiB);
      // A part of at most 1 MiB of ciphertext: one chunk (1 MiB + 16) per ranged read.
      __testing.verifyLimits = { partBytes: MiB };
      const rec = recordDst();
      const done = await verifyRun(f.job, "full");
      expect(done.outputs.at(-1)).toEqual({ status: "succeeded" });
      expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 3, filesFailed: 0, filesSkipped: 0 });
      expect(done.run.bytesDone).toBe(done.run.bytesTotal);
      expect(await findingsOf(done.runId)).toEqual([]);

      expect(rec.rangeRead.length).toBeGreaterThan(0);
      expect(rec.rangeRead.every((r) => r)).toBe(true);
      const ofBig = rec.reads.filter((r) => r.path === big.dstPath);
      // Never read whole, and no range ends past the stored size.
      for (const r of ofBig) {
        expect(r.range).toBeDefined();
        expect(r.range!.start).toBeLessThan(r.range!.end);
        expect(r.range!.end).toBeLessThanOrEqual(big.dstSize);
      }
      // Besides the header ({0, 96}, read again by every step), three ranges, one chunk each,
      // covering the rest exactly (a retried step may repeat one: counted once).
      const keys = new Set<string>();
      const data: Range[] = [];
      for (const r of ofBig) {
        const range = r.range!;
        if (range.start === 0 && range.end === HEADER_LENGTH) continue;
        const key = `${range.start}-${range.end}`;
        if (keys.has(key)) continue;
        keys.add(key);
        data.push(range);
      }
      data.sort((x, y) => x.start - y.start);
      expect(data).toHaveLength(3);
      let pos = HEADER_LENGTH;
      for (const r of data) {
        expect(r.start).toBe(pos);
        pos = r.end;
      }
      expect(pos).toBe(big.dstSize);
    });

    it(`${type}: the fake's contents are unchanged after browse, download and verify`, async () => {
      const f = await fixtureOf(type);
      const before = await f.dst.dump();
      await expectHoldsBackup(before, f.job); // a dump of the wrong place would compare equal vacuously
      const root = await list({ jobId: f.job, path: f.dstPath });
      await list({ jobId: f.job, path: entryNamed(root, "sub").path });
      await list({ remoteId: f.dst.id, path: f.dstPath });
      const a = await stored(f.job, "a.txt");
      const inspected = await api<{ isDir: boolean; encrypted: boolean; plaintextSize?: number; downloadable: boolean }>(
        "POST",
        "/api/browse/inspect",
        { jobId: f.job, path: a.dstPath },
      );
      expect(inspected.status, inspected.text).toBe(200);
      expect(inspected.json).toMatchObject({ isDir: false, encrypted: true, plaintextSize: 1000, downloadable: true });
      const folder = await api<{ isDir: boolean }>("POST", "/api/browse/inspect", { jobId: f.job, path: entryNamed(root, "sub").path });
      expect(folder.status, folder.text).toBe(200);
      expect(folder.json.isDir).toBe(true);
      const got = await download({ jobId: f.job, path: (await stored(f.job, "big.bin")).dstPath });
      expect(got.bytes.length).toBe(FILES["big.bin"]!.length);
      const verified = await verifyRun(f.job, "full");
      expect(verified.run).toMatchObject({ status: "succeeded", filesDone: 3 });
      expect(await f.dst.dump()).toEqual(before);
    });

    it(`${type}: nothing is left open: after browse, a finished download and a verify run the SFTP server has no open connection, and no fake holds an upload session`, async () => {
      const f = await fixtureOf(type);
      const sftp = f.dst.sftp;
      let since = 0;
      if (sftp !== undefined) {
        // Quiet first (an earlier test's download may still be closing), then count from here.
        await waitFor(() => sftp.stats(), (s) => s.openConnections === 0, `${sftp.tag} to be quiet`);
        since = (await sftp.log()).reduce((m, e) => Math.max(m, e.seq), 0);
      }
      const root = await list({ jobId: f.job, path: f.dstPath });
      expect(root.entries).toHaveLength(3);
      const got = await download({ jobId: f.job, path: (await stored(f.job, "big.bin")).dstPath });
      expect(await sha256Hex(got.bytes)).toBe(await sha256Hex(FILES["big.bin"]!));
      const verified = await verifyRun(f.job, "quick");
      expect(verified.run).toMatchObject({ status: "succeeded", filesDone: 3 });

      if (sftp !== undefined) {
        expect(await waitFor(() => sftp.stats(), (s) => s.openConnections === 0, `${sftp.tag} to close`)).toMatchObject({
          openConnections: 0,
          openHandles: 0,
        });
        // The listing, the ticket request, the GET and the verify steps did connect, and closed each one.
        const entries = await sftp.log(since);
        const connects = entries.filter((e) => e.op === "connect").length;
        expect(connects).toBeGreaterThan(0);
        expect(entries.filter((e) => e.op === "close")).toHaveLength(connects);
      }
      // The dump the sessions come from is of the right place (it holds the backup). For WebDAV and
      // SFTP the sessions check cannot fail: neither protocol has upload sessions (the WebDAV
      // fake's dump always answers `uploads: []`, and the SFTP side answers [] without asking);
      // for them the connection check above is what counts.
      await expectHoldsBackup(await f.dst.dump(), f.job);
      expect(await f.dst.sessions()).toEqual([]);
    });
  });
}

// ================================================================================== type-specific

describe("SFTP: refused credentials", LONG, () => {
  it("sftp: a verify run against a wrong password ends failed with the reconnect message after at most job.concurrency login attempts", async () => {
    const concurrency = 2;
    const files = { "p1.txt": testBytes(40, 2101), "p2.txt": testBytes(50, 2102), "p3.txt": testBytes(60, 2103) };
    const b = await backedUp("sftp", "pw", files, { transform: "encrypt", encryptNames: false, concurrency });
    const sftp = b.dst.sftp!;
    // The stored password is changed to a wrong one (the remote's id, and so the job, stay).
    const put = await api("PUT", `/api/remotes/${b.dst.id}`, { name: b.dst.name, config: { ...sftp.config, password: WRONG_PASSWORD } });
    expect(put.status, put.text).toBe(200);
    await waitFor(() => sftp.stats(), (s) => s.openConnections === 0, `${sftp.tag} to be quiet`);
    const since = (await sftp.log()).reduce((m, e) => Math.max(m, e.seq), 0);

    const done = await verifyRun(b.job, "quick");
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0, filesSkipped: 0 });
    expect(await findingsOf(done.runId)).toEqual([]);

    await waitFor(() => sftp.stats(), (s) => s.openConnections === 0, `${sftp.tag} to close`);
    // One login attempt: the step's objects share one dial, and the refused login ends the run at
    // once (no object is tried again, no later step dials).
    const logins = (await sftp.log(since)).filter((e) => e.op.startsWith("auth:")).map((e) => e.op);
    expect(logins).toEqual(["auth:password:fail"]);
  });
});

describe("Google Drive: documents and duplicates", LONG, () => {
  it("gdrive: a Google document in a browsed folder is listed exported and downloads as its export; a verify run of a job whose copy was replaced by a document of the same name reports not_a_copy", async () => {
    // A document next to an ordinary file in a folder of a stored Drive remote.
    const side = await oauthSide("gdrive", "gdoc-browse");
    const exported = testBytes(5000, 3101);
    await driveMutate({ parent: `/${side.base}/docs`, name: "Report", mimeType: DOC, exportBytes: b64(exported) });
    const plainBin = testBytes(70, 3102);
    await driveMutate({ parent: `/${side.base}/docs`, name: "plain.bin", bytes: b64(plainBin) });
    const folder = await list({ remoteId: side.id, path: `${side.base}/docs` });
    expect(folder.entries.map((e) => [e.name, e.isDir, e.exported])).toEqual([
      ["plain.bin", false, false],
      ["Report.docx", false, true],
    ]);
    expect(entryNamed(folder, "Report.docx")).toMatchObject({ path: `${side.base}/docs/Report.docx`, nameDecrypted: false, size: exported.length });
    const got = await download({ remoteId: side.id, path: `${side.base}/docs/Report.docx` });
    expect(got.answer).toMatchObject({ name: "Report.docx", size: exported.length, decrypted: false, exported: true });
    expect(got.headers.get("content-length")).toBeNull(); // an export's size is settled only as it is read
    expect(got.bytes).toEqual(exported);
    // The ordinary file beside it has a settled size: sent with its Content-Length.
    const plainGot = await download({ remoteId: side.id, path: `${side.base}/docs/plain.bin` });
    expect(plainGot.answer).toMatchObject({ name: "plain.bin", size: 70, decrypted: false, exported: false });
    expect(plainGot.headers.get("content-length")).toBe("70");
    expect(plainGot.bytes).toEqual(plainBin);

    // A job's stored copy "Report.docx" replaced by a document "Report" (listed as Report.docx).
    const report = testBytes(1500, 3103);
    const b = await backedUp("gdrive", "gdoc-verify", { "Report.docx": report, "keep.txt": testBytes(30, 3104) }, {
      transform: "encrypt",
      encryptNames: false,
    });
    const copy = await stored(b.job, "Report.docx");
    expect(copy.dstPath).toBe(`${b.dstPath}/Report.docx`);
    await (await b.dst.writer()).delete(copy.dstPath); // to the Drive trash
    await driveMutate({ parent: `/${b.dstPath}`, name: "Report", mimeType: DOC, exportBytes: b64(testBytes(copy.dstSize, 3105)) });
    const done = await verifyRun(b.job, "quick");
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 2, filesDone: 1, filesFailed: 1, filesSkipped: 0, error: null });
    expect(await findingsOf(done.runId)).toEqual([{ path: "Report.docx", action: "verify", status: "failed", error: FINDING_TEXT.not_a_copy }]);
  });

  it("gdrive: two items named like a stored copy make verify report duplicate (not verified), and the run ends succeeded_with_errors, not failed", async () => {
    const b = await backedUp("gdrive", "dup", { "a.txt": testBytes(400, 3201), "b.txt": testBytes(500, 3202) }, {
      transform: "encrypt",
      encryptNames: false,
    });
    const a = await stored(b.job, "a.txt");
    // A second "a.txt" in the same folder, made out of band (Drive allows it).
    await driveMutate({ parent: `/${b.dstPath}`, name: "a.txt", bytes: b64(testBytes(a.dstSize, 3203)) });
    for (const mode of ["quick", "full"] as const) {
      const done = await verifyRun(b.job, mode);
      expect(done.outputs.at(-1), mode).toEqual({ status: "succeeded_with_errors" });
      expect(done.run, mode).toMatchObject({ status: "succeeded_with_errors", filesTotal: 2, filesDone: 1, filesFailed: 0, filesSkipped: 1, error: null });
      expect(await findingsOf(done.runId), mode).toEqual([{ path: "a.txt", action: "verify", status: "skipped", error: FINDING_TEXT.duplicate }]);
    }
  });
});

describe("Google Drive, OneDrive and Dropbox: a revoked authorization", LONG, () => {
  it("gdrive, onedrive and dropbox: a revoked authorization ends a verify run failed with the reconnect message and marks the remote for reconnect; browse then answers 409 remote_auth_failed", async () => {
    for (const type of ["gdrive", "onedrive", "dropbox"] as const) {
      const b = await backedUp(type, `revoked-${type}`, { "r1.txt": testBytes(200, 3301), "r2.txt": testBytes(300, 3302) }, {
        transform: "encrypt",
        encryptNames: false,
      });
      const refreshToken = ((await loadRemote(env.DB, await getAppKeys(env), b.dst.id)).config as { refreshToken: string }).refreshToken;
      // The user revokes the app's access at the provider (the grant, its refresh and access tokens).
      await oauthFake.revoke(refreshToken);

      const done = await verifyRun(b.job, "quick");
      expect(done.outputs, type).toEqual([{ status: "failed" }]);
      expect(done.run, type).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0, filesSkipped: 0 });
      expect(await findingsOf(done.runId), type).toEqual([]);

      const remotes = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
      expect(remotes.status, remotes.text).toBe(200);
      expect(remotes.json.find((r) => r.id === b.dst.id), type).toMatchObject({ auth: "reconnect" });

      for (const body of [{ remoteId: b.dst.id, path: b.dstPath }, { jobId: b.job, path: b.dstPath }]) {
        const browsed = await api<{ error: { code: string } }>("POST", "/api/browse/list", body);
        expect(browsed.status, `${type} ${browsed.text}`).toBe(409);
        expect(browsed.json.error.code, type).toBe("remote_auth_failed");
      }
    }
  });
});

describe("pCloud: a refused token (pCloud plan Task 9, R3, R4)", LONG, () => {
  it("pcloud: the app removed in Linked Apps (the token answers 2095) ends a verify run failed with the reconnect message and marks the remote; browse then answers 409 remote_auth_failed", async () => {
    const b = await backedUp("pcloud", "revoked-pcloud", { "r1.txt": testBytes(200, 3311), "r2.txt": testBytes(300, 3312) }, {
      transform: "encrypt",
      encryptNames: false,
    });
    const tokens = await storedTokens(b.dst.id);
    expect(tokens).not.toBeNull();
    // A revocation touches one token: the routed pair accepts it (test/fakes/fake-pcloud.ts).
    await controlPost(PCLOUD_ORIGIN.us, "/__revoke", { accessToken: tokens!.accessToken });

    const done = await verifyRun(b.job, "quick");
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0, filesSkipped: 0 });
    expect(await findingsOf(done.runId)).toEqual([]);

    const remotes = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
    expect(remotes.status, remotes.text).toBe(200);
    expect(remotes.json.find((r) => r.id === b.dst.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });

    for (const body of [{ remoteId: b.dst.id, path: b.dstPath }, { jobId: b.job, path: b.dstPath }]) {
      const browsed = await api<{ error: { code: string } }>("POST", "/api/browse/list", body);
      expect(browsed.status, browsed.text).toBe(409);
      expect(browsed.json.error.code).toBe("remote_auth_failed");
    }
  });
});

describe("Dropbox: a file Dropbox cannot download (Dropbox plan Task 9, I9.5)", LONG, () => {
  it("dropbox: a Paper document is listed as unsupported 'native'; inspecting or downloading it answers 409 not_downloadable, not a remote error", async () => {
    const side = await oauthSide("dropbox", "paper");
    const dir = at(side, "docs");
    await controlPost(DROPBOX_API, "/__seed", { path: `/${dir}/notes.paper`, bytes: b64(testBytes(200, 3501)) });
    await controlPost(DROPBOX_API, "/__mutate", { path: `/${dir}/notes.paper`, downloadable: false });
    await controlPost(DROPBOX_API, "/__seed", { path: `/${dir}/plain.txt`, bytes: b64(testBytes(20, 3502)) });

    const listed = await api<Listing & { unsupported?: { path: string; isDir: boolean; reason: string }[] }>("POST", "/api/browse/list", {
      remoteId: side.id,
      path: dir,
    });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.entries.map((e) => e.name)).toEqual(["plain.txt"]);
    expect(listed.json.unsupported).toEqual([{ path: `${dir}/notes.paper`, isDir: false, reason: "native" }]);

    // Opened anyway (Browse's inspect before a download, a download, a restore of it): the fixed
    // answer the app shows for an item with no file to hand out.
    for (const route of ["/api/browse/inspect", "/api/browse/download"]) {
      const r = await api<{ error: { code: string; message: string } }>("POST", route, { remoteId: side.id, path: `${dir}/notes.paper` });
      expect(r.status, `${route} ${r.text}`).toBe(409);
      expect(r.json.error, route).toEqual({ code: "not_downloadable", message: "this item has no file the remote can hand out" });
    }
    // The ordinary file beside it downloads.
    const got = await download({ remoteId: side.id, path: `${dir}/plain.txt` });
    expect(got.bytes).toEqual(testBytes(20, 3502));
  });

  it("dropbox: a file Dropbox restricts (path/restricted_content) is listed as a file; inspecting or downloading it answers 409 restricted_content, not a remote error", async () => {
    const side = await oauthSide("dropbox", "restricted");
    const dir = at(side, "docs");
    await controlPost(DROPBOX_API, "/__seed", { path: `/${dir}/claimed.mp4`, bytes: b64(testBytes(300, 3601)) });
    await controlPost(DROPBOX_API, "/__restrict", { path: `/${dir}/claimed.mp4` });

    const listed = await list({ remoteId: side.id, path: dir });
    expect(listed.entries.map((e) => e.name)).toEqual(["claimed.mp4"]);
    for (const route of ["/api/browse/inspect", "/api/browse/download"]) {
      const r = await api<{ error: { code: string; message: string } }>("POST", route, { remoteId: side.id, path: `${dir}/claimed.mp4` });
      expect(r.status, `${route} ${r.text}`).toBe(409);
      expect(r.json.error, route).toEqual({
        code: "restricted_content",
        message: "the storage does not allow this file to be downloaded (Dropbox restricts some files, for example after a copyright claim)",
      });
    }
  });
});

describe("OneDrive: names in mixed case", LONG, () => {
  it("onedrive: verify of a job whose folder holds names in mixed case finds every object under the stored spelling (no folding), and a 10-byte plain copy is verified without a range past its end", async () => {
    const files: Record<string, Uint8Array> = {
      "Mixed/ReadMe.TXT": testBytes(3, 3401),
      "lower.txt": testBytes(2, 3402),
      "UPPER.BIN": testBytes(4, 3403),
      "Camel/Inner/File.Md": testBytes(1, 3404),
      "ten.bin": testBytes(10, 3405),
    };
    const b = await backedUp("onedrive", "case", files, { transform: "plain" });
    const expected = new Set<string>();
    for (const rel of Object.keys(files)) {
      const e = await stored(b.job, rel);
      expect(e.dstPath).toBe(`${b.dstPath}/${rel}`); // the spelling the index stores is the source's
      expected.add(e.dstPath);
    }
    const ten = `${b.dstPath}/ten.bin`;
    const clean = { status: "succeeded", filesTotal: 5, filesDone: 5, filesFailed: 0, filesSkipped: 0, error: null };

    // Every stat and read uses a stored path exactly as stored: nothing is folded.
    const rec = recordDst();
    const full = await verifyRun(b.job, "full");
    expect(full.run).toMatchObject(clean);
    expect(await findingsOf(full.runId)).toEqual([]);
    expect(new Set(rec.stats)).toEqual(expected);
    expect(new Set(rec.reads.map((r) => r.path))).toEqual(expected);
    // (These copies are read whole at the default part size: the ranged half below carries the claim.)

    // With a part of 4 bytes the 10-byte copy is read in ranges: none ends past byte 10.
    __testing.verifyLimits = { partBytes: 4 };
    const ranged = recordDst();
    const parts = await verifyRun(b.job, "full");
    expect(parts.run).toMatchObject(clean);
    expect(await findingsOf(parts.runId)).toEqual([]);
    expect(new Set(ranged.stats)).toEqual(expected);
    const tenReads = ranged.reads.filter((r) => r.path === ten);
    expect(tenReads.length).toBeGreaterThanOrEqual(3);
    for (const r of tenReads) {
      expect(r.range).toBeDefined();
      expect(r.range!.start).toBeLessThan(r.range!.end);
      expect(r.range!.end).toBeLessThanOrEqual(10);
    }
    expect(Math.max(...tenReads.map((r) => r.range!.end))).toBe(10);
    for (const r of ranged.reads) expect(expected.has(r.path), r.path).toBe(true);
  });
});

// ================================================================================== coverage

describe("coverage", () => {
  it("the suite covered every RemoteType of the registry", () => {
    expect(REGISTRY_TYPES.length).toBeGreaterThanOrEqual(5);
    for (const type of REGISTRY_TYPES) {
      expect(staticCapabilitiesOf(type), type).not.toBeNull();
      const reason = (SKIPPED as Readonly<Record<string, string | undefined>>)[type];
      if (reason !== undefined) {
        expect(reason.trim(), `${type}: a skipped type needs its reason`).not.toBe("");
        continue;
      }
      expect(Object.hasOwn(SIDES, type), `${type} has no fixture`).toBe(true);
      expect(covered.has(type), `${type} was not covered`).toBe(true);
    }
  });
});
