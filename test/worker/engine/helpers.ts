// Shared fixtures for the engine tests. The fakes here are private instances living in the
// test's own isolate (their `handle` injected as fetch), so seeding thousands of objects never
// touches the routed singletons other test files share.
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { createFakeDropbox, type FakeDropboxOptions, type FakeDropboxServer } from "../../fakes/fake-dropbox.js";
import { createFakePcloud, PCLOUD_FAKE_USERID, type FakePcloudOptions, type FakePcloudServer } from "../../fakes/fake-pcloud.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";
import type { FakeSftpServerName } from "../../fakes/fake-sftp.js";
import { createFakeWebdav } from "../../fakes/fake-webdav.js";
import type { FakeServer } from "../../fakes/common.js";
import { getJob, type Job } from "../../../src/db/jobs.js";
import { createRun, getRun, type Run } from "../../../src/db/runs.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { createDropboxProvider } from "../../../src/providers/dropbox.js";
import { createPcloudProvider } from "../../../src/providers/pcloud.js";
import type { RetryOptions } from "../../../src/providers/http.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { closeProviders } from "../../../src/providers/scope.js";
import { createSftpProvider, type SftpConfig, type SftpDeps } from "../../../src/providers/sftp.js";
import { createProvider, validateRemoteConfig, type RemoteConfig, type RemoteType } from "../../../src/providers/registry.js";
import { Fatal, type Capabilities, type Entry, type PartReceipt, type Provider, type ReadOptions } from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { ACTOR, createJob } from "../api/jobs-helpers.js";
import { sftpTestDeps, sftpTestListener, type SftpTestTarget } from "../sftp-dial.js";

export function jobFixture(over: Partial<Job> = {}): Job {
  return {
    id: "job-fixture",
    name: "fixture",
    srcRemoteId: "r1",
    srcPath: "",
    dstRemoteId: "r2",
    dstPath: "",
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
    createdBy: "t10@example.com",
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

/** A job stored in D1 (through the API, between two fresh remotes). */
export async function storedJob(fields: Record<string, unknown>): Promise<Job> {
  const id = await createJob(fields);
  const job = await getJob(env.DB, id);
  expect(job).not.toBeNull();
  return job!;
}

export const newRun = (jobId: string): Promise<Run> => createRun(env.DB, jobId, ACTOR);

export async function reload(run: Run): Promise<Run> {
  const r = await getRun(env.DB, run.id);
  expect(r).not.toBeNull();
  return r!;
}

const noSleep = { sleep: async () => {} };

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

function bytesB64(size: number): string {
  let s = "";
  for (let i = 0; i < size; i++) s += String.fromCharCode(i % 251);
  return btoa(s);
}

function toB64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

interface PrivateFake {
  provider: Provider;
  /** Creates or replaces `path` (relative to the remote root) with `size` bytes. */
  put(path: string, size: number, mtime?: number): Promise<void>;
  /** Creates or replaces `path` with exactly `bytes`. */
  putBytes(path: string, bytes: Uint8Array, mtime?: number): Promise<void>;
  /** Seeds many files, a few requests at a time. */
  putMany(files: readonly { path: string; size: number }[]): Promise<void>;
  /**
   * Arms a fault (see FaultSpec in test/fakes/common.ts) for paths under `rel`; `query` limits it
   * to requests whose raw query string contains it (e.g. "partNumber=2").
   */
  fault(spec: { method: string; rel: string; status: number; count: number; query?: string }): Promise<void>;
  /** Deletes `rel` (a file or a whole folder) behind the provider's back. */
  remove(rel: string): Promise<void>;
  /** The fake's `__dump` under the remote root (S3: `{ objects, uploads }`). */
  dump<T = unknown>(): Promise<T>;
}

function privateFake(fake: FakeServer, provider: Provider, controlPath: (rel: string) => string): PrivateFake {
  const dav = controlPath("").startsWith("/dav/");
  const origin = dav ? "https://dav.fake.test" : "https://s3.fake.test";
  const mutate = async (path: string, bytes: string, mtime?: number) => {
    const body: Record<string, unknown> = { path: controlPath(path), bytes };
    if (mtime !== undefined) body.mtime = mtime;
    const r = await fake.handle(new Request(`${origin}/__mutate`, jsonPost(body)));
    expect(r.status).toBe(204);
  };
  const put = (path: string, size: number, mtime?: number) => mutate(path, bytesB64(size), mtime);
  return {
    provider,
    put,
    putBytes: (path, bytes, mtime) => mutate(path, toB64(bytes), mtime),
    putMany: async (files) => {
      for (let i = 0; i < files.length; i += 100) {
        await Promise.all(files.slice(i, i + 100).map((f) => put(f.path, f.size)));
      }
    },
    fault: async ({ rel, ...spec }) => {
      const r = await fake.handle(new Request(`${origin}/__fault`, jsonPost({ ...spec, pathPrefix: controlPath(rel) })));
      expect(r.status).toBe(204);
    },
    remove: async (rel) => {
      const url = `${origin}${controlPath(rel).split("/").map(encodeURIComponent).join("/")}`;
      const auth = dav ? `Basic ${btoa("user:pass")}` : "AWS4-HMAC-SHA256 Credential=AK/test";
      const r = await fake.handle(new Request(url, { method: "DELETE", headers: { authorization: auth } }));
      expect(r.status).toBe(204);
    },
    dump: async <T,>(): Promise<T> => {
      const r = await fake.handle(new Request(`${origin}/__dump?prefix=${encodeURIComponent(controlPath(""))}`));
      expect(r.status).toBe(200);
      return (await r.json()) as T;
    },
  };
}

const fetchOf = (fake: FakeServer) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;

/** A private fake S3 bucket `t10-<label>` with the remote root at the bucket root. */
export function privateS3(label: string): PrivateFake {
  const fake = createFakeS3();
  const bucket = `t10-${label}`;
  const provider = createS3Provider(
    {
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket,
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
      prefix: "",
      fixedPartSize: true,
    },
    { fetch: fetchOf(fake), retry: noSleep },
  );
  return privateFake(fake, provider, (rel) => `/${bucket}/${rel}`);
}

/** A private fake WebDAV server with the remote root at /dav/t10-<label>/. */
export function privateWebdav(label: string): PrivateFake {
  const fake = createFakeWebdav();
  const root = `/dav/t10-${label}/`;
  const provider = createWebdavProvider(
    { baseUrl: `https://dav.fake.test${root}`, username: "user", password: "pass" },
    { fetch: fetchOf(fake), retry: noSleep },
  );
  return privateFake(fake, provider, (rel) => `${root}${rel}`);
}

// ------------------------------------------------------------------------------------- Dropbox

/** A private fake Dropbox account (one per call) and a provider over it, with what it was sent. */
export interface PrivateDropbox {
  provider: Provider;
  fake: FakeDropboxServer;
  /** Every request the provider sent: its route ("files/upload_session/append_v2"), its body length and its answer's status (0: none). */
  sent: { route: string; bytes: number; status: number }[];
  /** Creates or replaces the file at `path` (no leading "/") out of band. */
  seed(path: string, bytes: Uint8Array): Promise<void>;
  /** A control request (`__fault`, `__expire-session`, `__age-session`, …); expects 204. */
  control(name: string, body: Record<string, unknown>): Promise<void>;
  /** The fake's files and folders (paths with a leading "/"). */
  items(): Promise<{ path: string; kind: string; rev: string | null; size: number | null }[]>;
}

/** A private fake Dropbox (`opts`, e.g. `finishRepeat`) with the remote root at the account's root. */
export function privateDropbox(opts: FakeDropboxOptions = {}): PrivateDropbox {
  const accountId = "dbid:AAEngineTestAccount0000000000000000";
  const fake = createFakeDropbox({ ...opts, account: { accountId } });
  const sent: PrivateDropbox["sent"] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const entry = { route: new URL(req.url).pathname.replace(/^\/2\//, ""), bytes: (await req.clone().arrayBuffer()).byteLength, status: 0 };
    sent.push(entry);
    const res = await fake.handle(req);
    entry.status = res.status;
    return res;
  }) as typeof fetch;
  const provider = createDropboxProvider(
    { clientId: "dbxappkey0000001", clientSecret: "s", refreshToken: "r", accountId, account: "a@example.com" },
    { fetch: fetchFn, tokens: staticTokens("t-engine"), retry: noSleep },
  );
  const control = async (name: string, body: Record<string, unknown>) => {
    const r = await fake.handle(new Request(`https://api.dropboxapi.com/${name}`, jsonPost(body)));
    expect(r.status, name).toBe(204);
  };
  return {
    provider,
    fake,
    sent,
    seed: (path, bytes) => control("__seed", { path: `/${path}`, bytes: toB64(bytes) }),
    control,
    items: async () => {
      const r = await fake.handle(new Request("https://api.dropboxapi.com/__dump"));
      return ((await r.json()) as { items: { path: string; kind: string; rev: string | null; size: number | null }[] }).items;
    },
  };
}

// ------------------------------------------------------------------------------------- pCloud

/** A private fake pCloud account (one per call) on a clock the test moves, and a provider over it, with what it was sent. */
export interface PrivatePcloud {
  provider: Provider;
  fake: FakePcloudServer;
  /** Every request the provider sent: its method ("upload_write"), its body length (a PUT's Content-Length; 0 for a form) and its answer's status (0: none). */
  sent: { method: string; bytes: number; status: number }[];
  /** The fake's clock, in ms (its `now`): move it to age an upload session (support: 10 idle days). */
  clock: { now: number };
  /** Creates or replaces the file at `path` (no leading "/") out of band. */
  seed(path: string, bytes: Uint8Array): Promise<void>;
  /** A control request (`__fault`, `__expire-session`, …); expects 204. */
  control(name: string, body: Record<string, unknown>): Promise<void>;
  /** The fake's files and folders (paths with a leading "/"). */
  items(): Promise<{ path: string; kind: string; id: string; size: number | null }[]>;
}

/** A private fake pCloud (`opts`, e.g. `saveRepeat`) with the remote root at the account's root. */
export function privatePcloud(opts: FakePcloudOptions = {}): PrivatePcloud {
  const clock = { now: Date.UTC(2026, 11, 9) };
  const fake = createFakePcloud({ now: () => clock.now, ...opts });
  const sent: PrivatePcloud["sent"] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const entry = { method: new URL(req.url).pathname.slice(1), bytes: req.method === "PUT" ? Number(req.headers.get("content-length")) : 0, status: 0 };
    sent.push(entry);
    const res = await fake.handle(req);
    entry.status = res.status;
    return res;
  }) as typeof fetch;
  const provider = createPcloudProvider(
    { clientId: "pc-engine-client", clientSecret: "s", accessToken: "pc-engine-token", region: "us", userId: PCLOUD_FAKE_USERID.us, account: "a@example.com" },
    { fetch: fetchFn, tokens: staticTokens("pc-engine-token"), retry: noSleep },
  );
  const control = async (name: string, body: Record<string, unknown>) => {
    const r = await fake.handle(new Request(`https://api.pcloud.com/${name}`, jsonPost(body)));
    expect(r.status, name).toBe(204);
  };
  return {
    provider,
    fake,
    sent,
    clock,
    seed: (path, bytes) => control("__seed", { path: `/${path}`, bytes: toB64(bytes) }),
    control,
    items: async () => {
      const r = await fake.handle(new Request("https://api.pcloud.com/__dump"));
      return ((await r.json()) as { items: { path: string; kind: string; id: string; size: number | null }[] }).items;
    },
  };
}

// ------------------------------------------------------------------------------------- SFTP

// The test SFTP server (test/fakes/fake-sftp.ts) is one instance shared by every worker test file,
// so a "private" SFTP remote is a unique root folder on it plus a tagged listener of its own
// (test/worker/sftp-dial.ts): its log, connection counts and faults are this remote's alone.
// Call `closeSftpProviders` in afterEach (every provider built here is closed, as a Workflow
// step's scope does) and `cleanUpSftp` in afterAll (roots reset, listeners closed).

const SFTP_CONTROL = "http://sftp.fake.test";
const SFTP_HOME = "/home/test";

/** One entry of the fake's `__log` (connection events carry no path). */
export interface SftpLogEntry {
  seq: number;
  conn: number;
  tag?: string;
  op: string;
  path?: string;
  to?: string;
  offset?: number;
  length?: number;
  user?: string;
  detail?: string;
}

/** The fake's `__dump`, with paths relative to the remote root ("" is the root itself). */
export interface SftpDump {
  files: Array<{ path: string; size: number; sha256: string; mtime: number }>;
  dirs: string[];
  links: Array<{ path: string; target: string }>;
  special: string[];
}

/** A path fault (`__fault`) on `rel` under the root, for one listener's connections only. */
export interface SftpFault {
  /** An SFTP request name ("WRITE", "RENAME", "posix-rename@openssh.com"…) or "*". */
  op: string;
  rel: string;
  /** A status code or its name ("FAILURE"), "drop" or "stall". */
  status: number | string;
  times?: number;
  afterBytes?: number;
}

/** A provider over a tagged listener of its own. */
export interface SftpPeer {
  provider: Provider;
  tag: string;
  log(since?: number): Promise<SftpLogEntry[]>;
  stats(): Promise<{ openConnections: number; openHandles: number }>;
  fault(spec: SftpFault): Promise<void>;
  /** The next `times` TCP connections to this listener are dropped or stalled. */
  connectFault(status: "drop" | "stall", times?: number): Promise<void>;
}

export interface PrivateSftp extends SftpPeer {
  server: FakeSftpServerName;
  /** The remote root on the fake (absolute). */
  root: string;
  /** The fake's absolute path of `rel` (relative to the root). */
  abs(rel: string): string;
  /** Creates or replaces `rel` with exactly `bytes` behind the provider's back (mtime in seconds). */
  putBytes(rel: string, bytes: Uint8Array, mtime?: number): Promise<void>;
  /** Creates or replaces `rel` with the fake's `seededBytes(size, seed)` (no bytes cross the wire). */
  putSeeded(rel: string, size: number, seed: number, mtime?: number): Promise<void>;
  /** A symbolic link at `rel` to `target` (both relative to the root; the link holds the absolute path). */
  link(rel: string, target: string): Promise<void>;
  /** A special file (a socket) at `rel`. */
  special(rel: string): Promise<void>;
  /** Removes `rel` and everything under it behind the provider's back. */
  remove(rel: string): Promise<void>;
  dump(): Promise<SftpDump>;
  /** Empties the root (and drops the path faults under it). */
  reset(): Promise<void>;
  /** Another provider over the same root, on a listener of its own; `config` overrides the login. */
  another(config?: Partial<SftpConfig>, retry?: RetryOptions): Promise<SftpPeer>;
  /**
   * The fake's per-path options (`POST /__options`) for the whole root, e.g. `wholeFilesOnly`
   * (a server that takes a file only in one go) or `rekeyAfterBytes`.
   */
  options(spec: { wholeFilesOnly?: boolean; rekeyAfterBytes?: number | false }): Promise<void>;
  /** A provider over the same root on the server's shared port: no fault of this remote reaches it. */
  outside(): Provider;
}

const sftpProviders: Provider[] = [];
const sftpRoots: Array<{ server: FakeSftpServerName; root: string }> = [];
const sftpTags: Array<{ server: FakeSftpServerName; tag: string }> = [];
let sftpCount = 0;
let sftpRun: string | null = null;

async function sftpPost(server: FakeSftpServerName, endpoint: string, body: unknown): Promise<void> {
  const res = await fetch(`${SFTP_CONTROL}/${server}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
}

async function sftpGet<T>(server: FakeSftpServerName, endpointAndQuery: string): Promise<T> {
  const res = await fetch(`${SFTP_CONTROL}/${server}/${endpointAndQuery}`);
  if (!res.ok) throw new Error(`fake SFTP ${endpointAndQuery}: ${res.status} ${await res.text()}`);
  return res.json<T>();
}

const absUnder = (root: string, rel: string) => (rel === "" ? root : `${root}/${rel}`);

function sftpProvider(
  server: FakeSftpServerName,
  target: SftpTestTarget,
  root: string,
  config: Partial<SftpConfig> = {},
  retry: RetryOptions = noSleep,
  deps: Pick<SftpDeps, "maxWholeBytes"> = {},
): Provider {
  const p = createSftpProvider(
    {
      host: target.host,
      port: target.port,
      username: "test",
      auth: "password",
      password: "test-password",
      privateKey: "",
      passphrase: "",
      hostKeySha256: env.TEST_SFTP.servers[server].hostKeySha256,
      root,
      ...config,
    },
    { ...target.deps, ...deps, retry },
  );
  sftpProviders.push(p);
  return p;
}

async function sftpPeer(
  server: FakeSftpServerName,
  root: string,
  config: Partial<SftpConfig>,
  retry: RetryOptions,
  deps: Pick<SftpDeps, "maxWholeBytes"> = {},
): Promise<SftpPeer> {
  const target = await sftpTestListener(server);
  const tag = target.tag;
  sftpTags.push({ server, tag });
  const q = encodeURIComponent(tag);
  return {
    provider: sftpProvider(server, target, root, config, retry, deps),
    tag,
    log: (since = 0) => sftpGet<SftpLogEntry[]>(server, `__log?tag=${q}&since=${since}`),
    stats: () => sftpGet<{ openConnections: number; openHandles: number }>(server, `__stats?tag=${q}`),
    fault: ({ rel, ...spec }) => sftpPost(server, "__fault", { ...spec, pathPrefix: absUnder(root, rel), tag }),
    connectFault: (status, times = 1) => sftpPost(server, "__fault", { op: "connect", status, times, tag }),
  };
}

/**
 * A private SFTP remote on the fake's `server` ("main": OpenSSH ident, posix-rename and fsync;
 * "plain": SFTPv3 only, RENAME never replaces): a fresh, empty root folder under /home/test and a
 * password provider over a tagged listener of its own. `config` and `deps` (the whole-file
 * limit's seam) apply to that provider only, e.g. `{ wholeFiles: true }` with
 * `{ maxWholeBytes: 3 MiB }`.
 */
export async function privateSftp(
  label: string,
  opts: { server?: FakeSftpServerName; config?: Partial<SftpConfig>; deps?: Pick<SftpDeps, "maxWholeBytes"> } = {},
): Promise<PrivateSftp> {
  const server = opts.server ?? "main";
  sftpRun ??= crypto.randomUUID().slice(0, 8);
  const root = `${SFTP_HOME}/t10-${sftpRun}-${label}-${++sftpCount}`;
  await sftpPost(server, "__seed", { dirs: [root] });
  sftpRoots.push({ server, root });
  const peer = await sftpPeer(server, root, opts.config ?? {}, noSleep, opts.deps ?? {});
  const abs = (rel: string) => absUnder(root, rel);
  const relOf = (p: string) => (p === root ? "" : p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
  const at = (mtime: number | undefined) => (mtime === undefined ? {} : { mtime });
  return {
    ...peer,
    server,
    root,
    abs,
    putBytes: (rel, bytes, mtime) => sftpPost(server, "__seed", { files: [{ path: abs(rel), base64: toB64(bytes), ...at(mtime) }] }),
    putSeeded: (rel, size, seed, mtime) => sftpPost(server, "__seed", { files: [{ path: abs(rel), size, seed, ...at(mtime) }] }),
    link: (rel, target) => sftpPost(server, "__seed", { links: [{ path: abs(rel), target: abs(target) }] }),
    special: (rel) => sftpPost(server, "__seed", { special: [abs(rel)] }),
    remove: (rel) => sftpPost(server, "__reset", { pathPrefix: abs(rel) }),
    dump: async () => {
      const d = await sftpGet<SftpDump>(server, `__dump?prefix=${encodeURIComponent(root)}`);
      return {
        files: d.files.map((f) => ({ ...f, path: relOf(f.path) })),
        dirs: d.dirs.map(relOf),
        links: d.links.map((l) => ({ path: relOf(l.path), target: l.target })),
        special: d.special.map(relOf),
      };
    },
    reset: async () => {
      await sftpPost(server, "__reset", { pathPrefix: root });
      await sftpPost(server, "__seed", { dirs: [root] });
    },
    another: (config = {}, retry = noSleep) => sftpPeer(server, root, config, retry),
    options: (spec) => sftpPost(server, "__options", { pathPrefix: root, ...spec }),
    outside: () => sftpProvider(server, sftpTestDeps(server), root),
  };
}

/** Closes every SFTP provider built since the last call (afterEach). */
export async function closeSftpProviders(): Promise<void> {
  await closeProviders(...sftpProviders.splice(0));
}

/** Resets every private SFTP root and closes every listener (afterAll). */
export async function cleanUpSftp(): Promise<void> {
  await closeSftpProviders();
  for (const { server, root } of sftpRoots.splice(0)) {
    await sftpPost(server, "__reset", { pathPrefix: root }).catch(() => undefined);
  }
  for (const { server, tag } of sftpTags.splice(0)) {
    await sftpPost(server, "__reset", { tag }).catch(() => undefined);
    await sftpPost(server, "__unlisten", { tag }).catch(() => undefined);
  }
}

// ------------------------------------------------------------------- a carry (Plan 3C Task 2)

/** What a `carrying` provider was handed and answered, in call order. */
export interface CarryLog {
  /** The carry each uploadPart was handed (null: none), with its part number. */
  given: { partNumber: number; carry: Uint8Array | null }[];
  /** The carry each uploadPart that reached the server answered. */
  returned: { partNumber: number; carry: Uint8Array }[];
  /** The carry each finishUpload was handed (null: none). */
  finished: (Uint8Array | null)[];
}

function oneChunk(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * `inner` (an S3 provider on a fake that takes parts of any size, e.g. createFakeS3({
 * fixedPartSize: false, minPartSize: 1 })) behaving as an adapter with resumable sessions does
 * (Plan 3C): uploadPart sends the carry it is handed, then its body, less the last `withhold`
 * bytes, which it answers as `carry`; finishUpload sends the carry it is handed as one more part,
 * then completes. It declares `uploadCarryBytes` (default `withhold`). With `secretUrl` it also
 * declares `secretSession`: beginUpload adds `url` to the session, and abortUpload treats a
 * session without it as nothing to abort. Every other member is `inner`'s own, bound to it.
 */
export function carrying(
  inner: Provider,
  opts: { withhold: number; uploadCarryBytes?: number; secretUrl?: string },
): { provider: Provider; log: CarryLog } {
  const log: CarryLog = { given: [], returned: [], finished: [] };
  const capabilities: Capabilities = {
    ...inner.capabilities,
    uploadCarryBytes: opts.uploadCarryBytes ?? opts.withhold,
    secretSession: opts.secretUrl !== undefined,
  };
  const overrides: Partial<Provider> = {
    capabilities,
    uploadPart: async (s, partNumber, body, size, carry) => {
      log.given.push({ partNumber, carry: carry === undefined ? null : carry.slice() });
      const bytes = new Uint8Array(await new Response(body).arrayBuffer());
      if (bytes.length !== size) throw new Fatal(`carrying uploadPart: ${bytes.length} bytes, not ${size}`);
      const all = new Uint8Array((carry?.length ?? 0) + bytes.length);
      if (carry !== undefined) all.set(carry, 0);
      all.set(bytes, carry?.length ?? 0);
      const keep = Math.min(opts.withhold, all.length);
      const sent = all.slice(0, all.length - keep);
      const receipt = await inner.uploadPart(s, partNumber, oneChunk(sent), sent.length);
      const left = all.slice(all.length - keep);
      log.returned.push({ partNumber, carry: left });
      return { ...receipt, carry: left };
    },
    finishUpload: async (s, parts, carry) => {
      log.finished.push(carry === undefined ? null : carry.slice());
      const receipts: PartReceipt[] = [...parts];
      if (carry !== undefined && carry.length > 0) {
        const last = Math.max(0, ...parts.map((r) => r.partNumber)) + 1;
        receipts.push(await inner.uploadPart(s, last, oneChunk(carry.slice()), carry.length));
      }
      await inner.finishUpload(s, receipts);
    },
  };
  if (opts.secretUrl !== undefined) {
    const url = opts.secretUrl;
    overrides.beginUpload = async (path, hint) => ({ ...(await inner.beginUpload(path, hint)), url });
    overrides.abortUpload = async (s) => {
      if (typeof s.url === "string") await inner.abortUpload(s); // a stub without its URL: nothing to abort
    };
  }
  const provider = new Proxy(inner, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { provider, log };
}

// ------------------------------------------------------------ read-only guard (Plan 3D Task 1)

/** Every Provider method that changes storage. */
export const MUTATING_METHODS = [
  "write",
  "beginUpload",
  "uploadPart",
  "finishUpload",
  "abortUpload",
  "mkdirs",
  "move",
  "copy",
  "delete",
] as const;

/**
 * `inner` with every mutating method (MUTATING_METHODS) replaced by one that records its name in
 * `mutations` and rejects with a plain Error (not a ProviderError, so no engine can take it for a
 * finding about an object). Every other member is `inner`'s own, bound to it. A read-only path
 * passes when `mutations` stays empty.
 */
export function readOnlyGuard(inner: Provider): { provider: Provider; mutations: string[] } {
  const mutations: string[] = [];
  const mutating: readonly string[] = MUTATING_METHODS;
  const provider = new Proxy(inner, {
    get(target, key) {
      if (typeof key === "string" && mutating.includes(key)) {
        return async () => {
          mutations.push(key);
          throw new Error(`readOnlyGuard: ${key} called on a read-only path`);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { provider, mutations };
}

// ------------------------------------------- a source as another adapter (fix wave Task 7, R1/R2)

/** Capabilities `caps` without `atomicConditionalRead`: a source whose conditional read is check-then-read. */
export function notAtomic(caps: Capabilities): Capabilities {
  const out: Capabilities = { ...caps };
  delete out.atomicConditionalRead;
  return out;
}

/**
 * `inner` as a source with other capabilities and/or other validators. `capabilities` is declared
 * instead of `inner`'s. `validator` maps every non-null validator that `stat` and `list` answer to
 * the one reported; `read` maps an `ifMatch` it is handed back to the validator `inner` answered,
 * so the read stays conditional on the real one. Every other member is `inner`'s own, bound to it.
 */
export function asSource(inner: Provider, opts: { capabilities?: Capabilities; validator?: (v: string) => string }): Provider {
  const real = new Map<string, string>();
  const rewrite = (e: Entry): Entry => {
    if (opts.validator === undefined || e.validator === null) return e;
    const shown = opts.validator(e.validator);
    real.set(shown, e.validator);
    return { ...e, validator: shown };
  };
  const overrides: Partial<Provider> = {
    capabilities: opts.capabilities ?? inner.capabilities,
    stat: async (path) => {
      const e = await inner.stat(path);
      return e === null ? null : rewrite(e);
    },
    list: async (dir, cursor) => {
      const page = await inner.list(dir, cursor);
      return { ...page, entries: page.entries.map(rewrite) };
    },
    read: (path, range, ro?: ReadOptions) => {
      const ifMatch = ro?.ifMatch;
      return inner.read(path, range, ifMatch === undefined ? ro : { ...ro, ifMatch: real.get(ifMatch) ?? ifMatch });
    },
  };
  return new Proxy(inner, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/**
 * The capabilities every adapter declares, read from real provider instances built against no
 * server (building one contacts nothing; each is closed before this returns).
 */
export async function adapterCapabilities(): Promise<Record<RemoteType, Capabilities>> {
  const keys = await getAppKeys(env);
  const noFetch = (() => {
    throw new Error("no request expected");
  }) as typeof fetch;
  const remotes: Record<RemoteType, () => Promise<RemoteConfig>> = {
    s3: () =>
      validateRemoteConfig("s3", {
        endpoint: "https://s3.eu-west-1.amazonaws.com",
        region: "eu-west-1",
        bucket: "t7-bucket",
        accessKeyId: "t7-AK",
        secretAccessKey: "t7-SK",
        pathStyle: false,
        prefix: "/backups/",
        fixedPartSize: false,
      }),
    webdav: () => validateRemoteConfig("webdav", { baseUrl: "https://dav.example.com/remote.php/dav/files/me", username: "u", password: "p" }),
    sftp: () =>
      validateRemoteConfig("sftp", {
        host: "sftp.example.com",
        username: "u",
        auth: "password",
        password: "p",
        root: "backups/",
        hostKeySha256: `SHA256:${"Ab0+/".repeat(8)}abc`,
      }),
    gdrive: async () => ({
      type: "gdrive",
      config: { clientId: "t7.apps.googleusercontent.com", clientSecret: "s", refreshToken: "r", account: "a@example.com", accountId: "1" },
    }),
    onedrive: async () => ({
      type: "onedrive",
      config: {
        clientId: "11111111-2222-3333-4444-555555555555",
        clientSecret: "s",
        refreshToken: "r",
        tenant: "common",
        driveId: "f00d",
        driveType: "personal",
        account: "A",
      },
    }),
    // A config only: building the adapter contacts nothing, so this needs no connect (Task 7).
    dropbox: async () => ({
      type: "dropbox",
      config: { clientId: "t7dropboxappkey", clientSecret: "s", refreshToken: "r", accountId: "dbid:t7", account: "a@example.com" },
    }),
    // A config only (pCloud plan Task 4): building the adapter contacts nothing.
    pcloud: async () => ({
      type: "pcloud",
      config: { clientId: "t4pcloudclient", clientSecret: "s", accessToken: "t", region: "us", userId: "10000000000000012345", account: "a@example.com" },
    }),
  };
  const out = {} as Record<RemoteType, Capabilities>;
  for (const type of Object.keys(remotes) as RemoteType[]) {
    const provider = createProvider(await remotes[type](), { fetch: noFetch, oauth: { db: env.DB, keys, remoteId: "t7-none" } });
    out[type] = { ...provider.capabilities };
    await provider.close?.();
  }
  return out;
}
