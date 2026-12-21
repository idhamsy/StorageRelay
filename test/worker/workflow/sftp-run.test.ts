// Whole runs over SFTP (Plan 3B, Task 11): the TransferRun Workflow end to end with SFTP remotes
// created through the API, against the test SFTP server (test/fakes/fake-sftp.ts, reached over
// cloudflare:sockets on 127.0.0.1; ALLOW_LOCAL_HTTP="true" in the test env lets 127.0.0.1 pass the
// host rules). Runs are started with "Run now" and every instance is driven to the end with
// `introspectWorkflow` (sleeps and retry delays disabled), as in transfer-run.test.ts.
//
// The fakes are shared with other test files: every S3 object here is under the bucket
// "t11-sftp", every SFTP folder under BASE (both reset in afterAll), and every SFTP remote has a
// tagged listener of its own (test/worker/sftp-dial.ts), so its log and counts are its alone.
import { createDecryptStream } from "@storagerelay/crypto";
import { introspectWorkflow, type WorkflowInstanceIntrospector } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { overSingleUpload, partsRefused, wholeFileTooSlow } from "../../../shared/item-messages.js";
import { listItems, type RunItem } from "../../../src/db/items.js";
import { loadRemote } from "../../../src/db/remotes.js";
import { cancelRun, createRun, getRun, setStatus, type Run } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { SKIPPED_LINK, skippedLinksWarning } from "../../../src/engine/scan.js";
import { isTempName } from "../../../src/engine/streams.js";
import { transferPart } from "../../../src/engine/transfer-parts.js";
import { createProvider } from "../../../src/providers/registry.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { closeProviders, track } from "../../../src/providers/scope.js";
import { createSftpProvider } from "../../../src/providers/sftp.js";
import { Transient, type Provider, type UploadSession } from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { HOST_KEY_CHANGED, __testing, pathHash } from "../../../src/workflows/transfer-run.js";
import type { FakeSftpServerName } from "../../fakes/fake-sftp.js";
import { ACTOR, api } from "../api/jobs-helpers.js";
import { sftpTestDeps, sftpTestListener } from "../sftp-dial.js";

const MiB = 1024 * 1024;
const LONG = { timeout: 120_000 };
const noSleep = { sleep: async () => {} };

const BUCKET = "t11-sftp";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
/** Every WebDAV folder this file makes is under "/dav/<DAV_DIR>/" (reset in afterAll). */
const DAV_DIR = "t11-sftp-dav";
const SFTP_CONTROL = "http://sftp.fake.test";
/** The fake's password account (test/fakes/fake-sftp.ts; that module is Node-only). */
const SFTP_USER = "test";
const SFTP_PASSWORD = "test-password";
const WRONG_PASSWORD = "wrong-password";
const HOME = "/home/test";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every SFTP folder this file makes is under BASE (prefixes match whole segments). */
const BASE = `${HOME}/t11-${RUN}`;
const WRONG_PIN = `SHA256:${"A".repeat(43)}`;
const DST_REFUSED = "destination refused access — reconnect the remote";
const POSIX_RENAME = "posix-rename@openssh.com";
/** A server's host-key fingerprint (read when a test runs, not at module load). */
const pinOf = (server: FakeSftpServerName) => env.TEST_SFTP.servers[server].hostKeySha256;
/** `main`'s host-key fingerprint. */
const mainPin = () => pinOf("main");

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

/** Every basename seeded in this file: the hygiene test checks that none leaks. */
const usedNames = new Set<string>();
const remember = (rel: string) => usedNames.add(rel.slice(rel.lastIndexOf("/") + 1));

// ------------------------------------------------------------------------------------ bytes

/** Deterministic pseudo-random bytes (xorshift32). */
function testBytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let o = 0;
  return new ReadableStream({
    pull(controller) {
      if (o >= bytes.length) return controller.close();
      const n = Math.min(MiB, bytes.length - o);
      controller.enqueue(bytes.slice(o, o + n));
      o += n;
    },
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  const out = new Uint8Array(await new Response((await p.read(path)).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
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

/** `p` with some methods replaced; every other member is `p`'s own, bound to it. */
function wrap(p: Provider, overrides: Partial<Record<keyof Provider, unknown>>): Provider {
  return new Proxy(p, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);

// ------------------------------------------------------------------------------------ S3 sides

interface S3Dump {
  objects: { path: string; size: number; etag: string | null; isDir?: boolean }[];
  uploads: { path: string; uploadId: string }[];
}

interface S3Side {
  id: string;
  provider: Provider;
  /** "/t11-sftp/<prefix>/<rel>", as the control endpoints name it. */
  controlPath(rel: string): string;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  dump(): Promise<S3Dump>;
  /** The files under "out/", relative to it, sorted. */
  outNames(): Promise<string[]>;
}

async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t11-AK",
    secretAccessKey: "t11-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: true,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique("t11 s3"), type: "s3", config });
  expect(res.status, res.text).toBe(201);
  const provider = createS3Provider(config, { retry: noSleep });
  const controlPath = (rel: string) => `/${BUCKET}/${prefix}/${rel}`;
  const dump = async (): Promise<S3Dump> => {
    const r = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(controlPath(""))}`);
    return (await r.json()) as S3Dump;
  };
  return {
    id: res.json.id,
    provider,
    controlPath,
    put: async (rel, bytes) => {
      remember(rel);
      await provider.write(rel, streamOf(bytes), bytes.length);
    },
    dump,
    outNames: async () =>
      (await dump()).objects
        .filter((o) => o.isDir !== true && o.path.startsWith(controlPath("out/")))
        .map((o) => o.path.slice(controlPath("out/").length))
        .sort(),
  };
}

// -------------------------------------------------------------------------------- WebDAV sides

/** A WebDAV source: a fresh folder under "/dav/<DAV_DIR>/" of the fake, the remote created through the API. */
async function davSide(label: string): Promise<{ id: string; put(rel: string, bytes: Uint8Array): Promise<void> }> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`${DAV_DIR}/${root}`);
  const baseUrl = `${DAV}/dav/${DAV_DIR}/${root}/`;
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique("t11 dav"), type: "webdav", config: { baseUrl, ...creds } });
  expect(res.status, res.text).toBe(201);
  const provider = createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep });
  return {
    id: res.json.id,
    put: async (rel, bytes) => {
      remember(rel);
      if (rel.includes("/")) await provider.mkdirs(rel.slice(0, rel.lastIndexOf("/")));
      await provider.write(rel, streamOf(bytes), bytes.length);
    },
  };
}

// ---------------------------------------------------------------------------------- SFTP sides

/** One entry of the fake's `__log` (connection events carry no path; READ and WRITE carry offset and length). */
interface LogEntry {
  seq: number;
  conn: number;
  op: string;
  path?: string;
  to?: string;
  offset?: number;
  length?: number;
}

/** The fake's `__dump`, with paths relative to the remote root. */
interface SftpDump {
  files: { path: string; size: number; sha256: string; mtime: number }[];
  dirs: string[];
  links: { path: string; target: string }[];
  special: string[];
}

interface SftpSide {
  /** The remote's id (created through the API). */
  id: string;
  root: string;
  tag: string;
  abs(rel: string): string;
  /** Seeds files (`size` bytes of the fake's `seededBytes(size, seed)`), folders and links, relative to the root. */
  seed(body: {
    files?: { rel: string; size: number; seed: number; mtime?: number }[];
    dirs?: string[];
    links?: { rel: string; target: string }[];
  }): Promise<void>;
  dump(): Promise<SftpDump>;
  /** This remote's connections only (its own listener). */
  log(): Promise<LogEntry[]>;
  stats(): Promise<{ openConnections: number; openHandles: number }>;
  /** A provider over the same root on the shared port with the right login (for reading results). */
  reader(): Provider;
  /**
   * Another remote through the API, identical (same listener, root and login) except that it pins
   * `pin`: its id. (A saved remote cannot be re-pinned while one of its jobs has an active run:
   * the API answers 409 run_active.)
   */
  twin(pin: string): Promise<string>;
  /** The fake server from now on takes whole files only under the root (its `wholeFilesOnly` option). */
  serverTakesWholeFilesOnly(): Promise<void>;
  /** Switches the remote's "whole files only" through the API (PUT, as the remote form saves it). */
  setWholeFiles(on: boolean): Promise<void>;
}

const readers: Provider[] = [];
const roots: string[] = [];
const tags: { server: FakeSftpServerName; tag: string }[] = [];

async function sftpPost(endpoint: string, body: unknown, server: FakeSftpServerName = "main"): Promise<void> {
  const res = await fetch(`${SFTP_CONTROL}/${server}/${endpoint}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fake SFTP ${endpoint}: ${res.status} ${await res.text()}`);
  await res.body?.cancel();
}

async function sftpGet<T>(endpointAndQuery: string, server: FakeSftpServerName = "main"): Promise<T> {
  const res = await fetch(`${SFTP_CONTROL}/${server}/${endpointAndQuery}`);
  if (!res.ok) throw new Error(`fake SFTP ${endpointAndQuery}: ${res.status} ${await res.text()}`);
  return res.json<T>();
}

/**
 * An SFTP remote on the fake's `server` (default `main`; `plain` has no `posix-rename`, so a move
 * onto a taken name is the rename-aside sequence): a fresh root folder under BASE, a tagged
 * listener of its own, and the remote created through the API with that port, the password
 * account and `pin` (default: the server's real fingerprint); `wholeFiles`: the remote's "whole
 * files only".
 */
async function sftpSide(
  label: string,
  opts: { pin?: string; password?: string; wholeFiles?: boolean; server?: FakeSftpServerName } = {},
): Promise<SftpSide> {
  const server = opts.server ?? "main";
  const root = `${BASE}/${unique(label)}`;
  await sftpPost("__seed", { dirs: [root] }, server);
  roots.push(root);
  const target = await sftpTestListener(server);
  tags.push({ server, tag: target.tag });
  const name = unique("t11 sftp");
  const config = {
    host: target.host,
    port: target.port,
    username: SFTP_USER,
    auth: "password",
    password: opts.password ?? SFTP_PASSWORD,
    root,
    hostKeySha256: opts.pin ?? pinOf(server),
    ...(opts.wholeFiles === true ? { wholeFiles: true } : {}),
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name, type: "sftp", config });
  expect(res.status, res.text).toBe(201);
  const abs = (rel: string) => (rel === "" ? root : `${root}/${rel}`);
  const relOf = (p: string) => (p === root ? "" : p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);
  const q = encodeURIComponent(target.tag);
  return {
    id: res.json.id,
    root,
    tag: target.tag,
    abs,
    seed: async ({ files = [], dirs = [], links = [] }) => {
      for (const f of files) remember(f.rel);
      for (const l of links) remember(l.rel);
      await sftpPost(
        "__seed",
        {
          files: files.map((f) => ({ path: abs(f.rel), size: f.size, seed: f.seed, ...(f.mtime === undefined ? {} : { mtime: f.mtime }) })),
          dirs: dirs.map(abs),
          links: links.map((l) => ({ path: abs(l.rel), target: abs(l.target) })),
        },
        server,
      );
    },
    dump: async () => {
      const d = await sftpGet<SftpDump>(`__dump?prefix=${encodeURIComponent(root)}`, server);
      return {
        files: d.files.map((f) => ({ ...f, path: relOf(f.path) })),
        dirs: d.dirs.map(relOf),
        links: d.links.map((l) => ({ path: relOf(l.path), target: l.target })),
        special: d.special.map(relOf),
      };
    },
    log: () => sftpGet<LogEntry[]>(`__log?tag=${q}`, server),
    stats: () => sftpGet<{ openConnections: number; openHandles: number }>(`__stats?tag=${q}`, server),
    reader: () => {
      const shared = sftpTestDeps(server);
      const p = createSftpProvider(
        {
          host: shared.host,
          port: shared.port,
          username: SFTP_USER,
          auth: "password",
          password: SFTP_PASSWORD,
          privateKey: "",
          passphrase: "",
          hostKeySha256: pinOf(server),
          root,
        },
        { ...shared.deps, retry: noSleep },
      );
      readers.push(p);
      return p;
    },
    twin: async (pin) => {
      const twin = await api<{ id: string }>("POST", "/api/remotes", {
        name: `${name} twin ${pin.slice(7, 13)}`,
        type: "sftp",
        config: { ...config, hostKeySha256: pin },
      });
      expect(twin.status, twin.text).toBe(201);
      return twin.json.id;
    },
    serverTakesWholeFilesOnly: () => sftpPost("__options", { pathPrefix: root, wholeFilesOnly: true }, server),
    setWholeFiles: async (on) => {
      // Without the field the option is off (an API PUT without `wholeFiles` switches it off).
      const { wholeFiles: _was, ...rest } = config;
      const saved = await api("PUT", `/api/remotes/${res.json.id}`, { name, config: on ? { ...rest, wholeFiles: true } : rest });
      expect(saved.status, saved.text).toBe(200);
    },
  };
}

const fileAt = (d: SftpDump, rel: string) => d.files.find((f) => f.path === rel);
const tempFiles = (d: SftpDump) => d.files.filter((f) => isTempName(basename(f.path)));
const versionFiles = (d: SftpDump) => d.files.filter((f) => f.path.includes("/.ecs-versions/")).map((f) => f.path).sort();
/** The live files under "out/" (no temp, no version), relative to it, sorted. */
const outFiles = (d: SftpDump) =>
  d.files
    .filter((f) => f.path.startsWith("out/") && !f.path.includes("/.ecs-versions/") && !isTempName(basename(f.path)))
    .map((f) => f.path.slice("out/".length))
    .sort();
const ops = (entries: LogEntry[]) => entries.map((e) => e.op);
const connects = (entries: LogEntry[]) => entries.filter((e) => e.op === "connect").length;
const lastSeq = (entries: LogEntry[]) => entries.reduce((m, e) => Math.max(m, e.seq), 0);
const isRename = (op: string) => op === "RENAME" || op === POSIX_RENAME;

/**
 * The temp files `entries` show written under the side's "out/" (absolute path → bytes written),
 * each checked to have gone up as a server that takes whole files only wants it: opened once (no
 * reopen) and written from offset 0 on, each WRITE starting where the one before ended (no write
 * at a gap). No target under "out/" is opened at all. Fails the test otherwise.
 */
function wholeWrites(entries: LogEntry[], side: SftpSide): Map<string, number> {
  const out = `${side.abs("out")}/`;
  const written = new Map<string, number>();
  for (const e of entries) {
    if (e.path === undefined || !e.path.startsWith(out) || (e.op !== "OPEN" && e.op !== "WRITE")) continue;
    expect(isTempName(basename(e.path)), `${e.op} of a target: ${e.path}`).toBe(true);
    const at = written.get(e.path);
    if (e.op === "OPEN") {
      expect(at, `${e.path} opened again`).toBeUndefined();
      written.set(e.path, 0);
    } else {
      expect(at, `a WRITE to ${e.path} before its OPEN`).toBeDefined();
      expect(e.offset, `a WRITE at a gap in ${e.path}`).toBe(at);
      written.set(e.path, at! + (e.length ?? 0));
    }
  }
  return written;
}

/** The log once `n` connections of this remote have closed. */
const closedLog = (side: SftpSide, n = 1) =>
  waitFor(
    () => side.log(),
    (entries) => entries.filter((e) => e.op === "close").length >= n,
    `${n} close(s) on ${side.tag}`,
  );

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: unique("t11 job"),
    kind: "backup",
    concurrency: 2,
    srcPath: "in",
    dstPath: "out",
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

/** What the hygiene test reads back: every run of this file, its outputs and step results. */
const seenRuns: { runId: string; outputs: string; steps: Record<string, string> }[] = [];

/** The step names every run of a given outcome certainly ran (see Flow in transfer-run.ts). */
function stepNamesFor(status: string): string[] {
  if (status === "failed") return ["start", "janitor", "scan:0", "fail-run"];
  if (status === "cancelled") return ["start", "janitor", "scan:0"];
  return ["start", "janitor", "scan:0", "plan-start", "plan:0", "transfer-start", "batch:0", "parts-next:0", "sweep:0", "prune-mark"];
}

/** A step's persisted result as JSON; fails clearly when the step never ran. */
async function stepResult(instance: WorkflowInstanceIntrospector, name: string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no result for step ${name}`)), 5_000);
  });
  try {
    return JSON.stringify(await Promise.race([instance.waitForStepResult({ name }), timeout]));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The instance's output, copied: the RPC result it came in is disposed (workerd warns otherwise). */
async function outputOf(instance: { getOutput(): Promise<unknown> }): Promise<Finished["outputs"][number]> {
  const raw = (await instance.getOutput()) as Finished["outputs"][number];
  const out = { ...raw };
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined) (raw as unknown as Record<symbol, (() => void) | undefined>)[dispose]?.();
  return out;
}

/**
 * "Run now" on `jobId`, then waits for every Workflow instance of the run to complete. The step
 * results of the steps the run certainly ran (plus `extraSteps`) are kept for the hygiene test:
 * those of its outcome (`stepNamesFor`), or `certain` for a run whose outcome does not say which
 * (a run ended from outside while its instance worked).
 */
async function runJob(jobId: string, extraSteps: string[] = [], certain?: string[]): Promise<Finished> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(res.status, res.text).toBe(202);
    const runId = res.json.runId;
    const outputs: Finished["outputs"] = [];
    const steps: Record<string, string> = {};
    for (let n = 0; ; n++) {
      const instance = (await intro.get())[n];
      expect(instance, `instance ${n}`).toBeDefined();
      await instance!.waitForStatus("complete");
      const out = await outputOf(instance!);
      outputs.push(out);
      if (n === 0) {
        for (const name of [...(certain ?? stepNamesFor(out.status)), ...extraSteps]) steps[name] = await stepResult(instance!, name);
      }
      if (out.continuedAs === undefined) break;
    }
    const run = await getRun(env.DB, runId);
    expect(run).not.toBeNull();
    seenRuns.push({ runId, outputs: JSON.stringify(outputs), steps });
    return { runId, run: run!, outputs };
  } finally {
    await intro.dispose();
  }
}

/** A full verify run of `jobId` (decrypts and authenticates every indexed copy), driven to its end. */
async function fullVerify(jobId: string): Promise<Run> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const run = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "full", versions: false } });
    await env.TRANSFER_RUN.create({ id: run.id, params: { runId: run.id } });
    for (let n = 0; ; n++) {
      const instance = (await intro.get())[n];
      expect(instance, `instance ${n}`).toBeDefined();
      await instance!.waitForStatus("complete");
      if ((await outputOf(instance!)).continuedAs === undefined) break;
    }
    const done = await getRun(env.DB, run.id);
    expect(done).not.toBeNull();
    return done!;
  } finally {
    await intro.dispose();
  }
}

/** The names of the step attempts whose body ran, in order (`__testing.stepBody`, the body unchanged). */
function stepNames(): string[] {
  const names: string[] = [];
  __testing.stepBody = (name, body) => {
    names.push(name);
    return body;
  };
  return names;
}

async function itemsOf(runId: string): Promise<RunItem[]> {
  return (await listItems(env.DB, runId, { limit: 500 })).items;
}

function expectSucceeded(f: Finished, filesDone: number, bytesDone: number): void {
  expect(f.outputs.at(-1)).toEqual({ status: "succeeded" });
  expect(f.run).toMatchObject({
    status: "succeeded",
    filesTotal: filesDone,
    filesDone,
    filesSkipped: 0,
    filesFailed: 0,
    bytesDone,
    bytesTotal: bytesDone,
    error: null,
  });
}

afterEach(async () => {
  __testing.reset();
  await closeProviders(...readers.splice(0));
});

afterAll(async () => {
  await closeProviders(...readers.splice(0));
  const r = await fetch(`${S3}/__reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pathPrefix: `/${BUCKET}/` }),
  });
  await r.body?.cancel();
  const dav = await fetch(`${DAV}/__reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pathPrefix: `/dav/${DAV_DIR}/` }),
  }).catch(() => null);
  await dav?.body?.cancel();
  for (const server of ["main", "plain"] as const) await sftpPost("__reset", { pathPrefix: BASE }, server).catch(() => undefined);
  for (const { server, tag } of tags.splice(0)) {
    await sftpPost("__reset", { tag }, server).catch(() => undefined);
    await sftpPost("__unlisten", { tag }, server).catch(() => undefined);
  }
});

/** 40 MiB + 7: three parts of 16 MiB once encrypted. */
const BIG = 40 * MiB + 7;
/** 17 MiB + 9: over one part of 16 MiB (two parts once encrypted), so sent in parts unless the remote takes whole files only. */
const OVER_PART = 17 * MiB + 9;

// ================================================================================== tests

describe("whole runs over SFTP", LONG, () => {
  it("a backup S3 → SFTP with one multipart file and 30 small files ends succeeded, and a second run copies nothing", async () => {
    const src = await s3Side("bk-src");
    const big = testBytes(BIG, 1101);
    await src.put("in/big.bin", big);
    let small = 0;
    for (let i = 0; i < 30; i++) {
      await src.put(`in/s/f-${String(i).padStart(2, "0")}.txt`, testBytes(100 + i, 1200 + i));
      small += 100 + i;
    }
    const dst = await sftpSide("bk-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    const first = await runJob(job);
    expectSucceeded(first, 31, BIG + small);
    const d1 = await dst.dump();
    expect(outFiles(d1)).toHaveLength(31);
    expect(tempFiles(d1)).toEqual([]);
    const reader = dst.reader();
    expect(await sha256Hex(await decryptAll(reader, "out/big.bin"))).toBe(await sha256Hex(big));
    expect(await decryptAll(reader, "out/s/f-07.txt")).toEqual(testBytes(107, 1207));
    // The multipart file was renamed into place once, from its temp file.
    const log1 = await dst.log();
    expect(log1.filter((e) => isRename(e.op) && e.to === dst.abs("out/big.bin"))).toHaveLength(1);

    const since = lastSeq(await closedLog(dst));
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 31, filesDone: 0, filesSkipped: 31, filesFailed: 0 });
    expect(await dst.dump()).toEqual(d1);
    // Nothing was written, renamed or removed on the server.
    const written = (await dst.log()).filter((e) => e.seq > since && ["WRITE", "RENAME", POSIX_RENAME, "REMOVE", "SETSTAT"].includes(e.op));
    expect(written).toEqual([]);
  });

  it("the option off, a server that refuses parts: a refused temp-file OPEN or part WRITE fails the item with partsRefused naming the request (its advice: the remote's option) and leaves no temp file; a part size above the file's size still sends it in one write", async () => {
    const src = await s3Side("pr-src");
    const big = testBytes(BIG, 1150);
    await src.put("in/big.bin", big);
    const dst = await sftpSide("pr-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const cases = [
      ["OPEN", "PartsBeginUnsupported"],
      ["WRITE", "PartWriteUnsupported"],
    ] as const;
    for (const [op, code] of cases) {
      await sftpPost("__fault", { pathPrefix: `${dst.abs("out")}/`, op, status: "OP_UNSUPPORTED", tag: dst.tag });
      const done = await runJob(job);
      expect(done.run, op).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1 });
      expect((await itemsOf(done.runId)).find((i) => i.path === "big.bin"), op).toMatchObject({ status: "failed", error: partsRefused(code) });
      expect(tempFiles(await dst.dump()), op).toEqual([]);
    }
    // Not what the message advises (the remote's "whole files only", which sends every file in one
    // write up to its limit), but still so: a part size above the file's size sends it in one write.
    const whole = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 64 });
    expectSucceeded(await runJob(whole), 1, BIG);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(big));
  });

  it("a backup SFTP → S3 ends succeeded; changing one source file copies only that file", async () => {
    const src = await sftpSide("sb-src");
    await src.seed({
      files: [
        { rel: "in/a.bin", size: 2 * MiB + 3, seed: 1301 },
        { rel: "in/b.txt", size: 1000, seed: 1302 },
        { rel: "in/sub/c.txt", size: 17, seed: 1303 },
      ],
    });
    const dst = await s3Side("sb-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    const first = await runJob(job);
    expectSucceeded(first, 3, 2 * MiB + 3 + 1000 + 17);
    const s1 = await src.dump();
    for (const rel of ["a.bin", "b.txt", "sub/c.txt"]) {
      expect(await sha256Hex(await decryptAll(dst.provider, `out/${rel}`)), rel).toBe(fileAt(s1, `in/${rel}`)!.sha256);
    }
    const etags = async () => {
      const d = await dst.dump();
      return Object.fromEntries(d.objects.map((o) => [o.path.slice(dst.controlPath("out/").length), o.etag]));
    };
    const before = await etags();

    // b.txt changes (size and mtime: all SFTP can tell); a.bin and sub/c.txt do not.
    await src.seed({ files: [{ rel: "in/b.txt", size: 1200, seed: 1304, mtime: Math.floor(Date.now() / 1000) + 60 }] });
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 1, filesSkipped: 2, filesFailed: 0, error: null });
    const items = await itemsOf(second.runId);
    expect(items.filter((i) => i.status === "done").map((i) => i.path)).toEqual(["b.txt"]);
    const after = await etags();
    expect(after["a.bin"]).toBe(before["a.bin"]);
    expect(after["sub/c.txt"]).toBe(before["sub/c.txt"]);
    expect(after["b.txt"]).not.toBe(before["b.txt"]);
    expect(await sha256Hex(await decryptAll(dst.provider, "out/b.txt"))).toBe(fileAt(await src.dump(), "in/b.txt")!.sha256);
  });

  it("mirror + versions S3 → SFTP: a removed file moves to .ecs-versions and finalize prunes beyond keep_versions", async () => {
    const src = await s3Side("mv-src");
    const v = [100, 110, 120].map((n, i) => testBytes(n, 1400 + i));
    const bBytes = testBytes(200, 1410);
    await src.put("in/a.txt", v[0]!);
    await src.put("in/b.txt", bBytes);
    await src.put("in/c.txt", testBytes(300, 1411));
    await src.put("in/d.txt", testBytes(400, 1412));
    const dst = await sftpSide("mv-dst");
    // Mirror onto SFTP needs encrypted names (the API refuses plaintext names: case-insensitive risk).
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      transform: "encrypt",
      encryptNames: true,
      mirror: true,
      keepVersions: 1,
    });
    expectSucceeded(await runJob(job), 4, 1000);

    // Run 2: a.txt changes; its first copy becomes a version.
    await src.put("in/a.txt", v[1]!);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 3, filesFailed: 0 });
    const afterSecond = await listVersions(env.DB, job, "a.txt");
    expect(afterSecond).toHaveLength(1);
    const firstVersion = afterSecond[0]!.versionPath;
    expect(versionFiles(await dst.dump())).toEqual([firstVersion]);

    // Run 3: a.txt changes again (keep 1: the oldest version is pruned) and b.txt is removed.
    await src.put("in/a.txt", v[2]!);
    await src.provider.delete("in/b.txt");
    const since = lastSeq(await closedLog(dst));
    const third = await runJob(job);
    expect(third.outputs).toEqual([{ status: "succeeded" }]);
    expect(third.run).toMatchObject({ status: "succeeded", filesDone: 1, filesDeleted: 1, filesFailed: 0, mirrorState: "go", error: null });

    const aVersions = await listVersions(env.DB, job, "a.txt");
    expect(aVersions).toMatchObject([{ reason: "replaced", expired: false }]);
    const bVersions = await listVersions(env.DB, job, "b.txt");
    expect(bVersions).toMatchObject([{ reason: "deleted", runId: third.runId, expired: false }]);
    const d = await dst.dump();
    expect(versionFiles(d)).toEqual([aVersions[0]!.versionPath, bVersions[0]!.versionPath].sort());
    expect(versionFiles(d)).not.toContain(firstVersion); // pruned in finalize
    expect(outFiles(d)).toHaveLength(3); // a, c, d (encrypted names)
    expect(tempFiles(d)).toEqual([]);

    const reader = dst.reader();
    expect(await decryptAll(reader, aVersions[0]!.versionPath)).toEqual(v[1]);
    expect(await decryptAll(reader, bVersions[0]!.versionPath)).toEqual(bBytes);
    // The removed file was renamed on the server, never copied through the Worker.
    const log = (await dst.log()).filter((e) => e.seq > since);
    expect(log.filter((e) => isRename(e.op) && e.to === dst.abs(bVersions[0]!.versionPath))).toHaveLength(1);
    expect(log.filter((e) => e.op === "WRITE" && e.path === dst.abs(bVersions[0]!.versionPath))).toEqual([]);
    expect(log.filter((e) => e.op === "REMOVE" && e.path === dst.abs(firstVersion))).toHaveLength(1);
  });
});

describe("connect failures end the run after one connection", LONG, () => {
  it("a run whose SFTP source has a wrong pin fails with HOST_KEY_CHANGED, and the server saw one connection and no login", async () => {
    const src = await sftpSide("pin-src", { pin: WRONG_PIN });
    await src.seed({ files: [{ rel: "in/a.txt", size: 50, seed: 1501 }] });
    const dst = await s3Side("pin-src-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain" });

    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesTotal: 0, filesFailed: 0 });
    const entries = await closedLog(src);
    expect(connects(entries)).toBe(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);
    expect(ops(entries)).toContain("kex-failed");
    expect((await dst.dump()).objects).toEqual([]);
  });

  it("a run whose SFTP destination has a wrong pin (50 files) fails with HOST_KEY_CHANGED: exactly one connect in the fake's log, 0 failed items", async () => {
    const src = await s3Side("pin-dst-src");
    for (let i = 0; i < 50; i++) await src.put(`in/p-${String(i).padStart(2, "0")}.txt`, testBytes(20 + i, 1600 + i));
    const dst = await sftpSide("pin-dst", { pin: WRONG_PIN });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain", concurrency: 3 });

    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesTotal: 50, filesDone: 0, filesFailed: 0 });
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    const entries = await closedLog(dst);
    expect(connects(entries)).toBe(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);
    expect((await dst.dump()).files).toEqual([]);
  });

  it("a run whose SFTP destination has a wrong password fails 'destination refused access — reconnect the remote': exactly one connect and one login attempt", async () => {
    const src = await s3Side("pw-src");
    for (let i = 0; i < 10; i++) await src.put(`in/w-${i}.txt`, testBytes(30 + i, 1700 + i));
    const dst = await sftpSide("pw-dst", { password: WRONG_PASSWORD });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain", concurrency: 3 });

    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesFailed: 0, filesDone: 0 });
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    const entries = await closedLog(dst);
    expect(connects(entries)).toBe(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual(["auth:password:fail"]);
    expect((await dst.dump()).files).toEqual([]);
  });

  it("(final review I-1) the host key changes after part 1 of a multipart upload: one connect and no login after the change, the temp file and its session kept; the next run's janitor (pin fixed) removes the temp file", async () => {
    const src = await s3Side("mid-src");
    const big = testBytes(BIG, 1751);
    await src.put("in/big.bin", big);
    const dst = await sftpSide("mid-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    // The same server, listener and folder, saved with another pin. Switching the job's
    // destination to it mid-run is, for every later step, exactly a server whose key changed (a
    // remote cannot be re-pinned through the API while its job runs: 409 run_active).
    const wrongPinned = await dst.twin(WRONG_PIN);
    const pointJobAt = (id: string) =>
      env.DB.prepare("UPDATE jobs SET dst_remote_id = ? WHERE id = ?").bind(id, job).run();
    const temps: string[] = [];
    let since = -1;
    // Nothing in a hook the engine calls may assert or throw (the engine would take it for an
    // item failure): what goes wrong there is kept and checked after the run.
    let hookFailure: unknown;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
          const s = await p.dst.beginUpload(path, hint);
          temps.push(String(s.tmp));
          return s;
        },
        uploadPart: async (s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          const receipt = await p.dst.uploadPart(s, partNumber, body, size);
          if (partNumber === 1 && since < 0) {
            // Part 1 is on the server; from the next step on, the destination pins another key.
            try {
              await pointJobAt(wrongPinned);
              since = lastSeq(await dst.log());
            } catch (e) {
              hookFailure = e;
            }
          }
          return receipt;
        },
      }),
    });

    const first = await runJob(job);
    expect(hookFailure).toBeUndefined();
    expect(first.outputs).toEqual([{ status: "failed" }]);
    expect(first.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesDone: 0, filesFailed: 0 });
    expect(since).toBeGreaterThan(0);
    expect(temps).toHaveLength(1);
    // After the change: the part step's one connection, refused during the key exchange. The
    // run's failure did not dial again to abort the upload.
    const after = (
      await waitFor(
        () => dst.log(),
        (entries) => entries.some((e) => e.seq > since && e.op === "kex-failed"),
        "the refused connection to close",
      )
    ).filter((e) => e.seq > since);
    expect(connects(after)).toBe(1);
    expect(ops(after).filter((op) => op.startsWith("auth:"))).toEqual([]);
    expect(ops(after)).toContain("kex-failed");
    // The upload is kept: its temp file on the server, its session on the item.
    const [item] = await itemsOf(first.runId);
    expect(item).toMatchObject({ path: "big.bin", partsDone: 1 });
    expect(item!.sessionSealed).not.toBeNull();
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([temps[0]]);

    // The pin fixed, the next run's janitor aborts the first upload (its temp file removed), and
    // the file goes up again under a new temp name.
    __testing.reset();
    await pointJobAt(dst.id);
    const second = await runJob(job);
    expectSucceeded(second, 1, BIG);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).toBeNull();
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect((await dst.log()).filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(big));
  });
});

describe("links, connections and cancel", LONG, () => {
  it("a source with two folder links ends succeeded with the warning 'skipped 2 links or special files'", async () => {
    const src = await sftpSide("ln-src");
    await src.seed({
      files: [
        { rel: "in/a.txt", size: 70, seed: 1801 },
        { rel: "in/sub/b.txt", size: 80, seed: 1802 },
        { rel: "elsewhere-1/x.txt", size: 90, seed: 1803 },
        { rel: "elsewhere-2/y.txt", size: 95, seed: 1804 },
      ],
      links: [
        { rel: "in/link-one", target: "elsewhere-1" },
        { rel: "in/link-two", target: "elsewhere-2" },
      ],
    });
    const dst = await s3Side("ln-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain" });

    const done = await runJob(job);
    expect(skippedLinksWarning(2)).toBe("skipped 2 links or special files");
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({
      status: "succeeded",
      filesTotal: 4,
      filesDone: 2,
      filesSkipped: 2,
      filesFailed: 0,
      bytesDone: 150,
      warning: "skipped 2 links or special files",
      error: null,
    });
    const items = await itemsOf(done.runId);
    for (const path of ["link-one", "link-two"]) {
      expect(items.find((i) => i.path === path), path).toMatchObject({ action: "skip", status: "skipped", error: SKIPPED_LINK });
    }
    expect(await dst.outNames()).toEqual(["a.txt", "sub/b.txt"]);
  });

  it("after a run, the fake has no open connection and no open handle", async () => {
    const src = await sftpSide("oc-src");
    await src.seed({
      files: [
        { rel: "in/a.bin", size: 3 * MiB + 1, seed: 1901 },
        { rel: "in/mid.bin", size: 17 * MiB + 5, seed: 1902 },
        { rel: "in/small.txt", size: 33, seed: 1903 },
      ],
    });
    const dst = await sftpSide("oc-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    const done = await runJob(job);
    expectSucceeded(done, 3, 3 * MiB + 1 + 17 * MiB + 5 + 33);
    for (const side of [src, dst]) {
      expect(await waitFor(() => side.stats(), (s) => s.openConnections === 0, `${side.tag} to close`)).toMatchObject({
        openConnections: 0,
        openHandles: 0,
      });
      // Every connection the run made was closed by the run (a step closes what it opened).
      const entries = await side.log();
      expect(connects(entries)).toBeGreaterThan(0);
      expect(entries.filter((e) => e.op === "close")).toHaveLength(connects(entries));
    }
    expect(tempFiles(await dst.dump())).toEqual([]);
  });

  it("with job concurrency 3, no step ever has more than one connection to the same SFTP remote", async () => {
    const src = await sftpSide("cc-src");
    await src.seed({
      files: [
        ...Array.from({ length: 12 }, (_, i) => ({ rel: `in/c-${String(i).padStart(2, "0")}.txt`, size: 1000 + i, seed: 2000 + i })),
        { rel: "in/mid.bin", size: 17 * MiB + 3, seed: 2020 },
      ],
    });
    const dst = await sftpSide("cc-dst");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: 16,
      concurrency: 3,
    });
    // Every step builds its providers once, through contextFor (where this hook runs): the
    // fake's last log entry for each remote at that moment is the step's boundary. Steps run one
    // after another, and a connection's "connect" is logged before any answer the step waited
    // for, so the connects between two boundaries belong to the earlier step.
    const boundaries: { src: number; dst: number }[] = [];
    __testing.wrapProviders = async (p) => {
      boundaries.push({ src: lastSeq(await src.log()), dst: lastSeq(await dst.log()) });
      return p;
    };

    const done = await runJob(job);
    expectSucceeded(done, 13, 12 * 1000 + 66 + 17 * MiB + 3);
    expect(boundaries.length).toBeGreaterThanOrEqual(8);
    for (const side of ["src", "dst"] as const) {
      const entries = await closedLog(side === "src" ? src : dst);
      const perStep = boundaries.map(() => 0);
      let beforeFirst = 0;
      for (const e of entries) {
        if (e.op !== "connect") continue;
        let at = -1;
        for (let i = 0; i < boundaries.length; i++) if (e.seq > boundaries[i]![side]) at = i;
        if (at < 0) beforeFirst++;
        else perStep[at] = (perStep[at] ?? 0) + 1;
      }
      expect(beforeFirst, side).toBe(0);
      expect(Math.max(...perStep), `${side}: connections per step ${JSON.stringify(perStep)}`).toBe(1);
      expect(perStep.filter((n) => n === 1).length, side).toBeGreaterThanOrEqual(3); // scan/plan, batches, parts
    }
  });

  it("a cancelled run leaves no temp file on the SFTP destination", async () => {
    const src = await s3Side("cx-src");
    await src.put("in/hold.bin", testBytes(71, 2101));
    const dst = await sftpSide("cx-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain", concurrency: 1 });
    let refusedDelete = false;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        // The temp file is written; while it waits to be renamed the user cancels, and the
        // rename then fails transiently, so the item stays claimed with its temp on the server.
        move: async (from: string, to: string) => {
          if (to === "out/hold.bin") {
            await cancelRun(env.DB, runId, ACTOR);
            throw new Transient("sftp rename failed");
          }
          return p.dst.move(from, to);
        },
        // The transfer's own cleanup of the temp fails once: only the cancel can remove it.
        delete: async (path: string) => {
          if (isTempName(basename(path)) && !refusedDelete) {
            refusedDelete = true;
            throw new Transient("sftp remove failed");
          }
          return p.dst.delete(path);
        },
      }),
    });

    const done = await runJob(job);
    expect(refusedDelete).toBe(true);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(fileAt(d, "out/hold.bin")).toBeUndefined();
    expect((await itemsOf(done.runId)).find((i) => i.path === "hold.bin")).toMatchObject({ status: "pending" });
    // The temp really was on the server and was removed there.
    const log = await dst.log();
    const tempWrites = [...new Set(log.filter((e) => e.op === "WRITE" && isTempName(basename(e.path ?? ""))).map((e) => e.path))];
    expect(tempWrites).toHaveLength(1);
    expect(log.filter((e) => e.op === "REMOVE" && e.path === tempWrites[0]).length).toBeGreaterThanOrEqual(1);
  });

  it("(Task 10 review) a Workflow cancel during an SFTP multipart upload ends the run cancelled, removes the temp file and leaves the target untouched", async () => {
    const src = await s3Side("cm-src");
    await src.put("in/big.bin", testBytes(BIG, 2201));
    const dst = await sftpSide("cm-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    expectSucceeded(await runJob(job), 1, BIG);
    const target = fileAt(await dst.dump(), "out/big.bin");
    expect(target).toBeDefined();

    // The source changes; the next run replaces the file in three parts and is cancelled during part 2.
    await src.put("in/big.bin", testBytes(BIG, 2202));
    const parts: number[] = [];
    const temps: string[] = [];
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
          const s = await p.dst.beginUpload(path, hint);
          temps.push(String(s.tmp));
          return s;
        },
        uploadPart: async (s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          parts.push(partNumber);
          // Part 2 is under way when the user cancels; it still finishes, part 3 never starts.
          if (partNumber === 2) await cancelRun(env.DB, runId, ACTOR);
          return p.dst.uploadPart(s, partNumber, body, size);
        },
      }),
    });

    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run).toMatchObject({ status: "cancelled", filesDone: 0 });
    expect(parts).toEqual([1, 2]);
    expect(temps).toHaveLength(1);
    expect(isTempName(basename(temps[0]!))).toBe(true);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(fileAt(d, "out/big.bin")).toEqual(target); // untouched: same bytes, same mtime
    expect((await dst.log()).filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
    expect((await itemsOf(done.runId)).find((i) => i.path === "big.bin")).toMatchObject({
      status: "pending",
      sessionSealed: null,
      partsDone: 0,
    });
  });

  it("(Task 10 review) SFTP → SFTP: a part retried with part_in_flight set restarts the file under a new temp name, the first temp is unlinked, and the result decrypts to the source", async () => {
    const src = await sftpSide("rs-src");
    await src.seed({ files: [{ rel: "in/big.bin", size: BIG, seed: 2301 }] });
    const dst = await sftpSide("rs-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const temps: string[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
          const s = await p.dst.beginUpload(path, hint);
          temps.push(String(s.tmp));
          return s;
        },
      }),
    });
    // The state a crash leaves after part 2 went up but before the database recorded it (Task 10's
    // S4): the part is written, then the item's row and the run's bytes are put back as they were
    // before, with part_in_flight = 1, and the step fails. Its retry finds part_in_flight set on a
    // source with no strong validator, so the file must start over under a fresh plan.
    let crashed = false;
    const outcomes: unknown[] = [];
    __testing.transferPart = async (ctx, item, k, opts) => {
      if (k === 1 && !crashed) {
        crashed = true;
        const row = await env.DB.prepare("SELECT session_sealed FROM run_items WHERE run_id = ? AND path = ?")
          .bind(ctx.run.id, item.path)
          .first<{ session_sealed: string }>();
        const bytes = await env.DB.prepare("SELECT bytes_done FROM runs WHERE id = ?").bind(ctx.run.id).first<{ bytes_done: number }>();
        const r = await transferPart(ctx, item, k, opts);
        expect(r).toBe("ok");
        await env.DB.prepare("UPDATE run_items SET session_sealed = ?, parts_done = 1, part_in_flight = 1 WHERE run_id = ? AND path = ?")
          .bind(row!.session_sealed, ctx.run.id, item.path)
          .run();
        await env.DB.prepare("UPDATE runs SET bytes_done = ? WHERE id = ?").bind(bytes!.bytes_done, ctx.run.id).run();
        throw new Transient("sftp connection lost");
      }
      const r = await transferPart(ctx, item, k, opts);
      outcomes.push(r);
      return r;
    };

    const done = await runJob(job);
    expectSucceeded(done, 1, BIG);
    expect(crashed).toBe(true);
    expect(outcomes.filter((o) => o === "restarted")).toHaveLength(1);
    // A new temp name for the restarted file; the first temp was unlinked on the server.
    expect(temps).toHaveLength(2);
    expect(temps[1]).not.toBe(temps[0]);
    for (const t of temps) expect(isTempName(basename(t))).toBe(true);
    expect((await dst.log()).filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(fileAt(await src.dump(), "in/big.bin")!.sha256);
    expect((await itemsOf(done.runId)).find((i) => i.path === "big.bin")).toMatchObject({ status: "done", attempts: 1 });
  });
});

describe("(C2 M-1) overlapping batch attempts", LONG, () => {
  it("the C2 M-1 scenario: an SFTP batch attempt that outlives its retry cannot mix bytes into the copy", async () => {
    const src = await s3Side("m1-src");
    const big = testBytes(3 * MiB + 11, 2501);
    const small = testBytes(300, 2502);
    await src.put("in/m1/big.bin", big);
    await src.put("in/m1/small.txt", small);
    const dst = await sftpSide("m1-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, concurrency: 1 });
    let stopped!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => {
      stopped = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let stale: Promise<unknown> | null = null;
    __testing.stepBody = (name, body) => {
      if (name !== "batch:0") return body;
      stale = body;
      // The step's timeout: the platform retries while the first attempt is still writing big.bin
      // (its callback is not stopped). Before the fence, both wrote the same temp file.
      return paused.then(() => ({ retry: "Transient" }));
    };
    const writes: string[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes.push(path);
          // The retry's first write (big.bin again): from here both attempts write at once.
          if (writes.length === 2) resume();
          if (writes.length !== 1) return p.dst.write(path, body, size);
          let first = true;
          const slowed = body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              async transform(chunk, controller) {
                controller.enqueue(chunk);
                if (first) {
                  first = false;
                  stopped();
                  await resumed;
                }
              },
            }),
          );
          return p.dst.write(path, slowed, size);
        },
      }),
    });

    const done = await runJob(job);
    expect(stale).not.toBeNull();
    await stale; // the first attempt's body, which outlived its step

    // The two attempts wrote big.bin to two different temp files.
    const bigTemps = writes.filter((w) => w.startsWith("out/m1/") && isTempName(basename(w))).slice(0, 2);
    expect(bigTemps).toHaveLength(2);
    expect(bigTemps[0]).not.toBe(bigTemps[1]);
    expectSucceeded(done, 2, big.length + small.length);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(outFiles(d)).toEqual(["m1/big.bin", "m1/small.txt"]);
    const reader = dst.reader();
    expect(await sha256Hex(await decryptAll(reader, "out/m1/big.bin"))).toBe(await sha256Hex(big));
    expect(await decryptAll(reader, "out/m1/small.txt")).toEqual(small);

    // A full verify reads and authenticates every copy: no damaged copy.
    const verify = await fullVerify(job);
    expect(verify).toMatchObject({ kind: "verify", status: "succeeded", filesTotal: 2, filesDone: 2, filesFailed: 0 });
  });
});

describe("a file alone in its step that is too slow (plan sftp-big, Task 6, Q8)", LONG, () => {
  const MINUTE = 60_000;

  /** The test's clock for `batch()` (`__testing.wholeStepClock`): only a source read moves it. */
  function testClock() {
    const c = { t: 1_000_000 };
    __testing.wholeStepClock = () => c.t;
    return {
      move: () => {
        c.t += 51 * MINUTE;
      },
    };
  }

  /** `body`, calling `move` once it handed out its first chunk (one chunk per pull). */
  function moving(body: ReadableStream<Uint8Array>, move: () => void): ReadableStream<Uint8Array> {
    const reader = body.getReader();
    let first = true;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
          if (first) {
            first = false;
            move();
          }
        },
        cancel: (reason) => reader.cancel(reason),
      },
      { highWaterMark: 0 },
    );
  }

  /**
   * Wraps the source's `read` and `readWithEntry` (whichever it has) of every step: a read of
   * `path` (the remote's own path) runs `onRead(n)` (n: that path's read number, from 1, over the
   * whole run), which throws or answers whether the body moves the clock.
   */
  function slowSource(path: string, onRead: (n: number) => boolean, move: () => void): void {
    let n = 0;
    __testing.wrapProviders = (p) => {
      const src = p.src;
      const read = src.read.bind(src);
      const over: Partial<Record<keyof Provider, unknown>> = {
        read: async (...args: Parameters<Provider["read"]>) => {
          const slow = args[0] === path ? onRead(++n) : false;
          const body = await read(...args);
          return slow ? moving(body, move) : body;
        },
      };
      if (typeof src.readWithEntry === "function") {
        const withEntry = src.readWithEntry.bind(src);
        over.readWithEntry = async (q: string) => {
          const slow = q === path ? onRead(++n) : false;
          const got = await withEntry(q);
          return slow ? { ...got, body: moving(got.body, move) } : got;
        };
      }
      return { src: wrap(src, over), dst: p.dst };
    };
  }

  /** One item as the items API answers it (`GET /api/runs/:id/items`, filtered by status). */
  async function apiItem(runId: string, status: string, path: string): Promise<{ status: string; error: string | null; attempts: number }> {
    const r = await api<{ items: { path: string; status: string; error: string | null; attempts: number }[] }>(
      "GET",
      `/api/runs/${runId}/items?status=${status}`,
    );
    expect(r.status, r.text).toBe(200);
    const item = r.json.items.find((i) => i.path === path);
    expect(item, path).toBeDefined();
    return item!;
  }

  it("the slow file alone after a batch of 50 others: batch:1 and batch:1~2 ran, no batch:1~3; it fails wholeFileTooSlow of the destination, the 50 others are copied, no temp file is left", async () => {
    const src = await s3Side("ts-src");
    let small = 0;
    for (let i = 0; i < 50; i++) {
      await src.put(`in/a-${String(i).padStart(2, "0")}.txt`, testBytes(50 + i, 2600 + i));
      small += 50 + i;
    }
    const slow = testBytes(2 * MiB + 5, 2650);
    await src.put("in/z-slow.bin", slow);
    const dst = await sftpSide("ts-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const clock = testClock();
    slowSource("in/z-slow.bin", () => true, clock.move);
    const names = stepNames();

    const done = await runJob(job, ["batch:1", "batch:1~2"]);
    expect(names).toContain("batch:1");
    expect(names).toContain("batch:1~2");
    expect(names).not.toContain("batch:1~3");
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 50, filesFailed: 1, bytesDone: small });
    const items = await itemsOf(done.runId);
    // SFTP without "whole files only" takes large files in parts: text (b).
    expect(items.find((i) => i.path === "z-slow.bin")).toMatchObject({ status: "failed", error: wholeFileTooSlow(true) });
    expect(items.filter((i) => i.status === "done")).toHaveLength(50);
    const d = await dst.dump();
    expect(outFiles(d)).toHaveLength(50);
    expect(outFiles(d)).not.toContain("z-slow.bin");
    expect(tempFiles(d)).toEqual([]);
  });

  it("one file, slow on every read: steps batch:0 and batch:0~2, no batch:0~3; it fails wholeFileTooSlow(false) on a remote that takes whole files only, and the items API answers attempts 2", async () => {
    const src = await s3Side("ts1-src");
    await src.put("in/one.bin", testBytes(MiB + 3, 2660));
    const dst = await sftpSide("ts1-dst", { wholeFiles: true });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const clock = testClock();
    slowSource("in/one.bin", () => true, clock.move);
    const names = stepNames();

    const done = await runJob(job, ["batch:0~2"]);
    expect(names.filter((n) => n.startsWith("batch:0"))).toEqual(["batch:0", "batch:0~2"]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1 });
    expect(await apiItem(done.runId, "failed", "one.bin")).toEqual(
      expect.objectContaining({ status: "failed", error: wholeFileTooSlow(false), attempts: 2 }),
    );
    expect(tempFiles(await dst.dump())).toEqual([]);
  });

  it("one file, slow once and fast on the retry: copied, the run succeeds, and the items API answers attempts 1", async () => {
    const src = await s3Side("ts2-src");
    const bytes = testBytes(MiB + 7, 2670);
    await src.put("in/once.bin", bytes);
    const dst = await sftpSide("ts2-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const clock = testClock();
    slowSource("in/once.bin", (n) => n === 1, clock.move);
    const names = stepNames();

    const done = await runJob(job, ["batch:0~2"]);
    expect(names.filter((n) => n.startsWith("batch:0"))).toEqual(["batch:0", "batch:0~2"]);
    expectSucceeded(done, 1, bytes.length);
    expect(await apiItem(done.runId, "done", "once.bin")).toEqual(expect.objectContaining({ status: "done", error: null, attempts: 1 }));
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/once.bin"))).toBe(await sha256Hex(bytes));
    expect(tempFiles(await dst.dump())).toEqual([]);
  });

  it("two files in one batch, the clock moved 51 minutes while one of them is read: both are copied (no deadline for a batch of two or more)", async () => {
    const src = await s3Side("ts3-src");
    const a = testBytes(MiB + 11, 2680);
    const b = testBytes(3000, 2681);
    await src.put("in/a.bin", a);
    await src.put("in/b.txt", b);
    const dst = await sftpSide("ts3-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const clock = testClock();
    slowSource("in/a.bin", () => true, clock.move);
    const names = stepNames();

    const done = await runJob(job);
    expectSucceeded(done, 2, a.length + b.length);
    expect(names).not.toContain("batch:0~2");
    const reader = dst.reader();
    expect(await sha256Hex(await decryptAll(reader, "out/a.bin"))).toBe(await sha256Hex(a));
    expect(await decryptAll(reader, "out/b.txt")).toEqual(b);
  });

  it("a parted upload (the option off, a server that takes parts) with the clock moved during a part: copied, attempts 0 (only a generation moves it)", async () => {
    const src = await s3Side("ts4-src");
    const big = testBytes(17 * MiB + 9, 2690);
    await src.put("in/parted.bin", big);
    const dst = await sftpSide("ts4-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const clock = testClock();
    let reads = 0;
    slowSource(
      "in/parted.bin",
      () => {
        reads++;
        return true;
      },
      clock.move,
    );

    const done = await runJob(job);
    expectSucceeded(done, 1, big.length);
    expect(reads).toBeGreaterThan(0); // the parts read the file through the wrapper
    expect(await apiItem(done.runId, "done", "parted.bin")).toEqual(expect.objectContaining({ status: "done", attempts: 0 }));
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/parted.bin"))).toBe(await sha256Hex(big));
  });

  it("one file whose first slow try is the Workflow's last try of the step (told by the step's name): it fails in batch:0~6 with attempts 1, and no batch-fail:0 ran", async () => {
    const src = await s3Side("ts5-src");
    await src.put("in/last.bin", testBytes(MiB + 13, 2700));
    const dst = await sftpSide("ts5-dst", { wholeFiles: true });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const clock = testClock();
    const names: string[] = [];
    let current = "";
    __testing.stepBody = (name, body) => {
      current = name;
      names.push(name);
      return body;
    };
    const failing = new Set(["batch:0", "batch:0~2", "batch:0~3", "batch:0~4", "batch:0~5"]);
    slowSource(
      "in/last.bin",
      () => {
        if (failing.has(current)) throw new Transient("source read failed: network error");
        return current === "batch:0~6";
      },
      clock.move,
    );

    const done = await runJob(job, ["batch:0~6"]);
    expect(names.filter((n) => n.startsWith("batch:0"))).toEqual(["batch:0", "batch:0~2", "batch:0~3", "batch:0~4", "batch:0~5", "batch:0~6"]);
    expect(names).not.toContain("batch-fail:0");
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1 });
    expect(await apiItem(done.runId, "failed", "last.bin")).toEqual(
      expect.objectContaining({ status: "failed", error: wholeFileTooSlow(false), attempts: 1 }),
    );
    expect(tempFiles(await dst.dump())).toEqual([]);
  });

  it("a second run fails the file again in two tries (the count is per run)", async () => {
    const src = await s3Side("ts6-src");
    await src.put("in/again.bin", testBytes(MiB + 17, 2710));
    const dst = await sftpSide("ts6-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    for (const run of [1, 2]) {
      const clock = testClock();
      slowSource("in/again.bin", () => true, clock.move);
      const names = stepNames();
      const done = await runJob(job);
      expect(names.filter((n) => n.startsWith("batch:0")), `run ${run}`).toEqual(["batch:0", "batch:0~2"]);
      expect(done.run, `run ${run}`).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
      expect(await apiItem(done.runId, "failed", "again.bin"), `run ${run}`).toEqual(
        expect.objectContaining({ error: wholeFileTooSlow(true), attempts: 2 }),
      );
    }
  });
});

describe("a server that takes whole files only (plan sftp-big, Task 7)", LONG, () => {
  /** `src` with its reads of `path` (`read`, and `readWithEntry` when it has one) reported to `onRead`. */
  function countingReads(src: Provider, path: string, onRead: () => void): Provider {
    const read = src.read.bind(src);
    const over: Partial<Record<keyof Provider, unknown>> = {
      read: (...args: Parameters<Provider["read"]>) => {
        if (args[0] === path) onRead();
        return read(...args);
      },
    };
    if (typeof src.readWithEntry === "function") {
      const withEntry = src.readWithEntry.bind(src);
      over.readWithEntry = (q: string) => {
        if (q === path) onRead();
        return withEntry(q);
      };
    }
    return wrap(src, over);
  }

  /** The connection is destroyed at the first WRITE under the side's "out/" past `afterBytes` (once). */
  const dropWriteAfter = (side: SftpSide, afterBytes: number) =>
    sftpPost("__fault", { pathPrefix: `${side.abs("out")}/`, op: "WRITE", status: "drop", afterBytes, tag: side.tag });

  it("the option on: a big file and a small one are each copied in one write (no reopen, no write at a gap), a second run copies nothing, and a full verify passes", async () => {
    const src = await s3Side("wo-src");
    const big = testBytes(BIG, 2701);
    const small = testBytes(3000, 2702);
    await src.put("in/big.bin", big);
    await src.put("in/small.txt", small);
    const dst = await sftpSide("wo-dst", { wholeFiles: true });
    await dst.serverTakesWholeFilesOnly();
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    const first = await runJob(job);
    expectSucceeded(first, 2, BIG + 3000);
    const d1 = await dst.dump();
    expect(outFiles(d1)).toEqual(["big.bin", "small.txt"]);
    expect(tempFiles(d1)).toEqual([]);
    // One temp per file, opened once and written back to back up to the file's stored size.
    const written = wholeWrites(await dst.log(), dst);
    expect([...written.values()].sort((a, b) => a - b)).toEqual([fileAt(d1, "out/small.txt")!.size, fileAt(d1, "out/big.bin")!.size]);
    const reader = dst.reader();
    expect(await sha256Hex(await decryptAll(reader, "out/big.bin"))).toBe(await sha256Hex(big));
    expect(await decryptAll(reader, "out/small.txt")).toEqual(small);

    const since = lastSeq(await closedLog(dst));
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 0, filesSkipped: 2, filesFailed: 0 });
    expect(await dst.dump()).toEqual(d1);
    const changed = (await dst.log()).filter((e) => e.seq > since && ["WRITE", "RENAME", POSIX_RENAME, "REMOVE", "SETSTAT"].includes(e.op));
    expect(changed).toEqual([]);

    // A full verify reads and authenticates both copies.
    const verify = await fullVerify(job);
    expect(verify).toMatchObject({ kind: "verify", status: "succeeded", filesTotal: 2, filesDone: 2, filesFailed: 0 });
  });

  it("the refusal in a whole run (the seam's limit, 3 MiB): the file whose stored size is over it fails overSingleUpload naming 3 MiB without a source read, the three within it are copied; a second run copies nothing and refuses it again", async () => {
    const LIMIT = 3 * MiB;
    const src = await s3Side("ol-src");
    const within: Record<string, Uint8Array> = {
      "a.bin": testBytes(2 * MiB + 3, 2711),
      "b.txt": testBytes(1000, 2712),
      "c.txt": testBytes(50, 2713),
    };
    for (const [name, bytes] of Object.entries(within)) await src.put(`in/${name}`, bytes);
    // 3 MiB of plaintext: its stored size (the ciphertext: a header and a tag per MiB more) is over the limit.
    await src.put("in/over.bin", testBytes(LIMIT, 2714));
    const withinBytes = 2 * MiB + 3 + 1000 + 50;
    const dst = await sftpSide("ol-dst", { wholeFiles: true });
    await dst.serverTakesWholeFilesOnly();
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    // Every step's destination is the remote as stored, built with the seam's limit
    // (`ProviderDeps.sftp`) and tracked so the step closes it; the source's reads of over.bin are counted.
    let overReads = 0;
    __testing.wrapProviders = async (p) => {
      const seamed = createProvider(await loadRemote(env.DB, await getAppKeys(env), dst.id), { sftp: { maxWholeBytes: LIMIT } });
      track(seamed);
      return {
        src: countingReads(p.src, "in/over.bin", () => {
          overReads++;
        }),
        dst: seamed,
      };
    };
    const refused = overSingleUpload("3 MiB");
    expect(refused).toContain("(3 MiB)");

    const first = await runJob(job);
    expect(first.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 3, filesFailed: 1, bytesDone: withinBytes });
    const items = await itemsOf(first.runId);
    expect(items.find((i) => i.path === "over.bin")).toMatchObject({ status: "failed", error: refused });
    expect(items.filter((i) => i.status === "done").map((i) => i.path).sort()).toEqual(["a.bin", "b.txt", "c.txt"]);
    expect(overReads).toBe(0);
    const d1 = await dst.dump();
    expect(outFiles(d1)).toEqual(["a.bin", "b.txt", "c.txt"]);
    expect(tempFiles(d1)).toEqual([]);
    // Nothing was sent for over.bin: one temp each for the three others, none for it.
    expect(wholeWrites(await dst.log(), dst).size).toBe(3);
    const reader = dst.reader();
    for (const [name, bytes] of Object.entries(within)) expect(await decryptAll(reader, `out/${name}`), name).toEqual(bytes);

    const second = await runJob(job);
    expect(second.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 0, filesSkipped: 3, filesFailed: 1 });
    expect((await itemsOf(second.runId)).find((i) => i.path === "over.bin")).toMatchObject({ status: "failed", error: refused });
    expect(overReads).toBe(0);
    expect(await dst.dump()).toEqual(d1);
  });

  it("WebDAV → SFTP, encrypt, the option on: a big file whose write is dropped once is copied by the step's retry, and no temp name is left", async () => {
    const src = await davSide("wd-src");
    const big = testBytes(OVER_PART, 2721);
    await src.put("in/big.bin", big);
    const dst = await sftpSide("wd-dst", { wholeFiles: true });
    await dst.serverTakesWholeFilesOnly();
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    await dropWriteAfter(dst, 4 * MiB);
    const names = stepNames();

    const done = await runJob(job, ["batch:0~2"]);
    expect(names.filter((n) => n.startsWith("batch:0"))).toEqual(["batch:0", "batch:0~2"]);
    expectSucceeded(done, 1, OVER_PART);
    const d = await dst.dump();
    expect(outFiles(d)).toEqual(["big.bin"]);
    expect(tempFiles(d)).toEqual([]);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(big));
    // One temp per attempt (its name carries the attempt's claim), each opened once and written
    // without a gap: the first stopped at the drop and was removed, the retry's went up whole.
    const log = await dst.log();
    const written = wholeWrites(log, dst);
    expect(written.size).toBe(2);
    const [dropped, copied] = [...written.keys()];
    expect(written.get(dropped!)).toBeLessThan(fileAt(d, "out/big.bin")!.size);
    expect(written.get(copied!)).toBe(fileAt(d, "out/big.bin")!.size);
    expect(log.filter((e) => e.op === "REMOVE" && e.path === dropped).length).toBeGreaterThanOrEqual(1);
  });

  it("a Workflow cancel during the big write: the run ends cancelled, the temp file is gone, the target is untouched, and the next run copies the file", async () => {
    const src = await s3Side("wc-src");
    await src.put("in/big.bin", testBytes(OVER_PART, 2731));
    const dst = await sftpSide("wc-dst", { wholeFiles: true });
    await dst.serverTakesWholeFilesOnly();
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    expectSucceeded(await runJob(job), 1, OVER_PART);
    const target = fileAt(await dst.dump(), "out/big.bin");
    expect(target).toBeDefined();

    // The source changes. While the new copy goes up the user cancels; the write then loses its
    // connection after 4 MiB, so the step ends without moving it, and the next attempt finds the
    // run cancelling. Nothing in a hook may throw (the engine would take it for an item failure).
    const changed = testBytes(OVER_PART, 2732);
    await src.put("in/big.bin", changed);
    await dropWriteAfter(dst, 4 * MiB);
    const temps: string[] = [];
    let cancelled = false;
    let hookFailure: unknown;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          if (!isTempName(basename(path))) return p.dst.write(path, body, size);
          temps.push(path);
          let first = true;
          const watched = body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              async transform(chunk, controller) {
                controller.enqueue(chunk);
                if (!first) return;
                first = false;
                try {
                  await cancelRun(env.DB, runId, ACTOR);
                  cancelled = true;
                } catch (e) {
                  hookFailure = e;
                }
              },
            }),
          );
          return p.dst.write(path, watched, size);
        },
      }),
    });

    const done = await runJob(job);
    expect(hookFailure).toBeUndefined();
    expect(cancelled).toBe(true);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run).toMatchObject({ status: "cancelled", filesDone: 0 });
    expect(temps).toHaveLength(1);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(fileAt(d, "out/big.bin")).toEqual(target); // untouched: same bytes, same mtime
    expect((await dst.log()).filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
    expect((await itemsOf(done.runId)).find((i) => i.path === "big.bin")).toMatchObject({ status: "pending" });

    __testing.reset();
    expectSucceeded(await runJob(job), 1, OVER_PART);
    expect(tempFiles(await dst.dump())).toEqual([]);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(changed));
  });

  it("the option switched on after a dead run left a parted upload behind: the next run's janitor removes its temp file, and the file is then copied in one write", async () => {
    const src = await s3Side("dr-src");
    const big = testBytes(OVER_PART, 2741);
    await src.put("in/big.bin", big);
    const dst = await sftpSide("dr-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const temps: string[] = [];
    let ended = false;
    let hookFailure: unknown;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
          const s = await p.dst.beginUpload(path, hint);
          temps.push(String(s.tmp));
          return s;
        },
        uploadPart: async (s: UploadSession, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          const receipt = await p.dst.uploadPart(s, partNumber, body, size);
          if (partNumber === 1 && !ended) {
            ended = true;
            // Part 1 is on the server when the run's engine dies: the run is ended from outside
            // (as the scheduler ends a run whose Workflow is gone: the status only), and the
            // instance stops at its next step. Its upload session stays on the item.
            try {
              if (!(await setStatus(env.DB, runId, "failed", "the run stopped unexpectedly"))) hookFailure = new Error("the run was not ended");
            } catch (e) {
              hookFailure = e;
            }
          }
          return receipt;
        },
      }),
    });
    const hash = await pathHash("big.bin");

    // Its outcome does not say which steps ran: these certainly did.
    const first = await runJob(job, [], ["start", "janitor", "scan:0", `parts-begin:${hash}:g0`, `part:${hash}:g0:0`]);
    expect(hookFailure).toBeUndefined();
    expect(ended).toBe(true);
    expect(first.run).toMatchObject({ status: "failed", filesDone: 0 });
    expect(temps).toHaveLength(1);
    const [left] = await itemsOf(first.runId);
    expect(left).toMatchObject({ path: "big.bin" });
    expect(left!.sessionSealed).not.toBeNull();
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([temps[0]]);

    // The run has ended, so the option can be switched on (while it was active the API refused:
    // Task 2's API test), and the server takes whole files only from now on.
    await dst.setWholeFiles(true);
    await dst.serverTakesWholeFilesOnly();
    __testing.reset();
    const since = lastSeq(await dst.log());
    const second = await runJob(job);
    expectSucceeded(second, 1, OVER_PART);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).toBeNull();
    const log = (await dst.log()).filter((e) => e.seq > since);
    expect(log.filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    // One write: a single temp, opened once and written back to back up to the stored size.
    expect([...wholeWrites(log, dst).values()]).toEqual([fileAt(d, "out/big.bin")!.size]);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(big));
  });

  it("(Task 5 review) a parted upload given up while its abort cannot reach the server keeps its session; the next run's janitor meets a retryable error again, and that run goes on and ends as it would have; the run after clears it", async () => {
    const src = await s3Side("ks-src");
    const big = testBytes(OVER_PART, 2751);
    await src.put("in/big.bin", big);
    const dst = await sftpSide("ks-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const temps: string[] = [];
    /** The run of every abort of an upload, in order. */
    const aborts: string[] = [];
    let refuseAborts = true;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
          const s = await p.dst.beginUpload(path, hint);
          temps.push(String(s.tmp));
          return s;
        },
        // The server cannot be reached for an abort (as when the adapter's own retries ran out).
        abortUpload: async (s: UploadSession) => {
          aborts.push(runId);
          if (refuseAborts) throw new Transient("sftp connection lost");
          return p.dst.abortUpload(s);
        },
      }),
    });
    // Part 2 fails on every try: its step runs out of tries and the item is given up (failItem).
    __testing.transferPart = async (ctx, item, k, opts) => {
      if (k === 1) throw new Transient("sftp connection lost");
      return transferPart(ctx, item, k, opts);
    };

    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1 });
    expect(aborts).toEqual([first.runId]);
    const [given] = await itemsOf(first.runId);
    expect(given).toMatchObject({ path: "big.bin", status: "failed" });
    expect(given!.sessionSealed).not.toBeNull();
    expect(temps).toHaveLength(1);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([temps[0]]);
    const before = await getRun(env.DB, first.runId);

    // The next run: the janitor's abort of the kept upload is refused again; it is passed over,
    // and the run copies the file as it would have (its counters owe nothing to the kept session).
    __testing.transferPart = null;
    const second = await runJob(job);
    expectSucceeded(second, 1, OVER_PART);
    expect(aborts).toEqual([first.runId, second.runId]);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).toBe(given!.sessionSealed);
    expect(await getRun(env.DB, first.runId)).toEqual(before);
    expect(temps).toHaveLength(2);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([temps[0]]);
    expect(await sha256Hex(await decryptAll(dst.reader(), "out/big.bin"))).toBe(await sha256Hex(big));

    // The run after: the server answers; its janitor removes the first temp file and drops the session.
    refuseAborts = false;
    const third = await runJob(job);
    expect(third.outputs).toEqual([{ status: "succeeded" }]);
    expect(third.run).toMatchObject({ status: "succeeded", filesDone: 0, filesSkipped: 1, filesFailed: 0 });
    expect(aborts).toEqual([first.runId, second.runId, third.runId]);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).toBeNull();
    expect(await getRun(env.DB, first.runId)).toEqual(before);
    expect(tempFiles(await dst.dump())).toEqual([]);
    expect((await dst.log()).filter((e) => e.op === "REMOVE" && e.path === dst.abs(temps[0]!)).length).toBeGreaterThanOrEqual(1);
  });

  it("versions on, the option on, a server without posix-rename: a changed big file replaces the old one, which is kept under .ecs-versions, and a full verify passes", async () => {
    const src = await s3Side("rv-src");
    const v1 = testBytes(OVER_PART, 2761);
    const v2 = testBytes(OVER_PART, 2762);
    await src.put("in/big.bin", v1);
    const dst = await sftpSide("rv-dst", { wholeFiles: true, server: "plain" });
    await dst.serverTakesWholeFilesOnly();
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      transform: "encrypt",
      encryptNames: false,
      keepVersions: 1,
      partSizeMib: 16,
    });
    expectSucceeded(await runJob(job), 1, OVER_PART);

    await src.put("in/big.bin", v2);
    const since = lastSeq(await closedLog(dst));
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    const versions = await listVersions(env.DB, job, "big.bin");
    expect(versions).toMatchObject([{ reason: "replaced", expired: false }]);
    const d = await dst.dump();
    expect(versionFiles(d)).toEqual([versions[0]!.versionPath]);
    expect(outFiles(d)).toEqual(["big.bin"]);
    expect(tempFiles(d)).toEqual([]);
    const reader = dst.reader();
    expect(await sha256Hex(await decryptAll(reader, "out/big.bin"))).toBe(await sha256Hex(v2));
    expect(await sha256Hex(await decryptAll(reader, versions[0]!.versionPath))).toBe(await sha256Hex(v1));
    // Plain RENAMEs only (no posix-rename on this server): the old copy aside, the new one into
    // place; and the new copy went up in one write.
    const log = (await dst.log()).filter((e) => e.seq > since);
    expect(ops(log)).not.toContain(POSIX_RENAME);
    expect(log.filter((e) => e.op === "RENAME" && e.path === dst.abs("out/big.bin") && e.to === dst.abs(versions[0]!.versionPath))).toHaveLength(1);
    expect(log.filter((e) => e.op === "RENAME" && e.to === dst.abs("out/big.bin"))).toHaveLength(1);
    expect(wholeWrites(log, dst).size).toBe(1);

    const verify = await fullVerify(job);
    expect(verify).toMatchObject({ kind: "verify", status: "succeeded", filesTotal: 1, filesDone: 1, filesFailed: 0 });
  });

  it("mirror with encrypted names and versions on, the option on: a big file removed at the source moves to .ecs-versions", async () => {
    const src = await s3Side("wm-src");
    const big = testBytes(OVER_PART, 2771);
    await src.put("in/big.bin", big);
    await src.put("in/keep.txt", testBytes(500, 2772));
    const dst = await sftpSide("wm-dst", { wholeFiles: true });
    await dst.serverTakesWholeFilesOnly();
    // Mirror onto SFTP needs encrypted names (the API refuses plaintext names: case-insensitive risk).
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      transform: "encrypt",
      encryptNames: true,
      mirror: true,
      keepVersions: 1,
      partSizeMib: 16,
    });
    expectSucceeded(await runJob(job), 2, OVER_PART + 500);

    await src.provider.delete("in/big.bin");
    const since = lastSeq(await closedLog(dst));
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 0, filesDeleted: 1, filesFailed: 0, mirrorState: "go", error: null });
    const versions = await listVersions(env.DB, job, "big.bin");
    expect(versions).toMatchObject([{ reason: "deleted", runId: second.runId, expired: false }]);
    const d = await dst.dump();
    expect(versionFiles(d)).toEqual([versions[0]!.versionPath]);
    expect(outFiles(d)).toHaveLength(1); // keep.txt (an encrypted name)
    expect(tempFiles(d)).toEqual([]);
    expect(await sha256Hex(await decryptAll(dst.reader(), versions[0]!.versionPath))).toBe(await sha256Hex(big));
    // The removed file was renamed on the server, never sent again.
    const log = (await dst.log()).filter((e) => e.seq > since);
    expect(log.filter((e) => isRename(e.op) && e.to === dst.abs(versions[0]!.versionPath))).toHaveLength(1);
    expect(log.filter((e) => e.op === "WRITE")).toEqual([]);
  });
});

describe("small files read 6 at a time from SFTP (speed plan 2026-12-18, Task 5)", LONG, () => {
  /** The timing string (`t`) of every batch step attempt that has one, by step name, from now on. */
  function batchTimings(): Map<string, string> {
    const out = new Map<string, string>();
    __testing.onStepCost = (name, _cost, result) => {
      const t = (result as { t?: unknown }).t;
      if (name.startsWith("batch:") && typeof t === "string") out.set(name, t);
    };
    return out;
  }
  /** A timing string's counters by name (the first number of each `name=value`). */
  const countsOf = (t: string): Map<string, number> =>
    new Map(
      t.split(";").map((part): [string, number] => {
        const [name, value] = part.split("=") as [string, string];
        return [name, Number(value.split("/")[0])];
      }),
    );
  /** [files, small, wide] of one step attempt's timing string; fails clearly when the attempt has none. */
  const lane = (timings: Map<string, string>, step: string) => {
    const t = timings.get(step);
    expect(t, `${step} has a timing string`).toBeDefined();
    const c = countsOf(t!);
    return [c.get("files"), c.get("small"), c.get("wide")];
  };
  /** `n` small files under "in/" in three folders; their total size. */
  async function seedSmall(src: SftpSide, n: number, seed: number): Promise<number> {
    const files = Array.from({ length: n }, (_, i) => ({
      rel: `in/s${i % 3}/f-${String(i).padStart(2, "0")}.txt`,
      size: 500 + i * 37,
      seed: seed + i,
    }));
    await src.seed({ files });
    return files.reduce((sum, f) => sum + f.size, 0);
  }
  /** Every "in/" file of `src` is at "out/" of the S3 side with the same bytes (a plain job). */
  async function sameBytesOnS3(src: SftpSide, dst: S3Side): Promise<void> {
    const ins = (await src.dump()).files.filter((f) => f.path.startsWith("in/"));
    expect(await dst.outNames()).toEqual(ins.map((f) => f.path.slice("in/".length)).sort());
    for (const f of ins) {
      const got = new Uint8Array(await new Response(await dst.provider.read(`out/${f.path.slice("in/".length)}`)).arrayBuffer());
      expect(await sha256Hex(got), f.path).toBe(f.sha256);
    }
  }

  it("SFTP → S3, 30 small files, concurrency 2: batch:0 runs 6 wide and every file holds the source's bytes; SFTP → SFTP stays 4 wide (the destination's writes)", async () => {
    const src = await sftpSide("w6-src");
    const total = await seedSmall(src, 30, 5100);

    const s3 = await s3Side("w6-s3");
    const toS3 = await createJob({ srcRemoteId: src.id, dstRemoteId: s3.id, transform: "plain", concurrency: 2 });
    const t1 = batchTimings();
    expectSucceeded(await runJob(toS3), 30, total);
    expect(lane(t1, "batch:0")).toEqual([30, 30, 6]);
    expect(t1.has("batch:0~2")).toBe(false);
    await sameBytesOnS3(src, s3);

    const sftpDst = await sftpSide("w6-sftp");
    const toSftp = await createJob({ srcRemoteId: src.id, dstRemoteId: sftpDst.id, transform: "plain", concurrency: 2 });
    const t2 = batchTimings();
    expectSucceeded(await runJob(toSftp), 30, total);
    expect(lane(t2, "batch:0")).toEqual([30, 30, 4]);
    const ins = (await src.dump()).files.filter((f) => f.path.startsWith("in/"));
    const out = await sftpDst.dump();
    for (const f of ins) expect(fileAt(out, `out/${f.path.slice("in/".length)}`)?.sha256, f.path).toBe(f.sha256);
    expect(tempFiles(out)).toEqual([]);
  });

  it("the connection is lost on a READ while six files are in flight: batch:0 (6 wide) answers a retry, batch:0~2 runs narrow (the job's 2) and copies every file", async () => {
    const src = await sftpSide("w6-drop-src");
    const total = await seedSmall(src, 30, 5200);
    const s3 = await s3Side("w6-drop-s3");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: s3.id, transform: "plain", concurrency: 2 });
    // The first READ under "in/" over this remote's own listener destroys the TCP connection.
    await sftpPost("__fault", { pathPrefix: `${src.abs("in")}/`, op: "READ", status: "drop", tag: src.tag });
    const timings = batchTimings();
    const done = await runJob(job, ["batch:0~2"]);
    expectSucceeded(done, 30, total);
    expect(lane(timings, "batch:0")[2]).toBe(6);
    // The retry takes over what the first attempt left (not the files it finished): no small lane, 2 at a time.
    expect(lane(timings, "batch:0~2").slice(1)).toEqual([0, 2]);
    expect(timings.has("batch:0~3")).toBe(false);
    await sameBytesOnS3(src, s3);
  });
});

describe("hygiene", LONG, () => {
  it("no run error, item error or step result of these runs contains the host, the user, a path or a fingerprint", async () => {
    // One more run with distinctive names and a multipart file, whose part steps are read too.
    const src = await sftpSide("hy-src");
    const big = "hygiene-confidential-report.bin";
    await src.seed({
      files: [
        { rel: `in/${big}`, size: 17 * MiB + 9, seed: 2401 },
        { rel: "in/hygiene-notes.txt", size: 64, seed: 2402 },
      ],
    });
    const dst = await sftpSide("hy-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const hash = await pathHash(big);
    const done = await runJob(job, [`parts-begin:${hash}:g0`, `part:${hash}:g0:0`, `part:${hash}:g0:1`, `parts-finish:${hash}:g0`]);
    expectSucceeded(done, 2, 17 * MiB + 9 + 64);

    // Every run of this file: succeeded, succeeded with errors (a server that refuses the parts, a
    // file too slow, a file over one write, a part that kept failing), failed (wrong pin, wrong
    // password, a run ended from outside), cancelled. No other outcome, so the set stays as it is.
    expect(seenRuns.length).toBeGreaterThanOrEqual(15);
    expect(new Set(seenRuns.map((r) => JSON.parse(r.outputs).at(-1).status))).toEqual(
      new Set(["succeeded", "succeeded_with_errors", "failed", "cancelled"]),
    );
    const forbidden = [
      "127.0.0.1",
      HOME,
      `t11-${RUN}`,
      "SHA256:",
      mainPin(),
      WRONG_PIN,
      SFTP_PASSWORD,
      WRONG_PASSWORD,
      ...usedNames,
    ];
    const user = new RegExp(`\\b${SFTP_USER}\\b`);
    for (const r of seenRuns) {
      const run = await getRun(env.DB, r.runId);
      expect(run).not.toBeNull();
      const texts: [string, string][] = [
        ["run error", run!.error ?? ""],
        ["run warning", run!.warning ?? ""],
        ["outputs", r.outputs],
        ...Object.entries(r.steps).map(([name, result]): [string, string] => [`step ${name}`, result]),
        ...(await itemsOf(r.runId)).map((i): [string, string] => [`item error`, i.error ?? ""]),
      ];
      for (const [what, text] of texts) {
        for (const s of forbidden) expect(text.includes(s), `${what} of run ${r.runId} contains ${JSON.stringify(s)}: ${text}`).toBe(false);
        expect(user.test(text), `${what} of run ${r.runId} names the user: ${text}`).toBe(false);
      }
    }
    // The part steps were read, and answered with numbers and codes only.
    const last = seenRuns.at(-1)!;
    expect(Object.keys(last.steps)).toContain(`part:${hash}:g0:1`);
  });
});
