// The TransferRun Workflow end to end: remotes and jobs created through the API, runs started
// with "Run now", trees seeded through the routed fakes, and every instance driven to the end
// with `introspectWorkflow` (sleeps and retry delays disabled).
//
// The fakes are singletons shared by every test file, so this file only uses the bucket
// "t13-wf" and the folder "/dav/t13-wf/", each test under its own fresh prefix, and resets only
// those. Test seams (`__testing`) are reset after every test.
import { HEADER_LENGTH, createDecryptStream, deriveSubkeys, encryptFile, encryptPath, importMasterKey, prepareFile } from "@storagerelay/crypto";
import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { env, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { countEntries, getEntry } from "../../../src/db/index-entries.js";
import { insertRemote } from "../../../src/db/remotes.js";
import { cancelRun, createRun, getRun, percentOf, setStatus, type Run } from "../../../src/db/runs.js";
import { getJob } from "../../../src/db/jobs.js";
import { listItems, type RunItem } from "../../../src/db/items.js";
import { listVersions } from "../../../src/db/versions.js";
import {
  MIRROR_WARNINGS,
  NOT_DELETED_AUTH,
  NOT_DELETED_MAYBE_RENAMED,
  NOT_DELETED_SKIPPED,
  mirrorPlanStep,
  tooManyWarning,
} from "../../../src/engine/mirror.js";
import {
  BACKUP_FILE_UNDER_BAD_NAME,
  IN_THE_WAY,
  LINK_LOOP,
  LOCKED_AT_STORAGE,
  NAMES_NOT_ENCRYPTED,
  NONE_ENCRYPTED_BY_THIS_KEY,
  NOT_ENCRYPTED_BY_APP,
  OVER_REQUEST_LIMIT,
  TOO_LARGE_FOR_DESTINATION,
  TOO_LARGE_FOR_SERVER,
  TRAILING_SLASH,
  UNSUPPORTED_FOLDER_ENCODABLE,
  emptyFoldersWarning,
  emptyNativeName,
  notEncryptedWarning,
  notVisibleYet,
  partTooSlow,
  providerError,
  stillFailing,
} from "../../../shared/item-messages.js";
import { PART_STEP_BUDGET_FAIL_MIN, PART_STEP_BUDGET_MIN } from "../../../shared/whole-file-limits.js";
import { FOLDER_NOT_FOUND, SKIPPED_LINK, SKIPPED_VERSIONS_FOLDER, scanStep, skippedLinksWarning } from "../../../src/engine/scan.js";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { TIMED_STEP } from "../../../src/engine/timing.js";
import { transferPart, type TransferPartOptions } from "../../../src/engine/transfer-parts.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  Transient,
  connectFatal,
  type Capabilities,
  type ListPage,
  type Provider,
  type ReadOptions,
  type UploadSession,
} from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import type { TransferRunParams } from "../../../src/env.js";
import { getAppKeys } from "../../../src/secrets.js";
import { planStep } from "../../../src/engine/plan.js";
import { hookedDb } from "../d1-hooks.js";
import {
  BASE_COST,
  CLEAN_STEPS_TO_WIDEN,
  COST,
  HOST_KEY_CHANGED,
  MAX_RESTARTS,
  MAX_RESTARTS_NO_RESEAL,
  PLAN_PAGES_PER_STEP,
  RETRIES,
  RETRY_WINDOW,
  SLOW_PART_TRIES,
  SMALL_FILE_BYTES,
  SOURCE_FOLDER_NOT_FOUND,
  STEP_CONFIG,
  STEPS_PER_INSTANCE,
  TransferRun,
  UPLOAD_KEPT_RESTARTING,
  WIDE_RETRIES_ALLOWED,
  __testing,
  WorkflowApiError,
  capOf,
  countsAsRetried,
  createContinuation,
  narrowAfter,
  partCost,
  pathHash,
  restartCap,
  scanConcurrencyFor,
  fileWidthFor,
  smallWidthFor,
} from "../../../src/workflows/transfer-run.js";
import { ACTOR, api } from "../api/jobs-helpers.js";
import { adapterCapabilities, notAtomic } from "../engine/helpers.js";

const MiB = 1024 * 1024;
const BUCKET = "t13-wf";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const DAV_ROOT = "/dav/t13-wf/";
const noSleep = { sleep: async () => {} };
const RECONNECT_DST = "authentication failed on destination — reconnect the remote";
/** The run's error for a login refused by a remote (a connect failure no retry fixes). */
const DST_REFUSED = "destination refused access — reconnect the remote";
const SRC_REFUSED = "source refused access — reconnect the remote";
const LONG = { timeout: 120_000 };
/** The text an item that ran out of retries ended with before the fixes after the R2 run (Task 5). */
const OLD_PERSISTED = "transient error persisted";

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;
/** Buckets of their own (`s3Side` with `ownBucket`), reset in afterAll. */
const ownBuckets: string[] = [];

async function control(origin: string, name: string, body: unknown): Promise<void> {
  const r = await fetch(`${origin}/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
  const status = r.status;
  await r.body?.cancel();
  expect(status).toBe(204);
}

afterEach(() => __testing.reset());

afterAll(async () => {
  await control(S3, "__reset", { pathPrefix: `/${BUCKET}/` });
  for (const bucket of ownBuckets) await control(S3, "__reset", { pathPrefix: `/${bucket}/` });
  await control(DAV, "__reset", { pathPrefix: DAV_ROOT });
});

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

/** SHA-256 hex with the length: comparing megabytes with toEqual is slow. */
async function digest(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${bytes.length}:${[...d].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function readAll(p: Provider, path: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(await p.read(path)).arrayBuffer());
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

// ------------------------------------------------------------------------------------ remotes

interface S3Side {
  prefix: string;
  id: string;
  /** The remote's name and config as created (a `PUT` sends them back). */
  name: string;
  config: Record<string, unknown>;
  provider: Provider;
  /** "/t13-wf/<prefix>/<rel>" (a bucket of its own: "/<bucket>/<rel>"), as the control endpoints name it. */
  controlPath(rel: string): string;
}

interface DavSide {
  root: string;
  id: string;
  provider: Provider;
  controlPath(rel: string): string;
}

async function createRemote(type: "s3" | "webdav", config: Record<string, unknown>, name = unique(`t13 ${type}`)): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", { name, type, config });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

/**
 * Stores a remote with `config` directly in D1, around the API (which would refuse a private
 * endpoint or base URL: registry.test.ts), as an older rule set or a direct write could leave it.
 */
async function storedRemote(config: RemoteConfig): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const row = { id, name: unique(`t13 ${config.type} stored`), type: config.type, createdAt: now, updatedAt: now, createdBy: ACTOR };
  await insertRemote(env.DB, await getAppKeys(env), row, config);
  return id;
}

/**
 * Records the host of every request the run's providers send, per side, from every provider each
 * step builds (`__testing.wrapProviders`). It wraps the adapter's own `send`, through which S3 and
 * WebDAV send every request (s3.ts, webdav.ts): a `vi.spyOn(globalThis, "fetch")` in the test file
 * does not see the requests a Workflow step makes, and Miniflare's outboundService (the routed
 * fakes) keeps no log of hosts.
 */
function recordSends(): { src: string[]; dst: string[]; wrapped: number } {
  const seen = { src: [] as string[], dst: [] as string[], wrapped: 0 };
  const tap = (p: Provider, hosts: string[]) => {
    const q = p as unknown as { send: unknown };
    const send = q.send;
    if (typeof send !== "function") throw new Error("recordSends: the adapter has no send");
    q.send = (r: Request): Promise<Response> => {
      hosts.push(new URL(r.url).hostname);
      return (send as (r: Request) => Promise<Response>)(r);
    };
    seen.wrapped++;
  };
  __testing.wrapProviders = (p) => {
    tap(p.src, seen.src);
    tap(p.dst, seen.dst);
    return p;
  };
  return seen;
}

/**
 * Counts the HTTP requests of `method` the run's destination providers send to a path at or under
 * `pathPrefix` (a control path, e.g. `dst.controlPath("out/locked/")`), by wrapping the adapter's
 * own `send` as `recordSends` does: what a fault answered is counted too.
 */
function countDstRequests(method: string, pathPrefix: string): { n: number } {
  const seen = { n: 0 };
  __testing.wrapProviders = (p) => {
    const q = p.dst as unknown as { send: unknown };
    const send = q.send;
    if (typeof send !== "function") throw new Error("countDstRequests: the adapter has no send");
    q.send = (r: Request): Promise<Response> => {
      if (r.method === method && decodeURIComponent(new URL(r.url).pathname).startsWith(pathPrefix)) seen.n++;
      return (send as (r: Request) => Promise<Response>)(r);
    };
    return p;
  };
  return seen;
}

/**
 * An S3 remote under a fresh prefix of BUCKET; with `ownBucket`, the whole of a fresh bucket of
 * its own (no prefix: keys as the owner's bucket holds them, e.g. "/backups/db.tar"). With
 * `encodeNames` the remote is created with that option ("Encode special names"); absent, the
 * config has no such field (off). `provider` is built from the same config.
 */
async function s3Side(label: string, opts: { encodeNames?: boolean; ownBucket?: boolean } = {}): Promise<S3Side> {
  const bucket = opts.ownBucket === true ? `t13-wf-${unique(label)}` : BUCKET;
  if (opts.ownBucket === true) ownBuckets.push(bucket);
  const prefix = opts.ownBucket === true ? "" : unique(label);
  const config: Record<string, unknown> = {
    endpoint: S3,
    region: "us-east-1",
    bucket,
    accessKeyId: "t13-AK",
    secretAccessKey: "t13-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: true,
    ...(opts.encodeNames === undefined ? {} : { encodeNames: opts.encodeNames }),
  };
  const name = unique("t13 s3");
  const id = await createRemote("s3", config, name);
  const provider = createS3Provider(config as unknown as Parameters<typeof createS3Provider>[0], { retry: noSleep });
  const base = prefix === "" ? `/${bucket}/` : `/${bucket}/${prefix}/`;
  return { prefix, id, name, config, provider, controlPath: (rel) => `${base}${rel}` };
}

/**
 * Stores `bytes` under the raw key `<side's root>/<rel>` out of band (the fake's /__mutate), so a
 * test can seed keys no engine path names when the option is off ("/x", "a//b", "dir/" with data).
 */
async function seedKey(side: S3Side, rel: string, bytes: Uint8Array): Promise<void> {
  await control(S3, "__mutate", { path: side.controlPath(rel), bytes: b64(bytes) });
}

/** The keys of the side's files relative to its root ("" prefix: the whole key), sorted, with their ETags. */
async function keysOf(side: S3Side): Promise<[string, string | null][]> {
  const root = side.controlPath("");
  return files(await s3Dump(side))
    .map((o): [string, string | null] => [o.path.slice(root.length), o.etag])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

async function davSide(label: string): Promise<DavSide> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`t13-wf/${root}`);
  const baseUrl = `${DAV}${DAV_ROOT}${root}/`;
  const id = await createRemote("webdav", { baseUrl, ...creds });
  const provider = createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep });
  return { root, id, provider, controlPath: (rel) => `${DAV_ROOT}${root}/${rel}` };
}

async function put(side: { provider: Provider }, rel: string, bytes: Uint8Array): Promise<void> {
  if (rel.includes("/")) await side.provider.mkdirs(parentOf(rel));
  await side.provider.write(rel, streamOf(bytes), bytes.length);
}

async function fault(
  origin: string,
  method: string,
  pathPrefix: string,
  status: number,
  count: number,
  extra: { retryAfter?: number } = {},
): Promise<void> {
  await control(origin, "__fault", { method, pathPrefix, status, count, ...extra });
}

/** Records every retry sleep the Workflow asks for. */
function recordSleeps(): { name: string; ms: number }[] {
  const sleeps: { name: string; ms: number }[] = [];
  __testing.onSleep = (name, ms) => sleeps.push({ name, ms });
  return sleeps;
}

interface Dump {
  objects: { path: string; size: number; etag: string | null; lastModified: number | string; isDir?: boolean }[];
  uploads: { path: string; uploadId: string; parts: { partNumber: number; size: number }[] }[];
}

async function dump(origin: string, prefix: string): Promise<Dump> {
  const r = await fetch(`${origin}/__dump?prefix=${encodeURIComponent(prefix)}`);
  return (await r.json()) as Dump;
}

const s3Dump = (s: S3Side) => dump(S3, s.controlPath(""));
const davDump = (s: DavSide) => dump(DAV, s.controlPath(""));
const files = (d: Dump) => d.objects.filter((o) => o.isDir !== true);
const temps = (d: Dump) => d.objects.filter((o) => o.path.split("/").pop()!.startsWith(".ecs-tmp-"));

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: unique("t13 job"),
    kind: "backup",
    concurrency: 2,
    ...fields,
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

/** The instance's output, copied: the RPC result it came in is disposed (workerd warns otherwise). */
async function outputOf(instance: { getOutput(): Promise<unknown> }): Promise<Finished["outputs"][number]> {
  const raw = (await instance.getOutput()) as Finished["outputs"][number];
  const out = { ...raw };
  // Symbol.dispose exists in workerd; the ES2024 lib does not declare it.
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined) (raw as unknown as Record<symbol, (() => void) | undefined>)[dispose]?.();
  return out;
}

interface Finished {
  runId: string;
  run: Run;
  /** The outputs of every instance the run used, in order. */
  outputs: { status: string; continuedAs?: string }[];
}

/** What `introspectWorkflow(...).modifyAll` hands its callback (mock a step's error, ...). */
type InstanceModifier = Parameters<Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]>[0];

/**
 * "Run now" on `jobId` (with `body` as the POST's body, e.g. `{ allowLargeDeletion: true, approvedCount: 11 }`), then
 * waits for every Workflow instance of the run (a run may continue in further instances) to
 * complete. `afterStart` runs right after the POST returned; `modify` gets every instance's
 * modifier after sleeps and retry delays are disabled.
 */
async function runJob(
  jobId: string,
  afterStart?: (runId: string) => Promise<void>,
  body?: Record<string, unknown>,
  modify?: (m: InstanceModifier) => Promise<void>,
): Promise<Finished> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await modify?.(m);
    });
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`, body);
    expect(res.status, res.text).toBe(202);
    const runId = res.json.runId;
    await afterStart?.(runId);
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

async function itemsOf(runId: string): Promise<RunItem[]> {
  return (await listItems(env.DB, runId, { limit: 200 })).items;
}

/**
 * `p` with some methods replaced; every other member is `p`'s own, bound to it. A wrapper that
 * replaces `read` or `stat` and not `readWithEntry` has no `readWithEntry` (plan 2026-11-23 Task
 * 5): a batch would otherwise read the source through it, past the replaced methods.
 */
function wrap(p: Provider, overrides: Partial<Record<keyof Provider, unknown>>): Provider {
  const hides = (Object.hasOwn(overrides, "read") || Object.hasOwn(overrides, "stat")) && !Object.hasOwn(overrides, "readWithEntry");
  return new Proxy(p, {
    get(target, key) {
      if (key === "readWithEntry" && hides) return undefined;
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

// ------------------------------------------------------------------------------------ the tree

/** 7 files across 3 folders under "in/": one empty, one 40 MiB + 7 (three 16 MiB parts). */
const TREE: { rel: string; size: number }[] = [
  { rel: "a.txt", size: 1000 },
  { rel: "empty.bin", size: 0 },
  { rel: "docs/b.txt", size: 5000 },
  { rel: "docs/c.bin", size: MiB + 3 },
  { rel: "docs/deep/d.txt", size: 17 },
  { rel: "media/big.bin", size: 40 * MiB + 7 },
  { rel: "media/e.bin", size: 3 * MiB + 5 },
];
const TREE_BYTES = TREE.reduce((n, f) => n + f.size, 0);

async function seedTree(side: S3Side): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  for (const [i, f] of TREE.entries()) {
    const bytes = testBytes(f.size, 1300 + i);
    await put(side, `in/${f.rel}`, bytes);
    digests.set(f.rel, await digest(bytes));
  }
  return digests;
}

async function expectRestored(side: S3Side, base: string, digests: Map<string, string>): Promise<void> {
  for (const f of TREE) {
    expect(await digest(await readAll(side.provider, `${base}/${f.rel}`)), f.rel).toBe(digests.get(f.rel));
  }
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
  expect(f.run.endedAt).not.toBeNull();
}

async function scanQueueRows(runId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM scan_queue WHERE run_id = ?").bind(runId).first<{ n: number }>();
  return row!.n;
}

// ================================================================================== tests

describe("(a)(b) a full tree: encrypt with names, decrypt back, run again", LONG, () => {
  let src: S3Side;
  let digests: Map<string, string>;
  let dav: DavSide;
  let jobA: string;

  beforeAll(async () => {
    src = await s3Side("tree-src");
    digests = await seedTree(src);
    dav = await davSide("tree-dav");
  }, 120_000);

  it("(a) S3 → WebDAV encrypt with names: succeeded, every file counted; decrypt back to S3 reproduces every byte", async () => {
    jobA = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: dav.id,
      dstPath: "out",
      transform: "encrypt",
      encryptNames: true,
      partSizeMib: 16,
    });
    const enc = await runJob(jobA);
    expectSucceeded(enc, 7, TREE_BYTES);
    expect(enc.outputs).toHaveLength(1);
    expect(await scanQueueRows(enc.runId)).toBe(0);
    const stored = files(await davDump(dav));
    expect(stored).toHaveLength(7);
    expect(temps(await davDump(dav))).toEqual([]);
    // Names are encrypted: no plaintext segment shows at the destination.
    for (const o of stored) for (const f of TREE) expect(o.path).not.toContain(f.rel.split("/").pop()!);

    const restore = await s3Side("tree-restore-a");
    const jobDec = await createJob({
      srcRemoteId: dav.id,
      srcPath: "out",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
      partSizeMib: 16,
    });
    const dec = await runJob(jobDec);
    expectSucceeded(dec, 7, dec.run.bytesTotal);
    await expectRestored(restore, "restored", digests);
    // The 40 MiB file went up in parts: a multipart ETag, and nothing left in progress.
    const restoredDump = await s3Dump(restore);
    expect(restoredDump.uploads).toEqual([]);
    expect(restoredDump.objects.find((o) => o.path.endsWith("/media/big.bin"))?.etag).toMatch(/-3"?$/);
  });

  it("(b) running the encrypt job again skips all 7 files and writes nothing", async () => {
    const before = await davDump(dav);
    const again = await runJob(jobA);
    expect(again.outputs).toEqual([{ status: "succeeded" }]);
    expect(again.run).toMatchObject({
      status: "succeeded",
      filesTotal: 7,
      filesDone: 0,
      filesSkipped: 7,
      filesFailed: 0,
      bytesDone: TREE_BYTES,
    });
    expect(await davDump(dav)).toEqual(before);
  });

  it("(a) S3 → S3 with 16 MiB parts: the 40 MiB file goes up in 3 equal parts and decrypts back", async () => {
    const enc = await s3Side("tree-enc-s3");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: enc.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
      partSizeMib: 16,
    });
    const done = await runJob(job);
    expectSucceeded(done, 7, TREE_BYTES);
    const d = await s3Dump(enc);
    expect(d.uploads).toEqual([]);
    expect(files(d)).toHaveLength(7);
    expect(d.objects.filter((o) => /-3"?$/.test(o.etag ?? ""))).toHaveLength(1);

    const restore = await s3Side("tree-restore-b");
    const jobDec = await createJob({
      srcRemoteId: enc.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
      partSizeMib: 16,
    });
    const dec = await runJob(jobDec);
    expectSucceeded(dec, 7, dec.run.bytesTotal);
    await expectRestored(restore, "restored", digests);
  });
});

describe("(c) an empty source folder", () => {
  it("succeeds with every counter at zero", async () => {
    const src = await davSide("empty-src");
    await src.provider.mkdirs("nothing");
    const dst = await s3Side("empty-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "nothing", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt" });
    const done = await runJob(job);
    expectSucceeded(done, 0, 0);
    expect(await itemsOf(done.runId)).toEqual([]);
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
  });
});

describe("(d) cancel (Review Focus 3)", LONG, () => {
  it("cancelling right after Run now ends the run cancelled with no upload left in progress", async () => {
    const src = await s3Side("cancel-src");
    await put(src, "in/big.bin", testBytes(40 * MiB + 7, 41));
    await put(src, "in/small.txt", testBytes(300, 42));
    const dst = await s3Side("cancel-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", partSizeMib: 16 });
    const done = await runJob(job, async (runId) => {
      const res = await api<{ status: string }>("POST", `/api/runs/${runId}/cancel`);
      expect(res.status, res.text).toBe(200);
    });
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
    expect(done.run.endedAt).not.toBeNull();
    expect((await s3Dump(dst)).uploads).toEqual([]);
    expect(await scanQueueRows(done.runId)).toBe(0);
  });

  it("a cancel that lands mid-multipart aborts the upload before the next part", async () => {
    const src = await s3Side("cancel-mid-src");
    await put(src, "in/big.bin", testBytes(40 * MiB + 7, 43));
    const dst = await s3Side("cancel-mid-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", partSizeMib: 16 });
    const parts: number[] = [];
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        uploadPart: async (s: never, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          parts.push(partNumber);
          // Part 2 is under way when the user cancels; it still finishes, part 3 never starts.
          if (partNumber === 2) await cancelRun(env.DB, runId, ACTOR);
          return p.dst.uploadPart(s, partNumber, body, size);
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(parts).toEqual([1, 2]);
    expect(done.run).toMatchObject({ status: "cancelled", filesDone: 0, bytesDone: 0 });
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
    const [item] = await itemsOf(done.runId);
    expect(item).toMatchObject({ status: "pending", sessionSealed: null, partsDone: 0 });
  });
});

describe("(e) long names on WebDAV", () => {
  it("an encrypted name over 255 characters is stored as nested folders and copied (plan 2026-12-04); a plain name over 255 bytes fails with the name-too-long message", async () => {
    const src = await s3Side("long-src");
    const longName = `${"n".repeat(200)}.txt`;
    await put(src, `in/${longName}`, testBytes(10, 51));
    await put(src, "in/ok1.txt", testBytes(20, 52));
    await put(src, "in/ok2.txt", testBytes(30, 53));
    const dst = await davSide("long-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: true });
    const done = await runJob(job);
    expectSucceeded(done, 3, 60);
    // 204 bytes: an encrypted name of 372 characters, over WebDAV's 255: three segments.
    const rel = await encryptPath((await getAppKeys(env)).subkeys, longName, { splitOver: 255 });
    expect(rel.split("/")).toHaveLength(3);
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === longName)).toMatchObject({ status: "done", dstPath: `out/${rel}` });
    const stored = files(await davDump(dst));
    expect(stored).toHaveLength(3);
    expect(stored.filter((o) => o.path.endsWith(`out/${rel}`))).toHaveLength(1);
    expect(temps(await davDump(dst))).toEqual([]);

    // Plain names: a name over 255 bytes fails that item; the others are done.
    const plainName = `${"p".repeat(300)}.txt`;
    await put(src, `plain/${plainName}`, testBytes(10, 54));
    await put(src, "plain/ok.txt", testBytes(20, 55));
    const plainDst = await davSide("long-plain-dst");
    const plainJob = await createJob({ srcRemoteId: src.id, srcPath: "plain", dstRemoteId: plainDst.id, dstPath: "out", transform: "encrypt", encryptNames: false });
    const plainDone = await runJob(plainJob);
    expect(plainDone.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(plainDone.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: 20 });
    expect((await itemsOf(plainDone.runId)).find((i) => i.path === plainName)).toMatchObject({
      status: "failed",
      error: "name too long for this destination: 304 bytes, the limit is 255. Shorten the name, or back up to S3, R2 or Google Drive",
    });
    expect(files(await davDump(plainDst))).toHaveLength(1);
  });
});

describe("(f) destination faults", () => {
  it("503 on the first two PUTs: the batch step is retried and the run succeeds", async () => {
    const src = await s3Side("f503-src");
    for (const [i, rel] of ["x/1.txt", "x/2.txt", "y/3.txt"].entries()) await put(src, `in/${rel}`, testBytes(100 + i, 60 + i));
    const dst = await davSide("f503-dst");
    // The two files of out/x/: the WebDAV probe at transfer-start (temp names in out/) meets neither.
    await fault(DAV, "PUT", dst.controlPath("out/x/"), 503, 2);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expectSucceeded(done, 3, 303);
    // One retry of the batch step, after the base delay (no Retry-After).
    expect(sleeps).toEqual([{ name: "batch:0~wait1", ms: 10_000 }]);
    expect(files(await davDump(dst))).toHaveLength(3);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("401 on a PUT: that item fails with the reconnect message, the run ends succeeded_with_errors", async () => {
    const src = await s3Side("f401-src");
    await put(src, "in/locked/x.txt", testBytes(11, 70));
    await put(src, "in/open/y.txt", testBytes(12, 71));
    const dst = await davSide("f401-dst");
    await fault(DAV, "PUT", dst.controlPath("out/locked/"), 401, 1);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesDone: 1, filesFailed: 1, bytesDone: 12 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "locked/x.txt")).toMatchObject({ status: "failed", error: RECONNECT_DST });
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("three small files copied, one unchanged, one refused with HTTP 413: the run ends succeeded_with_errors with bytesDone === bytesTotal", LONG, async () => {
    const src = await s3Side("f413-src");
    const dst = await s3Side("f413-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    // The first run copies the file the second finds unchanged (and has ended before the second starts).
    await put(src, "in/same.txt", testBytes(40, 90));
    expectSucceeded(await runJob(job), 1, 40);

    await put(src, "in/a.txt", testBytes(10, 91));
    await put(src, "in/b.txt", testBytes(11, 92));
    await put(src, "in/c.txt", testBytes(12, 93));
    await put(src, "in/huge.bin", testBytes(700, 94));
    await fault(S3, "PUT", dst.controlPath("out/huge.bin"), 413, 1);
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    // The four settled-ok files: three copied (33 B) and one unchanged (40 B); the refused file's
    // 700 B are in neither counter.
    expect(done.run).toMatchObject({
      status: "succeeded_with_errors",
      filesTotal: 5,
      filesDone: 3,
      filesSkipped: 1,
      filesFailed: 1,
      bytesDone: 73,
      bytesTotal: 73,
      error: null,
    });
    expect(done.run.bytesDone).toBe(done.run.bytesTotal);
    // The run's context names the destination type: an S3 413 is not WebDAV's request limit.
    expect((await itemsOf(done.runId)).find((i) => i.path === "huge.bin")).toMatchObject({
      status: "failed",
      size: 700,
      error: TOO_LARGE_FOR_DESTINATION,
    });
  });

  it("(fixes after the R2 run, Task 4) 413 on a WebDAV PUT: the item reads TOO_LARGE_FOR_SERVER, the run ends succeeded_with_errors", async () => {
    const src = await s3Side("f413dav-src");
    await put(src, "in/big/x.bin", testBytes(11, 72));
    await put(src, "in/ok/y.txt", testBytes(12, 73));
    const dst = await davSide("f413dav-dst");
    await fault(DAV, "PUT", dst.controlPath("out/big/"), 413, 1);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesDone: 1, filesFailed: 1, bytesDone: 12 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "big/x.bin")).toMatchObject({ status: "failed", error: TOO_LARGE_FOR_SERVER });
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(plan 2026-11-22, Task 4) a file over the WebDAV destination's request cap: OVER_REQUEST_LIMIT at once, no retry, no MKCOL or PUT for it; the file at the cap is copied", async () => {
    const CAP = 1000;
    const src = await s3Side("cap-src");
    await put(src, "in/big/x.bin", testBytes(CAP + 1, 370));
    await put(src, "in/ok/y.bin", testBytes(CAP, 371));
    const dst = await davSide("cap-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    // Every request the run's destination providers send at or under out/big (as countDstRequests
    // does), from providers whose capabilities say one request carries at most CAP bytes.
    const bigPrefix = dst.controlPath("out/big");
    const sent: string[] = [];
    __testing.wrapProviders = (p) => {
      const q = p.dst as unknown as { send: unknown };
      const send = q.send;
      if (typeof send !== "function") throw new Error("the adapter has no send");
      q.send = (r: Request): Promise<Response> => {
        if (decodeURIComponent(new URL(r.url).pathname).startsWith(bigPrefix)) sent.push(r.method);
        return (send as (r: Request) => Promise<Response>)(r);
      };
      return { src: p.src, dst: wrap(p.dst, { capabilities: { ...p.dst.capabilities, maxRequestBody: CAP } }) };
    };
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: CAP, bytesTotal: CAP });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "big/x.bin")).toMatchObject({ status: "failed", error: OVER_REQUEST_LIMIT });
    expect(items.find((i) => i.path === "ok/y.bin")).toMatchObject({ status: "done" });
    // A fixed refusal, not a temporary error: no step retry waited for it.
    expect(sleeps).toEqual([]);
    expect(sent.filter((m) => m === "PUT" || m === "MKCOL")).toEqual([]);
    expect(files(await davDump(dst)).map((o) => o.path.split("/").slice(-2).join("/"))).toEqual(["ok/y.bin"]);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(g) a batch whose retries are exhausted fails only its unfinished item, once; the others finish", async () => {
    const src = await s3Side("g-src");
    await put(src, "in/bad/x.bin", testBytes(500, 80));
    await put(src, "in/good/y.bin", testBytes(600, 81));
    await put(src, "in/good/z.bin", testBytes(700, 82));
    const dst = await s3Side("g-dst");
    await fault(S3, "PUT", dst.controlPath("out/bad/"), 503, 1000);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 3, filesDone: 2, filesFailed: 1, bytesDone: 1300 });
    const bad = (await itemsOf(done.runId)).find((i) => i.path === "bad/x.bin");
    // The fake's 503 carries S3's <Code>SlowDown</Code>: the catalogue text names it.
    expect(bad).toMatchObject({ status: "failed", error: stillFailing("SlowDown") });
    expect(files(await s3Dump(dst)).map((o) => o.path.split("/").slice(-2).join("/")).sort()).toEqual(["good/y.bin", "good/z.bin"]);
  });

  it("(fixes after the R2 run, Task 5) a file the WebDAV server keeps answering 423 for is retried, then fails with LOCKED_AT_STORAGE; the others of the batch are copied", async () => {
    const src = await s3Side("t5lock-src");
    await put(src, "in/locked/x.txt", testBytes(30, 300));
    await put(src, "in/ok/y.txt", testBytes(31, 301));
    await put(src, "in/ok/z.txt", testBytes(32, 302));
    const dst = await davSide("t5lock-dst");
    await fault(DAV, "PUT", dst.controlPath("out/locked/"), 423, 1000);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const puts = countDstRequests("PUT", dst.controlPath("out/locked/"));
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 3, filesDone: 2, filesFailed: 1, bytesDone: 63, bytesTotal: 63 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "locked/x.txt")).toMatchObject({ status: "failed", error: LOCKED_AT_STORAGE });
    // Retried like any temporary error, not mapped on the first answer: one PUT per attempt.
    expect(sleeps.filter((s) => s.name.startsWith("batch:0~wait"))).toHaveLength(RETRIES);
    expect(puts.n).toBe(RETRIES + 1);
    expect(files(await davDump(dst)).map((o) => o.path.split("/").slice(-2).join("/")).sort()).toEqual(["ok/y.txt", "ok/z.txt"]);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(plan 2026-11-22) one PUT 404 in a folder the run just created: the step retries and the item copies", async () => {
    const src = await s3Side("nvy1-src");
    await put(src, "in/new/x.txt", testBytes(40, 340));
    await put(src, "in/ok/y.txt", testBytes(41, 341));
    const dst = await davSide("nvy1-dst");
    await fault(DAV, "PUT", dst.controlPath("out/new/"), 404, 1);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const puts = countDstRequests("PUT", dst.controlPath("out/new/"));
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 2, filesFailed: 0, bytesDone: 81 });
    expect(sleeps.filter((s) => s.name.startsWith("batch:0~wait"))).toHaveLength(1);
    expect(puts.n).toBe(2);
    expect(files(await davDump(dst)).map((o) => o.path.split("/").slice(-2).join("/")).sort()).toEqual(["new/x.txt", "ok/y.txt"]);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(plan 2026-11-22) a PUT 404 in a new folder on every try: the item fails notVisibleYet('PutNotVisibleYet') after the retries; the other file is copied", async () => {
    const src = await s3Side("nvy2-src");
    await put(src, "in/new/x.txt", testBytes(40, 350));
    await put(src, "in/ok/y.txt", testBytes(41, 351));
    const dst = await davSide("nvy2-dst");
    await fault(DAV, "PUT", dst.controlPath("out/new/"), 404, 1000);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const puts = countDstRequests("PUT", dst.controlPath("out/new/"));
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: 41 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "new/x.txt")).toMatchObject({ status: "failed", error: notVisibleYet("PutNotVisibleYet") });
    expect(items.find((i) => i.path === "ok/y.txt")).toMatchObject({ status: "done" });
    expect(sleeps.filter((s) => s.name.startsWith("batch:0~wait"))).toHaveLength(RETRIES);
    expect(puts.n).toBe(RETRIES + 1);
    expect(files(await davDump(dst)).map((o) => o.path.split("/").slice(-2).join("/"))).toEqual(["ok/y.txt"]);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(fixes after the R2 run, Task 5) a batch where one file keeps answering 423 and another 503: both end with a text that says the next run tries again", async () => {
    const src = await s3Side("t5mix-src");
    await put(src, "in/busy/b.txt", testBytes(20, 310));
    await put(src, "in/locked/l.txt", testBytes(21, 311));
    await put(src, "in/ok/o.txt", testBytes(22, 312));
    const dst = await davSide("t5mix-dst");
    await fault(DAV, "PUT", dst.controlPath("out/locked/"), 423, 1000);
    await fault(DAV, "PUT", dst.controlPath("out/busy/"), 503, 1000);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 3, filesDone: 1, filesFailed: 2, bytesDone: 22, bytesTotal: 22 });
    const items = await itemsOf(done.runId);
    const failed = items.filter((i) => i.status === "failed");
    expect(failed.map((i) => i.path).sort()).toEqual(["busy/b.txt", "locked/l.txt"]);
    for (const item of failed) {
      expect(item.error, item.path).toMatch(/^not copied this time: /);
      expect(item.error, item.path).toContain("next run tries again");
      expect(item.error, item.path).not.toContain(OLD_PERSISTED);
      // Decision 3: the batch step fails every unfinished item with the one error it gave up on,
      // the lock's or the 503's (WebDAV's ServiceUnavailable), whichever its last attempt met first.
      expect([LOCKED_AT_STORAGE, stillFailing("ServiceUnavailable")], item.path).toContain(item.error);
    }
    expect(failed[0]!.error).toBe(failed[1]!.error);
    expect(files(await davDump(dst)).map((o) => o.path.split("/").slice(-2).join("/"))).toEqual(["ok/o.txt"]);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(fixes after the R2 run, Task 5) a multipart part that keeps failing with a temporary error fails its item with stillFailing('Transient')", LONG, async () => {
    const src = await s3Side("t5part-src");
    await put(src, "in/big.bin", testBytes(17 * MiB, 320));
    await put(src, "in/small.txt", testBytes(40, 321));
    const dst = await s3Side("t5part-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    const sleeps = recordSleeps();
    let tries = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        // A Transient with no code (as a 503 without one reads): its class name is the code.
        uploadPart: async (_s: never, _partNumber: number, body: ReadableStream<Uint8Array>) => {
          tries++;
          await body.cancel().catch(() => {});
          throw new Transient("injected 503");
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: 40, bytesTotal: 40 });
    const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
    expect(big).toMatchObject({ status: "failed", error: stillFailing("Transient"), sessionSealed: null });
    // The first part's step ran out of retries: one try per attempt, then the item gave up.
    expect(tries).toBe(RETRIES + 1);
    expect(sleeps.filter((s) => s.name.startsWith("part:"))).toHaveLength(RETRIES);
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]); // the upload was aborted when the item failed
    expect(d.objects.map((o) => o.path.split("/").pop())).toEqual(["small.txt"]);
  });

  it("(fixes after the R2 run, Task 5) no item error holds 'transient error persisted'", LONG, async () => {
    // Both give-up paths in one run: a whole-file batch (S3 503) and a multipart part (Transient).
    const src = await s3Side("t5none-src");
    await put(src, "in/bad/x.bin", testBytes(50, 330));
    await put(src, "in/big.bin", testBytes(17 * MiB, 331));
    await put(src, "in/good/y.bin", testBytes(60, 332));
    const dst = await s3Side("t5none-dst");
    await fault(S3, "PUT", dst.controlPath("out/bad/"), 503, 1000);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        uploadPart: async (_s: never, _partNumber: number, body: ReadableStream<Uint8Array>) => {
          await body.cancel().catch(() => {});
          throw new Transient("injected 503");
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 3, filesDone: 1, filesFailed: 2, bytesDone: 60 });
    const items = await itemsOf(done.runId);
    expect(items.filter((i) => i.status === "failed").map((i) => i.path).sort()).toEqual(["bad/x.bin", "big.bin"]);
    for (const item of items) {
      if (item.error === null) continue;
      expect(item.error, item.path).not.toContain(OLD_PERSISTED);
      expect(item.error, item.path).toMatch(/^not copied this time: every try met a temporary error \(/);
      expect(item.error, item.path).toContain("next run tries again");
    }
    expect(items.find((i) => i.path === "bad/x.bin")!.error).toBe(stillFailing("SlowDown"));
    expect(items.find((i) => i.path === "big.bin")!.error).toBe(stillFailing("Transient"));
  });
});

describe("(h) multipart restarts on a WebDAV source", LONG, () => {
  it(`after ${MAX_RESTARTS} restarts the next one fails the item, counted once, with no fresh upload begun`, async () => {
    const src = await davSide("h-src");
    await put(src, "in/big.bin", testBytes(17 * MiB, 90));
    await put(src, "in/small.txt", testBytes(40, 91));
    const dst = await s3Side("h-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const calls: number[] = [];
    // Every part looks like a retry of a part that may already have sent bytes: with no strong
    // validator (WebDAV), the real transferPart aborts the upload and restarts under a new plan.
    const begun: number[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (path: string) => {
          begun.push(1);
          return p.dst.beginUpload(path);
        },
      }),
    });
    __testing.transferPart = async (ctx, item, k, opts) => {
      calls.push(k);
      await env.DB.prepare("UPDATE run_items SET part_in_flight = ? WHERE run_id = ? AND path = ?").bind(k, ctx.run.id, item.path).run();
      return transferPart(ctx, item, k, opts);
    };
    const done = await runJob(job);
    expect(calls).toEqual([0, 0, 0, 0]);
    // The first upload and one per restart: none begun for the restart the cap refused.
    expect(begun).toHaveLength(1 + MAX_RESTARTS);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: 40 });
    const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
    expect(big).toMatchObject({ status: "failed", error: UPLOAD_KEPT_RESTARTING, sessionSealed: null, attempts: MAX_RESTARTS });
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]);
    expect(d.objects.map((o) => o.path.split("/").pop())).toEqual(["small.txt"]);
  });

  // §7.9 Task 10: the restart cost switch (`multipart()` takes each `parts-begin` result's part size).
  it("after a restart that changes the part size, the following part steps are costed with the new size", async () => {
    const src = await davSide("h-cost-src");
    // 3 parts of 16 MiB; 2 parts of 32 MiB.
    const big = testBytes(33 * MiB + 5, 94);
    await put(src, "in/big.bin", big);
    const dst = await s3Side("h-cost-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const costs: { name: string; cost: number }[] = [];
    __testing.onStepCost = (name, cost) => {
      costs.push({ name, cost });
    };
    const calls: number[] = [];
    // The first part looks like a retry of a part that may already have sent bytes: with no
    // strong validator (WebDAV) it restarts the file. The job's part size is edited to 32 MiB
    // right before, and that step reads it after the edit: the restart begins the new upload with
    // 32 MiB parts. Every later step reads the job from D1 (32 MiB too).
    __testing.transferPart = async (ctx, item, k, opts) => {
      calls.push(k);
      if (calls.length > 1) return transferPart(ctx, item, k, opts);
      await env.DB.prepare("UPDATE jobs SET part_size_mib = 32 WHERE id = ?").bind(job).run();
      await env.DB.prepare("UPDATE run_items SET part_in_flight = ? WHERE run_id = ? AND path = ?").bind(k, ctx.run.id, item.path).run();
      return transferPart({ ...ctx, job: { ...ctx.job, partSizeMib: 32 } }, item, k, opts);
    };

    const done = await runJob(job);
    expectSucceeded(done, 1, big.length);
    // Generation 0 restarts on part 0; generation 1 sends its two parts.
    expect(calls).toEqual([0, 0, 1]);
    expect((await itemsOf(done.runId))[0]).toMatchObject({ status: "done", attempts: 1 });

    const old = partCost({ partSizeMib: 16 });
    const now = partCost({ partSizeMib: 32 });
    expect(now).toBeGreaterThan(old);
    const hash = await pathHash("big.bin");
    const named = (prefix: string) => costs.filter((c) => c.name.startsWith(prefix));
    // Generation 0: the steps planned with 16 MiB parts.
    expect([...new Set(named(`part:${hash}:g0:`).map((c) => c.name))]).toEqual([`part:${hash}:g0:0`]);
    expect(named(`parts-begin:${hash}:g0`).length).toBeGreaterThanOrEqual(1);
    for (const c of [...named(`parts-begin:${hash}:g0`), ...named(`part:${hash}:g0:`)]) expect(c.cost, c.name).toBe(old);
    // Generation 1: its part steps and its finish, after its parts-begin answered 32 MiB.
    expect([...new Set(named(`part:${hash}:g1:`).map((c) => c.name))]).toEqual([`part:${hash}:g1:0`, `part:${hash}:g1:1`]);
    const following = [...named(`part:${hash}:g1:`), ...named(`parts-finish:${hash}:g1`)];
    expect(named(`parts-finish:${hash}:g1`).length).toBeGreaterThanOrEqual(1);
    for (const c of following) expect(c.cost, c.name).toBe(now);
    expect(named(`parts-begin:${hash}:g2`)).toEqual([]);

    // The stored object went up in the new upload's 2 parts and decrypts to the source.
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]);
    expect(files(d).map((o) => o.etag)).toEqual([expect.stringMatching(/-2"?$/)]);
    expect(await digest(await decryptAll(dst.provider, "out/big.bin"))).toBe(await digest(big));
  });
});

describe("(R1) the restart cap", LONG, () => {
  const MD5 = "d41d8cd98f00b204e9800998ecf8427e";

  it("restartCap: 10 for a validator that may not be re-sealed, 3 otherwise", async () => {
    const caps = await adapterCapabilities();
    expect(MAX_RESTARTS).toBe(3);
    expect(MAX_RESTARTS_NO_RESEAL).toBe(10);
    const table: [string, Capabilities, string | null, number][] = [
      ["Google Drive, md5Checksum", caps.gdrive, MD5, 10],
      ["OneDrive, a validator", caps.onedrive, "aGFzaA==", 10],
      ["S3, not MD5-shaped", caps.s3, "0123456789abcdef", 10],
      ["S3 without the flag, MD5", notAtomic(caps.s3), MD5, 10],
      ["S3, MD5", caps.s3, MD5, 3],
      ["S3, multipart MD5", caps.s3, `${MD5}-3`, 3],
      ["WebDAV, no validator", caps.webdav, null, 3],
      ["SFTP, no validator", caps.sftp, null, 3],
      ["Google Drive, no validator (an exported document)", caps.gdrive, null, 3],
      ["OneDrive, no validator", caps.onedrive, null, 3],
      ["S3, no validator", caps.s3, null, 3],
      // Dropbox plan Task 9: no atomic conditional read (R8), so a content hash is never re-sealed.
      ["Dropbox, a content hash", caps.dropbox, `dbx:${"0".repeat(64)}`, 10],
      ["Dropbox, no validator", caps.dropbox, null, 3],
      // pCloud plan Task 9: no atomic conditional read either (R10: the hash is checked by a stat,
      // a separate request), so its content hash is never re-sealed.
      ["pCloud, a content hash", caps.pcloud, "pc:1234567890123456789", 10],
      ["pCloud, no validator", caps.pcloud, null, 3],
    ];
    for (const [label, c, validator, cap] of table) expect(restartCap(c, { validator }), label).toBe(cap);
  });

  it("capOf (the helper multipart() reads step results with): a stored result without a cap gives 3", () => {
    // multipart() reads the cap through capOf: parts-next with MAX_RESTARTS as the fallback, each
    // parts-begin with the cap it has.
    expect(capOf({ hash: "0123456789ab", gen: 0, partMib: 16 }, MAX_RESTARTS)).toBe(3);
    expect(capOf({ hash: "0123456789ab", gen: 0, partMib: 16, cap: 10 }, MAX_RESTARTS)).toBe(10);
    expect(capOf({ total: 2, done: 0 }, MAX_RESTARTS)).toBe(3);
    expect(capOf({ total: 2, done: 0 }, 10)).toBe(10);
    expect(capOf({ total: 2, done: 0, cap: 3 }, 10)).toBe(3);
    expect(capOf({ total: 2, done: 0, cap: "10" }, MAX_RESTARTS)).toBe(3);
  });

  /**
   * An encrypt job of a 17 MiB file (two parts) and a small one from an S3 source that declares no
   * atomic conditional read, to an S3 destination. The first `retries` part calls look like a
   * retry of a part that may already have sent bytes (part_in_flight set first): each restarts the
   * file. Records every upload begun and every part called.
   */
  async function notAtomicRun(label: string, retries: number) {
    const src = await s3Side(`${label}-src`);
    const big = testBytes(17 * MiB, 92);
    await put(src, "in/big.bin", big);
    await put(src, "in/small.txt", testBytes(40, 93));
    const dst = await s3Side(`${label}-dst`);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const calls: number[] = [];
    const begun: number[] = [];
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, { capabilities: notAtomic(p.src.capabilities) }),
      dst: wrap(p.dst, {
        beginUpload: async (...args: Parameters<Provider["beginUpload"]>) => {
          begun.push(1);
          return p.dst.beginUpload(...args);
        },
      }),
    });
    __testing.transferPart = async (ctx, item, k, opts) => {
      calls.push(k);
      if (calls.length <= retries) {
        await env.DB.prepare("UPDATE run_items SET part_in_flight = ? WHERE run_id = ? AND path = ?").bind(k, ctx.run.id, item.path).run();
      }
      return transferPart(ctx, item, k, opts);
    };
    const done = await runJob(job);
    return { src, dst, big, done, calls, begun };
  }

  it("an item from a source without an atomic conditional read takes 10 restarts; the next one fails it 'upload kept restarting …', counted once, with no fresh upload begun", async () => {
    const { dst, done, calls, begun } = await notAtomicRun("r1-cap", Number.POSITIVE_INFINITY);
    expect(calls).toEqual(Array.from({ length: 1 + MAX_RESTARTS_NO_RESEAL }, () => 0));
    // The first upload and one per restart: none begun for the restart the cap refused.
    expect(begun).toHaveLength(1 + MAX_RESTARTS_NO_RESEAL);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: 40 });
    const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
    expect(big).toMatchObject({ status: "failed", error: UPLOAD_KEPT_RESTARTING, sessionSealed: null, attempts: MAX_RESTARTS_NO_RESEAL });
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]);
    expect(files(d).map((o) => o.path.split("/").pop())).toEqual(["small.txt"]);
  });

  it("the same source restarted 4 times and then left alone finishes: the stored file decrypts to the source", async () => {
    const { dst, big, done, calls, begun } = await notAtomicRun("r1-four", 4);
    // Generations 0–3 restart on part 0; generation 4 sends both parts.
    expect(calls).toEqual([0, 0, 0, 0, 0, 1]);
    expect(begun).toHaveLength(5);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({ filesTotal: 2, filesDone: 2, filesFailed: 0, bytesDone: big.length + 40 });
    expect((await itemsOf(done.runId)).find((i) => i.path === "big.bin")).toMatchObject({ status: "done", attempts: 4 });
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]);
    expect(await digest(await decryptAll(dst.provider, "out/big.bin"))).toBe(await digest(big));
  });
});

describe("(i) continuation", () => {
  it("with a lowered threshold the run continues in further instances and still succeeds", async () => {
    const src = await s3Side("i-src");
    for (const [i, rel] of ["p.txt", "q/r.txt", "q/s.txt"].entries()) await put(src, `in/${rel}`, testBytes(10 + i, 100 + i));
    const dst = await davSide("i-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt" });
    __testing.stepsPerInstance = 6;
    const done = await runJob(job);
    expectSucceeded(done, 3, 33);
    expect(done.outputs.length).toBeGreaterThanOrEqual(3);
    done.outputs.slice(0, -1).forEach((o, n) => {
      expect(o.continuedAs).toBe(`${done.runId}-c${n + 1}`);
    });
    expect(done.run.workflowInstanceId).toBe(`${done.runId}-c${done.outputs.length - 1}`);
    expect(files(await davDump(dst))).toHaveLength(3);
  });

  it("creating the next instance is idempotent: an instance that already exists counts as created", async () => {
    const params: TransferRunParams = { runId: "r", continuation: 1 };
    const seen: string[] = [];
    const existing = {
      create: async () => {
        throw new Error("instance.already_exists");
      },
      get: async (id: string) => {
        seen.push(id);
        return { id };
      },
    } as unknown as Workflow<TransferRunParams>;
    await expect(createContinuation(existing, "r-c1", params)).resolves.toBeUndefined();
    expect(seen).toEqual(["r-c1"]);

    const broken = {
      create: async () => {
        throw new Error("backend down");
      },
      get: async () => {
        throw new Error("instance.not_found");
      },
    } as unknown as Workflow<TransferRunParams>;
    const err = await createContinuation(broken, "r-c1", params).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WorkflowApiError);
    expect((err as Error).cause).toMatchObject({ message: "backend down" });
  });
});

describe("(j) a run cancelled before its instance started", () => {
  async function startInstance(runId: string): Promise<unknown> {
    const instance = await introspectWorkflowInstance(env.TRANSFER_RUN, runId);
    try {
      await instance.modify(async (m) => {
        await m.disableSleeps();
        await m.disableRetryDelays();
      });
      await env.TRANSFER_RUN.create({ id: runId, params: { runId } });
      await instance.waitForStatus("complete");
      return await outputOf(instance);
    } finally {
      await instance.dispose();
    }
  }

  it("cancelling while queued: the instance ends it cancelled without doing any work", async () => {
    const src = await s3Side("j-src");
    await put(src, "in/a.txt", testBytes(5, 110));
    const dst = await s3Side("j-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt" });
    const run = await createRun(env.DB, job, ACTOR);
    expect((await cancelRun(env.DB, run.id, ACTOR)).status).toBe("cancelling");
    expect(await startInstance(run.id)).toEqual({ status: "cancelled" });
    const after = await getRun(env.DB, run.id);
    expect(after).toMatchObject({ status: "cancelled", startedAt: null, filesTotal: 0 });
    expect(after!.endedAt).not.toBeNull();
    expect(await itemsOf(run.id)).toEqual([]);
    expect(await scanQueueRows(run.id)).toBe(0);
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
  });

  it("(M2) a run whose instance id was never recorded gets it from the instance's first step", async () => {
    const src = await s3Side("j3-src");
    await put(src, "in/a.txt", testBytes(5, 112));
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("j3-dst")).id, dstPath: "out", transform: "encrypt" });
    const run = await createRun(env.DB, job, ACTOR); // as if startRun's setWorkflowInstance had failed
    expect(run.workflowInstanceId).toBeNull();
    expect(await startInstance(run.id)).toEqual({ status: "succeeded" });
    expect(await getRun(env.DB, run.id)).toMatchObject({ status: "succeeded", workflowInstanceId: run.id });
  });

  it("a run that already ended elsewhere is left as it is", async () => {
    const src = await s3Side("j2-src");
    await put(src, "in/a.txt", testBytes(5, 111));
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("j2-dst")).id, dstPath: "out", transform: "encrypt" });
    const run = await createRun(env.DB, job, ACTOR);
    expect(await setStatus(env.DB, run.id, "failed", "elsewhere")).toBe(true);
    expect(await startInstance(run.id)).toEqual({ status: "failed" });
    expect(await getRun(env.DB, run.id)).toMatchObject({ status: "failed", error: "elsewhere", startedAt: null });
    expect(await itemsOf(run.id)).toEqual([]);
  });
});

describe("(k) the finalize sweep", () => {
  it("a temp left behind by a failed transfer is deleted when the run finalizes", async () => {
    const src = await s3Side("k-src");
    await put(src, "in/stuck/x.bin", testBytes(64, 120));
    await put(src, "in/fine/y.bin", testBytes(65, 121));
    const dst = await davSide("k-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let failedDeletes = 0;
    let tempsSeen = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        // The temp was written; the MOVE onto x.bin then fails for good…
        move: async (from: string, to: string) => {
          if (to.endsWith("stuck/x.bin")) {
            tempsSeen += files(await davDump(dst)).filter((o) => o.path.includes("/stuck/.ecs-tmp-")).length;
            throw new Fatal("webdav MOVE failed: HTTP 500");
          }
          return p.dst.move(from, to);
        },
        // …and so does the transfer's own cleanup of the temp, once.
        delete: async (path: string) => {
          if (path.includes(".ecs-tmp-") && failedDeletes === 0) {
            failedDeletes++;
            throw new Transient("webdav DELETE failed: HTTP 503");
          }
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expect(tempsSeen).toBe(1);
    expect(failedDeletes).toBe(1);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect((await itemsOf(done.runId)).find((i) => i.path === "stuck/x.bin")).toMatchObject({
      status: "failed",
      // A Fatal without a status (its message is never read): the generic text.
      error: providerError("destination", "no HTTP status"),
    });
    const d = await davDump(dst);
    expect(temps(d)).toEqual([]);
    expect(files(d).map((o) => o.path.split("/").slice(-2).join("/"))).toEqual(["fine/y.bin"]);
  });
});

describe("(M5) a file and a file under a folder of the same name (S3 source, WebDAV destination)", () => {
  it("are never claimed in one batch, so their MOVEs never race", async () => {
    const src = await s3Side("m5-src");
    await put(src, "in/a", testBytes(10, 310));
    await put(src, "in/a/b", testBytes(11, 311));
    const dst = await davSide("m5-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let mostClaimed = 0;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND status = 'active'")
            .bind(runId)
            .first<{ n: number }>();
          mostClaimed = Math.max(mostClaimed, row?.n ?? 0);
          return p.dst.write(path, body, size);
        },
      }),
    });
    const done = await runJob(job);
    expect(mostClaimed).toBe(1);
    // The file goes first (path order); the other then cannot have "out/a" as its folder.
    expect((await itemsOf(done.runId)).find((i) => i.path === "a")).toMatchObject({ status: "done" });
    expect(done.run).toMatchObject({ filesDone: 1, filesFailed: 1 });
  });
});

describe("(M8) uploads, sessions and temps left by dead runs and at finalize", LONG, () => {
  /** A session column as the engine stores it: the upload handle in clear, the rest sealed. */
  const envelope = (upload: Record<string, unknown>) => JSON.stringify({ v: 1, upload, counted: 0, sealed: "sealed" });

  async function deadRun(jobId: string, items: { path: string; status: string; dstPath: string; session: string | null }[]) {
    const dead = await createRun(env.DB, jobId, ACTOR);
    for (const i of items) {
      await env.DB.prepare(
        `INSERT INTO run_items (run_id, path, size, action, status, dst_path, parts_total, part_in_flight, session_sealed)
         VALUES (?, ?, 5, 'copy', ?, ?, ?, ?, ?)`,
      )
        .bind(dead.id, i.path, i.status, i.dstPath, i.session === null ? 0 : 3, i.session === null ? null : 0, i.session)
        .run();
    }
    // As the scheduler or a cancel finishes a run whose Workflow ended: the status only.
    expect(await setStatus(env.DB, dead.id, "failed", "the run stopped unexpectedly")).toBe(true);
    return dead;
  }

  async function rowsOf(runId: string) {
    const { results } = await env.DB.prepare(
      "SELECT path, status, part_in_flight, session_sealed FROM run_items WHERE run_id = ? ORDER BY path",
    )
      .bind(runId)
      .all();
    return results;
  }

  it("the next run aborts the upload a dead run left (only the item's own), drops its sessions, freezes its counters", async () => {
    const src = await s3Side("m8-src");
    await put(src, "in/a.txt", testBytes(10, 300));
    const dst = await s3Side("m8-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const mine = await dst.provider.beginUpload("out/big.bin");
    const foreign = await dst.provider.beginUpload("out/other.bin");
    const dead = await deadRun(job, [
      { path: "big.bin", status: "pending", dstPath: "out/big.bin", session: envelope(mine) },
      // A handle that names another path is never trusted: not aborted, but the session goes.
      { path: "c.bin", status: "pending", dstPath: "out/c.bin", session: envelope(foreign) },
    ]);
    const before = await getRun(env.DB, dead.id);
    expect((await s3Dump(dst)).uploads).toHaveLength(2);

    expectSucceeded(await runJob(job), 1, 10);
    expect((await s3Dump(dst)).uploads.map((u) => u.uploadId)).toEqual([foreign["uploadId"]]);
    expect(await rowsOf(dead.id)).toEqual([
      { path: "big.bin", status: "pending", part_in_flight: null, session_sealed: null },
      { path: "c.bin", status: "pending", part_in_flight: null, session_sealed: null },
    ]);
    expect(await getRun(env.DB, dead.id)).toEqual(before);
    await dst.provider.abortUpload(foreign);
  });

  it("the next run deletes the WebDAV temp of an item a dead run had claimed, and puts the item back to pending", async () => {
    const src = await s3Side("m8w-src");
    await put(src, "in/a.txt", testBytes(10, 301));
    const dst = await davSide("m8w-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const dead = await deadRun(job, [{ path: "x.bin", status: "active", dstPath: "out/x.bin", session: null }]);
    await put(dst, await tempPathFor("out/x.bin", dead.id), testBytes(5, 302));
    expect(temps(await davDump(dst))).toHaveLength(1);

    expectSucceeded(await runJob(job), 1, 10);
    expect(temps(await davDump(dst))).toEqual([]);
    expect(await rowsOf(dead.id)).toEqual([{ path: "x.bin", status: "pending", part_in_flight: null, session_sealed: null }]);
  });

  it("finalize fails an item left unfinished with an upload session through failItem: upload aborted, session dropped", async () => {
    const src = await s3Side("m8f-src");
    await put(src, "in/a.txt", testBytes(10, 303));
    const dst = await s3Side("m8f-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const upload = await dst.provider.beginUpload("out/left.bin");
    let planted = false;
    // At the run's first step: an item no phase picks up (neither planned nor a copy) holding a session.
    __testing.wrapProviders = async (p, runId) => {
      if (!planted) {
        planted = true;
        await env.DB.prepare(
          `INSERT INTO run_items (run_id, path, size, action, status, dst_path, parts_total, part_in_flight, session_sealed)
           VALUES (?, 'left.bin', 5, 'skip', 'pending', 'out/left.bin', 3, 0, ?)`,
        )
          .bind(runId, envelope(upload))
          .run();
      }
      return p;
    };
    const done = await runJob(job);
    expect(planted).toBe(true);
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(done.run).toMatchObject({ filesDone: 1, filesFailed: 1 });
    expect(await rowsOf(done.runId)).toContainEqual({ path: "left.bin", status: "failed", part_in_flight: null, session_sealed: null });
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("items finalize fails (one through failItem, one by its NOT_TRANSFERRED update) leave bytes_total: bytesDone === bytesTotal", async () => {
    const src = await s3Side("m8t-src");
    await put(src, "in/a.txt", testBytes(10, 304));
    const dst = await s3Side("m8t-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const upload = await dst.provider.beginUpload("out/left.bin");
    let planted = false;
    // At the run's first step: two items no phase picks up, counted in the totals as the scan
    // would count them; one holds an upload session, the other none.
    __testing.wrapProviders = async (p, runId) => {
      if (!planted) {
        planted = true;
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO run_items (run_id, path, size, action, status, dst_path, parts_total, part_in_flight, session_sealed)
             VALUES (?, 'left.bin', 500, 'skip', 'pending', 'out/left.bin', 3, 0, ?)`,
          ).bind(runId, envelope(upload)),
          env.DB.prepare(
            `INSERT INTO run_items (run_id, path, size, action, status, dst_path)
             VALUES (?, 'stray.bin', 70, 'skip', 'pending', 'out/stray.bin')`,
          ).bind(runId),
          env.DB.prepare("UPDATE runs SET files_total = files_total + 2, bytes_total = bytes_total + 570 WHERE id = ?").bind(runId),
        ]);
      }
      return p;
    };
    const done = await runJob(job);
    expect(planted).toBe(true);
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(done.run).toMatchObject({ filesTotal: 3, filesDone: 1, filesFailed: 2, bytesDone: 10, bytesTotal: 10 });
    const rows = await rowsOf(done.runId);
    expect(rows).toContainEqual({ path: "left.bin", status: "failed", part_in_flight: null, session_sealed: null });
    expect(rows).toContainEqual({ path: "stray.bin", status: "failed", part_in_flight: null, session_sealed: null });
  });
});

describe("fix round 1", LONG, () => {
  it("(I1) continues in a fresh instance once the estimated subrequests reach the budget", async () => {
    const src = await s3Side("sub-src");
    for (const [i, rel] of ["p.txt", "q/r.txt"].entries()) await put(src, `in/${rel}`, testBytes(10 + i, 140 + i));
    const dst = await davSide("sub-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    // Below one whole-file batch's estimate: the instance continues right after its first batch.
    __testing.subrequestsPerInstance = 2500;
    const done = await runJob(job);
    expectSucceeded(done, 2, 21);
    expect(done.outputs.length).toBeGreaterThanOrEqual(2);
    done.outputs.slice(0, -1).forEach((o, n) => {
      expect(o.continuedAs).toBe(`${done.runId}-c${n + 1}`);
    });
    expect(done.run.workflowInstanceId).toBe(`${done.runId}-c${done.outputs.length - 1}`);
  });

  it("(I2) a strict job with a failed item ends the run failed", async () => {
    const src = await s3Side("strict-src");
    await put(src, "in/locked/x.txt", testBytes(11, 150));
    await put(src, "in/open/y.txt", testBytes(12, 151));
    const dst = await davSide("strict-dst");
    await fault(DAV, "PUT", dst.controlPath("out/locked/"), 401, 1);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", strict: true });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: "1 file failed (strict job)", filesDone: 1, filesFailed: 1 });
    expect(done.run.endedAt).not.toBeNull();
  });

  it("(I2) a cancel deletes the temps of claimed and failed items; claimed items go back to pending", async () => {
    const src = await s3Side("csweep-src");
    await put(src, "in/a/fail.bin", testBytes(70, 160));
    await put(src, "in/b/hold.bin", testBytes(71, 161));
    const dst = await davSide("csweep-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const refusedDeletes = new Set<string>();
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        move: async (from: string, to: string) => {
          // fail.bin fails for good; while hold.bin's temp is written the user cancels, and its
          // MOVE then fails transiently, so the item stays claimed for the retry.
          if (to.endsWith("a/fail.bin")) throw new Fatal("webdav MOVE failed: HTTP 500");
          if (to.endsWith("b/hold.bin")) {
            await cancelRun(env.DB, runId, ACTOR);
            throw new Transient("webdav MOVE failed: HTTP 503");
          }
          return p.dst.move(from, to);
        },
        // The transfer's own cleanup of each temp fails once.
        delete: async (path: string) => {
          if (path.includes(".ecs-tmp-") && !refusedDeletes.has(path)) {
            refusedDeletes.add(path);
            throw new Transient("webdav DELETE failed: HTTP 503");
          }
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expect(refusedDeletes.size).toBe(2);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(temps(await davDump(dst))).toEqual([]);
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "a/fail.bin")).toMatchObject({ status: "failed" });
    expect(items.find((i) => i.path === "b/hold.bin")).toMatchObject({ status: "pending" });
  });

  it("(I3) a bug in a part step is logged without a path, never retried, and fails the item once", async () => {
    const src = await s3Side("bug-src");
    await put(src, "in/secret-name.bin", testBytes(17 * MiB, 170));
    await put(src, "in/ok.txt", testBytes(30, 171));
    const dst = await s3Side("bug-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    let calls = 0;
    __testing.transferPart = async () => {
      calls++;
      throw new TypeError("cannot read secret-name.bin");
    };
    const sleeps = recordSleeps();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let done: Finished;
    let lines: string[];
    try {
      done = await runJob(job);
    } finally {
      lines = logged.mock.calls.map((c) => c.map(String).join(" "));
      logged.mockRestore();
    }
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ filesDone: 1, filesFailed: 1 });
    expect((await itemsOf(done.runId)).find((i) => i.path === "secret-name.bin")).toMatchObject({
      status: "failed",
      error: "internal error (TypeError)",
    });
    expect(lines).toHaveLength(1);
    expect(lines.some((l) => l.includes(done.runId) && l.includes("TypeError"))).toBe(true);
    for (const l of lines) expect(l).not.toContain("secret-name");
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("(M8) a 429's Retry-After sets the delay before the step's retry", async () => {
    const src = await s3Side("ra-src");
    await put(src, "in/x.txt", testBytes(40, 180));
    const dst = await s3Side("ra-dst");
    await fault(S3, "PUT", dst.controlPath("out/"), 429, 1, { retryAfter: 120 });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expectSucceeded(done, 1, 40);
    expect(sleeps).toEqual([{ name: "batch:0~wait1", ms: 120_000 }]);
  });

  it("(M8) a missing source folder fails the run at once with a fixed message", async () => {
    const src = await davSide("nf-src");
    const dst = await s3Side("nf-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "missing", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt" });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: SOURCE_FOLDER_NOT_FOUND, filesTotal: 0 });
    expect(sleeps).toEqual([]);
    expect(await scanQueueRows(done.runId)).toBe(0);
  });
});

describe("fix round 2", LONG, () => {
  it("(R1) a failed continuation create is retried, and the run continues", async () => {
    const src = await s3Side("r1-src");
    for (const [i, rel] of ["p.txt", "q/r.txt", "q/s.txt"].entries()) await put(src, `in/${rel}`, testBytes(10 + i, 190 + i));
    const dst = await davSide("r1-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.stepsPerInstance = 6;
    let failedCreates = 0;
    __testing.continuationWorkflow = (w) => ({
      create: async (o) => {
        if (failedCreates === 0) {
          failedCreates++;
          throw new Error("workflows API: too many requests");
        }
        return w.create(o);
      },
      // The instance was never created; answered here (probing the real binding for a missing
      // instance makes Miniflare log its own rejection).
      get: async () => {
        throw new Error("workflows API: instance.not_found");
      },
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(failedCreates).toBe(1);
    expect(sleeps).toContainEqual({ name: "continue:1~wait1", ms: 10_000 });
    expectSucceeded(done, 3, 33);
    expect(done.outputs[0]).toEqual({ status: expect.any(String), continuedAs: `${done.runId}-c1` });
  });

  async function multipartJob(label: string) {
    const src = await s3Side(`${label}-src`);
    await put(src, "in/big.bin", testBytes(17 * MiB, 200));
    const dst = await s3Side(`${label}-dst`);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    return { job, dst };
  }

  it("(N2) a transient D1 error is retried", async () => {
    const { job } = await multipartJob("n2t");
    let calls = 0;
    __testing.transferPart = async (ctx, item, k, opts) => {
      if (calls++ === 0) throw new Error("D1_ERROR: Network connection lost.");
      return transferPart(ctx, item, k, opts);
    };
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(sleeps.map((s) => s.name)).toEqual([expect.stringMatching(/^part:[0-9a-f]{12}:g0:0~wait1$/)]);
    expectSucceeded(done, 1, 17 * MiB);
  });

  it("(N2) a D1 statement error is a bug: logged, not retried, the item fails once", async () => {
    const { job, dst } = await multipartJob("n2b");
    let calls = 0;
    __testing.transferPart = async () => {
      calls++;
      throw new Error("D1_ERROR: no such column: nope at offset 7: SQLITE_ERROR");
    };
    const sleeps = recordSleeps();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let done: Finished;
    let lines: string[];
    try {
      done = await runJob(job);
    } finally {
      lines = logged.mock.calls.map((c) => c.map(String).join(" "));
      logged.mockRestore();
    }
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(lines).toEqual([expect.stringContaining("unexpected D1_ERROR_SQLITE_ERROR")]);
    expect((await itemsOf(done.runId))[0]).toMatchObject({ status: "failed", error: "internal error (D1_ERROR_SQLITE_ERROR)" });
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("(final review, A4) a D1 busy error that outlasts the retries fails the item with its code in the text (D1_ERROR_SQLITE_BUSY)", LONG, async () => {
    const { job, dst } = await multipartJob("a4busy");
    let calls = 0;
    __testing.transferPart = async () => {
      calls++;
      throw new Error("D1_ERROR: database is locked: SQLITE_BUSY");
    };
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(calls).toBe(RETRIES + 1);
    expect(sleeps.filter((s) => s.name.startsWith("part:"))).toHaveLength(RETRIES);
    const item = (await itemsOf(done.runId))[0]!;
    // Joined by "_", the code is one word the text's guard keeps (with a "." it read "no HTTP status").
    expect(item).toMatchObject({ status: "failed", error: stillFailing("D1_ERROR_SQLITE_BUSY") });
    expect(item.error).toContain("(D1_ERROR_SQLITE_BUSY)");
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("(N3) a cancel landing during finalize wins: the run ends cancelled", async () => {
    const src = await s3Side("n3-src");
    await put(src, "in/a.txt", testBytes(20, 210));
    const dst = await s3Side("n3-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let cancelled = 0;
    let builds = 0;
    // Providers are built after a step's cancel check; the steps that build them with the run
    // already `finalizing` are `prune-mark`, then `finalize` itself, so the cancel lands inside it.
    __testing.wrapProviders = async (p, runId) => {
      if (cancelled === 0 && (await getRun(env.DB, runId))?.status === "finalizing" && ++builds === 2) {
        cancelled++;
        await cancelRun(env.DB, runId, ACTOR);
      }
      return p;
    };
    const done = await runJob(job);
    expect(cancelled).toBe(1);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
  });
});

// ================================================================================== (3A)

const isVersion = (o: { path: string }) => o.path.includes("/.ecs-versions/");
/** Files at the destination outside the versions folder. */
const liveFiles = (d: Dump) => files(d).filter((o) => !isVersion(o));
/** Files in the destination's versions folder. */
const versionObjects = (d: Dump) => files(d).filter(isVersion);
/** The live files of an S3 side, relative to its "out" folder, sorted. */
const outNames = (side: S3Side, d: Dump) => liveFiles(d).map((o) => o.path.slice(side.controlPath("out/").length)).sort();
const deleteItems = async (runId: string) => (await itemsOf(runId)).filter((i) => i.action === "delete");

/**
 * Leaves the finished run `runId` as mirrorDecide leaves a run it skipped for `n` too many
 * deletions, so that "Run now and allow large deletions" approves exactly `n` (review I-3).
 */
async function markTooMany(runId: string, n: number): Promise<void> {
  await env.DB.prepare("UPDATE runs SET mirror_state = 'skipped:too_many', mirror_pending = ? WHERE id = ?").bind(n, runId).run();
}

/** A test file under "in/": its name, size and the seed of its bytes. */
type Seeded = [rel: string, size: number];

/**
 * A source S3 side seeded with `entries` (bytes `testBytes(size, 400 + i)`), an S3 destination,
 * and a job "in" → "out" (plain, mirror on unless `fields` say otherwise).
 */
async function mirrorSetup(label: string, entries: readonly Seeded[], fields: Record<string, unknown> = {}) {
  const src = await s3Side(`${label}-src`);
  for (const [i, [rel, size]] of entries.entries()) await put(src, `in/${rel}`, testBytes(size, 400 + i));
  const dst = await s3Side(`${label}-dst`);
  const job = await createJob({
    srcRemoteId: src.id,
    srcPath: "in",
    dstRemoteId: dst.id,
    dstPath: "out",
    transform: "plain",
    mirror: true,
    ...fields,
  });
  return { src, dst, job };
}

/** `n` files "f-00"… with sizes 1, 2, … (no two of a size). */
const many = (n: number): Seeded[] =>
  Array.from({ length: n }, (_, i): Seeded => [`f-${String(i).padStart(2, "0")}.txt`, i + 1]);

/**
 * Re-inserts the job's index entries in reverse path order, so their row ids run the other way
 * from their paths (as a job whose files were copied in another order has them).
 */
async function reverseIndexOrder(jobId: string): Promise<void> {
  const { results } = await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ? ORDER BY path DESC")
    .bind(jobId)
    .all<Record<string, unknown>>();
  const cols = Object.keys(results[0]!);
  const insert = `INSERT INTO index_entries (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM index_entries WHERE job_id = ?").bind(jobId),
    ...results.map((r) => env.DB.prepare(insert).bind(...cols.map((c) => r[c] ?? null))),
  ]);
  const { results: byRowid } = await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? ORDER BY rowid")
    .bind(jobId)
    .all<{ path: string }>();
  expect(byRowid.map((r) => r.path)).toEqual(results.map((r) => r.path));
}

describe("(3A) mirror deletions", LONG, () => {
  // Plan 2026-12-02 "fewer D1 writes", Task 5 (M10), with a real scan since Task 7: the scan
  // settles the unchanged files (marked, no item); the mirror phase reads the marks.
  it("(fewer D1 writes, Tasks 5 and 7) with the unchanged files settled by the scan: a file removed from the source is deleted, exactly that one", async () => {
    const { src, dst, job } = await mirrorSetup(
      "mir-settled-one",
      [["a.txt", 100], ["b.txt", 200], ["c.txt", 300], ["d.txt", 400]],
      { transform: "encrypt", encryptNames: true },
    );
    expectSucceeded(await runJob(job), 4, 1000);
    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesDeleted: 1,
      filesFailed: 0,
      filesTotal: 3,
      filesSkipped: 3,
      filesUnchanged: 3,
      filesDone: 0,
      bytesTotal: 800,
      bytesDone: 800,
      warning: null,
      mirrorState: "go",
    });
    expect(await itemsOf(f2.runId)).toMatchObject([{ path: "b.txt", action: "delete", status: "done", error: null }]);
    expect(files(await s3Dump(dst))).toHaveLength(3);
    expect(await getEntry(env.DB, job, "b.txt")).toBeNull();
    expect(await countEntries(env.DB, job)).toBe(3);
  });

  it("(fewer D1 writes, Tasks 5 and 7) every file unchanged and settled by the scan: no item at all, yet not an empty scan; nothing is deleted, no warning", async () => {
    const { dst, job } = await mirrorSetup("mir-settled-all", [["a.txt", 100], ["b.txt", 200], ["c.txt", 300]], {
      transform: "encrypt",
      encryptNames: true,
    });
    expectSucceeded(await runJob(job), 3, 600);
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesDeleted: 0,
      filesFailed: 0,
      filesTotal: 3,
      filesSkipped: 3,
      filesUnchanged: 3,
      bytesDone: 600,
      warning: null,
      // Nothing to delete: no decision is stored, so the scan's sentinel stays (the API shows null).
      mirrorState: "settled",
    });
    expect(await itemsOf(f2.runId)).toEqual([]);
    expect(files(await s3Dump(dst))).toHaveLength(3);
    expect(await countEntries(env.DB, job)).toBe(3);
  });

  it("(fewer D1 writes, Task 7) with versions on: the removed file's copy is kept as a version, the settled files stay", async () => {
    const { src, dst, job } = await mirrorSetup(
      "mir-settled-versions",
      [["a.txt", 100], ["b.txt", 200], ["c.txt", 300]],
      { transform: "encrypt", encryptNames: true, keepVersions: 2 },
    );
    expectSucceeded(await runJob(job), 3, 600);
    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesUnchanged: 2, filesSkipped: 2, mirrorState: "go", warning: null });
    expect((await itemsOf(f2.runId)).map((i) => [i.path, i.action, i.status])).toEqual([["b.txt", "delete", "done"]]);
    const d = await s3Dump(dst);
    expect(liveFiles(d)).toHaveLength(2);
    expect(versionObjects(d)).toHaveLength(1);
    expect(await listVersions(env.DB, job, "b.txt")).toMatchObject([{ reason: "deleted", runId: f2.runId }]);
    for (const kept of ["a.txt", "c.txt"]) expect((await getEntry(env.DB, job, kept))?.seenRunId, kept).toBe(f2.runId);
  });

  it("a file removed from the source is deleted at the destination on the next run, counted, and gone from the index", async () => {
    const { src, dst, job } = await mirrorSetup(
      "mir-basic",
      [["a.txt", 100], ["b.txt", 200], ["c.txt", 300]],
      { transform: "encrypt", encryptNames: true },
    );
    const f1 = await runJob(job);
    expectSucceeded(f1, 3, 600);
    expect(files(await s3Dump(dst))).toHaveLength(3);
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();

    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesFailed: 0, warning: null, mirrorState: "go" });
    // A deletion counts in files_deleted only: the total is the two files still there.
    expect(f2.run).toMatchObject({ filesTotal: 2, filesSkipped: 2, filesDone: 0 });
    expect(files(await s3Dump(dst)).length).toBe(2);
    expect(await deleteItems(f2.runId)).toMatchObject([{ path: "b.txt", status: "done", error: null }]);
    expect(await getEntry(env.DB, job, "b.txt")).toBeNull();
    expect(await countEntries(env.DB, job)).toBe(2);

    const f3 = await runJob(job);
    expect(f3.run).toMatchObject({ status: "succeeded", filesDeleted: 0, filesFailed: 0, warning: null });
    expect(await deleteItems(f3.runId)).toEqual([]);
    expect(files(await s3Dump(dst)).length).toBe(2);
  });

  it("mirror off (the default): the same sequence deletes nothing and writes no delete item", async () => {
    const { src, dst, job } = await mirrorSetup("mir-off", [["a.txt", 100], ["b.txt", 200], ["c.txt", 300]], {
      transform: "encrypt",
      encryptNames: true,
      mirror: false,
    });
    expectSucceeded(await runJob(job), 3, 600);
    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    // The unchanged files were settled by the scan: the stored state is its sentinel (shown as null).
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 0, warning: null, mirrorState: "settled" });
    expect(await deleteItems(f2.runId)).toEqual([]);
    expect(files(await s3Dump(dst))).toHaveLength(3);
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();
  });

  it("(Review Focus 1) a destination file the job never wrote survives a mirror run", async () => {
    const { src, dst, job } = await mirrorSetup("mir-stranger", [["a.txt", 100], ["b.txt", 200]]);
    await put(dst, "out/stranger.txt", testBytes(50, 499));
    expectSucceeded(await runJob(job), 2, 300);
    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 1, mirrorState: "go" });
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "stranger.txt"]);
    expect((await deleteItems(f2.runId)).map((i) => i.path)).toEqual(["b.txt"]);
  });

  it("(Review Focus 1) 11 of 12 files removed: nothing is deleted, the run succeeds with the too_many warning; Run now with allowLargeDeletion deletes them", async () => {
    const tree = many(12);
    const { src, dst, job } = await mirrorSetup("mir-many", tree);
    expectSucceeded(await runJob(job), 12, 78);
    for (const [rel] of tree.slice(1)) await src.provider.delete(`in/${rel}`);

    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesDeleted: 0,
      filesFailed: 0,
      mirrorState: "skipped:too_many",
      mirrorPending: 11,
      warning: tooManyWarning(11, 12),
    });
    const skipped = await deleteItems(f2.runId);
    expect(skipped).toHaveLength(11);
    for (const i of skipped) expect(i).toMatchObject({ status: "skipped", error: NOT_DELETED_SKIPPED });
    expect(files(await s3Dump(dst))).toHaveLength(12);
    expect(await countEntries(env.DB, job)).toBe(12);

    // The approval is for f2's count (review I-3).
    const f3 = await runJob(job, undefined, { allowLargeDeletion: true, approvedCount: 11 });
    expect(f3.run).toMatchObject({
      status: "succeeded",
      allowLargeDelete: true,
      allowDeleteMax: 11,
      mirrorPending: null,
      filesDeleted: 11,
      filesFailed: 0,
      mirrorState: "go",
      warning: null,
    });
    expect(outNames(dst, await s3Dump(dst))).toEqual([tree[0]![0]]);
    expect(await countEntries(env.DB, job)).toBe(1);
  });

  it("(Review Focus 1) an emptied source deletes nothing: skipped:empty_scan", async () => {
    // A WebDAV source keeps its (now empty) folder, so the scan succeeds and finds nothing.
    const src = await davSide("mir-empty-src");
    await put(src, "in/a.txt", testBytes(100, 410));
    await put(src, "in/sub/b.txt", testBytes(200, 411));
    const dst = await s3Side("mir-empty-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", mirror: true });
    expectSucceeded(await runJob(job), 2, 300);
    await src.provider.delete("in/a.txt");
    await src.provider.delete("in/sub/b.txt");

    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesTotal: 0,
      filesDeleted: 0,
      mirrorState: "skipped:empty_scan",
      // "in/sub" is left empty: counted by the scan (no item), so empty_scan still trips.
      warning: `${MIRROR_WARNINGS.empty_scan}; also ${emptyFoldersWarning(1)}`,
    });
    expect(await itemsOf(f2.runId)).toEqual([]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "sub/b.txt"]);
  });

  it("(C1, Review Focus 1) the source replaced by a different folder of equal size: skipped:too_many, nothing deleted, the 12 new files copied", async () => {
    const old = many(12);
    const { src, dst, job } = await mirrorSetup("mir-swap", old);
    expectSucceeded(await runJob(job), 12, 78);
    // Another folder of the same shape takes its place: 12 other names, the same sizes.
    for (const [rel] of old) await src.provider.delete(`in/${rel}`);
    for (const [i, [rel, size]] of old.entries()) await put(src, `in/new-${rel}`, testBytes(size, 900 + i));

    const f2 = await runJob(job);
    // The 12 entries this run wrote do not raise the limit: it is measured on the 12 from before.
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesDone: 12,
      filesFailed: 0,
      filesDeleted: 0,
      mirrorState: "skipped:too_many",
      warning: tooManyWarning(12, 12),
    });
    const items = await deleteItems(f2.runId);
    expect(items).toHaveLength(12);
    for (const i of items) expect(i).toMatchObject({ status: "skipped", error: NOT_DELETED_SKIPPED });
    expect(liveFiles(await s3Dump(dst))).toHaveLength(24);
  });

  it("(C2) A renamed to B while B's PUT is faulted: A stays (delete item skipped, NOT_DELETED_MAYBE_RENAMED), an unrelated removed file C of another size is deleted; the next run copies B and deletes A", async () => {
    const { src, dst, job } = await mirrorSetup("mir-rename", [["A.txt", 100], ["C.txt", 200], ["D.txt", 300]]);
    expectSucceeded(await runJob(job), 3, 600);
    // Rename A → B (the same bytes), remove C.
    await src.provider.delete("in/A.txt");
    await put(src, "in/B.txt", testBytes(100, 400));
    await src.provider.delete("in/C.txt");
    await fault(S3, "PUT", dst.controlPath("out/B.txt"), 401, 1);

    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, filesDeleted: 1, mirrorState: "go" });
    const items = await itemsOf(f2.runId);
    expect(items.find((i) => i.path === "B.txt")).toMatchObject({ action: "copy", status: "failed", error: RECONNECT_DST });
    expect(await deleteItems(f2.runId)).toMatchObject([
      { path: "A.txt", status: "skipped", error: NOT_DELETED_MAYBE_RENAMED },
      { path: "C.txt", status: "done", error: null },
    ]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["A.txt", "D.txt"]);
    expect(await getEntry(env.DB, job, "A.txt")).not.toBeNull();

    const f3 = await runJob(job);
    expect(f3.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, filesDeleted: 1, mirrorState: "go" });
    expect(await deleteItems(f3.runId)).toMatchObject([{ path: "A.txt", status: "done" }]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["B.txt", "D.txt"]);
    expect(await getEntry(env.DB, job, "A.txt")).toBeNull();
  });

  it("a cancel during the delete phase stops it within one page: at most 20 further files are deleted, the rest stay with their index entries", async () => {
    const tree = many(51);
    const { src, dst, job } = await mirrorSetup("mir-cancel", tree);
    const f1 = await runJob(job);
    await markTooMany(f1.runId, 50); // what the approval below approves
    expect(files(await s3Dump(dst))).toHaveLength(51);
    for (const [rel] of tree.slice(1)) await src.provider.delete(`in/${rel}`);

    let deletes = 0;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        delete: async (path: string) => {
          // The user cancels as the first deletion goes out.
          if (deletes++ === 0) await cancelRun(env.DB, runId, ACTOR);
          return p.dst.delete(path);
        },
      }),
    });
    const f2 = await runJob(job, undefined, { allowLargeDeletion: true, approvedCount: 50 });
    expect(f2.outputs).toEqual([{ status: "cancelled" }]);
    expect(f2.run.status).toBe("cancelled");
    const deleted = f2.run.filesDeleted;
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(deleted).toBeLessThanOrEqual(20);
    expect(deletes).toBe(deleted);
    const items = await deleteItems(f2.runId);
    expect(items.filter((i) => i.status === "done")).toHaveLength(deleted);
    expect(items.filter((i) => i.status === "pending")).toHaveLength(50 - deleted);
    expect(await countEntries(env.DB, job)).toBe(51 - deleted);
    expect(files(await s3Dump(dst))).toHaveLength(51 - deleted);
  });

  it("(owner's ruling) a run with a failed copy still deletes the files that are gone from the source", async () => {
    const { src, dst, job } = await mirrorSetup("mir-failcopy", [["x.txt", 10], ["y.txt", 20], ["z.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    await put(src, "in/y.txt", testBytes(21, 420)); // changed: copied again, and that PUT is refused
    await src.provider.delete("in/z.txt");
    await fault(S3, "PUT", dst.controlPath("out/y.txt"), 401, 1);

    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, filesDeleted: 1, mirrorState: "go", warning: null });
    expect((await itemsOf(f2.runId)).find((i) => i.path === "y.txt")).toMatchObject({ status: "failed", error: RECONNECT_DST });
    expect(await deleteItems(f2.runId)).toMatchObject([{ path: "z.txt", status: "done" }]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["x.txt", "y.txt"]);
  });

  it("(Review Focus 1) a subfolder deleted between its parent's listing and its own blocks deletions: skipped:scan_incomplete, nothing deleted", async () => {
    const { src, dst, job } = await mirrorSetup("mir-gap", [["keep.txt", 10], ["sub/x.txt", 20], ["gone.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    await src.provider.delete("in/gone.txt");
    // The parent's listing still shows "sub/"; listing "sub" itself then answers NotFound.
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string) => {
          if (dir.replace(/\/$/, "") === "in/sub") throw new NotFound("folder vanished");
          return p.src.list(dir, cursor);
        },
      }),
      dst: p.dst,
    });

    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({
      status: "succeeded_with_errors",
      filesFailed: 1,
      filesDeleted: 0,
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect((await itemsOf(f2.runId)).find((i) => i.path === "sub/")).toMatchObject({ status: "failed", error: FOLDER_NOT_FOUND });
    expect(await deleteItems(f2.runId)).toEqual([]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["gone.txt", "keep.txt", "sub/x.txt"]);
    expect(await countEntries(env.DB, job)).toBe(3);
  });

  it("(Review Focus 1) a cancel that lands before the mirror phase deletes nothing", async () => {
    const { src, dst, job } = await mirrorSetup("mir-cancel-early", [["a.txt", 10], ["b.txt", 20]]);
    expectSucceeded(await runJob(job), 2, 30);
    await put(src, "in/a.txt", testBytes(11, 430));
    await src.provider.delete("in/b.txt");
    const before = await s3Dump(dst);
    let writes = 0;
    // The last batch of the transfer phase: the cancel lands while its one file is written.
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes++;
          await cancelRun(env.DB, runId, ACTOR);
          return p.dst.write(path, body, size);
        },
      }),
    });
    const f2 = await runJob(job);
    expect(writes).toBe(1);
    expect(f2.outputs).toEqual([{ status: "cancelled" }]);
    expect(f2.run).toMatchObject({ status: "cancelled", filesDeleted: 0, mirrorState: null });
    expect(await deleteItems(f2.runId)).toEqual([]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "b.txt"]);
    expect(liveFiles(await s3Dump(dst)).map((o) => o.path)).toEqual(liveFiles(before).map((o) => o.path));
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();
  });

  it("(Review Focus 5) with a lowered step budget the run continues mid-mirror and still deletes each file once", async () => {
    const tree = many(30);
    const { src, dst, job } = await mirrorSetup("mir-cont", tree);
    const f1 = await runJob(job);
    const removed = tree.slice(8);
    await markTooMany(f1.runId, removed.length); // what the approval below approves
    for (const [rel] of removed) await src.provider.delete(`in/${rel}`);

    __testing.stepsPerInstance = 6;
    const instances: string[] = [];
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        delete: async (path: string) => {
          instances.push((await getRun(env.DB, runId))?.workflowInstanceId ?? "?");
          return p.dst.delete(path);
        },
      }),
    });
    const f2 = await runJob(job, undefined, { allowLargeDeletion: true, approvedCount: removed.length });
    expect(f2.outputs.at(-1)).toEqual({ status: "succeeded" });
    f2.outputs.slice(0, -1).forEach((o, n) => {
      expect(o.continuedAs).toBe(`${f2.runId}-c${n + 1}`);
    });
    // Two delete pages (20 + 2), in two different instances: the run continued between them.
    expect(new Set(instances).size).toBeGreaterThanOrEqual(2);
    expect(instances).toHaveLength(removed.length);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesTotal: 8,
      filesSkipped: 8,
      filesFailed: 0,
      filesDeleted: removed.length,
      mirrorState: "go",
    });
    const items = await deleteItems(f2.runId);
    expect(items).toHaveLength(removed.length);
    for (const i of items) expect(i.status).toBe("done");
    expect(liveFiles(await s3Dump(dst))).toHaveLength(8);
    expect(await countEntries(env.DB, job)).toBe(8);
  });

  it("(review C-1) index rows whose row-id order is the reverse of their path order, over many plan pages: the limit sees every candidate, skipped:too_many, nothing deleted", async () => {
    const tree = many(12);
    const { src, dst, job } = await mirrorSetup("mir-c1-pages", tree);
    expectSucceeded(await runJob(job), 12, 78);
    await reverseIndexOrder(job);
    for (const [rel] of tree.slice(1)) await src.provider.delete(`in/${rel}`);

    __testing.mirrorPlanPage = 2; // 7 pages: before the fix the cursor went backwards after the first
    const steps: { after: number; done: boolean }[] = [];
    __testing.mirrorPlanStep = async (ctx, afterId, limit) => {
      const r = await mirrorPlanStep(ctx, afterId, limit);
      steps.push(r);
      return r;
    };
    const f2 = await runJob(job);
    expect(steps.length).toBeGreaterThanOrEqual(6);
    for (const [k, r] of steps.entries()) if (k > 0 && !r.done) expect(r.after).toBeGreaterThan(steps[k - 1]!.after);
    expect(f2.run).toMatchObject({
      status: "succeeded",
      filesDeleted: 0,
      mirrorState: "skipped:too_many",
      warning: tooManyWarning(11, 12),
    });
    const items = await deleteItems(f2.runId);
    expect(items.map((i) => i.path)).toEqual(tree.slice(1).map(([rel]) => rel));
    for (const i of items) expect(i).toMatchObject({ status: "skipped", error: NOT_DELETED_SKIPPED });
    expect(files(await s3Dump(dst))).toHaveLength(12);
    expect(await countEntries(env.DB, job)).toBe(12);
  });

  it("(review M-7) delete items still pending at finalize are skipped and counted nowhere: the run succeeds, nothing is deleted", async () => {
    const { src, dst, job } = await mirrorSetup("mir-m7", [["a.txt", 10], ["b.txt", 20], ["c.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    await src.provider.delete("in/c.txt");
    __testing.mirrorPlanStep = async (ctx, afterId, limit) => {
      const r = await mirrorPlanStep(ctx, afterId, limit);
      // The job's mirror is switched off between the plan and its decision: nothing goes.
      await env.DB.prepare("UPDATE jobs SET mirror = 0 WHERE id = ?").bind(job).run();
      return r;
    };
    const f2 = await runJob(job);
    // No decision was stored: the scan's sentinel stays (the unchanged files were settled).
    expect(f2.run).toMatchObject({ status: "succeeded", filesFailed: 0, filesDeleted: 0, mirrorState: "settled" });
    expect(await deleteItems(f2.runId)).toMatchObject([{ path: "c.txt", status: "skipped", error: NOT_DELETED_SKIPPED }]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(await getEntry(env.DB, job, "c.txt")).not.toBeNull();
  });

  type PlanPage = { done: boolean; after: number };
  const malformedPages: [string, (r: PlanPage, afterId: number) => Record<string, number | boolean>][] = [
    ["a cursor that does not grow", (_r, afterId) => ({ done: false, after: afterId })],
    ["no numeric cursor", () => ({ done: false })],
    ["no done flag", (r) => ({ after: r.after })],
  ];
  it.each(malformedPages)("(review C-1) a mirror plan step answering with %s fails the run before any decision: nothing deleted", async (_, malformed) => {
    const { src, dst, job } = await mirrorSetup("mir-c1-bad", [["a.txt", 10], ["b.txt", 20], ["c.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    await src.provider.delete("in/b.txt");
    let calls = 0;
    __testing.mirrorPlanStep = async (ctx, afterId, limit) => {
      calls++;
      return malformed(await mirrorPlanStep(ctx, afterId, limit), afterId);
    };
    const f2 = await runJob(job);
    expect(calls).toBe(1);
    expect(f2.outputs).toEqual([{ status: "failed" }]);
    expect(f2.run).toMatchObject({
      status: "failed",
      error: "the run stopped: the mirror step failed (plan)",
      filesDeleted: 0,
      // No decision was stored: the scan's sentinel stays (the unchanged files were settled).
      mirrorState: "settled",
    });
    for (const i of await deleteItems(f2.runId)) expect(i.status).toBe("pending");
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();
  });

  it("a delete that answers 401 fails that item, keeps its index entry, and the run ends succeeded_with_errors", async () => {
    const { src, dst, job } = await mirrorSetup("mir-401", [["a.txt", 10], ["b.txt", 20]]);
    expectSucceeded(await runJob(job), 2, 30);
    await src.provider.delete("in/b.txt");
    await fault(S3, "DELETE", dst.controlPath("out/b.txt"), 401, 1);

    const f2 = await runJob(job);
    // A failed deletion enters the total it fails in (Deviation 7).
    expect(f2.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 2, filesFailed: 1, filesDeleted: 0, mirrorState: "go" });
    expect(await deleteItems(f2.runId)).toMatchObject([{ path: "b.txt", status: "failed", error: NOT_DELETED_AUTH }]);
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "b.txt"]);
  });
});

/** The plaintext of the encrypted file at `path`. */
async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  const out = new Uint8Array(await new Response((await p.read(path)).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
}

describe("(3A) previous versions", LONG, () => {
  it("S3 destination, keepVersions 2: three changes leave the two newest old copies, each decryptable; the oldest is pruned in finalize", async () => {
    const v = [1, 2, 3, 4].map((n) => testBytes(100, 500 + n));
    const src = await s3Side("ver-s3-src");
    await put(src, "in/a.txt", v[0]!);
    const dst = await s3Side("ver-s3-dst");
    const jobId = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: dst.id,
      dstPath: "out",
      transform: "encrypt",
      encryptNames: false,
      keepVersions: 2,
    });
    expectSucceeded(await runJob(jobId), 1, 100);
    expect(versionObjects(await s3Dump(dst))).toEqual([]);
    for (const n of [1, 2, 3]) {
      await put(src, "in/a.txt", v[n]!);
      const f = await runJob(jobId);
      expectSucceeded(f, 1, 100);
    }
    // Run 2 kept v1, run 3 kept v2, run 4 kept v3 and pruned v1.
    expect(versionObjects(await s3Dump(dst)).length).toBe(2);
    const rows = await listVersions(env.DB, jobId, "a.txt");
    expect(rows.map((r) => r.expired)).toEqual([false, false]);
    expect(rows.map((r) => r.reason)).toEqual(["replaced", "replaced"]);
    expect(await decryptAll(dst.provider, rows[0]!.versionPath)).toEqual(v[2]);
    expect(await decryptAll(dst.provider, rows[1]!.versionPath)).toEqual(v[1]);
    expect(await decryptAll(dst.provider, "out/a.txt")).toEqual(v[3]);
  });

  it("WebDAV destination: the old copy is moved into .ecs-versions and the run succeeds", async () => {
    const src = await s3Side("ver-dav-src");
    await put(src, "in/a.txt", testBytes(100, 510));
    const dst = await davSide("ver-dav-dst");
    const jobId = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: dst.id,
      dstPath: "out",
      transform: "encrypt",
      encryptNames: false,
      keepVersions: 3,
    });
    expectSucceeded(await runJob(jobId), 1, 100);
    await put(src, "in/a.txt", testBytes(120, 511));
    const f2 = await runJob(jobId);
    expectSucceeded(f2, 1, 120);
    const d = await davDump(dst);
    expect(temps(d)).toEqual([]);
    expect(liveFiles(d).map((o) => o.path)).toEqual([dst.controlPath("out/a.txt")]);
    expect(versionObjects(d)).toHaveLength(1);
    const [row] = await listVersions(env.DB, jobId, "a.txt");
    expect(row).toMatchObject({ reason: "replaced", runId: f2.runId, expired: false });
    expect(versionObjects(d)[0]!.path).toBe(dst.controlPath(row!.versionPath));
    expect(await decryptAll(dst.provider, row!.versionPath)).toEqual(testBytes(100, 510));
    expect(await decryptAll(dst.provider, "out/a.txt")).toEqual(testBytes(120, 511));
  });

  it("(owner's ruling) after the job's index is cleared, the next run that replaces a file still keeps the old copy", async () => {
    const { src, dst, job } = await mirrorSetup("ver-reset", [["a.txt", 100]], { mirror: false, keepVersions: 3 });
    expectSucceeded(await runJob(job), 1, 100);
    await env.DB.prepare("DELETE FROM index_entries WHERE job_id = ?").bind(job).run();
    // Another size: adoption cannot take the old copy for this file.
    await put(src, "in/a.txt", testBytes(130, 520));
    const f2 = await runJob(job);
    expectSucceeded(f2, 1, 130);
    expect(versionObjects(await s3Dump(dst))).toHaveLength(1);
    const rows = await listVersions(env.DB, job, "a.txt");
    expect(rows).toHaveLength(1);
    expect(await readAll(dst.provider, rows[0]!.versionPath)).toEqual(testBytes(100, 400));
    expect(await readAll(dst.provider, "out/a.txt")).toEqual(testBytes(130, 520));
  });

  it("a multipart file (S3 → S3, 16 MiB parts) keeps its old object before the upload completes", async () => {
    const size = 17 * MiB;
    const { src, dst, job } = await mirrorSetup("ver-mp", [["big.bin", size]], { mirror: false, keepVersions: 3, partSizeMib: 16 });
    expectSucceeded(await runJob(job), 1, size);
    const oldDigest = await digest(testBytes(size, 400));
    const fresh = testBytes(size, 530);
    await put(src, "in/big.bin", fresh);
    const seen: number[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        finishUpload: async (s: never, parts: never) => {
          seen.push(versionObjects(await s3Dump(dst)).length);
          return p.dst.finishUpload(s, parts);
        },
      }),
    });
    const f2 = await runJob(job);
    expectSucceeded(f2, 1, size);
    expect(seen).toEqual([1]);
    const d = await s3Dump(dst);
    expect(d.uploads).toEqual([]);
    const [row] = await listVersions(env.DB, job, "big.bin");
    expect(row).toMatchObject({ reason: "replaced", size });
    expect(await digest(await readAll(dst.provider, row!.versionPath))).toBe(oldDigest);
    expect(await digest(await readAll(dst.provider, "out/big.bin"))).toBe(await digest(fresh));
  });

  it("keepVersionDays 1: a version older than a day is pruned on the next run", async () => {
    const { src, dst, job } = await mirrorSetup("ver-days", [["a.txt", 100]], { mirror: false, keepVersions: 5, keepVersionDays: 1 });
    expectSucceeded(await runJob(job), 1, 100);
    await put(src, "in/a.txt", testBytes(110, 540));
    expectSucceeded(await runJob(job), 1, 110);
    expect(versionObjects(await s3Dump(dst))).toHaveLength(1);
    await env.DB.prepare("UPDATE file_versions SET created_at = created_at - ? WHERE job_id = ?").bind(2 * 86_400_000, job).run();

    const f3 = await runJob(job); // nothing changed: only finalize's pruning acts
    expect(f3.run).toMatchObject({ status: "succeeded", filesSkipped: 1 });
    expect(versionObjects(await s3Dump(dst))).toEqual([]);
    expect(await listVersions(env.DB, job, "a.txt")).toEqual([]);
  });

  it("(Review Focus 4) a decrypt job reading the backup never sees .ecs-versions: no item, no failure", async () => {
    const { src, dst, job } = await mirrorSetup("ver-dec", [["a.txt", 100], ["sub/b.txt", 200]], {
      mirror: false,
      transform: "encrypt",
      encryptNames: true,
      keepVersions: 3,
    });
    expectSucceeded(await runJob(job), 2, 300);
    await put(src, "in/a.txt", testBytes(150, 550));
    await put(src, "in/sub/b.txt", testBytes(250, 551));
    expectSucceeded(await runJob(job), 2, 400);
    expect(versionObjects(await s3Dump(dst))).toHaveLength(2);

    const restore = await s3Side("ver-dec-restore");
    const dec = await createJob({
      srcRemoteId: dst.id,
      srcPath: "out",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const f = await runJob(dec);
    // (owner's ruling) the skipped versions folder is said, without failing the run.
    expect(f.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 2, filesFailed: 0, warning: SKIPPED_VERSIONS_FOLDER });
    const items = await itemsOf(f.runId);
    expect(items).toHaveLength(2);
    for (const i of items) expect(i.path).not.toContain(".ecs-versions");
    expect(await readAll(restore.provider, "restored/a.txt")).toEqual(testBytes(150, 550));
    expect(await readAll(restore.provider, "restored/sub/b.txt")).toEqual(testBytes(250, 551));
    expect(files(await s3Dump(restore))).toHaveLength(2);
  });

  it("mirror with keepVersions: the deleted file ends up in .ecs-versions with reason 'deleted'", async () => {
    const { src, dst, job } = await mirrorSetup("ver-mirror", [["a.txt", 100], ["b.txt", 200]], { keepVersions: 3 });
    expectSucceeded(await runJob(job), 2, 300);
    await src.provider.delete("in/b.txt");
    const f2 = await runJob(job);
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 1, mirrorState: "go" });
    const d = await s3Dump(dst);
    expect(outNames(dst, d)).toEqual(["a.txt"]);
    expect(versionObjects(d)).toHaveLength(1);
    const rows = await listVersions(env.DB, job, "b.txt");
    expect(rows).toMatchObject([{ reason: "deleted", runId: f2.runId, expired: false, size: 200 }]);
    expect(await readAll(dst.provider, rows[0]!.versionPath)).toEqual(testBytes(200, 401));
    expect(await getEntry(env.DB, job, "b.txt")).toBeNull();
  });

  it("a prune delete that answers 503 leaves the row; the run still succeeds and the next run removes it", async () => {
    const { src, dst, job } = await mirrorSetup("ver-503", [["a.txt", 100]], { mirror: false, keepVersions: 1 });
    expectSucceeded(await runJob(job), 1, 100);
    await put(src, "in/a.txt", testBytes(110, 560));
    expectSucceeded(await runJob(job), 1, 110); // keeps v1
    await put(src, "in/a.txt", testBytes(120, 561));
    // Every attempt the provider makes at the prune's DELETE (4) answers 503.
    await fault(S3, "DELETE", dst.controlPath("out/.ecs-versions/"), 503, 4);
    expectSucceeded(await runJob(job), 1, 120); // keeps v2; v1 expired, its delete fails
    expect(versionObjects(await s3Dump(dst))).toHaveLength(2);
    expect((await listVersions(env.DB, job, "a.txt")).map((r) => r.expired)).toEqual([false, true]);

    const f4 = await runJob(job); // nothing changed: the expired row is pruned now
    expect(f4.run).toMatchObject({ status: "succeeded", filesSkipped: 1 });
    expect(versionObjects(await s3Dump(dst))).toHaveLength(1);
    const rows = await listVersions(env.DB, job, "a.txt");
    expect(rows.map((r) => r.expired)).toEqual([false]);
    expect(await readAll(dst.provider, rows[0]!.versionPath)).toEqual(testBytes(110, 560));
  });

  it("keepVersions switched to 0 stops making versions and deletes none of the existing ones", async () => {
    const { src, dst, job } = await mirrorSetup("ver-off", [["a.txt", 100]], { mirror: false, keepVersions: 2 });
    expectSucceeded(await runJob(job), 1, 100);
    await put(src, "in/a.txt", testBytes(110, 570));
    expectSucceeded(await runJob(job), 1, 110);
    await put(src, "in/a.txt", testBytes(120, 571));
    expectSucceeded(await runJob(job), 1, 120);
    const kept = await listVersions(env.DB, job, "a.txt");
    expect(kept).toHaveLength(2);
    // A row an earlier run already condemned stays as well (Deviation 8: switching off never deletes).
    await env.DB.prepare("UPDATE file_versions SET expired = 1 WHERE id = ?").bind(kept[1]!.id).run();

    const res = await api("PUT", `/api/jobs/${job}`, { keepVersions: 0 });
    expect(res.status, res.text).toBe(200);
    await put(src, "in/a.txt", testBytes(130, 572));
    expectSucceeded(await runJob(job), 1, 130);

    const d = await s3Dump(dst);
    expect(versionObjects(d)).toHaveLength(2);
    const after = await listVersions(env.DB, job, "a.txt");
    expect(after.map((r) => [r.id, r.expired])).toEqual([
      [kept[0]!.id, false],
      [kept[1]!.id, true],
    ]);
    expect(await readAll(dst.provider, "out/a.txt")).toEqual(testBytes(130, 572));
  });
});

describe("(3B) shared seams: provider scope, connect failures, skipped links", LONG, () => {
  it("a step closes the providers it built, also when the step fails", async () => {
    const src = await s3Side("scope-src");
    for (const [i, rel] of ["a.txt", "b.txt", "c.txt"].entries()) await put(src, `in/${rel}`, testBytes(100 + i, 400 + i));
    const dst = await s3Side("scope-dst");
    await fault(S3, "PUT", dst.controlPath("out/"), 503, 1); // the first batch attempt fails
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let built = 0;
    const closed = new Set<Provider>();
    __testing.wrapProviders = (p) => {
      // The providers createProvider returned (contextFor tracked them before this hook ran): given
      // a close() here, the step's scope closes them when the step settles.
      for (const provider of [p.src, p.dst]) {
        built++;
        (provider as { close?: () => Promise<void> }).close = async () => {
          closed.add(provider);
        };
      }
      return p;
    };
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expectSucceeded(done, 3, 303);
    expect(sleeps.map((x) => x.name)).toEqual(["batch:0~wait1"]); // the batch step failed once
    expect(built).toBeGreaterThanOrEqual(10); // janitor, scan, plan, the batches, finalize…: every step builds its own
    expect(closed.size).toBe(built);
  });

  it("(fix 2) a step whose body throws (a bug in a part step) still closes the providers it built", async () => {
    const src = await s3Side("scope-bug-src");
    await put(src, "in/big.bin", testBytes(17 * MiB, 405));
    await put(src, "in/ok.txt", testBytes(30, 406));
    const dst = await s3Side("scope-bug-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    let built = 0;
    const closed = new Set<Provider>();
    __testing.wrapProviders = (p) => {
      for (const provider of [p.src, p.dst]) {
        built++;
        (provider as { close?: () => Promise<void> }).close = async () => {
          closed.add(provider);
        };
      }
      return p;
    };
    __testing.transferPart = async () => {
      throw new TypeError("a bug in the part step");
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let done: Finished;
    try {
      done = await runJob(job);
    } finally {
      logged.mockRestore();
    }
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    expect(built).toBeGreaterThanOrEqual(10);
    expect(closed.size).toBe(built);
  });

  it("a HostKeyMismatch from the scan fails the run with HOST_KEY_CHANGED", async () => {
    expect(HOST_KEY_CHANGED).toBe(
      "the SFTP server's host key changed — nothing was sent; check the server, then edit the remote and confirm the new key",
    );
    const src = await s3Side("hk-scan-src");
    await put(src, "in/a.txt", testBytes(10, 410));
    const dst = await s3Side("hk-scan-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async () => {
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
      dst: p.dst,
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesTotal: 0, filesFailed: 0 });
    expect(sleeps).toEqual([]);
  });

  it("(fix 1, ruling 3) a server error that only carries the code HostKeyMismatch (an S3 <Code>) never reads as a changed host key", async () => {
    const src = await s3Side("hk-borrowed-src");
    await put(src, "in/a.txt", testBytes(10, 415));
    const dst = await s3Side("hk-borrowed-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async () => {
          throw new Fatal("s3 ListObjectsV2 failed (403)", { status: 403, code: "HostKeyMismatch" });
        },
      }),
      dst: p.dst,
    });
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: "the run stopped: the scan step failed (Fatal)" });
  });

  it("a HostKeyMismatch from the destination during a batch of 5 files fails the run with HOST_KEY_CHANGED after one step attempt: 0 failed items", async () => {
    const src = await s3Side("hk-dst-src");
    for (let i = 0; i < 5; i++) await put(src, `in/f${i}.txt`, testBytes(50 + i, 420 + i));
    const dst = await s3Side("hk-dst-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let writes = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (_path: string, body: ReadableStream<Uint8Array>) => {
          writes++;
          await body.cancel().catch(() => {});
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesTotal: 5, filesDone: 0, filesFailed: 0 });
    expect(sleeps).toEqual([]); // never retried
    expect(writes).toBe(5); // one batch step, one attempt: each file tried once
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    expect(files(await s3Dump(dst))).toEqual([]);
  });

  it("AuthFailed at the destination fails the run 'destination refused access — reconnect the remote'", async () => {
    const src = await s3Side("af-src");
    for (let i = 0; i < 3; i++) await put(src, `in/f${i}.txt`, testBytes(60 + i, 430 + i));
    const dst = await s3Side("af-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (_path: string, body: ReadableStream<Uint8Array>) => {
          await body.cancel().catch(() => {});
          throw connectFatal("AuthFailed", "sftp login failed");
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: "destination refused access — reconnect the remote",
      filesFailed: 0,
    });
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
  });

  it("(final review) a job whose stored S3 source names a private endpoint (written around the API) fails 'the scan step failed (HostNotAllowed)': no item failed, no request sent", async () => {
    const src = await storedRemote({
      type: "s3",
      config: {
        endpoint: "https://10.0.0.5:9000",
        region: "us-east-1",
        bucket: BUCKET,
        accessKeyId: "t13-AK",
        secretAccessKey: "t13-SK",
        pathStyle: true,
        prefix: unique("hna-src"),
        fixedPartSize: true,
      },
    });
    const dst = await s3Side("hna-src-dst");
    const job = await createJob({ srcRemoteId: src, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const sent = recordSends();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: "the run stopped: the scan step failed (HostNotAllowed)",
      filesTotal: 0,
      filesFailed: 0,
    });
    expect(done.run.error).not.toContain("10.0.0.5");
    expect(sleeps).toEqual([]); // never retried
    expect(await itemsOf(done.runId)).toEqual([]);
    // Nothing was sent by either side: the source is refused before a request, and the
    // destination had no dead run to clean up and no upload to abort. (The positive control that
    // the recorder sees real requests is in the next test.)
    expect(sent.wrapped).toBeGreaterThan(0);
    expect(sent.src).toEqual([]);
    expect(sent.dst).toEqual([]);
    expect(files(await s3Dump(dst))).toEqual([]);
  });

  it("(final review) a job whose stored WebDAV destination names a private base URL fails 'the plan step failed (HostNotAllowed)': no item failed one by one, no request to that host", async () => {
    const src = await s3Side("hna-dst-src");
    for (let i = 0; i < 3; i++) await put(src, `in/f${i}.txt`, testBytes(70 + i, 470 + i));
    const dst = await storedRemote({ type: "webdav", config: { baseUrl: "https://192.168.1.10/dav/", username: "user", password: "pass" } });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst, dstPath: "out", transform: "plain" });
    const sleeps = recordSleeps();
    const sent = recordSends();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: "the run stopped: the plan step failed (HostNotAllowed)",
      filesTotal: 3,
      filesDone: 0,
      filesFailed: 0,
    });
    expect(done.run.error).not.toContain("192.168");
    expect(sleeps).toEqual([]); // one plan step, never retried
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    // Positive control: the source's listing went to the S3 fake through the recorded send. The
    // destination sent nothing (192.168.1.10 never asked).
    expect(sent.src.length).toBeGreaterThan(0);
    expect(new Set(sent.src)).toEqual(new Set(["s3.fake.test"]));
    expect(sent.dst).toEqual([]);
  });

  it("a run whose only oddity is a skipped link ends succeeded, not succeeded_with_errors", async () => {
    const src = await s3Side("link-src");
    await put(src, "in/a.txt", testBytes(70, 440));
    await put(src, "in/sub/b.txt", testBytes(80, 441));
    const dst = await s3Side("link-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.wrapProviders = (p) => ({
      // As an SFTP source lists a link to a folder.
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string) => {
          const page = await p.src.list(dir, cursor);
          if (dir !== "in" || cursor !== undefined) return page;
          return { ...page, unsupported: [...(page.unsupported ?? []), { path: "in/elsewhere", isDir: true, reason: "link" as const }] };
        },
      }),
      dst: p.dst,
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({
      status: "succeeded",
      filesTotal: 3,
      filesDone: 2,
      filesSkipped: 1,
      filesFailed: 0,
      bytesDone: 150,
      bytesTotal: 150,
      warning: skippedLinksWarning(1),
      error: null,
    });
    expect((await itemsOf(done.runId)).find((i) => i.path === "elsewhere")).toMatchObject({
      action: "skip",
      status: "skipped",
      error: SKIPPED_LINK,
    });
  });

  it("(fix 2) a HostKeyMismatch on the destination stat while planning ends the run HOST_KEY_CHANGED, no item failed", async () => {
    const src = await s3Side("hk-plan-src");
    // Under a folder the destination already holds: the plan's listing of "out" shows it, so each
    // file is asked with stat (plan 2026-11-23 Task 4; a file the listing settles is never asked).
    for (let i = 0; i < 3; i++) await put(src, `in/sub/f${i}.txt`, testBytes(40 + i, 450 + i));
    const dst = await s3Side("hk-plan-dst");
    await put(dst, "out/sub/older.txt", testBytes(3, 449));
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let stats = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        stat: async () => {
          stats++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 0 });
    expect(sleeps).toEqual([]); // one plan step, never retried
    expect(stats).toBeGreaterThan(0);
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
  });

  it("(plan 2026-11-23 Task 4) a HostKeyMismatch on the destination's listing while planning ends the run HOST_KEY_CHANGED: one list, no stat, no item failed", async () => {
    const src = await s3Side("hk-plan-list-src");
    for (let i = 0; i < 3; i++) await put(src, `in/f${i}.txt`, testBytes(40 + i, 455 + i));
    const dst = await s3Side("hk-plan-list-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let lists = 0;
    let stats = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        list: async () => {
          lists++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
        stat: async (path: string) => {
          stats++;
          return p.dst.stat(path);
        },
      }),
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 0 });
    expect(sleeps).toEqual([]); // one plan step, never retried
    expect(lists).toBe(1);
    expect(stats).toBe(0);
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
  });

  it("(fix 2) a HostKeyMismatch while keeping the previous version (copy, keepVersions 1) ends the run HOST_KEY_CHANGED, no item failed", async () => {
    const src = await s3Side("hk-keep-src");
    await put(src, "in/a.txt", testBytes(50, 460));
    const dst = await s3Side("hk-keep-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", keepVersions: 1 });
    expectSucceeded(await runJob(job), 1, 50);
    await put(src, "in/a.txt", testBytes(60, 461)); // changed: the next run replaces it, keeping the old copy first
    let copies = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        copy: async () => {
          copies++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 0 });
    expect(sleeps).toEqual([]);
    expect(copies).toBe(1);
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(testBytes(50, 460))); // not overwritten
  });

  it("(fix 2) a HostKeyMismatch on a mirror delete ends the run HOST_KEY_CHANGED, no delete item failed, the entry kept", async () => {
    const { src, dst, job } = await mirrorSetup("hk-mirror", [["a.txt", 10], ["b.txt", 20], ["c.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    await src.provider.delete("in/b.txt");
    let deletes = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        delete: async () => {
          deletes++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDeleted: 0 });
    expect(sleeps).toEqual([]);
    expect(deletes).toBe(1);
    expect((await deleteItems(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    expect(await getEntry(env.DB, job, "b.txt")).not.toBeNull();
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  /**
   * A job keeping 1 version whose third run expires the first run's version: runs 1 and 2 succeed
   * (run 2 keeps version 1), then the source changes again. Returns the job and the third run's
   * outcome with `del` as the destination's delete (only pruning deletes on an S3 destination
   * without mirror).
   */
  async function pruneRun(label: string, del: (path: string) => Promise<void>) {
    const src = await s3Side(`${label}-src`);
    const dst = await s3Side(`${label}-dst`);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", keepVersions: 1 });
    await put(src, "in/a.txt", testBytes(50, 470));
    expectSucceeded(await runJob(job), 1, 50);
    await put(src, "in/a.txt", testBytes(60, 471));
    expectSucceeded(await runJob(job), 1, 60);
    expect(await listVersions(env.DB, job, "a.txt")).toHaveLength(1);
    await put(src, "in/a.txt", testBytes(70, 472)); // the third run keeps version 2 and expires version 1
    __testing.wrapProviders = (p) => ({ src: p.src, dst: wrap(p.dst, { delete: del }) });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    return { job, dst, done, sleeps };
  }

  it("(Task 10 fix 1) a HostKeyMismatch while pruning previous versions ends the run HOST_KEY_CHANGED; the expired version and its row are kept", async () => {
    let deletes = 0;
    const { job, dst, done, sleeps } = await pruneRun("hk-prune", async () => {
      deletes++;
      throw connectFatal("HostKeyMismatch", "sftp connect failed");
    });
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 1 });
    expect(sleeps).toEqual([]);
    expect(deletes).toBe(1);
    const versions = await listVersions(env.DB, job, "a.txt");
    expect(versions.map((v) => v.expired)).toEqual([false, true]);
    expect(await dst.provider.stat(versions[1]!.versionPath)).not.toBeNull();
  });

  it("(Task 10 fix 1) any other failure while pruning stays best effort: a delete refused with a server code that only looks like a host-key change keeps the row, and the run succeeds", async () => {
    let deletes = 0;
    const { job, done } = await pruneRun("hk-prune-borrowed", async () => {
      deletes++;
      throw new Fatal("s3 DeleteObject failed (400)", { code: "HostKeyMismatch" }); // not made by connectFatal()
    });
    expect(done.run).toMatchObject({ status: "succeeded", error: null, filesFailed: 0, filesDone: 1 });
    expect(deletes).toBe(1);
    expect((await listVersions(env.DB, job, "a.txt")).map((v) => v.expired)).toEqual([false, true]);
  });

  it("(final review, Task 10 minor) AuthFailed while pruning previous versions ends the run 'destination refused access — reconnect the remote'; the expired version is kept", async () => {
    let deletes = 0;
    const { job, dst, done, sleeps } = await pruneRun("af-prune", async () => {
      deletes++;
      throw connectFatal("AuthFailed", "sftp login failed");
    });
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesFailed: 0, filesDone: 1 });
    expect(sleeps).toEqual([]);
    expect(deletes).toBe(1);
    const versions = await listVersions(env.DB, job, "a.txt");
    expect(versions.map((v) => v.expired)).toEqual([false, true]);
    expect(await dst.provider.stat(versions[1]!.versionPath)).not.toBeNull();
  });

  it("(final review M-1) AuthFailed at the SOURCE during a batch fails the run 'source refused access — reconnect the remote', not 'destination'", async () => {
    const src = await s3Side("af-src-side");
    for (let i = 0; i < 3; i++) await put(src, `in/f${i}.txt`, testBytes(60 + i, 480 + i));
    const dst = await s3Side("af-src-side-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let reads = 0;
    __testing.wrapProviders = (p) => ({
      // The scan and the plan list and stat as usual; the source refuses the login when a file is read.
      src: wrap(p.src, {
        read: async () => {
          reads++;
          throw connectFatal("AuthFailed", "sftp login failed");
        },
      }),
      dst: p.dst,
    });
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: SRC_REFUSED, filesTotal: 3, filesDone: 0, filesFailed: 0 });
    expect(sleeps).toEqual([]);
    expect(reads).toBeGreaterThan(0);
    expect((await itemsOf(done.runId)).filter((i) => i.status === "failed")).toEqual([]);
    expect(files(await s3Dump(dst))).toEqual([]);
  });

  it("(final review M-1) AuthFailed at the source in a multipart part step names the source; at the destination it names the destination", async () => {
    for (const side of ["source", "destination"] as const) {
      const src = await s3Side(`af-part-${side}-src`);
      await put(src, "in/big.bin", testBytes(17 * MiB, 490));
      const dst = await s3Side(`af-part-${side}-dst`);
      const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
      const refuse = async () => {
        throw connectFatal("AuthFailed", "sftp login failed");
      };
      __testing.wrapProviders = (p) =>
        side === "source"
          ? { src: wrap(p.src, { read: refuse }), dst: p.dst }
          : { src: p.src, dst: wrap(p.dst, { uploadPart: refuse }) };
      const done = await runJob(job);
      expect(done.run, side).toMatchObject({ status: "failed", error: side === "source" ? SRC_REFUSED : DST_REFUSED, filesFailed: 0 });
      __testing.reset();
    }
  });

  it("(final review I-1, I-2) a connect failure mid-multipart keeps the upload for the next run (no abort is tried); a janitor that meets one ends that run without a scan; the run after cleans up", async () => {
    const src = await s3Side("i1-src");
    const big = testBytes(17 * MiB, 495);
    await put(src, "in/big.bin", big);
    const dst = await s3Side("i1-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });

    // Run 1: part 1 goes up; part 2 meets a changed host key. The run fails at once, and the
    // failure does not reach for the destination again (no abort: that would be a second dial).
    let aborts1 = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        uploadPart: async (s: never, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          if (partNumber === 1) return p.dst.uploadPart(s, partNumber, body, size);
          await body.cancel().catch(() => {});
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
        abortUpload: async () => {
          aborts1++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 0 });
    expect(aborts1).toBe(0);
    const [kept] = await itemsOf(first.runId);
    expect(kept).toMatchObject({ path: "big.bin", partsDone: 1 });
    expect(kept!.sessionSealed).not.toBeNull(); // kept: the next run's janitor aborts the upload
    expect((await s3Dump(dst)).uploads).toHaveLength(1);

    // Run 2: the janitor's abort meets a refused login. The run ends there: no scan, no second login.
    let aborts2 = 0;
    let srcCalls = 0;
    let dstOther = 0;
    __testing.reset();
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string) => {
          srcCalls++;
          return p.src.list(dir, cursor);
        },
      }),
      dst: wrap(p.dst, {
        abortUpload: async () => {
          aborts2++;
          throw connectFatal("AuthFailed", "sftp login failed");
        },
        stat: async (path: string) => {
          dstOther++;
          return p.dst.stat(path);
        },
        list: async (dir: string, cursor?: string) => {
          dstOther++;
          return p.dst.list(dir, cursor);
        },
      }),
    });
    const sleeps = recordSleeps();
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "failed" }]);
    expect(second.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesTotal: 0, filesFailed: 0 });
    expect(aborts2).toBe(1);
    expect(srcCalls).toBe(0);
    expect(dstOther).toBe(0);
    expect(sleeps).toEqual([]);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).not.toBeNull(); // still kept
    expect((await s3Dump(dst)).uploads).toHaveLength(1);

    // Run 3, the remote fixed: the janitor aborts the first upload and the file goes up whole.
    __testing.reset();
    const third = await runJob(job);
    expectSucceeded(third, 1, 17 * MiB);
    expect((await itemsOf(first.runId))[0]!.sessionSealed).toBeNull();
    expect((await s3Dump(dst)).uploads).toEqual([]);
    expect(await digest(await readAll(dst.provider, "out/big.bin"))).toBe(await digest(big));
  });

  it("(final review, controller ruling) a connect failure at the SOURCE mid-multipart: the destination is reachable, so the run's failure aborts its upload at once", async () => {
    const src = await s3Side("src-cf-src");
    await put(src, "in/big.bin", testBytes(17 * MiB, 498));
    const dst = await s3Side("src-cf-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    let refused = 0;
    let aborts = 0;
    __testing.wrapProviders = (p) => ({
      // Part 1 reads the source from byte 0; the read for part 2 meets a changed host key.
      src: wrap(p.src, {
        read: async (path: string, range?: { start: number; end: number }, opts?: Parameters<Provider["read"]>[2]) => {
          if (range !== undefined && range.start > 0) {
            refused++;
            throw connectFatal("HostKeyMismatch", "sftp connect failed");
          }
          return p.src.read(path, range, opts);
        },
      }),
      dst: wrap(p.dst, {
        abortUpload: async (s: Parameters<Provider["abortUpload"]>[0]) => {
          aborts++;
          return p.dst.abortUpload(s);
        },
      }),
    });
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0, filesDone: 0 });
    expect(refused).toBe(1);
    expect(aborts).toBe(1); // by the run's failure, in the same run
    const [item] = await itemsOf(done.runId);
    expect(item).toMatchObject({ path: "big.bin", sessionSealed: null, partsDone: 0 });
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("(final review I-1) a cancel whose abort meets a connect failure still ends the run cancelled and keeps the upload for the next run's janitor", async () => {
    const src = await s3Side("i1-cancel-src");
    const big = testBytes(17 * MiB, 497);
    await put(src, "in/big.bin", big);
    const dst = await s3Side("i1-cancel-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    let aborts = 0;
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        uploadPart: async (s: never, partNumber: number, body: ReadableStream<Uint8Array>, size: number) => {
          // Part 1 is under way when the user cancels; it still finishes, part 2 never starts.
          if (partNumber === 1) await cancelRun(env.DB, runId, ACTOR);
          return p.dst.uploadPart(s, partNumber, body, size);
        },
        abortUpload: async () => {
          aborts++;
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run).toMatchObject({ status: "cancelled", filesDone: 0 });
    expect(aborts).toBeGreaterThanOrEqual(1);
    const [item] = await itemsOf(done.runId);
    expect(item).toMatchObject({ status: "pending", partsDone: 1 });
    expect(item!.sessionSealed).not.toBeNull();
    expect((await s3Dump(dst)).uploads).toHaveLength(1);

    __testing.reset();
    const next = await runJob(job);
    expectSucceeded(next, 1, 17 * MiB);
    expect((await itemsOf(done.runId))[0]!.sessionSealed).toBeNull();
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });
});

// ------------------------------------------------------------------- the batch fence (C2 M-1)

describe("(C2 M-1) batch attempts are fenced by a claim", LONG, () => {
  const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const isTemp = (p: string) => nameOf(p).startsWith(".ecs-tmp-");
  /** The claim a temp name carries (`.ecs-tmp-<claim>-<hash>`). */
  const claimIn = (p: string) => nameOf(p).slice(".ecs-tmp-".length, ".ecs-tmp-".length + 8);

  async function claimOf(runId: string, path: string): Promise<string | null> {
    const row = await env.DB.prepare("SELECT claim FROM run_items WHERE run_id = ? AND path = ?")
      .bind(runId, path)
      .first<{ claim: string | null }>();
    expect(row, path).not.toBeNull();
    return row!.claim;
  }

  function latch(): { wait: Promise<void>; open: () => void } {
    let open!: () => void;
    const wait = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { wait, open };
  }

  /**
   * At the batch step's first destination write: an item active with no claim and a temp under the
   * run-id name, as the version before migration 0013 left an item its batch had claimed.
   */
  async function plantLegacy(dst: DavSide, runId: string, path: string, dstPath: string): Promise<boolean> {
    const run = await getRun(env.DB, runId);
    const row = await env.DB.prepare("SELECT status FROM run_items WHERE run_id = ? AND path = ?")
      .bind(runId, path)
      .first<{ status: string }>();
    if (run?.status !== "transferring" || row?.status !== "pending") return false;
    await env.DB.prepare("UPDATE run_items SET status = 'active' WHERE run_id = ? AND path = ?").bind(runId, path).run();
    await put(dst, await tempPathFor(dstPath, runId), testBytes(5, 409));
    return true;
  }

  it("a batch retry takes over the active items with a new claim and deletes the previous attempt's temps", async () => {
    const src = await s3Side("fence-src");
    await put(src, "in/x.bin", testBytes(700, 400));
    const dst = await davSide("fence-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const writes: string[] = [];
    const deletes: string[] = [];
    let moves = 0;
    let refused = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes.push(path);
          return p.dst.write(path, body, size);
        },
        // The first MOVE fails transiently (the step is retried), and so does the transfer's own
        // cleanup of that temp: the retry finds the first attempt's temp still there.
        move: async (from: string, to: string) => {
          if (moves++ === 0) throw new Transient("webdav MOVE failed: HTTP 503");
          return p.dst.move(from, to);
        },
        delete: async (path: string) => {
          deletes.push(path);
          if (isTemp(path) && refused++ === 0) throw new Transient("webdav DELETE failed: HTTP 503");
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expectSucceeded(done, 1, 700);

    expect(writes).toHaveLength(2);
    const [first, second] = writes.map(claimIn) as [string, string];
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(second).toMatch(/^[0-9a-f]{8}$/);
    expect(second).not.toBe(first);
    const tempA = await tempPathFor("out/x.bin", done.runId, first);
    expect(writes).toEqual([tempA, await tempPathFor("out/x.bin", done.runId, second)]);
    // The first attempt's cleanup (refused), then the retry's takeover deleted it by its claim.
    expect(deletes.filter(isTemp)).toEqual([tempA, tempA]);
    expect(await claimOf(done.runId, "x.bin")).toBe(second);
    const d = await davDump(dst);
    expect(temps(d)).toEqual([]);
    expect(files(d)).toHaveLength(1);
  });

  it("upgrade: an active item left by the previous version (claim NULL, a temp under the run-id name) is taken over through `claim IS NULL`, its legacy temp is deleted, and it transfers under the new claim", async () => {
    const src = await s3Side("legacy-src");
    await put(src, "in/x.bin", testBytes(800, 410));
    const dst = await davSide("legacy-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const writes: string[] = [];
    const deletes: string[] = [];
    let planted = false;
    __testing.wrapProviders = async (p, runId) => {
      planted ||= await plantLegacy(dst, runId, "x.bin", "out/x.bin");
      return {
        src: p.src,
        dst: wrap(p.dst, {
          write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
            writes.push(path);
            return p.dst.write(path, body, size);
          },
          delete: (path: string) => {
            deletes.push(path);
            return p.dst.delete(path);
          },
        }),
      };
    };
    const done = await runJob(job);
    expect(planted).toBe(true);
    expectSucceeded(done, 1, 800);

    const legacy = await tempPathFor("out/x.bin", done.runId);
    expect(deletes.filter(isTemp)).toEqual([legacy]);
    expect(writes).toHaveLength(1);
    const claim = claimIn(writes[0]!);
    expect(claim).toMatch(/^[0-9a-f]{8}$/);
    expect(writes[0]).toBe(await tempPathFor("out/x.bin", done.runId, claim));
    expect(writes[0]).not.toBe(legacy);
    expect(await claimOf(done.runId, "x.bin")).toBe(claim);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("a claim whose UPDATE changed no row is not transferred by that attempt", async () => {
    const src = await s3Side("steal-src");
    await put(src, "in/x.bin", testBytes(900, 420));
    const dst = await davSide("steal-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const OTHER = "c3c3c3c3";
    let step = "";
    const writes: { step: string; path: string }[] = [];
    const deletes: string[] = [];
    let planted = false;
    __testing.stepBody = (name, body) => {
      step = name;
      return body;
    };
    __testing.wrapProviders = async (p, runId) => {
      planted ||= await plantLegacy(dst, runId, "x.bin", "out/x.bin");
      const legacy = await tempPathFor("out/x.bin", runId);
      return {
        src: p.src,
        dst: wrap(p.dst, {
          write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
            writes.push({ step, path });
            return p.dst.write(path, body, size);
          },
          delete: async (path: string) => {
            deletes.push(path);
            // While batch:0 deletes the temp before its takeover, another attempt takes the item.
            if (path === legacy) {
              await env.DB.prepare("UPDATE run_items SET claim = ? WHERE run_id = ? AND path = 'x.bin'").bind(OTHER, runId).run();
            }
            return p.dst.delete(path);
          },
        }),
      };
    };
    const done = await runJob(job);
    expect(planted).toBe(true);
    expectSucceeded(done, 1, 900);

    // batch:0's takeover (`claim IS NULL`) changed no row: it sent nothing for the item. batch:1
    // took it over from the other claim (deleting that claim's temp) and transferred it.
    expect(deletes.filter(isTemp)).toEqual([await tempPathFor("out/x.bin", done.runId), await tempPathFor("out/x.bin", done.runId, OTHER)]);
    expect(writes.map((w) => w.step)).toEqual(["batch:1"]);
    const claim = claimIn(writes[0]!.path);
    expect(claim).not.toBe(OTHER);
    expect(await claimOf(done.runId, "x.bin")).toBe(claim);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("an encrypt batch whose first attempt keeps writing after the retry started (the step forced to fail while the write is paused) ends with every file decrypting to its source and each item recorded once", async () => {
    const src = await s3Side("overlap-src");
    const tree = [
      { rel: "o/a.bin", bytes: testBytes(2 * MiB + 3, 430) },
      { rel: "o/b.bin", bytes: testBytes(MiB + 1, 431) },
      { rel: "o/c.txt", bytes: testBytes(3000, 432) },
    ];
    for (const f of tree) await put(src, `in/${f.rel}`, f.bytes);
    const total = tree.reduce((n, f) => n + f.bytes.length, 0);
    const dst = await davSide("overlap-dst");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: dst.id,
      dstPath: "out",
      transform: "encrypt",
      encryptNames: false,
      concurrency: 1,
    });
    const paused = latch();
    const resume = latch();
    let stale: Promise<unknown> | null = null;
    __testing.stepBody = (name, body) => {
      if (name !== "batch:0") return body;
      stale = body;
      // The platform gives up on the attempt (its timeout) while its write is stopped, and
      // retries the step; the first attempt's callback goes on.
      return paused.wait.then(() => ({ retry: "Transient" }));
    };
    const writes: string[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes.push(path);
          // The retry's first write: from here the two attempts write side by side.
          if (writes.length === 2) resume.open();
          if (writes.length !== 1) return p.dst.write(path, body, size);
          let first = true;
          const slowed = body.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              async transform(chunk, controller) {
                controller.enqueue(chunk);
                if (first) {
                  first = false;
                  paused.open();
                  await resume.wait;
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

    // Both attempts wrote a.bin, each to a temp of its own.
    const aTemps = writes.filter((w) => w.startsWith("out/o/") && isTemp(w)).slice(0, 2);
    expect(aTemps).toHaveLength(2);
    expect(claimIn(aTemps[0]!)).not.toBe(claimIn(aTemps[1]!));
    expectSucceeded(done, 3, total);
    for (const f of tree) {
      expect(await digest(await decryptAll(dst.provider, `out/${f.rel}`)), f.rel).toBe(await digest(f.bytes));
    }
    const items = await itemsOf(done.runId);
    expect(items.map((i) => [i.path, i.status])).toEqual(tree.map((f) => [f.rel, "done"]));
    expect(await countEntries(env.DB, job)).toBe(3);
    const d = await davDump(dst);
    expect(temps(d)).toEqual([]);
    expect(files(d)).toHaveLength(3);
  });

  it("a failed whole-file item keeps its claim, and the finalize sweep deletes the temp of that claim", async () => {
    const src = await s3Side("kclaim-src");
    await put(src, "in/stuck/x.bin", testBytes(64, 440));
    await put(src, "in/fine/y.bin", testBytes(65, 441));
    const dst = await davSide("kclaim-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const writes: string[] = [];
    const deletes: string[] = [];
    let refused = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes.push(path);
          return p.dst.write(path, body, size);
        },
        // The MOVE onto x.bin fails for good, and so does the transfer's own cleanup of its temp.
        move: async (from: string, to: string) => {
          if (to.endsWith("stuck/x.bin")) throw new Fatal("webdav MOVE failed: HTTP 500");
          return p.dst.move(from, to);
        },
        delete: async (path: string) => {
          deletes.push(path);
          if (path.includes("/stuck/") && isTemp(path) && refused++ === 0) throw new Transient("webdav DELETE failed: HTTP 503");
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect((await itemsOf(done.runId)).find((i) => i.path === "stuck/x.bin")).toMatchObject({ status: "failed" });

    const claim = await claimOf(done.runId, "stuck/x.bin");
    expect(claim).toMatch(/^[0-9a-f]{8}$/);
    const temp = await tempPathFor("out/stuck/x.bin", done.runId, claim);
    expect(writes).toContain(temp);
    // The transfer's cleanup (refused), then the finalize sweep, by the claim the row kept.
    expect(deletes.filter((p) => p === temp)).toHaveLength(2);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("a cancel deletes the temps of the stored claims, puts the items back to pending with claim NULL, and the cancel-sweep deletes a failed item's temp by its claim", async () => {
    const src = await s3Side("cclaim-src");
    await put(src, "in/a/fail.bin", testBytes(70, 450));
    await put(src, "in/b/hold.bin", testBytes(71, 451));
    const dst = await davSide("cclaim-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const writes: string[] = [];
    const deletes: string[] = [];
    const refusedOnce = new Set<string>();
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes.push(path);
          return p.dst.write(path, body, size);
        },
        move: async (from: string, to: string) => {
          // fail.bin fails for good; while hold.bin's temp is written the user cancels, and its
          // MOVE then fails transiently, so the item stays claimed.
          if (to.endsWith("a/fail.bin")) throw new Fatal("webdav MOVE failed: HTTP 500");
          if (to.endsWith("b/hold.bin")) {
            await cancelRun(env.DB, runId, ACTOR);
            throw new Transient("webdav MOVE failed: HTTP 503");
          }
          return p.dst.move(from, to);
        },
        // The transfer's own cleanup of each temp fails once.
        delete: async (path: string) => {
          deletes.push(path);
          if (isTemp(path) && !refusedOnce.has(path)) {
            refusedOnce.add(path);
            throw new Transient("webdav DELETE failed: HTTP 503");
          }
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);

    const failClaim = await claimOf(done.runId, "a/fail.bin");
    expect(failClaim).toMatch(/^[0-9a-f]{8}$/);
    const failTemp = await tempPathFor("out/a/fail.bin", done.runId, failClaim);
    const holdTemp = writes.find((p) => p.startsWith("out/b/") && isTemp(p));
    expect(holdTemp).toBeDefined();
    expect(holdTemp).toBe(await tempPathFor("out/b/hold.bin", done.runId, claimIn(holdTemp!)));
    expect(writes).toContain(failTemp);
    // Each temp: the transfer's cleanup (refused), then cancelNow (hold.bin, by its stored claim)
    // or the cancel-sweep (fail.bin, by the claim the failed row kept).
    expect(deletes.filter((p) => p === holdTemp)).toHaveLength(2);
    expect(deletes.filter((p) => p === failTemp)).toHaveLength(2);
    expect(temps(await davDump(dst))).toEqual([]);
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "b/hold.bin")).toMatchObject({ status: "pending" });
    expect(await claimOf(done.runId, "b/hold.bin")).toBeNull();
    expect(items.find((i) => i.path === "a/fail.bin")).toMatchObject({ status: "failed" });
  });
});

describe("(name encoding) a link loop at the source", LONG, () => {
  it("a source folder that holds itself through a link fails the run with LINK_LOOP; nothing is copied", async () => {
    const src = await s3Side("loop-src");
    await put(src, "in/a.txt", testBytes(10, 420));
    const dst = await s3Side("loop-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    // As a server that follows the link in/self -> in lists it: the same folder at every level.
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string): Promise<ListPage> => ({
          entries: [
            { path: `${dir}/a.txt`, size: 10, mtime: null, isDir: false, validator: null },
            { path: `${dir}/self`, size: 0, mtime: null, isDir: true, validator: null },
          ],
        }),
      }),
      dst: p.dst,
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: LINK_LOOP, filesDone: 0, bytesDone: 0 });
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
  });
});

describe("(name encoding) decrypt jobs and files this app did not encrypt (goal 5, §5.3.14)", LONG, () => {
  it("a decrypt run under the wrong key fails with the guard message", async () => {
    // A backup made under another MASTER_KEY: every name is sealed under that key's subkeys.
    const other = await deriveSubkeys(importMasterKey(btoa(String.fromCharCode(...new Uint8Array(32).fill(0x0b)))));
    const src = await s3Side("wrong-key-src");
    const names = [await encryptPath(other, "a.txt"), await encryptPath(other, "docs/b.txt")];
    for (const [i, name] of names.entries()) await put(src, `vault/${name}`, testBytes(200 + i, 430 + i));
    const dst = await s3Side("wrong-key-dst");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "vault",
      dstRemoteId: dst.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: NONE_ENCRYPTED_BY_THIS_KEY,
      filesDone: 0,
      filesSkipped: 2,
      filesFailed: 0,
      warning: notEncryptedWarning(2),
    });
    expect(done.run.endedAt).not.toBeNull();
    expect((await itemsOf(done.runId)).map((i) => [i.status, i.dstPath, i.error])).toEqual([
      ["skipped", null, NOT_ENCRYPTED_BY_APP],
      ["skipped", null, NOT_ENCRYPTED_BY_APP],
    ]);
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
  });

  it("(final wave, Task 9) a wrong key with mirror on and an existing index: the run fails with the guard message, the destination and the index are untouched, no mirror phase", async () => {
    const src = await s3Side("wk-mirror-src");
    await put(src, "in/a.txt", testBytes(300, 450));
    await put(src, "in/docs/b.txt", testBytes(310, 451));
    const vault = await s3Side("wk-mirror-vault");
    const encJob = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
    expectSucceeded(await runJob(encJob), 2, 610);
    const restore = await s3Side("wk-mirror-restore");
    const decJob = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
      mirror: true,
    });
    const first = await runJob(decJob);
    expect(first.run).toMatchObject({ status: "succeeded", filesDone: 2, filesDeleted: 0 });
    expect(await countEntries(env.DB, decJob)).toBe(2);
    const indexBefore = await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ? ORDER BY path").bind(decJob).all();
    const restoredBefore = await s3Dump(restore);

    // The vault now holds only files sealed under another MASTER_KEY (as if the key were wrong):
    // every name this key made is gone from the source.
    for (const o of files(await s3Dump(vault))) await vault.provider.delete(o.path.slice(vault.controlPath("").length));
    const other = await deriveSubkeys(importMasterKey(btoa(String.fromCharCode(...new Uint8Array(32).fill(0x0c)))));
    for (const [i, name] of [await encryptPath(other, "a.txt"), await encryptPath(other, "docs/b.txt")].entries()) {
      await put(vault, `vault/${name}`, testBytes(220 + i, 452 + i));
    }

    const done = await runJob(decJob);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: NONE_ENCRYPTED_BY_THIS_KEY,
      filesDone: 0,
      filesSkipped: 2,
      filesFailed: 0,
      filesDeleted: 0,
      mirrorState: null,
    });
    // No mirror phase: no delete item, both copies and both index rows as they were.
    expect((await itemsOf(done.runId)).filter((i) => i.action === "delete")).toEqual([]);
    expect(await s3Dump(restore)).toEqual(restoredBefore);
    expect((await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ? ORDER BY path").bind(decJob).all()).results).toEqual(
      indexBefore.results,
    );
  });

  it("a strict decrypt job with a stray .DS_Store succeeds", async () => {
    const src = await s3Side("stray-src");
    const bytes = testBytes(1234, 440);
    await put(src, "in/a.txt", bytes);
    const vault = await s3Side("stray-vault");
    const encJob = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: vault.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
    });
    expectSucceeded(await runJob(encJob), 1, 1234);
    // Finder drops a .DS_Store into the backup folder.
    await put(vault, "vault/.DS_Store", testBytes(6148, 441));

    const restore = await s3Side("stray-restore");
    const decJob = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
      strict: true,
    });
    const done = await runJob(decJob);
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded" });
    expect(done.run).toMatchObject({
      status: "succeeded",
      error: null,
      filesDone: 1,
      filesSkipped: 1,
      filesFailed: 0,
      warning: notEncryptedWarning(1),
    });
    const stray = (await itemsOf(done.runId)).find((i) => i.path === ".DS_Store");
    expect(stray).toMatchObject({ action: "skip", status: "skipped", dstPath: null, error: NOT_ENCRYPTED_BY_APP });
    expect(await digest(await readAll(restore.provider, "restored/a.txt"))).toBe(await digest(bytes));
    // Nothing but the restored file: the stray is never written.
    expect(files(await s3Dump(restore)).map((o) => o.path)).toEqual([restore.controlPath("restored/a.txt")]);
  });

  it("(audit 2, C L-2) a backup file renamed at the storage fails, as in the CLI; a .DS_Store beside it is still skipped", async () => {
    const src = await s3Side("bad-name-src");
    await put(src, "in/a.txt", testBytes(500, 470));
    await put(src, "in/b.txt", testBytes(510, 471));
    const vault = await s3Side("bad-name-vault");
    const encJob = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
    expectSucceeded(await runJob(encJob), 2, 1010);
    // The storage renames one backup file to a name that is not an encrypted name; Finder adds a .DS_Store.
    const [first] = files(await s3Dump(vault));
    const stored = first!.path.slice(vault.controlPath("").length);
    const sealed = await readAll(vault.provider, stored);
    expect(new TextDecoder().decode(sealed.subarray(0, 4))).toBe("ECS1");
    await vault.provider.delete(stored);
    await put(vault, "vault/renamed.bin", sealed);
    await put(vault, "vault/.DS_Store", testBytes(6148, 472));

    const restore = await s3Side("bad-name-restore");
    const decJob = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const done = await runJob(decJob);
    expect(done.run).toMatchObject({
      status: "succeeded_with_errors",
      filesDone: 1,
      filesSkipped: 1,
      filesFailed: 1,
      warning: notEncryptedWarning(1),
    });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "renamed.bin")).toMatchObject({ action: "copy", status: "failed", dstPath: null, error: BACKUP_FILE_UNDER_BAD_NAME });
    expect(items.find((i) => i.path === ".DS_Store")).toMatchObject({ action: "skip", status: "skipped", dstPath: null, error: NOT_ENCRYPTED_BY_APP });
    // Only the file still under its encrypted name is restored; nothing is written for the other two.
    expect(files(await s3Dump(restore))).toHaveLength(1);
  });

  it("(audit 2, C L-2) a backup made without encrypted names, restored with them: the run fails with NAMES_NOT_ENCRYPTED, no file fails on its own", async () => {
    const src = await s3Side("plain-names-src");
    await put(src, "in/a.txt", testBytes(500, 473));
    await put(src, "in/docs/b.txt", testBytes(510, 474));
    const vault = await s3Side("plain-names-vault");
    const encJob = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: false });
    expectSucceeded(await runJob(encJob), 2, 1010);
    await put(vault, "vault/.DS_Store", testBytes(6148, 475));

    const restore = await s3Side("plain-names-restore");
    const decJob = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const done = await runJob(decJob);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: NAMES_NOT_ENCRYPTED,
      filesDone: 0,
      filesSkipped: 3,
      filesFailed: 0,
      warning: notEncryptedWarning(3),
    });
    for (const item of await itemsOf(done.runId)) {
      expect(item, item.path).toMatchObject({ action: "skip", status: "skipped", dstPath: null, error: NOT_ENCRYPTED_BY_APP });
    }
    expect(await s3Dump(restore)).toEqual({ objects: [], uploads: [] });
  });

  // §7.9 Task 8: `foldsFor` on a decrypt job to a destination that may ignore case (WebDAV).
  it("a decrypt job to WebDAV with a stray source name: the stray is skipped, the others are restored, and no clash is reported against it", async () => {
    const src = await s3Side("fold-stray-src");
    const notes = testBytes(300, 460);
    const b = testBytes(310, 461);
    await put(src, "in/1 Notes.txt", notes);
    await put(src, "in/docs/b.txt", b);
    const vault = await s3Side("fold-stray-vault");
    const encJob = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
    expectSucceeded(await runJob(encJob), 2, 610);
    // A file this app did not encrypt whose own name differs from a restored one only in case.
    // Compared by that name it would clash with "1 Notes.txt" and win (it sorts before every
    // encrypted name: "1" < "2"–"7", "a"–"z"); it has no clash key, so it takes no part.
    await put(vault, "vault/1 NOTES.TXT", testBytes(50, 462));

    const dav = await davSide("fold-stray-dav");
    const decJob = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: dav.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const done = await runJob(decJob);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({
      status: "succeeded",
      error: null,
      filesDone: 2,
      filesSkipped: 1,
      filesFailed: 0,
      warning: notEncryptedWarning(1),
    });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "1 NOTES.TXT")).toMatchObject({
      action: "skip",
      status: "skipped",
      dstPath: null,
      error: NOT_ENCRYPTED_BY_APP,
    });
    expect(
      items
        .filter((i) => i.path !== "1 NOTES.TXT")
        .map((i) => [i.status, i.dstPath, i.error])
        .sort(),
    ).toEqual([
      ["done", "restored/1 Notes.txt", null],
      ["done", "restored/docs/b.txt", null],
    ]);
    // The scan's clash keys: the restored names; none for the stray.
    const { results } = await env.DB.prepare("SELECT path, fold FROM run_items WHERE run_id = ?")
      .bind(done.runId)
      .all<{ path: string; fold: string | null }>();
    expect(results.find((r) => r.path === "1 NOTES.TXT")?.fold).toBeNull();
    expect(
      results
        .filter((r) => r.path !== "1 NOTES.TXT")
        .map((r) => r.fold)
        .sort(),
    ).toEqual(["1 notes.txt", "docs/b.txt"]);
    // The restored files, and nothing written for the stray.
    expect(await digest(await readAll(dav.provider, "restored/1 Notes.txt"))).toBe(await digest(notes));
    expect(await digest(await readAll(dav.provider, "restored/docs/b.txt"))).toBe(await digest(b));
    expect(
      files(await davDump(dav))
        .map((o) => o.path)
        .sort(),
    ).toEqual([dav.controlPath("restored/1 Notes.txt"), dav.controlPath("restored/docs/b.txt")]);
  });
});

// ------------------------------------------------------------------ whole runs with encoded names (Task 11)

/** [path, status, error] of every item of the run, by path. */
async function itemRows(runId: string): Promise<[string, string, string | null][]> {
  return (await itemsOf(runId))
    .map((i): [string, string, string | null] => [i.path, i.status, i.error])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

describe("(name encoding) whole runs with encoded names (goals 1–3, Review Focus 1–3)", LONG, () => {
  /** The owner's case in a bucket under a prefix: an empty first segment, `//`, and a "dir/" object holding data. */
  const KEYS: [string, Uint8Array][] = [
    ["/backups/db.tar", testBytes(3000, 1101)],
    ["photos//img.jpg", testBytes(2000, 1102)],
    ["photos/", testBytes(12, 1103)],
    ["plain.txt", testBytes(100, 1104)],
  ];
  const KEY_BYTES = 3000 + 2000 + 12 + 100;

  it("S3 keys with a leading / and with // are backed up encrypted and restored to S3 with their exact keys", async () => {
    const src = await s3Side("t11-keys-src", { encodeNames: true });
    for (const [rel, bytes] of KEYS) await seedKey(src, rel, bytes);
    const vault = await s3Side("t11-keys-vault");
    const enc = await createJob({
      srcRemoteId: src.id,
      srcPath: "",
      dstRemoteId: vault.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
    });
    const encDone = await runJob(enc);
    expectSucceeded(encDone, 4, KEY_BYTES);
    // The standard paths: an empty key segment is ‛, so "photos/" holding data is the file photos/‛
    // next to the folder photos/‛ ("photos//").
    expect((await itemsOf(encDone.runId)).map((i) => i.path).sort()).toEqual(["photos/‛", "photos/‛/img.jpg", "plain.txt", "‛/backups/db.tar"]);
    // Names are hidden at the vault.
    const stored = files(await s3Dump(vault));
    expect(stored).toHaveLength(4);
    for (const o of stored) {
      for (const part of ["db.tar", "img.jpg", "plain.txt", "‛"]) expect(o.path.slice(vault.controlPath("").length)).not.toContain(part);
    }

    const restore = await s3Side("t11-keys-restore", { encodeNames: true });
    const dec = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "",
      transform: "decrypt",
      encryptNames: true,
    });
    const decDone = await runJob(dec);
    expectSucceeded(decDone, 4, decDone.run.bytesTotal);
    // Byte for byte: the same keys under the remote's prefix, each with the same content (the
    // fake's ETag is a content hash).
    expect((await keysOf(restore)).map(([k]) => k)).toEqual(["/backups/db.tar", "photos/", "photos//img.jpg", "plain.txt"]);
    expect(await keysOf(restore)).toEqual(await keysOf(src));
  });

  it("the same with the option off fails those names as before", async () => {
    const src = await s3Side("t11-off-src"); // no encodeNames: off, as a remote saved before the option
    for (const [rel, bytes] of KEYS) await seedKey(src, rel, bytes);
    const vault = await s3Side("t11-off-vault");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "",
      dstRemoteId: vault.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 3, error: null });
    expect(await itemRows(done.runId)).toEqual([
      ["/", "failed", UNSUPPORTED_FOLDER_ENCODABLE], // the folder with the empty name: "/backups/…"
      ["photos/", "failed", TRAILING_SLASH], // "photos/" holding 12 bytes
      ["photos//", "failed", UNSUPPORTED_FOLDER_ENCODABLE], // the folder "photos//": "photos//img.jpg"
      ["plain.txt", "done", null],
    ]);
    expect(files(await s3Dump(vault))).toHaveLength(1);
  });

  it("(Review Focus 1) a second run skips everything and mirror deletes nothing", async () => {
    // Names a WebDAV server holds literally (no set): to S3 with the option on they must list back
    // under the same standard paths, or the next mirror run would take them for other files.
    const NAMES = ["‛", "a／b", "‛x", "x‛"];
    const src = await davSide("t11-rf1-src");
    for (const [i, n] of NAMES.entries()) await put(src, `in/${n}`, testBytes(50 + i, 1110 + i));
    const dst = await s3Side("t11-rf1-dst", { encodeNames: true });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", mirror: true });

    expectSucceeded(await runJob(job), 4, 50 + 51 + 52 + 53);
    // ‛ is the empty name: "out/" holding data; the others are stored as they are.
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["out/", "out/a／b", "out/x‛", "out/‛x"]);
    expect((await dst.provider.list("out")).entries.map((e) => e.path).sort()).toEqual(["out/a／b", "out/x‛", "out/‛", "out/‛x"]);

    const before = await s3Dump(dst);
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 4, filesDone: 0, filesSkipped: 4, filesFailed: 0, filesDeleted: 0 });
    expect(await deleteItems(second.runId)).toEqual([]);
    expect(await s3Dump(dst)).toEqual(before);

    // Copied on from that bucket to a storage without a set, the names are the originals again.
    const back = await davSide("t11-rf1-back");
    const hop = await createJob({ srcRemoteId: dst.id, srcPath: "out", dstRemoteId: back.id, dstPath: "back", transform: "plain" });
    expectSucceeded(await runJob(hop), 4, 50 + 51 + 52 + 53);
    expect(files(await davDump(back)).map((o) => o.path.slice(back.controlPath("back/").length)).sort()).toEqual([...NAMES].sort());
    for (const [i, n] of NAMES.entries()) expect(await readAll(back.provider, `back/${n}`), n).toEqual(testBytes(50 + i, 1110 + i));
    const again = await runJob(hop);
    expect(again.run).toMatchObject({ status: "succeeded", filesTotal: 4, filesDone: 0, filesSkipped: 4, filesFailed: 0 });
  });

  it("(Review Focus 2) turning the option on for the source adopts what is there and copies what became reachable; mirror deletes nothing", async () => {
    const src = await s3Side("t11-rf2-src"); // off
    await put(src, "in/plain.txt", testBytes(300, 1120));
    await put(src, "in/docs/a.txt", testBytes(310, 1121));
    await seedKey(src, "in//backups/db.tar", testBytes(320, 1122));
    const dst = await s3Side("t11-rf2-dst", { encodeNames: true });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", mirror: true });

    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 2, filesFailed: 1, filesDeleted: 0 });
    expect(await itemRows(first.runId)).toEqual([
      ["/", "failed", UNSUPPORTED_FOLDER_ENCODABLE],
      ["docs/a.txt", "done", null],
      ["plain.txt", "done", null],
    ]);
    expect(await countEntries(env.DB, job)).toBe(2);

    // The option turned on for the source remote (a PUT of its form): the flip clears the index
    // of every job on that remote.
    const res = await api("PUT", `/api/remotes/${src.id}`, { name: src.name, config: { ...src.config, encodeNames: true } });
    expect(res.status, res.text).toBe(200);
    expect(await countEntries(env.DB, job)).toBe(0);

    const uploads: string[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          uploads.push(path);
          return p.dst.write(path, body, size);
        },
        beginUpload: (...args: Parameters<Provider["beginUpload"]>) => {
          uploads.push(args[0]);
          return p.dst.beginUpload(...args);
        },
      }),
    });
    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 1, filesSkipped: 2, filesFailed: 0, filesDeleted: 0 });
    // The two unchanged copies are adopted (no upload); only the newly reachable file goes up.
    expect(await itemRows(second.runId)).toEqual([
      ["docs/a.txt", "skipped", null],
      ["plain.txt", "skipped", null],
      ["‛/backups/db.tar", "done", null],
    ]);
    expect(uploads).toHaveLength(1);
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["out//backups/db.tar", "out/docs/a.txt", "out/plain.txt"]);
    expect(await readAll(dst.provider, "out/‛/backups/db.tar")).toEqual(testBytes(320, 1122));
    expect(await countEntries(env.DB, job)).toBe(3);
  });

  it("(final review) S3 → WebDAV vault with a data-holding dir/ next to dir//x: one item fails with IN_THE_WAY, succeeded_with_errors, mirror deletes nothing", async () => {
    // With the option on, "in/dir/" holding data is the file dir/‛ and "in/dir//x.bin" lies in the
    // folder dir/‛: one name for a file and a folder, which only S3 holds. Encrypted names map
    // each segment alone, so the vault needs both under one name too.
    const src = await s3Side("t11-itw-src", { encodeNames: true });
    await seedKey(src, "in/dir/", testBytes(12, 1171));
    await seedKey(src, "in/dir//x.bin", testBytes(40, 1172));
    await seedKey(src, "in/ok.txt", testBytes(30, 1173));
    const vault = await davSide("t11-itw-vault");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: vault.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
      mirror: true,
      concurrency: 1, // one copy at a time: whichever comes first holds the name
    });
    let kept: string | null = null;
    for (const n of [1, 2]) {
      const done = await runJob(job);
      expect(done.outputs, `run ${n}`).toEqual([{ status: "succeeded_with_errors" }]);
      expect(done.run, `run ${n}`).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, filesDeleted: 0, error: null });
      const rows = await itemRows(done.runId);
      const failed = rows.filter(([, status]) => status === "failed");
      expect(failed, `run ${n}`).toHaveLength(1);
      // Never "destination error: <server text>": the WebDAV 409 (a PUT under a file) or the
      // refused MOVE onto a folder both read as the engine's own text.
      expect(failed[0]![2], `run ${n}`).toBe(IN_THE_WAY);
      expect(["dir/‛", "dir/‛/x.bin"], `run ${n}`).toContain(failed[0]![0]);
      const other = failed[0]![0] === "dir/‛" ? "dir/‛/x.bin" : "dir/‛";
      // Run 2 settles the two unchanged copies at the scan (plan 2026-12-02 "fewer D1 writes"):
      // no item, their entries marked by the run.
      if (n === 1) {
        expect(rows.find(([path]) => path === other)?.[1], `run ${n}`).toBe("done");
        expect(rows.find(([path]) => path === "ok.txt")?.[1], `run ${n}`).toBe("done");
      } else {
        expect(rows.map(([path]) => path), `run ${n}`).toEqual([failed[0]![0]]);
        for (const p of [other, "ok.txt"]) expect((await getEntry(env.DB, job, p))?.seenRunId, p).toBe(done.runId);
      }
      kept ??= other;
      expect(other, `run ${n}`).toBe(kept);
      expect(await deleteItems(done.runId), `run ${n}`).toEqual([]);
    }
    // The vault holds the two copies that were made, nothing else.
    expect(files(await davDump(vault))).toHaveLength(2);
  });

  it("(final wave, Task 11) turning the option on for the destination: unchanged copies are adopted, a name whose stored form changes is copied once more, mirror deletes nothing", async () => {
    // A source without a set (WebDAV) holds names literally; "‛‛" is stored on S3 as "‛‛" with the
    // option off and as "‛" with it on (one quote fewer), the other names the same either way.
    const NAMES: [string, Uint8Array][] = [
      ["plain.txt", testBytes(60, 1180)],
      ["a／b", testBytes(61, 1181)],
      ["‛‛", testBytes(62, 1182)],
    ];
    const src = await davSide("t11-dflip-src");
    for (const [n, bytes] of NAMES) await put(src, `in/${n}`, bytes);
    const dst = await s3Side("t11-dflip-dst"); // off
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", mirror: true });
    expectSucceeded(await runJob(job), 3, 60 + 61 + 62);
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["out/a／b", "out/plain.txt", "out/‛‛"]);

    const res = await api("PUT", `/api/remotes/${dst.id}`, { name: dst.name, config: { ...dst.config, encodeNames: true } });
    expect(res.status, res.text).toBe(200);
    expect(await countEntries(env.DB, job)).toBe(0);

    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 1, filesSkipped: 2, filesFailed: 0, filesDeleted: 0 });
    expect(await itemRows(second.runId)).toEqual([
      ["a／b", "skipped", null],
      ["plain.txt", "skipped", null],
      ["‛‛", "done", null],
    ]);
    expect(await deleteItems(second.runId)).toEqual([]);
    // The old copy of "‛‛" stays (the index no longer names it): nothing is deleted.
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["out/a／b", "out/plain.txt", "out/‛", "out/‛‛"]);

    const third = await runJob(job);
    expect(third.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 0, filesSkipped: 3, filesDeleted: 0 });
    expect(await deleteItems(third.runId)).toEqual([]);
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["out/a／b", "out/plain.txt", "out/‛", "out/‛‛"]);
  });

  it("(Review Focus 3) previous versions on an S3 destination with the option on", async () => {
    const src = await s3Side("t11-rf3-src", { encodeNames: true });
    const old = { a: testBytes(100, 1130), b: testBytes(110, 1131) };
    const now = { a: testBytes(120, 1132), b: testBytes(130, 1133) };
    await seedKey(src, "in/a.txt", old.a);
    await seedKey(src, "in//b.txt", old.b); // the standard path ‛/b.txt
    const dst = await s3Side("t11-rf3-dst", { encodeNames: true });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", keepVersions: 2 });
    expectSucceeded(await runJob(job), 2, 210);
    expect(versionObjects(await s3Dump(dst))).toEqual([]);

    await seedKey(src, "in/a.txt", now.a);
    await seedKey(src, "in//b.txt", now.b);
    expectSucceeded(await runJob(job), 2, 250);

    const a = await listVersions(env.DB, job, "a.txt");
    const b = await listVersions(env.DB, job, "‛/b.txt");
    expect(a).toMatchObject([{ reason: "replaced", expired: false }]);
    expect(b).toMatchObject([{ reason: "replaced", expired: false }]);
    const stampA = a[0]!.versionPath.slice(a[0]!.versionPath.lastIndexOf("/") + 1);
    const stampB = b[0]!.versionPath.slice(b[0]!.versionPath.lastIndexOf("/") + 1);
    expect(a[0]!.versionPath).toBe(`out/.ecs-versions/a.txt/${stampA}`);
    expect(b[0]!.versionPath).toBe(`out/.ecs-versions/‛/b.txt/${stampB}`);
    // The reserved folder reaches the bucket byte for byte; ‛ is an empty key segment under it.
    expect(versionObjects(await s3Dump(dst)).map((o) => o.path).sort()).toEqual([
      dst.controlPath(`out/.ecs-versions//b.txt/${stampB}`),
      dst.controlPath(`out/.ecs-versions/a.txt/${stampA}`),
    ]);
    expect(await readAll(dst.provider, a[0]!.versionPath)).toEqual(old.a);
    expect(await readAll(dst.provider, b[0]!.versionPath)).toEqual(old.b);
    expect(await readAll(dst.provider, "out/a.txt")).toEqual(now.a);
    expect(await readAll(dst.provider, "out/‛/b.txt")).toEqual(now.b);

    // Browse lists each one from the storage (its folder under .ecs-versions, through the codec).
    for (const [path, name, stamp, size] of [
      ["out/a.txt", "a.txt", stampA, old.a.length],
      ["out/‛/b.txt", "b.txt", stampB, old.b.length],
    ] as const) {
      const listed = await api<{ name: string; versions: { stamp: string; size: number; reason: string | null; state: string }[] }>(
        "POST",
        "/api/browse/versions",
        { jobId: job, path },
      );
      expect(listed.status, listed.text).toBe(200);
      expect(listed.json, path).toMatchObject({ name, versions: [{ stamp, size, reason: "replaced", state: "present" }] });
      expect(listed.json.versions, path).toHaveLength(1);
    }
  });

  it("a plain backup kept on a storage without a set keeps the visible ‛ (§5.3.11)", async () => {
    const src = await s3Side("t11-kept-src", { encodeNames: true });
    const bytes = testBytes(400, 1140);
    await seedKey(src, "/backups/db.tar", bytes);
    const dav = await davSide("t11-kept-dav");
    const out = await createJob({ srcRemoteId: src.id, srcPath: "", dstRemoteId: dav.id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(out), 1, 400);
    // WebDAV has no set: the empty name is the folder ‛ there.
    const d = await davDump(dav);
    expect(files(d).map((o) => o.path)).toEqual([dav.controlPath("out/‛/backups/db.tar")]);
    expect(d.objects.find((o) => o.path === dav.controlPath("out/‛"))?.isDir).toBe(true);

    // From there, plain names: a bucket with the option off keeps the ‛; one with it on reads it
    // as the empty name (decision 9).
    for (const [encodeNames, key] of [
      [false, "back/‛/backups/db.tar"],
      [true, "back//backups/db.tar"],
    ] as const) {
      const bucket = await s3Side(`t11-kept-back-${encodeNames}`, { encodeNames });
      const job = await createJob({ srcRemoteId: dav.id, srcPath: "out", dstRemoteId: bucket.id, dstPath: "back", transform: "plain" });
      expectSucceeded(await runJob(job), 1, 400);
      expect((await keysOf(bucket)).map(([k]) => k), `encodeNames ${encodeNames}`).toEqual([key]);
      expect(await readAll(bucket.provider, "back/‛/backups/db.tar")).toEqual(bytes);
    }
  });

  it("a file named ‛ at the root of a bucket without a prefix, and a zero-byte file named ‛, fail as items with the empty-name message; the run goes on and nothing is written for them", async () => {
    const src = await davSide("t11-empty-src");
    await put(src, "in/‛", testBytes(5, 1150));
    await put(src, "in/dir/‛", new Uint8Array(0));
    await put(src, "in/ok.txt", testBytes(7, 1151));
    const dst = await s3Side("t11-empty-dst", { encodeNames: true, ownBucket: true });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "", transform: "plain" });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 2, error: null });
    expect(await itemRows(done.runId)).toEqual([
      ["dir/‛", "failed", emptyNativeName("S3")], // would be the key "dir/" with no data: a folder marker
      ["ok.txt", "done", null],
      ["‛", "failed", emptyNativeName("S3")], // would be the empty key
    ]);
    expect((await keysOf(dst)).map(([k]) => k)).toEqual(["ok.txt"]);
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("the owner's bucket: keys with a leading / and // backed up with hidden names to WebDAV, restored to a second bucket with the exact keys; the next backup run copies and deletes nothing", async () => {
    const src = await s3Side("t11-owner-src", { encodeNames: true, ownBucket: true });
    const seeded: [string, Uint8Array][] = [
      ["/backups/db.tar", testBytes(4000, 1160)],
      ["/backups/x//y.bin", testBytes(1500, 1161)],
      ["docs/report.pdf", testBytes(800, 1162)],
      ["notes.txt", testBytes(90, 1163)],
    ];
    for (const [rel, bytes] of seeded) await seedKey(src, rel, bytes);
    expect((await keysOf(src)).map(([k]) => k)).toEqual(seeded.map(([k]) => k));
    const vault = await davSide("t11-owner-vault");
    const backup = await createJob({
      srcRemoteId: src.id,
      srcPath: "",
      dstRemoteId: vault.id,
      dstPath: "vault",
      transform: "encrypt",
      encryptNames: true,
      mirror: true,
    });
    const first = await runJob(backup);
    expectSucceeded(first, 4, 4000 + 1500 + 800 + 90);
    expect((await itemsOf(first.runId)).map((i) => i.path).sort()).toEqual(["docs/report.pdf", "notes.txt", "‛/backups/db.tar", "‛/backups/x/‛/y.bin"]);
    const stored = files(await davDump(vault));
    expect(stored).toHaveLength(4);
    for (const o of stored) {
      for (const part of ["db.tar", "y.bin", "report.pdf", "notes.txt", "‛"]) expect(o.path.slice(vault.controlPath("").length)).not.toContain(part);
    }

    const before = await davDump(vault);
    const second = await runJob(backup);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 4, filesDone: 0, filesSkipped: 4, filesFailed: 0, filesDeleted: 0 });
    expect(await deleteItems(second.runId)).toEqual([]);
    expect(await davDump(vault)).toEqual(before);

    const restore = await s3Side("t11-owner-restore", { encodeNames: true, ownBucket: true });
    const dec = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: restore.id,
      dstPath: "",
      transform: "decrypt",
      encryptNames: true,
    });
    const restored = await runJob(dec);
    expectSucceeded(restored, 4, restored.run.bytesTotal);
    expect((await keysOf(restore)).map(([k]) => k)).toEqual(["/backups/db.tar", "/backups/x//y.bin", "docs/report.pdf", "notes.txt"]);
    expect(await keysOf(restore)).toEqual(await keysOf(src));
  });
});

describe("(scan-parallel Task 4) the scan lists several folders at once on a step's first try only", LONG, () => {
  it("scanConcurrencyFor: the source's N on the first try of both kinds, else 1", async () => {
    const s3 = (await adapterCapabilities()).s3;
    const caps = (n: number): Capabilities => ({ ...s3, scanConcurrency: n });
    expect(scanConcurrencyFor(caps(6), 1, 1)).toBe(6);
    expect(scanConcurrencyFor(caps(6), 1, undefined)).toBe(1); // no platform attempt: fail closed (R9)
    expect(scanConcurrencyFor(caps(6), 2, 1)).toBe(1); // the Workflow's own retry (scan:<i>~2)
    expect(scanConcurrencyFor(caps(6), 1, 2)).toBe(1); // the platform's retry of a crashed attempt
    expect(scanConcurrencyFor(undefined, 1, 1)).toBe(1);
    expect(scanConcurrencyFor(caps(4), 1, 1)).toBe(4);
    // Clamped as scanStep clamps it; a platform attempt other than 1 (0, NaN) is not the first try:
    // fail closed (R9).
    expect(scanConcurrencyFor(caps(9), 1, 1)).toBe(6);
    expect(scanConcurrencyFor(caps(0), 1, 1)).toBe(1);
    expect(scanConcurrencyFor(caps(2.5), 1, 1)).toBe(1);
    expect(scanConcurrencyFor(caps(6), 1, 0)).toBe(1);
    expect(scanConcurrencyFor(caps(6), 1, Number.NaN)).toBe(1);
    expect(scanConcurrencyFor(caps(6), 3, 3)).toBe(1);
  });

  /** 12 small folders of one file each under "in/" (f00 … f11), with their sizes. */
  const FOLDERS = 12;
  const sizeOf = (i: number) => 10 + i;
  const relOf = (i: number) => `f${String(i).padStart(2, "0")}/x.txt`;
  const ALL = Array.from({ length: FOLDERS }, (_, i) => relOf(i));
  const ALL_BYTES = Array.from({ length: FOLDERS }, (_, i) => sizeOf(i)).reduce((a, b) => a + b, 0);

  async function seedFolders(): Promise<S3Side> {
    const src = await s3Side("par-src");
    for (let i = 0; i < FOLDERS; i++) await put(src, `in/${relOf(i)}`, testBytes(sizeOf(i), 1500 + i));
    return src;
  }

  async function plainJob(src: S3Side, label: string): Promise<string> {
    const dst = await s3Side(label);
    return createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
  }

  /**
   * Counts the source's `list` calls in flight, highest per step: `__testing.stepBody` names the
   * step whose body runs (every body that runs, in `steps`). Each call is held one tick, so calls
   * started together overlap. `scanConcurrency` replaces the source's; `fail` decides, after the
   * tick, whether a call throws a Transient instead of listing.
   */
  function countLists(opts: { scanConcurrency?: number; fail?: (dir: string) => boolean } = {}) {
    const seen = { steps: [] as string[], max: new Map<string, number>() };
    let step = "";
    let inFlight = 0;
    __testing.stepBody = (name, body) => {
      step = name;
      seen.steps.push(name);
      return body;
    };
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        ...(opts.scanConcurrency === undefined ? {} : { capabilities: { ...p.src.capabilities, scanConcurrency: opts.scanConcurrency } }),
        list: async (dir: string, cursor?: string): Promise<ListPage> => {
          const at = step;
          inFlight++;
          seen.max.set(at, Math.max(seen.max.get(at) ?? 0, inFlight));
          try {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (opts.fail?.(dir) === true) throw new Transient("injected 503");
            return await p.src.list(dir, cursor);
          } finally {
            inFlight--;
          }
        },
      }),
      dst: p.dst,
    });
    return seen;
  }

  const itemView = (items: RunItem[]) =>
    items
      .map((i) => ({ path: i.path, size: i.size, mtime: i.mtime, validator: i.validator, action: i.action, status: i.status, dstPath: i.dstPath, error: i.error }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const counters = (r: Run) => ({
    status: r.status,
    filesTotal: r.filesTotal,
    filesDone: r.filesDone,
    filesSkipped: r.filesSkipped,
    filesFailed: r.filesFailed,
    bytesTotal: r.bytesTotal,
    bytesDone: r.bytesDone,
    error: r.error,
    warning: r.warning,
  });

  it("scan:0 lists several folders at once, at most the source's scanConcurrency; items and counters equal a one-at-a-time scan", async () => {
    const src = await seedFolders();
    const n = src.provider.capabilities.scanConcurrency;
    expect(n).toBeGreaterThan(1);

    const par = countLists();
    const fast = await runJob(await plainJob(src, "par-dst"));
    expectSucceeded(fast, FOLDERS, ALL_BYTES);
    expect(par.steps.filter((s) => s.startsWith("scan:"))).toEqual(["scan:0"]);
    expect(par.max.get("scan:0")).toBeGreaterThan(1);
    expect(par.max.get("scan:0")).toBeLessThanOrEqual(n);

    const seq = countLists({ scanConcurrency: 1 });
    const slow = await runJob(await plainJob(src, "seq-dst"));
    expectSucceeded(slow, FOLDERS, ALL_BYTES);
    expect(seq.max.get("scan:0")).toBe(1);

    const items = itemView(await itemsOf(fast.runId));
    expect(items.map((i) => i.path)).toEqual(ALL);
    expect(items).toEqual(itemView(await itemsOf(slow.runId)));
    expect(counters(fast.run)).toEqual(counters(slow.run));
  });

  it("a folder whose list fails once: scan:0~2 lists one folder at a time, and the run ends with every file", async () => {
    const src = await seedFolders();
    let thrown = 0;
    const seen = countLists({ fail: (dir) => dir.endsWith("/f03") && thrown++ === 0 });
    const done = await runJob(await plainJob(src, "retry-dst"));
    expect(thrown).toBeGreaterThan(0);
    expect(seen.steps).toContain("scan:0~2");
    expect(seen.max.get("scan:0")).toBeGreaterThan(1);
    expect(seen.max.get("scan:0~2")).toBe(1);
    expectSucceeded(done, FOLDERS, ALL_BYTES);
    expect((await itemsOf(done.runId)).map((i) => i.path).sort()).toEqual(ALL);
  });

  it("the platform's retry of a crashed scan:0 (ctx.attempt 2) lists one folder at a time", async () => {
    const src = await seedFolders();
    const seen = countLists();
    // The first attempt of scan:0 fails in the engine before its body runs; the platform retries it.
    // This relies on the local engine counting the mocked failure as attempt 1: miniflare's
    // workers/workflows/binding.worker.js increments `attemptedCount` before it throws the mocked
    // error, so the retry's callback gets `ctx.attempt` 2. Recheck on a miniflare upgrade. (With
    // R9 failing closed, a runtime passing no attempt would also give 1 here; test 2's "more than
    // 1 on scan:0" is what catches an attempt that is never read as 1.)
    const done = await runJob(await plainJob(src, "crash-dst"), undefined, undefined, async (m) => {
      await m.mockStepError({ name: "scan:0" }, new Error("injected crash"), 1);
    });
    // Only the retry's body ran, as scan:0 (not a Workflow retry: no scan:0~2).
    expect(seen.steps.filter((s) => s.startsWith("scan:"))).toEqual(["scan:0"]);
    expect(seen.max.get("scan:0")).toBe(1);
    expectSucceeded(done, FOLDERS, ALL_BYTES);
    expect((await itemsOf(done.runId)).map((i) => i.path).sort()).toEqual(ALL);
  });
});

describe("(transfer speed, Task 0) the timing line", () => {
  interface TimingLine {
    ev: string;
    run: string;
    step: string;
    ms: number;
    k: Record<string, [number, number, number]>;
    s: Record<string, number>;
  }

  /** What a run's items and counters are, without its id and times (two runs of one tree compare equal). */
  const itemFacts = (items: RunItem[]) =>
    items
      .map((i) => ({ path: i.path, size: i.size, action: i.action, status: i.status, dstPath: i.dstPath, error: i.error, attempts: i.attempts }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const runFacts = (r: Run) => ({
    status: r.status,
    filesTotal: r.filesTotal,
    filesDone: r.filesDone,
    filesSkipped: r.filesSkipped,
    filesFailed: r.filesFailed,
    filesDeleted: r.filesDeleted,
    bytesTotal: r.bytesTotal,
    bytesDone: r.bytesDone,
    error: r.error,
    warning: r.warning,
  });

  it("7. one line per scan:, plan: and batch: step, with no name, path, URL or host in it; the run is the same as without the spy", LONG, async () => {
    const MARK = "zq7secret";
    const src = await s3Side("timing-src");
    const rels = [`${MARK}-a/${MARK}-1.txt`, `${MARK}-a/${MARK}-2.txt`, `${MARK}-a/${MARK}-3.txt`, `${MARK}-b/${MARK}-4.txt`, `${MARK}-b/${MARK}-5.txt`, `${MARK}-b/${MARK}-6.txt`];
    let bytes = 0;
    for (const [i, rel] of rels.entries()) {
      await put(src, `in/${rel}`, testBytes(100 + i, 310 + i));
      bytes += 100 + i;
    }
    const jobTo = async (dst: DavSide) =>
      createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: false });
    const spiedDst = await davSide("timing-dst");
    const plainDst = await davSide("timing-plain");

    // Every step attempt the instance made (step.do names), to match the lines against.
    const steps: string[] = [];
    // The `t` strings of the batch steps' results (Task 5c: they carry the byte counters too).
    const ts: string[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      steps.push(name);
      if (typeof result.t === "string") ts.push(result.t);
    };
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    let done: Finished;
    let lines: string[];
    try {
      done = await runJob(await jobTo(spiedDst));
    } finally {
      lines = logged.mock.calls.map((c) => c.map(String).join(" "));
      logged.mockRestore();
    }
    expectSucceeded(done, 6, bytes);

    const timing = lines.filter((l) => l.includes('"ev":"step-timing"'));
    const parsed = timing.map((l) => JSON.parse(l) as TimingLine);
    // One line per timed step attempt, and only for those (a replayed step whose result was
    // cached runs no body: the names are compared as sets, the lines have no duplicate).
    const lineSteps = parsed.map((l) => l.step);
    expect(new Set(lineSteps).size).toBe(lineSteps.length);
    expect([...lineSteps].sort()).toEqual([...new Set(steps.filter((s) => TIMED_STEP.test(s)))].sort());
    expect(parsed.some((l) => l.step.startsWith("scan:"))).toBe(true);
    expect(parsed.some((l) => l.step.startsWith("plan:"))).toBe(true);
    for (const l of parsed) {
      expect(Object.keys(l).sort()).toEqual(["ev", "k", "ms", "run", "s", "step"]);
      expect(l).toMatchObject({ ev: "step-timing", run: done.runId });
    }
    // Counts and milliseconds only: no name, no path, no URL, no host.
    for (const l of timing) {
      expect(l).not.toContain(MARK);
      expect(l).not.toContain("/");
      expect(l).not.toMatch(/http\s*:/i);
      expect(l).not.toMatch(/https?:/i);
      expect(l).not.toContain("fake.test");
    }
    // The same for the steps' `t` strings (Task 5c: with the byte counters and size classes),
    // whose own format is `kind=count/total/longest` and `counter=n`: every part is one of those.
    expect(ts.length).toBeGreaterThan(0);
    for (const t of ts) {
      expect(t).not.toContain(MARK);
      expect(t).not.toMatch(/http\s*:/i);
      expect(t).not.toMatch(/https?:/i);
      expect(t).not.toContain("fake.test");
      for (const part of t.split(";")) expect(part, t).toMatch(/^[A-Za-z][A-Za-z0-9.]*=\d+(\/\d+\/\d+)?$/);
    }
    expect(ts.some((t) => t.includes("src.bytes=") && t.includes("small.bytes="))).toBe(true);
    // The batch moved all six files, and timed each and each write.
    const batch0 = parsed.find((l) => l.step === "batch:0");
    expect(batch0).toBeDefined();
    // Six small files on a first try, S3 → WebDAV: all in the small lane, 6 wide (Task 3; this
    // line read `small: 0, wide: 2` before the small lane existed).
    expect(batch0!.s).toMatchObject({ files: 6, small: 6, wide: 6 });
    expect(batch0!.k["file"]![0]).toBe(6);
    expect(batch0!.k["dst.write"]![0]).toBe(6);
    expect(batch0!.k["http.dst.PUT"]![0]).toBeGreaterThanOrEqual(6);
    expect(batch0!.k["d1.query"]![0]).toBeGreaterThan(0);
    // Task 5c: the bytes read and written, and the six files as small ones.
    expect(batch0!.s["src.bytes"]).toBe(bytes);
    expect(batch0!.s["small.bytes"]).toBe(bytes);
    expect(batch0!.s["dst.bytes"]).toBeGreaterThan(bytes); // the ciphertext's
    expect(batch0!.k["file.small"]![0]).toBe(6);
    // The scan listed the source and asked D1.
    const scan0 = parsed.find((l) => l.step === "scan:0");
    expect(scan0!.k["src.list"]![0]).toBeGreaterThan(0);

    // The same tree to another destination, without the spy: the same items and counters.
    __testing.onStepCost = null;
    const again = await runJob(await jobTo(plainDst));
    expect(itemFacts(await itemsOf(done.runId))).toEqual(itemFacts(await itemsOf(again.runId)));
    expect(runFacts(done.run)).toEqual(runFacts(again.run));
    const held = async (d: DavSide) =>
      files(await davDump(d))
        .map((o) => `${o.path.slice(d.controlPath("").length)} ${o.size}`)
        .sort();
    expect(await held(spiedDst)).toHaveLength(6);
    expect(await held(spiedDst)).toEqual(await held(plainDst));
  });

  // Plan 2026-12-02 "fewer D1 writes", Task 1: the meter. Gate A sums d1.written over a run's
  // scan:, plan:, batch: and finalize results, read with `wrangler workflows instances describe`.
  it("8. scan:, plan: and finalize results carry `t` with d1.written, as batch: results do; finalize is timed; a plan step's d1.written is exactly what its pages' D1 results report", LONG, async () => {
    const src = await s3Side("meter-src");
    let bytes = 0;
    for (let i = 0; i < 4; i++) {
      await put(src, `in/m${i}.txt`, testBytes(50 + i, 420 + i));
      bytes += 50 + i;
    }
    const dst = await s3Side("meter-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    // By step name: a step replayed from its cached result answers the same result again.
    const byName = new Map<string, string | undefined>();
    __testing.onStepCost = (name, _cost, result) => {
      byName.set(name, typeof result.t === "string" ? result.t : undefined);
    };
    // The plan step's pages go through the step's (timed) database: the hook sees what they wrote.
    let pagesWrote = 0;
    __testing.planStep = (db, ...rest) =>
      planStep(
        hookedDb(db, {
          meta: (m) => {
            if (typeof m.rows_written === "number") pagesWrote += m.rows_written;
          },
        }),
        ...rest,
      );
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    let done: Finished;
    let lines: string[];
    try {
      done = await runJob(job);
    } finally {
      lines = logged.mock.calls.map((c) => c.map(String).join(" "));
      logged.mockRestore();
    }
    expectSucceeded(done, 4, bytes);

    const writtenIn = (t: string | undefined): number | null => {
      const m = /(?:^|;)d1\.written=(\d+)(?:;|$)/.exec(t ?? "");
      return m === null ? null : Number(m[1]);
    };
    const results = [...byName].map(([name, t]) => ({ name, t }));
    // No step was retried (a retry is `<name>~<a>`).
    expect(results.filter((r) => r.name.includes("~"))).toEqual([]);
    const timingLines = lines.filter((l) => l.includes('"ev":"step-timing"')).map((l) => JSON.parse(l) as TimingLine);
    for (const name of ["scan:0", "plan:0", "batch:0", "finalize"]) {
      const r = results.find((x) => x.name === name);
      expect(r, name).toBeDefined();
      expect(r!.t, name).toBeDefined();
      for (const part of r!.t!.split(";")) expect(part, r!.t).toMatch(/^[A-Za-z][A-Za-z0-9.]*=\d+(\/\d+\/\d+)?$/);
      // Each of them wrote: the scan its items, the plan their decisions, the batch the copies,
      // finalize the run's status.
      expect(writtenIn(r!.t), name).toBeGreaterThan(0);
      // `t` was taken after the step's last D1 call: it says what the step's own line says.
      const line = timingLines.find((l) => l.step === name);
      expect(line, name).toBeDefined();
      expect(line!.s["d1.written"], name).toBe(writtenIn(r!.t));
    }
    // Only plan steps ran `planStep`, and everything a plan step writes goes through it.
    const plans = results.filter((r) => /^plan:\d+$/.test(r.name));
    expect(plans.length).toBeGreaterThan(0);
    expect(plans.reduce((n, r) => n + (writtenIn(r.t) ?? 0), 0)).toBe(pagesWrote);
    // Only the timed steps carry `t`.
    for (const r of results) if (!TIMED_STEP.test(r.name)) expect(r.t, r.name).toBeUndefined();
  });

  it("9. (review of Task 1, M3) a timed step's caught failure carries `t` with what it wrote first: a scan step whose listing fails retryably after its first write answers { retry, t }", LONG, async () => {
    const src = await s3Side("meter-retry-src");
    await put(src, "in/r.txt", testBytes(30, 431));
    const dst = await s3Side("meter-retry-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    let thrown = false;
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string) => {
          if (!thrown) {
            thrown = true;
            throw new Transient("injected");
          }
          return p.src.list(dir, cursor);
        },
      }),
      dst: p.dst,
    });
    const byName = new Map<string, Record<string, unknown>>();
    __testing.onStepCost = (name, _cost, result) => {
      byName.set(name, { ...result });
    };
    expectSucceeded(await runJob(job), 1, 30);
    expect(thrown).toBe(true);
    const failedScan = byName.get("scan:0");
    expect(failedScan).toMatchObject({ retry: expect.any(String) });
    // The step had queued the source folder (one row written) before its listing failed.
    const t = failedScan!.t;
    expect(typeof t).toBe("string");
    const written = /(?:^|;)d1\.written=(\d+)(?:;|$)/.exec(t as string);
    expect(written, t as string).not.toBeNull();
    expect(Number(written![1])).toBeGreaterThan(0);
    expect(byName.get("scan:0~2")).toMatchObject({ done: true, t: expect.any(String) });
  });
});

describe("(transfer speed, Task 3) the small lane: small files several at once on a batch step's first try", LONG, () => {
  const KiB = 1024;
  /** Bytes the watched source hands on per pull: a streamed copy cannot have read a file of many pieces whole before its write begins. */
  const PIECE = KiB;
  const LONGER = { timeout: 300_000 };

  interface TimingLine {
    step: string;
    s: Record<string, number>;
    k: Record<string, [number, number, number]>;
  }

  /**
   * `n` files under "in/" in `folders` folders named `<prefix><k>`, of the sizes `sizeOf(i)` (all
   * different: `sizes` maps a size to its file, which is how a plain copy's `write` is told apart).
   */
  async function seedFiles(
    src: S3Side,
    n: number,
    sizeOf: (i: number) => number,
    folders = 6,
    prefix = "d",
  ): Promise<{ sizes: Map<number, string>; bytes: number; rels: string[] }> {
    const sizes = new Map<number, string>();
    const rels: string[] = [];
    let bytes = 0;
    for (let i = 0; i < n; i++) {
      const rel = `${prefix}${i % folders}/f${String(i).padStart(3, "0")}.bin`;
      const size = sizeOf(i);
      expect(sizes.has(size), rel).toBe(false);
      await put(src, `in/${rel}`, testBytes(size, 2200 + i));
      sizes.set(size, rel);
      rels.push(rel);
      bytes += size;
    }
    return { sizes, bytes, rels };
  }

  /** Small files of 16 KiB and up (16 pieces at least), each a different size. */
  const smallSize = (i: number) => 16 * KiB + i * 6 * KiB + i;

  const jobOf = (src: S3Side, dst: DavSide, fields: Record<string, unknown> = {}) =>
    createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", ...fields });

  interface Watch {
    /** Every step body that ran, in order. */
    steps: string[];
    /** The most `dst.write` calls in flight, per step. */
    max: Map<string, number>;
    /** Every `dst.write`: its step, its file (by size), and whether that file's source stream had ended when it began. */
    writes: { step: string; rel: string | undefined; ended: boolean }[];
    /** The provider calls of batch steps, `<side>.<method> <path>` (a temp name without its claim and hash). */
    calls: string[];
  }

  /** `p` noting every method call made while `stepOf()` is a batch step. */
  function recorded(p: Provider, side: string, stepOf: () => string, calls: string[]): Provider {
    return new Proxy(p, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          if (stepOf().startsWith("batch:")) {
            const first = args[0];
            const at = typeof first === "string" ? ` ${first.replace(/\.ecs-tmp-[^/]*$/, ".ecs-tmp")}` : "";
            calls.push(`${side}.${String(key)}${at}`);
          }
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  /**
   * Watches every step's providers: `__testing.stepBody` names the step whose body runs; the
   * source's `read` streams hand on PIECE bytes per pull (highWaterMark 0) and note when they
   * ended; each `dst.write` is held one tick, so writes begun together overlap. `smallWrites`
   * replaces the destination's; `fail(step, ended)`, asked at each write (`ended`: that file's
   * source stream had ended when the write began, i.e. it was read whole first: the small lane),
   * makes that write throw a Transient instead; `beforeWrite` runs before a write that does not
   * fail; `onStep` sees every step body's name.
   */
  function watch(
    sizes: ReadonlyMap<number, string>,
    opts: {
      smallWrites?: number;
      fail?: (step: string, ended: boolean) => boolean;
      beforeWrite?: (runId: string, size: number) => Promise<void>;
      onStep?: (name: string) => void;
    } = {},
  ): Watch {
    const seen: Watch = { steps: [], max: new Map(), writes: [], calls: [] };
    const ended = new Set<string>();
    let step = "";
    let inFlight = 0;
    __testing.stepBody = (name, body) => {
      step = name;
      seen.steps.push(name);
      opts.onStep?.(name);
      return body;
    };
    __testing.wrapProviders = (p, runId) => {
      const src = wrap(p.src, {
        read: async (path: string, range?: { start: number; end: number }, o?: Parameters<Provider["read"]>[2]) => {
          const rel = path.startsWith("in/") ? path.slice("in/".length) : path;
          ended.delete(rel);
          const reader = (await p.src.read(path, range, o)).getReader();
          let rest: Uint8Array | null = null;
          return new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                let next = rest;
                if (next === null || next.length === 0) {
                  const r = await reader.read();
                  if (r.done) {
                    ended.add(rel);
                    controller.close();
                    return;
                  }
                  next = r.value;
                }
                controller.enqueue(next.subarray(0, PIECE));
                rest = next.subarray(PIECE);
              },
              cancel(reason) {
                return reader.cancel(reason);
              },
            },
            { highWaterMark: 0 },
          );
        },
      });
      const dst = wrap(p.dst, {
        ...(opts.smallWrites === undefined ? {} : { capabilities: { ...p.dst.capabilities, smallWrites: opts.smallWrites } }),
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          const at = step;
          const rel = sizes.get(size);
          const whole = rel !== undefined && ended.has(rel);
          seen.writes.push({ step: at, rel, ended: whole });
          if (opts.fail?.(at, whole) === true) {
            await body.cancel().catch(() => {});
            throw new Transient("injected 503");
          }
          await opts.beforeWrite?.(runId, size);
          inFlight++;
          seen.max.set(at, Math.max(seen.max.get(at) ?? 0, inFlight));
          try {
            await new Promise((resolve) => setTimeout(resolve, 0));
            return await p.dst.write(path, body, size);
          } finally {
            inFlight--;
          }
        },
      });
      return { src: recorded(src, "src", () => step, seen.calls), dst: recorded(dst, "dst", () => step, seen.calls) };
    };
    return seen;
  }

  /** True once for each of `steps` (the first write of that step), false for every other write. */
  function once(steps: string[]): (step: string) => boolean {
    const thrown = new Set<string>();
    return (step) => {
      if (!steps.includes(step) || thrown.has(step)) return false;
      thrown.add(step);
      return true;
    };
  }

  /** What `fn` answers, and the timing lines logged meanwhile. */
  async function linesOf<T>(fn: () => Promise<T>): Promise<{ value: T; lines: TimingLine[] }> {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const value = await fn();
      const lines = logged.mock.calls
        .map((c) => c.map(String).join(" "))
        .filter((l) => l.includes('"ev":"step-timing"'))
        .map((l) => JSON.parse(l) as TimingLine);
      return { value, lines };
    } finally {
      logged.mockRestore();
    }
  }

  /** [step, width] of every batch step attempt that transferred files, in order. */
  const widths = (lines: TimingLine[]) =>
    lines.filter((l) => l.step.startsWith("batch:") && l.s.files !== undefined).map((l) => [l.step, l.s.wide]);

  const itemFacts = (items: RunItem[]) =>
    items
      .map((i) => ({ path: i.path, size: i.size, action: i.action, status: i.status, dstPath: i.dstPath, error: i.error, attempts: i.attempts }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const runFacts = (r: Run) => ({
    status: r.status,
    filesTotal: r.filesTotal,
    filesDone: r.filesDone,
    filesSkipped: r.filesSkipped,
    filesFailed: r.filesFailed,
    filesDeleted: r.filesDeleted,
    bytesTotal: r.bytesTotal,
    bytesDone: r.bytesDone,
    error: r.error,
    warning: r.warning,
  });
  /** The destination's files, relative to its root, with their sizes. */
  const held = async (d: DavSide) =>
    files(await davDump(d))
      .map((o) => `${o.path.slice(d.controlPath("").length)} ${o.size}`)
      .sort();
  /** The job's index entries of `rels`, without the fields that name the job and the run. */
  const entriesOf = async (jobId: string, rels: string[]) =>
    Promise.all(
      rels.map(async (rel) => {
        const e = await getEntry(env.DB, jobId, rel);
        expect(e, rel).not.toBeNull();
        return { ...e!, jobId: "", lastRunId: "" };
      }),
    );
  const statusCount = async (runId: string, status: string) =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND status = ?").bind(runId, status).first<{ n: number }>())!.n;

  it("1. smallWidthFor: on a first try of both kinds that took nothing over, in an instance not turned narrow, the smaller of the source's smallReads and the destination's smallWrites (1..6), never below job.concurrency; job.concurrency in a narrow instance; 1 on a retry", async () => {
    const all = await adapterCapabilities();
    const caps = (reads: number, writes = reads): Capabilities => ({ ...all.s3, smallReads: reads, smallWrites: writes });
    const first = (conc: 1 | 2 | 3, src: Capabilities | undefined, dst: Capabilities | undefined) =>
      smallWidthFor({ concurrency: conc }, src, dst, 1, 1, false, false);
    expect(first(2, caps(6), caps(6))).toBe(6);
    // OneDrive on either side (4), Google Drive (3), job.concurrency 3 against 3.
    expect(first(2, caps(4), caps(6))).toBe(4);
    expect(first(2, caps(6), caps(4))).toBe(4);
    expect(first(2, caps(3), caps(3))).toBe(3);
    expect(first(3, caps(3), caps(3))).toBe(3);
    // Never below job.concurrency; job.concurrency 1 keeps everything one at a time (R3).
    expect(first(3, caps(2), caps(6))).toBe(3);
    expect(first(1, caps(6), caps(6))).toBe(1);
    // A later try of either kind, or a takeover: one file at a time (v0.1.1), as `fileWidthFor`.
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 2, 1, false, false)).toBe(1);
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, 2, false, false)).toBe(1);
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, 0, false, false)).toBe(1);
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, Number.NaN, false, false)).toBe(1);
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, 1, true, false)).toBe(1);
    // Not known to be a retry (no platform attempt number), or a first try in an instance turned
    // narrow (R4, R21): the job's own width.
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, undefined, false, false)).toBe(2);
    expect(smallWidthFor({ concurrency: 2 }, caps(6), caps(6), 1, 1, false, true)).toBe(2);
    // A capability missing or not a positive integer: today's width; more than 6 is 6.
    expect(first(2, undefined, caps(6))).toBe(2);
    expect(first(2, caps(6), undefined)).toBe(2);
    const odd = [0, -1, 2.5, Number.NaN, 50];
    expect(odd.map((n) => first(2, caps(n, 6), caps(6)))).toEqual([2, 2, 2, 2, 6]);
    expect(odd.map((n) => first(2, caps(6), caps(6, n)))).toEqual([2, 2, 2, 2, 6]);
    // The adapters as built (Task 1; OneDrive reads 6 since Task 5b, R2): the owner's OneDrive →
    // WebDAV run is 6 wide, OneDrive → OneDrive 4 (its writes); S3 → WebDAV 6; to SFTP 4; from Drive 3.
    expect(first(2, all.onedrive, all.webdav)).toBe(6);
    expect(first(2, all.onedrive, all.onedrive)).toBe(4);
    expect(first(2, all.s3, all.webdav)).toBe(6);
    expect(first(2, all.s3, all.sftp)).toBe(4);
    expect(first(2, all.gdrive, all.s3)).toBe(3);
    // Dropbox plan Task 9 (R12): reads 4, writes 1. From Dropbox 4; to Dropbox the job's own
    // width, never below it (1 only at job.concurrency 1).
    expect(first(2, all.dropbox, all.s3)).toBe(4);
    expect(first(2, all.s3, all.dropbox)).toBe(2);
    expect(first(3, all.s3, all.dropbox)).toBe(3);
    expect(first(1, all.s3, all.dropbox)).toBe(1);
    // pCloud plan 10.4b (R23, E2): reads 4, writes 6; max(setting, min(reads, writes, 6)), 1 at 1.
    // From pCloud 4; from S3 to pCloud 6 at a setting of 2 or 3, 1 at 1; from SFTP (reads 6, speed
    // plan 2026-12-18 Task 5) to pCloud 6; pCloud to pCloud 4 (its own reads of 4).
    expect(first(2, all.pcloud, all.s3)).toBe(4);
    expect(first(2, all.s3, all.pcloud)).toBe(6);
    expect(first(3, all.s3, all.pcloud)).toBe(6);
    expect(first(1, all.s3, all.pcloud)).toBe(1);
    expect(first(2, all.sftp, all.pcloud)).toBe(6);
    expect(first(3, all.sftp, all.pcloud)).toBe(6);
    expect(first(2, all.pcloud, all.pcloud)).toBe(4);
    expect(first(1, all.pcloud, all.s3)).toBe(1);
    // Speed plan 2026-12-18, Task 5 (G3a took width 6): an SFTP source reads 6. To S3 and WebDAV 6;
    // to SFTP and OneDrive 4 (their writes); to Google Drive 3; to Dropbox the job's own width.
    expect(first(2, all.sftp, all.s3)).toBe(6);
    expect(first(2, all.sftp, all.webdav)).toBe(6);
    expect(first(2, all.sftp, all.sftp)).toBe(4);
    expect(first(2, all.sftp, all.onedrive)).toBe(4);
    expect(first(2, all.sftp, all.gdrive)).toBe(3);
    expect(first(2, all.sftp, all.dropbox)).toBe(2);
  });

  it("fileWidthFor (v0.1.1): job.concurrency on a first try, 1 on a later try of either kind and on a takeover", () => {
    for (const concurrency of [1, 2, 3] as const) {
      expect(fileWidthFor({ concurrency }, 1, 1, false)).toBe(concurrency);
      // No platform attempt number: not known to be a retry (a retry that finds items is a takeover).
      expect(fileWidthFor({ concurrency }, 1, undefined, false)).toBe(concurrency);
      expect(fileWidthFor({ concurrency }, 1, undefined, true)).toBe(1);
      expect(fileWidthFor({ concurrency }, 2, 1, false)).toBe(1);
      expect(fileWidthFor({ concurrency }, 6, 1, true)).toBe(1);
      expect(fileWidthFor({ concurrency }, 1, 2, false)).toBe(1);
      expect(fileWidthFor({ concurrency }, 1, 1, true)).toBe(1);
    }
  });

  it("2, 7. S3 → WebDAV, 30 small files in 6 folders, concurrency 2: batch:0 writes more than 2 and at most 6 at once, each after its source read ended; the files, counters and index equal a run with smallWrites forced to 1; the timing line says small 30, wide 6", async () => {
    const src = await s3Side("lane2-src");
    const { sizes, bytes, rels } = await seedFiles(src, 30, smallSize);
    const wideDst = await davSide("lane2-wide");
    const narrowDst = await davSide("lane2-narrow");
    const wideJob = await jobOf(src, wideDst);
    const narrowJob = await jobOf(src, narrowDst);

    const seen = watch(sizes);
    const { value: wide, lines } = await linesOf(() => runJob(wideJob));
    expectSucceeded(wide, 30, bytes);
    expect(seen.steps.filter((s) => s.startsWith("batch:"))).toEqual(["batch:0", "batch:1"]);
    expect(seen.max.get("batch:0")).toBeGreaterThan(2);
    expect(seen.max.get("batch:0")).toBeLessThanOrEqual(6);
    const writes = seen.writes.filter((w) => w.step === "batch:0");
    expect(writes.map((w) => w.rel).sort()).toEqual([...rels].sort());
    for (const w of writes) expect(w.ended, w.rel).toBe(true);
    // 7. The timing line of batch:0.
    expect(lines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 30, small: 30, wide: 6 });

    // The same tree with the destination's smallWrites forced to 1: today's step, streamed.
    const narrow = watch(sizes, { smallWrites: 1 });
    const { value: slow, lines: slowLines } = await linesOf(() => runJob(narrowJob));
    expectSucceeded(slow, 30, bytes);
    expect(narrow.max.get("batch:0")).toBeLessThanOrEqual(2);
    expect(narrow.writes).toHaveLength(30);
    for (const w of narrow.writes) expect(w.ended, w.rel).toBe(false);
    expect(slowLines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 30, small: 0, wide: 2 });

    expect(await held(wideDst)).toHaveLength(30);
    expect(await held(wideDst)).toEqual(await held(narrowDst));
    expect(temps(await davDump(wideDst))).toEqual([]);
    expect(runFacts(wide.run)).toEqual(runFacts(slow.run));
    expect(itemFacts(await itemsOf(wide.runId))).toEqual(itemFacts(await itemsOf(slow.runId)));
    expect(await entriesOf(wideJob, rels)).toEqual(await entriesOf(narrowJob, rels));
  });

  it("3. one dst.write throwing Transient once in batch:0: batch:0~2 writes one at a time, streamed (no source ended before its write began); every file copied and counted once", async () => {
    const src = await s3Side("lane3-src");
    const { sizes, bytes } = await seedFiles(src, 30, smallSize);
    const dst = await davSide("lane3-dst");
    const job = await jobOf(src, dst);
    const seen = watch(sizes, { fail: once(["batch:0"]) });
    const { value: done, lines } = await linesOf(() => runJob(job));
    expect(seen.steps.filter((s) => s.startsWith("batch:"))).toEqual(["batch:0", "batch:0~2", "batch:1"]);
    expect(seen.max.get("batch:0")).toBeGreaterThan(2);
    expect(seen.max.get("batch:0~2") ?? 0).toBeLessThanOrEqual(1);
    // The retry takes over the one item left active (its first write threw) and copies nothing the
    // wide attempt finished: one write, of that file, streamed.
    const retried = seen.writes.filter((w) => w.step === "batch:0~2");
    expect(retried).toHaveLength(1);
    expect(retried[0]!.rel).toBe(seen.writes.find((w) => w.step === "batch:0")!.rel);
    expect(retried[0]!.ended).toBe(false);
    expect(seen.writes.filter((w) => w.step === "batch:0")).toHaveLength(30);
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
    ]);
    expectSucceeded(done, 30, bytes);
    expect(await statusCount(done.runId, "done")).toBe(30);
    expect(await countEntries(env.DB, job)).toBe(30);
    expect(await held(dst)).toHaveLength(30);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(v0.1.1) a retry copies one file at a time in both lanes: six small and four large files at concurrency 3, all failing once in batch:0; a first try keeps its widths; every file copied and counted once", LONGER, async () => {
    const src = await s3Side("one-src");
    const large = await seedFiles(src, 4, (i) => 5 * MiB + i, 1, "a");
    const small = await seedFiles(src, 6, smallSize, 2, "s");
    const sizes = new Map([...large.sizes, ...small.sizes]);
    const dst = await davSide("one-dst");
    const job = await jobOf(src, dst, { concurrency: 3 });
    // Every small write of batch:0 throws, so its large lane never starts: the retry takes over all ten.
    const seen = watch(sizes, { fail: (step) => step === "batch:0" });
    const { value: done, lines } = await linesOf(() => runJob(job));
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
    ]);
    expect(seen.writes.filter((w) => w.step === "batch:0~2")).toHaveLength(10);
    expect(seen.max.get("batch:0~2")).toBe(1);
    expect(lines.find((l) => l.step === "batch:0~2")?.s).toMatchObject({ files: 10, small: 0, wide: 1 });
    expectSucceeded(done, 10, large.bytes + small.bytes);
    expect(await countEntries(env.DB, job)).toBe(10);
    expect(temps(await davDump(dst))).toEqual([]);

    // The same large files on a clean first try: job.concurrency at a time, as before.
    __testing.reset();
    const firstSrc = await s3Side("one-first-src");
    const only = await seedFiles(firstSrc, 4, (i) => 5 * MiB + i, 1, "a");
    const first = watch(only.sizes);
    const clean = await runJob(await jobOf(firstSrc, await davSide("one-first-dst"), { concurrency: 3 }));
    expectSucceeded(clean, 4, only.bytes);
    expect(first.max.get("batch:0")).toBeGreaterThan(1);
    expect(first.max.get("batch:0")).toBeLessThanOrEqual(3);
  });

  it("(v0.1.1) the platform's retry of a first try that died, and a first try that takes items over, copy one file at a time", LONGER, async () => {
    const src = await s3Side("onep-src");
    const tree = await seedFiles(src, 8, smallSize, 2);
    const died = watch(tree.sizes);
    const crashed = await runJob(await jobOf(src, await davSide("onep-dst"), { concurrency: 3 }), undefined, undefined, async (m) => {
      await m.mockStepError({ name: "batch:0" }, new Error("injected crash"), 1);
    });
    expectSucceeded(crashed, 8, tree.bytes);
    expect(died.max.get("batch:0")).toBe(1);

    // Items an attempt of an earlier step left active, found by batch:0's first try.
    __testing.reset();
    const taken = watch(tree.sizes);
    const watched = __testing.wrapProviders!;
    let planted = false;
    let step = "";
    const named = __testing.stepBody!;
    __testing.stepBody = (name, body) => {
      step = name;
      return named(name, body);
    };
    __testing.wrapProviders = async (p, runId) => {
      if (step === "transfer-start" && !planted) {
        planted = true;
        await env.DB.prepare("UPDATE run_items SET status = 'active', claim = 'd4d4d4d4' WHERE run_id = ?").bind(runId).run();
      }
      return watched(p, runId);
    };
    const over = await runJob(await jobOf(src, await davSide("onep-over-dst"), { concurrency: 3 }));
    expect(planted).toBe(true);
    expectSucceeded(over, 8, tree.bytes);
    expect(taken.writes.filter((w) => w.step === "batch:0")).toHaveLength(8);
    expect(taken.max.get("batch:0")).toBe(1);
  });

  it("(v0.1.1) a retry starts no file once 30 minutes of its step are gone: it ends clean, and the next step takes the rest over, one at a time; every file copied and counted once; a first try has no such limit", LONGER, async () => {
    const MINUTE = 60_000;
    let now = 1_000_000;
    const src = await s3Side("pace-src");
    const tree = await seedFiles(src, 5, smallSize, 1);
    const dst = await davSide("pace-dst");
    const job = await jobOf(src, dst, { concurrency: 3 });
    // Every write of batch:0 throws; every later one takes 16 minutes of the step's clock.
    const seen = watch(tree.sizes, {
      fail: (step) => step === "batch:0",
      beforeWrite: async () => {
        now += 16 * MINUTE;
      },
    });
    __testing.wholeStepClock = () => now;
    const events = recordSteps();
    const { value: done, lines } = await linesOf(() => runJob(job));
    // Files start at 0 and 16 minutes, none at 32: two a step. No attempt failed after batch:0.
    expect(seen.steps.filter((s) => s.startsWith("batch"))).toEqual(["batch:0", "batch:0~2", "batch:1", "batch:2", "batch:3"]);
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 1],
      ["batch:2", 1],
    ]);
    // The lines count the files each attempt started.
    expect(lines.filter((l) => l.s.files !== undefined).map((l) => l.s.files)).toEqual([5, 2, 2, 1]);
    const results = firstInstance(events).filter((e): e is Extract<Asked, { kind: "do" }> => e.kind === "do");
    expect(results.find((e) => e.name === "batch:0~2")?.result).toMatchObject({ done: false });
    expectSucceeded(done, 5, tree.bytes);
    expect(seen.writes.filter((w) => w.step !== "batch:0")).toHaveLength(5);
    expect(await statusCount(done.runId, "done")).toBe(5);
    expect(await countEntries(env.DB, job)).toBe(5);
    expect(temps(await davDump(dst))).toEqual([]);

    // A clean first try on the same clock copies all of its files, however late.
    __testing.reset();
    const clean = watch(tree.sizes, {
      beforeWrite: async () => {
        now += 16 * MINUTE;
      },
    });
    __testing.wholeStepClock = () => now;
    const first = await runJob(await jobOf(src, await davSide("pace-first-dst"), { concurrency: 1 }));
    expectSucceeded(first, 5, tree.bytes);
    expect(clean.writes.map((w) => w.step)).toEqual(Array.from({ length: 5 }, () => "batch:0"));
  });

  it("(v0.1.1) the 30 minutes exactly: a file due at 30:00 is not started, one due a millisecond earlier is", LONGER, async () => {
    const QUARTER = 15 * 60_000;
    for (const { second, started } of [
      { second: QUARTER, started: [2, 2] },
      { second: QUARTER - 1, started: [3, 1] },
    ]) {
      __testing.reset();
      let now = 1_000_000;
      let copies = 0;
      const src = await s3Side(`edge${started[0]}-src`);
      const tree = await seedFiles(src, 4, smallSize, 1);
      const job = await jobOf(src, await davSide(`edge${started[0]}-dst`), { concurrency: 3 });
      watch(tree.sizes, {
        fail: (step) => step === "batch:0",
        beforeWrite: async () => {
          now += ++copies === 2 ? second : QUARTER;
        },
      });
      __testing.wholeStepClock = () => now;
      const { value: done, lines } = await linesOf(() => runJob(job));
      expectSucceeded(done, 4, tree.bytes);
      const counted = lines.filter((l) => l.step.startsWith("batch:") && l.s.files !== undefined);
      expect(counted.map((l) => [l.step, l.s.files])).toEqual([
        ["batch:0", 4],
        ["batch:0~2", started[0]],
        ["batch:1", started[1]],
      ]);
    }
  });

  it("(v0.1.1) one attempt with a write that throws and the 30-minute stop: it answers a retry, the next try takes over the failed file and the ones not started; every file copied and counted once", LONGER, async () => {
    let now = 1_000_000;
    const src = await s3Side("both-src");
    const tree = await seedFiles(src, 5, smallSize, 1);
    const dst = await davSide("both-dst");
    const job = await jobOf(src, dst, { concurrency: 3 });
    const firstOfRetry = once(["batch:0~2"]);
    const seen = watch(tree.sizes, {
      fail: (step) => step === "batch:0" || firstOfRetry(step),
      beforeWrite: async () => {
        now += 16 * 60_000;
      },
    });
    __testing.wholeStepClock = () => now;
    const events = recordSteps();
    const { value: done, lines } = await linesOf(() => runJob(job));
    // batch:0~2: one throws at 0, two are copied (0 and 16 minutes), two are never started.
    expect(seen.steps.filter((s) => s.startsWith("batch"))).toEqual(["batch:0", "batch:0~2", "batch:0~3", "batch:1", "batch:2"]);
    const counted = lines.filter((l) => l.step.startsWith("batch:") && l.s.files !== undefined);
    expect(counted.map((l) => [l.step, l.s.files])).toEqual([
      ["batch:0", 5],
      ["batch:0~2", 3],
      ["batch:0~3", 2],
      ["batch:1", 1],
    ]);
    const results = firstInstance(events).filter((e): e is Extract<Asked, { kind: "do" }> => e.kind === "do");
    expect(results.find((e) => e.name === "batch:0~2")?.result).toMatchObject({ retry: expect.any(String) });
    expect(results.find((e) => e.name === "batch:0~3")?.result).toMatchObject({ done: false });
    expectSucceeded(done, 5, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(5);
    expect(await countEntries(env.DB, job)).toBe(5);
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("(v0.1.1) a cancel while a stopped retry has files left: they go back to pending with no claim, nothing stays active, and the counters equal the items", LONGER, async () => {
    let now = 1_000_000;
    let copies = 0;
    let activeThen = 0;
    const src = await s3Side("left-src");
    const tree = await seedFiles(src, 5, smallSize, 1);
    const dst = await davSide("left-dst");
    const job = await jobOf(src, dst, { concurrency: 3 });
    const seen = watch(tree.sizes, {
      fail: (step) => step === "batch:0",
      beforeWrite: async (runId) => {
        now += 16 * 60_000;
        // During the retry's second and last file: three are left, claimed by the retry.
        if (++copies === 2) {
          await cancelRun(env.DB, runId, ACTOR);
          activeThen = await statusCount(runId, "active");
        }
      },
    });
    __testing.wholeStepClock = () => now;
    const done = await runJob(job);
    expect(activeThen).toBe(4); // the file being written and the three left
    // The next batch step finds the cancel before it takes anything over.
    expect(seen.steps.filter((s) => s.startsWith("batch"))).toEqual(["batch:0", "batch:0~2", "batch:1"]);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
    const { results: rows } = await env.DB.prepare("SELECT path, status, claim, size FROM run_items WHERE run_id = ?")
      .bind(done.runId)
      .all<{ path: string; status: string; claim: string | null; size: number }>();
    expect(rows.map((r) => r.status).sort()).toEqual(["done", "done", "pending", "pending", "pending"]);
    for (const r of rows.filter((x) => x.status === "pending")) expect(r.claim, r.path).toBeNull();
    const copied = rows.filter((r) => r.status === "done").reduce((n, r) => n + r.size, 0);
    expect(done.run).toMatchObject({ filesDone: 2, filesFailed: 0, bytesDone: copied });
    const d = await davDump(dst);
    expect(files(d)).toHaveLength(2);
    expect(temps(d)).toEqual([]);
  });

  it("4. job concurrency 1: one write at a time, streamed, in every batch step", async () => {
    const src = await s3Side("lane4-src");
    const { sizes, bytes } = await seedFiles(src, 12, smallSize);
    const dst = await davSide("lane4-dst");
    const job = await jobOf(src, dst, { concurrency: 1 });
    const seen = watch(sizes);
    const { value: done, lines } = await linesOf(() => runJob(job));
    expectSucceeded(done, 12, bytes);
    expect(seen.max.get("batch:0")).toBe(1);
    for (const [step, n] of seen.max) expect(n, step).toBeLessThanOrEqual(1);
    expect(seen.writes).toHaveLength(12);
    for (const w of seen.writes) expect(w.ended, w.rel).toBe(false);
    expect(lines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 12, small: 0, wide: 1 });
  });

  it("5. a batch of files all over 4 MiB: no small lane, at most 2 writes at once, the provider calls of a run with smallWrites forced to 1; a mixed batch begins no large write before every small file settled", async () => {
    expect(5 * MiB).toBeGreaterThan(SMALL_FILE_BYTES);
    const src = await s3Side("lane5-src");
    const big = await seedFiles(src, 3, (i) => 5 * MiB + i, 3, "big");
    const aDst = await davSide("lane5-a");
    const bDst = await davSide("lane5-b");
    const aJob = await jobOf(src, aDst);
    const bJob = await jobOf(src, bDst);

    const a = watch(big.sizes);
    const { value: aDone, lines: aLines } = await linesOf(() => runJob(aJob));
    expectSucceeded(aDone, 3, big.bytes);
    expect(aLines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 3, small: 0 });
    expect(a.max.get("batch:0")).toBeLessThanOrEqual(2);
    expect(a.writes).toHaveLength(3);
    for (const w of a.writes) expect(w.ended, w.rel).toBe(false);

    const b = watch(big.sizes, { smallWrites: 1 });
    const { value: bDone, lines: bLines } = await linesOf(() => runJob(bJob));
    expectSucceeded(bDone, 3, big.bytes);
    expect(bLines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 3, small: 0, wide: 2 });
    // The same calls (two at a time either way: their order between files may differ).
    expect(a.calls.length).toBeGreaterThan(0);
    expect([...a.calls].sort()).toEqual([...b.calls].sort());
    expect(await held(aDst)).toEqual(await held(bDst));

    // Two large files first in path order ("a…"), twenty small ones after ("s…").
    const mixSrc = await s3Side("lane5-mix");
    const large = await seedFiles(mixSrc, 2, (i) => 5 * MiB + i, 1, "a");
    const small = await seedFiles(mixSrc, 20, smallSize, 4, "s");
    const mixDst = await davSide("lane5-mix-dst");
    const mixJob = await jobOf(mixSrc, mixDst);
    // Small items already done (recorded) when each large write begins.
    const doneBefore: number[] = [];
    const m = watch(new Map([...large.sizes, ...small.sizes]), {
      beforeWrite: async (runId, size) => {
        if (size <= SMALL_FILE_BYTES) return;
        const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND size <= ? AND status = 'done'")
          .bind(runId, SMALL_FILE_BYTES)
          .first<{ n: number }>();
        doneBefore.push(row!.n);
      },
    });
    const { value: mixDone, lines: mixLines } = await linesOf(() => runJob(mixJob));
    expectSucceeded(mixDone, 22, large.bytes + small.bytes);
    expect(mixLines.find((l) => l.step === "batch:0")?.s).toMatchObject({ files: 22, small: 20, wide: 6 });
    expect(doneBefore).toEqual([20, 20]);
    expect(m.max.get("batch:0")).toBeGreaterThan(2);
    for (const w of m.writes) expect(w.ended, w.rel).toBe(w.rel!.startsWith("s"));
  });

  it("6. a cancel while six small files are held inside dst.write: the run ends cancelled, no temp is left, every item is pending with no claim or done, and every counter equals its items", async () => {
    const src = await s3Side("lane6-src");
    await seedFiles(src, 12, smallSize);
    const dst = await davSide("lane6-dst");
    const job = await jobOf(src, dst);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let inside = 0;
    let most = 0;
    let cancelled = false;
    const heldTemps = new Set<string>();
    const refused = new Set<string>();
    __testing.wrapProviders = (p, runId) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          if (cancelled) return p.dst.write(path, body, size);
          // Held until six are inside at once; then the user cancels and all six go on.
          heldTemps.add(path);
          inside++;
          most = Math.max(most, inside);
          if (inside === 6) {
            cancelled = true;
            await cancelRun(env.DB, runId, ACTOR);
            open();
          }
          try {
            // Never hang the test when fewer than six arrive (the assertion on `most` fails instead).
            await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 15_000))]);
            await p.dst.write(path, body, size);
          } finally {
            inside--;
          }
          // Written, but its MOVE never comes: the item stays claimed with its temp on the server.
          throw new Transient("injected 503 after the write");
        },
        // The transfer's own cleanup of a held temp fails once: only the cancel can remove it.
        delete: async (path: string) => {
          if (heldTemps.has(path) && !refused.has(path)) {
            refused.add(path);
            throw new Transient("injected 503 on delete");
          }
          return p.dst.delete(path);
        },
      }),
    });
    const done = await runJob(job);
    expect(most).toBe(6);
    expect(heldTemps.size).toBe(6);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
    expect(temps(await davDump(dst))).toEqual([]);

    const { results: rows } = await env.DB.prepare("SELECT path, status, claim, size FROM run_items WHERE run_id = ?")
      .bind(done.runId)
      .all<{ path: string; status: string; claim: string | null; size: number }>();
    expect(rows).toHaveLength(12);
    for (const r of rows) expect(["pending", "done"], r.path).toContain(r.status);
    const pending = rows.filter((r) => r.status === "pending");
    const finished = rows.filter((r) => r.status === "done");
    expect(pending).toHaveLength(6);
    for (const r of pending) expect(r.claim, r.path).toBeNull();
    expect(done.run).toMatchObject({
      filesDone: finished.length,
      filesFailed: 0,
      bytesDone: finished.reduce((n, r) => n + r.size, 0),
    });
    expect(files(await davDump(dst))).toHaveLength(finished.length);
  });

  it("8. R21: batch:0 and batch:1 each need a retry: both run 6 wide and their retries 1, and the next ten clean batch steps run 2 (here every later one: the run has five; Task 5b's 5b.3 shows the width coming back); every file is copied once", LONGER, async () => {
    expect(WIDE_RETRIES_ALLOWED).toBe(2);
    // Plan R21, revision 4: narrow for the next CLEAN_STEPS_TO_WIDEN clean steps, which batch:2–4 are within.
    expect(CLEAN_STEPS_TO_WIDEN).toBeGreaterThan(3);
    const src = await s3Side("r21-src");
    const tree = await seedFiles(src, 250, (i) => 100 + i, 10);
    const dst = await davSide("r21-dst");
    const job = await jobOf(src, dst);
    const seen = watch(tree.sizes, { fail: once(["batch:0", "batch:1"]) });
    const { value: done, lines } = await linesOf(() => runJob(job));
    // Each file written once, plus the one write that threw in each of batch:0 and batch:1 (its
    // retry writes that file again, and nothing else).
    expect(seen.writes).toHaveLength(252);
    expect(seen.writes.filter((w) => w.step === "batch:0~2" || w.step === "batch:1~2")).toHaveLength(2);
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 2],
      ["batch:3", 2],
      ["batch:4", 2],
    ]);
    expectSucceeded(done, 250, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(250);
    expect(await countEntries(env.DB, job)).toBe(250);
    const d = await davDump(dst);
    expect(files(d)).toHaveLength(250);
    expect(temps(d)).toEqual([]);
  });

  /** A step result as a step answered it, or a sleep, in the order the instance asked for them. */
  type Asked = { kind: "do"; name: string; result: Record<string, unknown> } | { kind: "sleep"; name: string };
  type Recorded = Asked | { kind: "created" };

  /**
   * Records every step result and every sleep of the run's instances, in order; `created` marks the
   * moment instance 0 creates the next one (nothing of instance 1 can come before it).
   */
  function recordSteps(): Recorded[] {
    const events: Recorded[] = [];
    __testing.onStepCost = (name, _cost, result) =>
      events.push({ kind: "do", name, result: structuredClone(result) as Record<string, unknown> });
    __testing.onSleep = (name) => events.push({ kind: "sleep", name });
    __testing.continuationWorkflow = (w) => ({
      create: (o) => {
        events.push({ kind: "created" });
        return w.create(o);
      },
      get: (id) => w.get(id),
    });
    return events;
  }

  /**
   * Instance 0's steps and sleeps: its last pass from `start` (a replay by the engine would have
   * asked again from there) up to the creation of instance 1 and then `continue:1` itself, or, when
   * it created none, to its end.
   */
  function firstInstance(events: Recorded[]): Asked[] {
    const created = events.findIndex((e) => e.kind === "created");
    const cut = created < 0 ? events.length : created;
    let begin = -1;
    for (let k = 0; k < cut; k++) {
      const e = events[k]!;
      if (e.kind === "do" && e.name === "start") begin = k;
    }
    expect(begin).toBeGreaterThanOrEqual(0);
    const out = events.slice(begin, cut).filter((e): e is Asked => e.kind !== "created");
    if (created >= 0) {
      const cont = events.find((e): e is Asked => e.kind === "do" && e.name === "continue:1");
      expect(cont).toBeDefined();
      out.push(cont!);
    }
    return out;
  }

  /**
   * Runs instance 0's `execute()` again (`TransferRun.run` with a step stub) over `recorded`: every
   * step answers its recorded result (through `edit` when given) and runs no body, except the step
   * `live`, whose callback runs for real as a first try of both kinds (`ctx.attempt` 1) after the
   * first 10 items (by path) were put back to pending and the run back to `transferring` (set
   * `succeeded` again afterwards). R21's count is what the replay rebuilt: the live batch step's
   * timing line shows the width it decided. `onAsk` sees every step name asked. `rerun` (Task 5b):
   * each step it picks (by name and recorded result) also runs its callback for real, as a first
   * try of both kinds after the first 10 items were put back to pending, and then answers its
   * recorded result, so the replay asks for the same steps as the first pass and every such
   * step's timing line (in `lines`) shows the width the replay decided for it.
   */
  async function replay(
    runId: string,
    recorded: Asked[],
    opts: {
      live?: string;
      rerun?: (name: string, result: Record<string, unknown>) => boolean;
      onAsk?: (name: string) => void;
      edit?: (r: Record<string, unknown>) => Record<string, unknown>;
    } = {},
  ) {
    const results = new Map<string, Record<string, unknown>>();
    for (const e of recorded) if (e.kind === "do") results.set(e.name, e.result);
    // Step names are unique within an instance.
    expect(results.size).toBe(recorded.filter((e) => e.kind === "do").length);
    const putBack = () =>
      env.DB.prepare(
        `UPDATE run_items SET status = 'pending', claim = NULL
          WHERE run_id = ?1 AND path IN (SELECT path FROM run_items WHERE run_id = ?1 ORDER BY path LIMIT 10)`,
      )
        .bind(runId)
        .run();
    const touches = opts.live !== undefined || opts.rerun !== undefined;
    if (touches) await env.DB.prepare("UPDATE runs SET status = 'transferring' WHERE id = ?").bind(runId).run();
    if (opts.live !== undefined) await putBack();
    __testing.reset();
    const asked: string[] = [];
    let liveResult: Record<string, unknown> | null = null;
    const step = {
      do: async (name: string, _config: unknown, callback: (ctx: { attempt: number }) => Promise<unknown>) => {
        asked.push(name);
        opts.onAsk?.(name);
        if (name === opts.live) {
          liveResult = (await callback({ attempt: 1 })) as Record<string, unknown>;
          return liveResult;
        }
        const r = results.get(name);
        if (r === undefined) throw new Error(`replay: no recorded result for ${name}`);
        if (opts.rerun?.(name, r) === true) {
          await putBack();
          await callback({ attempt: 1 });
        }
        return structuredClone(opts.edit === undefined ? r : opts.edit(r));
      },
      sleep: async (name: string) => {
        asked.push(name);
      },
    } as unknown as WorkflowStep;
    const event = { payload: { runId, continuation: 0 }, instanceId: runId, timestamp: new Date() };
    try {
      const { value: out, lines } = await linesOf(() =>
        TransferRun.prototype.run.call({ env } as unknown as TransferRun, event as unknown as WorkflowEvent<TransferRunParams>, step),
      );
      const live = lines.find((l) => l.step === opts.live) ?? null;
      return { asked, out, live, lines, liveResult: liveResult as Record<string, unknown> | null };
    } finally {
      if (touches) await env.DB.prepare("UPDATE runs SET status = 'succeeded' WHERE id = ?").bind(runId).run();
    }
  }

  it("8. R21: one retried batch step only: the later ones stay 6 wide; a replay over the recorded results runs batch:2 6 wide again", LONGER, async () => {
    const src = await s3Side("r21one-src");
    const tree = await seedFiles(src, 150, (i) => 100 + i, 10);
    const dst = await davSide("r21one-dst");
    const job = await jobOf(src, dst);
    watch(tree.sizes, { fail: once(["batch:0"]) });
    const events = recordSteps();
    const { value: done, lines } = await linesOf(() => runJob(job));
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:2", 6],
    ]);
    expectSucceeded(done, 150, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(150);

    // The replay rebuilds a count of one: batch:2, run for real as a first try, is wide.
    const first = firstInstance(events);
    const again = await replay(done.runId, first, { live: "batch:2" });
    expect(again.asked).toEqual(first.map((e) => e.name));
    expect(again.out).toEqual(done.outputs[0]);
    expect(again.live?.s).toMatchObject({ files: 10, small: 10, wide: 6 });
    expect(again.liveResult).toMatchObject({ done: false });
    expect(again.liveResult?.late).toBeUndefined();
  });

  it("9. R21 across a continuation and a replay: the continuation instance's batch steps are 6 wide again; execute() over the recorded step results asks for the same steps in the same order, and runs batch:2 narrow", LONGER, async () => {
    const src = await s3Side("r21c-src");
    const tree = await seedFiles(src, 250, (i) => 100 + i, 10);
    const dst = await davSide("r21c-dst");
    const job = await jobOf(src, dst);
    // Instance 0 continues right after batch:2: its step budget is lowered while batch:2 runs and
    // put back by the continuation step, so the next instance has batch steps of its own.
    let armed = false;
    const arm = (name: string) => {
      if (name === "batch:2" && !armed) {
        armed = true;
        __testing.stepsPerInstance = 1;
      }
      if (name === "continue:1") __testing.stepsPerInstance = STEPS_PER_INSTANCE;
    };
    watch(tree.sizes, { fail: once(["batch:0", "batch:1"]), onStep: arm });
    const events = recordSteps();

    const { value: done, lines } = await linesOf(() => runJob(job));
    expectSucceeded(done, 250, tree.bytes);
    expect(done.outputs).toHaveLength(2);
    expect(done.outputs[0]).toMatchObject({ continuedAs: `${done.runId}-c1` });
    // Instance 0: two retried steps, then narrow (for ten clean steps; it continues after one).
    // Instance 1 starts from an empty list: wide again.
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 2],
      ["batch:0", 6],
      ["batch:1", 6],
    ]);
    expect(await statusCount(done.runId, "done")).toBe(250);
    expect(await countEntries(env.DB, job)).toBe(250);

    const first = firstInstance(events);
    expect(first.map((e) => e.name)).toEqual(expect.arrayContaining(["batch:0~2", "batch:1~2", "batch:2", "continue:1"]));
    // The replay: every step answers what it answered, except batch:2, which runs for real as a
    // first try; the count the replay rebuilt (two retried steps) makes it narrow.
    armed = false;
    const again = await replay(done.runId, first, { live: "batch:2", onAsk: arm });
    expect(again.out).toEqual({ status: "transferring", continuedAs: `${done.runId}-c1` });
    expect(again.asked).toEqual(first.map((e) => e.name));
    expect(again.live?.s).toMatchObject({ files: 10, small: 0, wide: 2 });
  });

  it("10. R21 counts a platform retry too: a first try that died runs one file at a time and says `late`; two such steps make the next ten clean steps narrow (here the rest of the run), one does not; a replay rebuilds it, and a result persisted without `late` counts as before", LONGER, async () => {
    // The first attempt of each named step fails in the engine before its body runs; the platform
    // retries it with ctx.attempt 2 (as in the scan-parallel Task 4 test of a crashed scan:0).
    const crash = (names: string[]) => async (m: InstanceModifier) => {
      for (const name of names) await m.mockStepError({ name }, new Error("injected crash"), 1);
    };

    // One crashed step: it runs narrow and late; the next one is wide again.
    const oneSrc = await s3Side("late1-src");
    const oneTree = await seedFiles(oneSrc, 100, (i) => 100 + i, 10);
    const oneJob = await jobOf(oneSrc, await davSide("late1-dst"));
    watch(oneTree.sizes);
    const oneEvents = recordSteps();
    const { value: one, lines: oneLines } = await linesOf(() => runJob(oneJob, undefined, undefined, crash(["batch:0"])));
    expectSucceeded(one, 100, oneTree.bytes);
    expect(widths(oneLines)).toEqual([
      ["batch:0", 1],
      ["batch:1", 6],
    ]);
    const oneResults = firstInstance(oneEvents).filter((e): e is Extract<Asked, { kind: "do" }> => e.kind === "do");
    expect(oneResults.find((e) => e.name === "batch:0")?.result).toMatchObject({ done: false, late: true });
    expect(oneResults.find((e) => e.name === "batch:1")?.result.late).toBeUndefined();
    // Not a Workflow retry: no batch:0~2 was asked for.
    expect(oneResults.some((e) => e.name === "batch:0~2")).toBe(false);

    // Two crashed steps: both narrow and late, and batch:2 (a clean first try) is narrow too.
    __testing.reset();
    const src = await s3Side("late2-src");
    const tree = await seedFiles(src, 150, (i) => 100 + i, 10);
    const dst = await davSide("late2-dst");
    const job = await jobOf(src, dst);
    watch(tree.sizes);
    const events = recordSteps();
    const { value: done, lines } = await linesOf(() => runJob(job, undefined, undefined, crash(["batch:0", "batch:1"])));
    expectSucceeded(done, 150, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(150);
    expect(await countEntries(env.DB, job)).toBe(150);
    expect(widths(lines)).toEqual([
      ["batch:0", 1],
      ["batch:1", 1],
      ["batch:2", 2],
    ]);
    const first = firstInstance(events);
    const results = first.filter((e): e is Extract<Asked, { kind: "do" }> => e.kind === "do");
    expect(results.find((e) => e.name === "batch:0")?.result).toMatchObject({ late: true });
    expect(results.find((e) => e.name === "batch:1")?.result).toMatchObject({ late: true });
    expect(results.find((e) => e.name === "batch:2")?.result.late).toBeUndefined();

    // The replay rebuilds the count from the persisted `late`: batch:2, run for real, is narrow.
    const again = await replay(done.runId, first, { live: "batch:2" });
    expect(again.asked).toEqual(first.map((e) => e.name));
    expect(again.out).toEqual(done.outputs[0]);
    expect(again.live?.s).toMatchObject({ files: 10, small: 0, wide: 2 });

    // The same results as an earlier version persisted them (no `late`): nothing counts, so
    // batch:2 is wide, as it was before this field existed.
    const old = await replay(done.runId, first, {
      live: "batch:2",
      edit: (r) => {
        const { late: _late, ...rest } = r;
        return rest;
      },
    });
    expect(old.asked).toEqual(first.map((e) => e.name));
    expect(old.live?.s).toMatchObject({ files: 10, small: 10, wide: 6 });
  });

  // ------------------------------------------------- Task 5b (plan revision 4): R21 is reversible

  /** Runs of many batch steps (up to 2,000 files) on the fakes. */
  const LONGEST = { timeout: 900_000 };
  /** [`batch:<i>`, width] for i from `from` up to (not including) `to`. */
  const stepsOf = (from: number, to: number, width: number) =>
    Array.from({ length: to - from }, (_, k) => [`batch:${from + k}`, width]);
  /** [step, width] of the first tries (`batch:<i>`, not `batch:<i>~<a>`) that transferred files. */
  const firstTries = (lines: TimingLine[]) => widths(lines).filter(([s]) => /^batch:\d+$/.test(String(s)));
  /** The first attempt of each named step fails in the engine before its body runs; the platform retries it with ctx.attempt 2. */
  const crash = (names: string[]) => async (m: InstanceModifier) => {
    for (const name of names) await m.mockStepError({ name }, new Error("injected crash"), 1);
  };

  it("5b.1 narrowAfter: narrow once 2 of the last 10 batch steps were retried, wide again after 10 clean steps in a row; pure", () => {
    expect([RETRY_WINDOW, WIDE_RETRIES_ALLOWED, CLEAN_STEPS_TO_WIDEN]).toEqual([10, 2, 10]);
    const R = true;
    const c = (n: number): boolean[] => Array.from({ length: n }, () => false);
    const cases: [boolean[], boolean][] = [
      [[], false],
      [[R], false],
      [[R, R], true],
      [[R, ...c(8), R], true], // two within ten
      [[R, ...c(9), R], false], // eleven apart
      [[R, R, ...c(9)], true],
      [[R, R, ...c(10)], false], // recovered
      [[R, R, ...c(9), R, ...c(9)], true], // the retry while narrow started the count again
      [[R, R, ...c(9), R, ...c(10)], false],
      [[R, R, ...c(10), R], false],
      [[R, R, ...c(10), R, R], true], // narrow again after a recovery
      [c(30), false],
    ];
    const show = (flags: readonly boolean[]) => flags.map((f) => (f ? "R" : "c")).join("");
    for (const [flags, narrow] of cases) {
      const frozen = Object.freeze([...flags]);
      expect(narrowAfter(frozen), show(flags)).toBe(narrow);
      // Pure: the same list gives the same answer, and the list is left as it was.
      expect(narrowAfter(frozen), show(flags)).toBe(narrow);
      expect(frozen).toEqual(flags);
    }
  });

  it("5b.2 narrowAfter equals the fold as the plan writes it, at every prefix of 200 seeded pseudo-random lists of up to 60 flags", () => {
    // Plan Task 5b, "The fold, exactly": narrow = false; for each flag in order, append it, then:
    // if not narrow and at least WIDE_RETRIES_ALLOWED of the last RETRY_WINDOW flags are true →
    // narrow; else if narrow and at least CLEAN_STEPS_TO_WIDEN flags exist and the last
    // CLEAN_STEPS_TO_WIDEN are all false → wide.
    const fold = (flags: readonly boolean[]): boolean => {
      let narrow = false;
      const seen: boolean[] = [];
      for (const f of flags) {
        seen.push(f);
        if (!narrow && seen.slice(-RETRY_WINDOW).filter((x) => x).length >= WIDE_RETRIES_ALLOWED) narrow = true;
        else if (narrow && seen.length >= CLEAN_STEPS_TO_WIDEN && seen.slice(-CLEAN_STEPS_TO_WIDEN).every((x) => !x)) narrow = false;
      }
      return narrow;
    };
    let x = 0x5b21;
    const next = () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) / 2 ** 32;
    };
    let narrowed = 0;
    let recovered = 0;
    for (let n = 0; n < 200; n++) {
      const p = [0.05, 0.12, 0.25, 0.5][n % 4]!;
      const flags = Array.from({ length: Math.floor(next() * 61) }, () => next() < p);
      let was = false;
      for (let k = 0; k <= flags.length; k++) {
        const prefix = flags.slice(0, k);
        const want = fold(prefix);
        expect(narrowAfter(prefix), `list ${n}, first ${k} flags`).toBe(want);
        if (want) narrowed++;
        if (was && !want) recovered++;
        was = want;
      }
    }
    // The lists reach both answers, and the way back.
    expect(narrowed).toBeGreaterThan(0);
    expect(recovered).toBeGreaterThan(0);
  });

  it("countsAsRetried (plan sftp-big, Q8, M-b): a slow try's retry is not a retried step for narrowAfter; any other retry and a late attempt are", () => {
    expect(countsAsRetried({ retry: "StepTooSlow" })).toBe(false);
    expect(countsAsRetried({})).toBe(false);
    const plain: Record<string, string | number | boolean> = { done: false };
    expect(countsAsRetried(plain)).toBe(false);
    expect(countsAsRetried({ retry: "Transient" })).toBe(true);
    expect(countsAsRetried({ late: true })).toBe(true);
    expect(countsAsRetried({ retry: "StepTooSlow", late: true })).toBe(true);
  });

  it("5b.3, 5b.6 R21 comes back: batch:0 and batch:1 each retried → 2 wide for batch:2…batch:11, 6 again from batch:12; every file once; a replay over the recorded results asks the same steps and decides the same width for every batch step", LONGEST, async () => {
    const src = await s3Side("r21w-src");
    const tree = await seedFiles(src, 1000, (i) => 100 + i, 10);
    const dst = await davSide("r21w-dst");
    const job = await jobOf(src, dst);
    const seen = watch(tree.sizes, { fail: once(["batch:0", "batch:1"]) });
    const events = recordSteps();
    const { value: done, lines } = await linesOf(() => runJob(job));
    expect(widths(lines)).toEqual([
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ...stepsOf(2, 12, 2),
      ...stepsOf(12, 20, 6),
    ]);
    // Each file written once, plus the one write that threw in each of batch:0 and batch:1.
    expect(seen.writes).toHaveLength(1002);
    expectSucceeded(done, 1000, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(1000);
    expect(await countEntries(env.DB, job)).toBe(1000);
    const d = await davDump(dst);
    expect(files(d)).toHaveLength(1000);
    expect(temps(d)).toEqual([]);

    // 6. The replay: every step answers what it answered; every first try of a batch step that
    // transferred files also runs again for real (on 10 items put back), so its timing line shows
    // the `narrow` the replay rebuilt for it.
    const recorded = firstInstance(events);
    const again = await replay(done.runId, recorded, { rerun: (name, r) => /^batch:\d+$/.test(name) && r.done !== true });
    expect(again.asked).toEqual(recorded.map((e) => e.name));
    expect(again.out).toEqual(done.outputs[0]);
    expect(widths(again.lines)).toEqual(firstTries(lines));
    expect(firstTries(lines)).toHaveLength(20);
  });

  it("5b.4 platform retries count the same: two `late` steps → narrow for ten clean steps, then 6; a `late` step and a Workflow retry nine steps later → narrow; two retried steps eleven apart → never narrow", LONGEST, async () => {
    const doResults = (events: Recorded[]) => firstInstance(events).filter((e): e is Extract<Asked, { kind: "do" }> => e.kind === "do");

    // batch:0 and batch:1 crash: both run narrow and late; batch:2…batch:11 narrow; batch:12 6 again.
    const aSrc = await s3Side("late5b-a-src");
    const a = await seedFiles(aSrc, 650, (i) => 100 + i, 10);
    const aJob = await jobOf(aSrc, await davSide("late5b-a-dst"));
    watch(a.sizes);
    const aEvents = recordSteps();
    const { value: aDone, lines: aLines } = await linesOf(() => runJob(aJob, undefined, undefined, crash(["batch:0", "batch:1"])));
    expectSucceeded(aDone, 650, a.bytes);
    expect(widths(aLines)).toEqual([...stepsOf(0, 2, 1), ...stepsOf(2, 12, 2), ["batch:12", 6]]);
    const aResults = doResults(aEvents);
    expect(aResults.find((e) => e.name === "batch:0")?.result).toMatchObject({ late: true });
    expect(aResults.find((e) => e.name === "batch:1")?.result).toMatchObject({ late: true });
    for (let i = 2; i <= 12; i++) expect(aResults.find((e) => e.name === `batch:${i}`)?.result.late, `batch:${i}`).toBeUndefined();
    // Not Workflow retries: no batch:<i>~2 was asked for.
    expect(aResults.some((e) => /^batch:\d+~/.test(e.name))).toBe(false);

    // batch:0 crashes (late), batch:9 needs a Workflow retry: two within ten, so batch:10 is narrow.
    __testing.reset();
    const bSrc = await s3Side("late5b-b-src");
    const b = await seedFiles(bSrc, 550, (i) => 100 + i, 10);
    const bJob = await jobOf(bSrc, await davSide("late5b-b-dst"));
    watch(b.sizes, { fail: once(["batch:9"]) });
    const { value: bDone, lines: bLines } = await linesOf(() => runJob(bJob, undefined, undefined, crash(["batch:0"])));
    expectSucceeded(bDone, 550, b.bytes);
    expect(widths(bLines)).toEqual([["batch:0", 1], ...stepsOf(1, 10, 6), ["batch:9~2", 1], ["batch:10", 2]]);

    // batch:0 crashes (late), batch:10 needs a Workflow retry: eleven apart, so batch:11 is wide.
    __testing.reset();
    const cSrc = await s3Side("late5b-c-src");
    const cTree = await seedFiles(cSrc, 600, (i) => 100 + i, 10);
    const cJob = await jobOf(cSrc, await davSide("late5b-c-dst"));
    watch(cTree.sizes, { fail: once(["batch:10"]) });
    const { value: cDone, lines: cLines } = await linesOf(() => runJob(cJob, undefined, undefined, crash(["batch:0"])));
    expectSucceeded(cDone, 600, cTree.bytes);
    expect(widths(cLines)).toEqual([["batch:0", 1], ...stepsOf(1, 11, 6), ["batch:10~2", 1], ["batch:11", 6]]);

    // batch:0 and batch:1 crash (late), then batch:5 crashes while the instance is narrow: it would
    // have been narrow anyway, so it is not `late` and counts clean; batch:12 is 6 again, as
    // without it (review Minor 2: pins the rule that a narrow step's platform retry is clean).
    __testing.reset();
    const dSrc = await s3Side("late5b-d-src");
    const dTree = await seedFiles(dSrc, 650, (i) => 100 + i, 10);
    const dJob = await jobOf(dSrc, await davSide("late5b-d-dst"));
    watch(dTree.sizes);
    const dEvents = recordSteps();
    const { value: dDone, lines: dLines } = await linesOf(() =>
      runJob(dJob, undefined, undefined, crash(["batch:0", "batch:1", "batch:5"])),
    );
    expectSucceeded(dDone, 650, dTree.bytes);
    expect(widths(dLines)).toEqual([
      ...stepsOf(0, 2, 1),
      ...stepsOf(2, 5, 2),
      ["batch:5", 1],
      ...stepsOf(6, 12, 2),
      ["batch:12", 6],
    ]);
    const dResults = doResults(dEvents);
    expect(dResults.find((e) => e.name === "batch:0")?.result).toMatchObject({ late: true });
    expect(dResults.find((e) => e.name === "batch:1")?.result).toMatchObject({ late: true });
    const five = dResults.find((e) => e.name === "batch:5")?.result;
    expect(five).toMatchObject({ done: false });
    expect(five?.late).toBeUndefined();
    expect(dResults.some((e) => /^batch:\d+~/.test(e.name))).toBe(false);
  });

  it("5b.5 a server that fails every step run wider than 2 (and no narrow one): over 40 batch steps never more than 2 of any 12 in a row are wide; every file once", LONGEST, async () => {
    const src = await s3Side("r21s-src");
    // 16 KiB and more (16 pieces at least): a streamed write always begins before its source
    // ended, a buffered one (the small lane: the step runs wide) always after.
    const tree = await seedFiles(src, 2000, (i) => 16 * KiB + i, 10);
    const dst = await davSide("r21s-dst");
    const job = await jobOf(src, dst);
    const failed = new Set<string>();
    const seen = watch(tree.sizes, {
      // The first write of a step whose files are read whole first, i.e. a step that runs wide.
      fail: (step, whole) => {
        if (!whole || failed.has(step)) return false;
        failed.add(step);
        return true;
      },
    });
    const { value: done, lines } = await linesOf(() => runJob(job));
    expectSucceeded(done, 2000, tree.bytes);
    expect(await statusCount(done.runId, "done")).toBe(2000);
    expect(await countEntries(env.DB, job)).toBe(2000);
    const firsts = firstTries(lines);
    expect(firsts).toHaveLength(40);
    const wide = firsts.map(([, w]) => w === 6);
    for (let k = 0; k + 12 <= wide.length; k++) {
      expect(wide.slice(k, k + 12).filter((w) => w).length, `batch:${k}…batch:${k + 11}`).toBeLessThanOrEqual(2);
    }
    // Step by step: wide for two (both retried), narrow for ten clean ones, wide for two again.
    expect(firsts).toEqual(Array.from({ length: 40 }, (_, i) => [`batch:${i}`, i % 12 < 2 ? 6 : 2]));
    const wideSteps = firsts.filter(([, w]) => w === 6).map(([s]) => String(s));
    expect([...failed]).toEqual(wideSteps);
    // Each wide step was retried once, one file at a time and streamed (no write of a retry was buffered).
    expect(widths(lines).filter(([s]) => !/^batch:\d+$/.test(String(s)))).toEqual(wideSteps.map((s) => [`${s}~2`, 1]));
    expect(seen.writes.filter((w) => w.ended && !/^batch:\d+$/.test(w.step))).toEqual([]);
  });

  it("5b.7 a continuation while narrow: the next instance's first batch step is wide (its list is empty), and only its own two retried steps make it narrow", LONGER, async () => {
    const src = await s3Side("r21k-src");
    const tree = await seedFiles(src, 500, (i) => 100 + i, 10);
    const dst = await davSide("r21k-dst");
    const job = await jobOf(src, dst);
    // Instance 0 continues right after batch:4 (its step budget is lowered while batch:4 runs and
    // put back by the continuation step), while it is narrow.
    let armed = false;
    let second = false;
    const failFirst = once(["batch:0", "batch:1"]);
    const failSecond = once(["batch:1", "batch:2"]);
    watch(tree.sizes, {
      fail: (step) => (second ? failSecond(step) : failFirst(step)),
      onStep: (name) => {
        if (name === "batch:4" && !armed) {
          armed = true;
          __testing.stepsPerInstance = 1;
        }
        if (name === "continue:1") {
          __testing.stepsPerInstance = STEPS_PER_INSTANCE;
          second = true;
        }
      },
    });
    const { value: done, lines } = await linesOf(() => runJob(job));
    expectSucceeded(done, 500, tree.bytes);
    expect(done.outputs).toHaveLength(2);
    expect(done.outputs[0]).toMatchObject({ continuedAs: `${done.runId}-c1` });
    expect(widths(lines)).toEqual([
      // Instance 0: two retried steps, then narrow until it continues.
      ["batch:0", 6],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 2],
      ["batch:3", 2],
      ["batch:4", 2],
      // Instance 1: wide again; its first retried step (batch:1) leaves it wide, its second
      // (batch:2) makes it narrow.
      ["batch:0", 6],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 6],
      ["batch:2~2", 1],
      ["batch:3", 2],
      ["batch:4", 2],
    ]);
    expect(await statusCount(done.runId, "done")).toBe(500);
    expect(await countEntries(env.DB, job)).toBe(500);
  });

  // ------------------------------------------- Task 5c (plan revision 5): bytes in the timing

  it("5c.10 S3 → WebDAV, 20 small files and two of 5 MiB, concurrency 2: over the batch steps' lines src.bytes is the files' total, dst.bytes the destination's, small.bytes + large.bytes = src.bytes, file.small 20, file.large 2; the same when batch:0 is retried narrow, whose line counts only what that attempt copied; every `t` is at most 700 characters and names src.bytes, and large.bytes where a large file was copied", LONGER, async () => {
    for (const failing of [false, true]) {
      __testing.reset();
      const tag = failing ? "5c10r" : "5c10";
      const src = await s3Side(`${tag}-src`);
      const large = await seedFiles(src, 2, (i) => 5 * MiB + i, 1, "a");
      const small = await seedFiles(src, 20, smallSize, 4, "s");
      const dst = await davSide(`${tag}-dst`);
      const job = await jobOf(src, dst);
      const sizes = new Map([...large.sizes, ...small.sizes]);
      const seen = watch(sizes, failing ? { fail: once(["batch:0"]) } : {});
      const events = recordSteps();
      const { value: done, lines } = await linesOf(() => runJob(job));
      const total = large.bytes + small.bytes;
      expectSucceeded(done, 22, total);
      expect(widths(lines), tag).toEqual(failing ? [["batch:0", 6], ["batch:0~2", 1]] : [["batch:0", 6]]);

      const batchLines = lines.filter((l) => l.step.startsWith("batch:"));
      const sum = (what: string) => batchLines.reduce((n, l) => n + (l.s[what] ?? 0), 0);
      const count = (kind: string) => batchLines.reduce((n, l) => n + (l.k[kind]?.[0] ?? 0), 0);
      const held = files(await davDump(dst)).reduce((n, o) => n + o.size, 0);
      expect(held, tag).toBe(total); // a plain copy
      expect(sum("src.bytes"), tag).toBe(total);
      expect(sum("dst.bytes"), tag).toBe(held);
      expect(sum("small.bytes"), tag).toBe(small.bytes);
      expect(sum("large.bytes"), tag).toBe(large.bytes);
      expect(sum("small.bytes") + sum("large.bytes"), tag).toBe(sum("src.bytes"));
      expect(count("file.small"), tag).toBe(20);
      expect(count("file.large"), tag).toBe(2);

      if (failing) {
        // The retry took over the file whose write threw and the two large ones (a small lane that
        // throws starts no large one); its line counts those three only.
        const retried = lines.find((l) => l.step === "batch:0~2")!;
        const copied = seen.writes.filter((w) => w.step === "batch:0~2").map((w) => w.rel!);
        expect(copied).toHaveLength(3);
        expect(copied).toEqual(expect.arrayContaining(large.rels));
        const relSize = new Map([...sizes].map(([size, rel]): [string, number] => [rel, size]));
        const copiedBytes = copied.reduce((n, rel) => n + relSize.get(rel)!, 0);
        expect(retried.s["src.bytes"]).toBe(copiedBytes);
        expect(retried.s["large.bytes"]).toBe(large.bytes);
        expect((retried.k["file.small"]?.[0] ?? 0) + (retried.k["file.large"]?.[0] ?? 0)).toBe(3);
        const first = lines.find((l) => l.step === "batch:0")!;
        expect(first.s["src.bytes"]).toBe(total - copiedBytes);
        expect(first.k["file.large"]).toBeUndefined();
      }

      // The steps' own `t` strings.
      const ts: { step: string; t: string }[] = [];
      for (const e of events) {
        if (e.kind !== "do" || !e.name.startsWith("batch:")) continue;
        const t = e.result.t;
        if (typeof t === "string") ts.push({ step: e.name, t });
      }
      expect(ts.length, tag).toBeGreaterThan(0);
      for (const { step, t } of ts) {
        expect(t.length, step).toBeLessThanOrEqual(700);
        const line = lines.find((l) => l.step === step);
        if ((line?.s.files ?? 0) > 0) expect(t, step).toContain("src.bytes=");
        if ((line?.s["large.bytes"] ?? 0) > 0) expect(t, step).toContain("large.bytes=");
      }
      expect(ts.some(({ t }) => t.includes("large.bytes="))).toBe(true);
    }
  });

  it("5c.12 R21's carried cases: a `late` step and a Workflow retry in the next one narrow the step after; a step both late and retried is one flag (one such step does not narrow, two do); a first attempt that answers { bug } is pushed clean and its items fail 'internal error (TypeError)'", LONGEST, async () => {
    // batch:0 crashes (late, narrow), batch:1 needs a Workflow retry: two within ten, batch:2 narrow.
    const aSrc = await s3Side("5c12a-src");
    const a = await seedFiles(aSrc, 150, (i) => 100 + i, 10);
    const aJob = await jobOf(aSrc, await davSide("5c12a-dst"));
    watch(a.sizes, { fail: once(["batch:1"]) });
    const { value: aDone, lines: aLines } = await linesOf(() => runJob(aJob, undefined, undefined, crash(["batch:0"])));
    expectSucceeded(aDone, 150, a.bytes);
    expect(widths(aLines)).toEqual([
      ["batch:0", 1],
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 2],
    ]);

    // batch:0 crashes and its late (narrow) attempt then needs a Workflow retry: one flag, so batch:1 is wide.
    __testing.reset();
    const bSrc = await s3Side("5c12b-src");
    const b = await seedFiles(bSrc, 150, (i) => 100 + i, 10);
    const bJob = await jobOf(bSrc, await davSide("5c12b-dst"));
    watch(b.sizes, { fail: once(["batch:0"]) });
    const { value: bDone, lines: bLines } = await linesOf(() => runJob(bJob, undefined, undefined, crash(["batch:0"])));
    expectSucceeded(bDone, 150, b.bytes);
    expect(widths(bLines)).toEqual([
      ["batch:0", 1],
      ["batch:0~2", 1],
      ["batch:1", 6],
      ["batch:2", 6],
    ]);

    // Two such steps: two flags, batch:2 narrow.
    __testing.reset();
    const cSrc = await s3Side("5c12c-src");
    const c = await seedFiles(cSrc, 150, (i) => 100 + i, 10);
    const cJob = await jobOf(cSrc, await davSide("5c12c-dst"));
    watch(c.sizes, { fail: once(["batch:0", "batch:1"]) });
    const { value: cDone, lines: cLines } = await linesOf(() => runJob(cJob, undefined, undefined, crash(["batch:0", "batch:1"])));
    expectSucceeded(cDone, 150, c.bytes);
    expect(widths(cLines)).toEqual([
      ["batch:0", 1],
      ["batch:0~2", 1],
      ["batch:1", 1],
      ["batch:1~2", 1],
      ["batch:2", 2],
    ]);

    // batch:0's first attempt answers { bug } (a TypeError in the step body, after its items were
    // claimed) and batch:1 needs a Workflow retry: the bug is clean, so batch:2 is still wide.
    __testing.reset();
    const dSrc = await s3Side("5c12d-src");
    const d = await seedFiles(dSrc, 200, (i) => 100 + i, 10);
    const dJob = await jobOf(dSrc, await davSide("5c12d-dst"));
    let step = "";
    watch(d.sizes, {
      fail: once(["batch:1"]),
      onStep: (name) => {
        step = name;
      },
    });
    const watched = __testing.wrapProviders!;
    __testing.wrapProviders = async (p, runId) => {
      const w = await watched(p, runId);
      // The batch step reads the source's capabilities right after its claim (smallWidthFor).
      const buggy = new Proxy(w.src, {
        get(target, key) {
          if (key === "capabilities" && step === "batch:0") throw new TypeError("injected bug in batch:0");
          const v = Reflect.get(target, key) as unknown;
          return typeof v === "function" ? (v as (...args: unknown[]) => unknown).bind(target) : v;
        },
      });
      return { src: buggy, dst: w.dst };
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    let dDone: Finished;
    let dLines: TimingLine[];
    try {
      ({ value: dDone, lines: dLines } = await linesOf(() => runJob(dJob)));
    } finally {
      errors.mockRestore();
    }
    expect(dDone.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(dDone.run).toMatchObject({ filesDone: 150, filesFailed: 50 });
    const failed = (await itemsOf(dDone.runId)).filter((i) => i.status === "failed");
    expect(failed).toHaveLength(50);
    for (const i of failed) expect(i.error, i.path).toBe("internal error (TypeError)");
    // batch:0 answered before it counted any file (no line with `files`).
    expect(widths(dLines)).toEqual([
      ["batch:1", 6],
      ["batch:1~2", 1],
      ["batch:2", 6],
      ["batch:3", 6],
    ]);
  });
});

describe("(plan 2026-11-23 Task 4, R12) the plan phase: up to ten pages a step while it asks the destination nothing per file", () => {
  /** 1,200 files of one byte make three plan pages; the runs take a while on the fakes. */
  const WIDE = { timeout: 600_000 };
  const rels = Array.from({ length: 1200 }, (_, i) => `d${String(i % 12).padStart(2, "0")}/f${String(i).padStart(4, "0")}.txt`);
  /** Planned subrequests of `n` pages, as a plan step reports them. */
  const pagesCost = (n: number) => n * (COST.plan - BASE_COST);

  /** Seeds every file of `rels` under `base` out of band (a hundred at a time). */
  async function seed(side: S3Side, base: string): Promise<void> {
    for (let i = 0; i < rels.length; i += 100) {
      await Promise.all(rels.slice(i, i + 100).map((rel, k) => seedKey(side, `${base}/${rel}`, testBytes(1, 600 + i + k))));
    }
  }

  async function countWhere(runId: string, where: string, ...binds: unknown[]): Promise<number> {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND ${where}`)
      .bind(runId, ...binds)
      .first<{ n: number }>();
    return row!.n;
  }

  it("the constant is the plan's", () => {
    expect(PLAN_PAGES_PER_STEP).toBe(10);
  });

  it("(16) 1,200 files, the destination folder missing: one plan step of three pages and one destination request; onto a destination holding them under existing folders (no index): one page a step, every file adopted", WIDE, async () => {
    const src = await s3Side("pages-src");
    await seed(src, "in");
    const dst = await s3Side("pages-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const plans: { name: string; result: Record<string, unknown> }[] = [];
    const timed: boolean[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      if (!name.startsWith("plan:")) return;
      // The step's timing string (plan 2026-12-02 "fewer D1 writes", Task 1) is the timing test's.
      const { t, ...rest } = result;
      timed.push(typeof t === "string");
      plans.push({ name, result: rest });
    };
    const dstCalls = { list: 0, stat: 0 };
    // The transfer is not what this run is about: the source refuses its first file (a connect
    // failure no retry fixes), so the run ends at its first batch, with every decision recorded.
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        stat: async () => {
          throw connectFatal("HostKeyMismatch", "sftp connect failed");
        },
      }),
      dst: wrap(p.dst, {
        list: async (dir: string, cursor?: string) => {
          dstCalls.list++;
          return p.dst.list(dir, cursor);
        },
        stat: async (path: string) => {
          dstCalls.stat++;
          return p.dst.stat(path);
        },
      }),
    });
    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesTotal: 1200, filesSkipped: 0, filesFailed: 0 });
    expect(plans).toEqual([{ name: "plan:0", result: { done: true, subrequests: pagesCost(3) } }]);
    expect(dstCalls).toEqual({ list: 1, stat: 0 });
    expect(await countWhere(first.runId, "action = 'copy' AND dst_path = 'out/' || path")).toBe(1200);
    expect(await countWhere(first.runId, "action = 'pending'")).toBe(0);

    // The same tree already at another destination, under existing folders; a new job (no index).
    const dst2 = await s3Side("pages-dst2");
    await seed(dst2, "out");
    const job2 = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst2.id, dstPath: "out", transform: "plain" });
    plans.length = 0;
    __testing.wrapProviders = null;
    const second = await runJob(job2);
    expect(second.run).toMatchObject({
      status: "succeeded",
      filesTotal: 1200,
      filesSkipped: 1200,
      filesFailed: 0,
      bytesDone: 1200,
      bytesTotal: 1200,
    });
    // Each page asked the destination per file (a stat under a listed folder): one page a step.
    expect(plans).toEqual([
      { name: "plan:0", result: { done: false, subrequests: pagesCost(1) } },
      { name: "plan:1", result: { done: false, subrequests: pagesCost(1) } },
      { name: "plan:2", result: { done: true, subrequests: pagesCost(1) } },
    ]);
    expect(await countWhere(second.runId, "action = 'skip' AND status = 'skipped'")).toBe(1200);
    expect(await countEntries(env.DB, job2)).toBe(1200);
    expect(timed.length).toBeGreaterThan(0);
    expect(timed.every((x) => x)).toBe(true);
  });

  it("(17) a plan step that dies after its second page: plan:0~2 plans the rest, no item is planned twice, the counters equal the items", WIDE, async () => {
    const src = await s3Side("pages-retry-src");
    await seed(src, "vault");
    const dst = await s3Side("pages-retry-dst");
    // A decrypt job with encrypted names: none of these names is one, so every file is skipped in
    // the plan (goal 5) and the run ends after it (NONE_ENCRYPTED_BY_THIS_KEY), with no transfer.
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "vault",
      dstRemoteId: dst.id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const plans: string[] = [];
    __testing.onStepCost = (name) => {
      if (name.startsWith("plan:")) plans.push(name);
    };
    let pages = 0;
    let died = false;
    __testing.planStep = async (db, ...rest) => {
      pages++;
      if (pages === 3 && !died) {
        died = true;
        // The third page's batch is refused once, after its decisions were made: nothing of it is recorded.
        const dying = hookedDb(db, {
          beforeBatch: () => {
            throw new Error("D1_ERROR: Network connection lost.");
          },
        });
        return planStep(dying, ...rest);
      }
      return planStep(db, ...rest);
    };
    const sleeps = recordSleeps();
    const done = await runJob(job);
    expect(died).toBe(true);
    expect(pages).toBe(4); // three in plan:0, the last one again in plan:0~2
    expect(plans).toEqual(["plan:0", "plan:0~2"]);
    expect(sleeps.map((s) => s.name)).toEqual(["plan:0~wait1"]);
    expect(done.run).toMatchObject({
      status: "failed",
      error: NONE_ENCRYPTED_BY_THIS_KEY,
      filesTotal: 1200,
      filesSkipped: 1200,
      filesFailed: 0,
      warning: notEncryptedWarning(1200),
    });
    expect(await countWhere(done.runId, "status = 'skipped' AND error = ?", NOT_ENCRYPTED_BY_APP)).toBe(1200);
    expect(await countWhere(done.runId, "action = 'pending'")).toBe(0);
    expect(await s3Dump(dst)).toEqual({ objects: [], uploads: [] });
  });
});

// Dropbox plan Task 10 round 2 (owner decision 2026-11-30, after Gate A step 7): after the plan, a
// run with nothing to copy or delete makes one access check at its destination (`dst-check`,
// `checkAccess`), on every storage type; a refusal of the account ends the run with the reconnect
// message, anything else lets it go on.
describe("(Dropbox plan Task 10) the run's access check, on any destination", LONG, () => {
  const DST_REFUSED = "destination refused access — reconnect the remote";

  /** A plain S3 → S3 job whose first run copied its one file. */
  async function copiedOnce(label: string): Promise<{ src: S3Side; job: string }> {
    const src = await s3Side(`${label}-src`);
    await put(src, "in/a.txt", testBytes(40, 4801));
    const dst = await s3Side(`${label}-dst`);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const first = await runJob(job);
    expectSucceeded(first, 1, 40);
    return { src, job };
  }

  /**
   * Every step's destination answers `checkAccess` with `answer` (given the adapter's own
   * `checkAccess`); counts the calls.
   */
  function checkAnswers(answer: (real: () => Promise<void>) => Promise<void>): { calls: number } {
    const seen = { calls: 0 };
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        checkAccess: async () => {
          seen.calls++;
          return answer(() => p.dst.checkAccess());
        },
      }),
    });
    return seen;
  }

  it("the S3 adapter's own check: a run with nothing to copy succeeds, its figures those of an unchanged run", async () => {
    const { job } = await copiedOnce("ac-ok");
    const seen = checkAnswers((real) => real());
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 1, filesDone: 0, filesSkipped: 1, filesFailed: 0, bytesDone: 40, error: null });
    expect(seen.calls).toBe(1);
  });

  for (const [what, error] of [
    ["a 401", () => new AuthExpired("s3 ListObjectsV2 failed: HTTP 401", { status: 401 })],
    ["an account-wide 403 code (InvalidAccessKeyId)", () => new AuthExpired("s3 ListObjectsV2 failed: HTTP 403", { status: 403, code: "InvalidAccessKeyId" })],
    ["a refused login (AuthFailed, as an OAuth refresh or an SFTP password)", () => connectFatal("AuthFailed", "login failed")],
  ] as const) {
    it(`${what} at the check fails the run "${DST_REFUSED}", after one call and no retry`, async () => {
      const { job } = await copiedOnce("ac-refused");
      const sleeps = recordSleeps();
      const seen = checkAnswers(async () => {
        throw error();
      });
      const done = await runJob(job);
      expect(done.outputs).toEqual([{ status: "failed" }]);
      expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0 });
      expect(seen.calls).toBe(1);
      expect(sleeps).toEqual([]);
    });
  }

  it("a changed host key at the check fails the run with HOST_KEY_CHANGED", async () => {
    const { job } = await copiedOnce("ac-hostkey");
    checkAnswers(async () => {
      throw connectFatal("HostKeyMismatch", "sftp connect failed");
    });
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED, filesFailed: 0 });
  });

  for (const [what, error] of [
    ["a 403 about the bucket's policy (AccessDenied)", () => new AuthExpired("s3 ListObjectsV2 failed: HTTP 403", { status: 403, code: "AccessDenied" })],
    ["the remote's folder not found", () => new NotFound("webdav PROPFIND failed: HTTP 404", { status: 404 })],
    ["another refusal (Fatal)", () => new Fatal("webdav PROPFIND failed: HTTP 405", { status: 405 })],
  ] as const) {
    it(`${what} at the check says nothing about the credentials: the run goes on and succeeds`, async () => {
      const { job } = await copiedOnce("ac-other");
      const seen = checkAnswers(async () => {
        throw error();
      });
      const done = await runJob(job);
      expect(done.run.error).toBeNull();
      expect(done.outputs).toEqual([{ status: "succeeded" }]);
      expect(seen.calls).toBe(1);
    });
  }

  it("a transient error at the check is retried by the step (dst-check~2), and the run succeeds", async () => {
    const { job } = await copiedOnce("ac-transient");
    const sleeps = recordSleeps();
    let n = 0;
    const seen = checkAnswers(async () => {
      if (++n === 1) throw new Transient("s3 ListObjectsV2 failed: HTTP 503", { status: 503 });
    });
    const done = await runJob(job);
    expect(done.run.error).toBeNull();
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(seen.calls).toBe(2);
    expect(sleeps.map((s) => s.name)).toEqual(["dst-check~wait1"]);
  });

  it("a check that keeps failing (transient) does not fail the run: after its retries the run goes on", async () => {
    const { job } = await copiedOnce("ac-down");
    const seen = checkAnswers(async () => {
      throw new Transient("s3 ListObjectsV2 failed: HTTP 503", { status: 503 });
    });
    const done = await runJob(job);
    expect(done.run.error).toBeNull();
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(seen.calls).toBe(1 + RETRIES);
  });

  it("a run with a file to copy makes no check (its uploads reach the destination)", async () => {
    const { src, job } = await copiedOnce("ac-work");
    await put(src, "in/b.txt", testBytes(41, 4802));
    const seen = checkAnswers(async () => {
      throw new AuthExpired("s3 ListObjectsV2 failed: HTTP 401", { status: 401 });
    });
    const done = await runJob(job);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 1, filesFailed: 0 });
    expect(seen.calls).toBe(0);
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 7: on a job whose names cannot clash, the scan settles
// an unchanged file (no item; its index entry marked, its counts on the run).
describe("(fewer D1 writes, Task 7) the scan settles unchanged files", LONG, () => {
  /** 12 files in 4 folders under "in/" (sizes 10, 11, …). */
  const TWELVE = ["a.txt", "b.txt", "d1/c.txt", "d1/d.txt", "d1/e.txt", "d2/f.txt", "d2/g.txt", "d2/h.txt", "d2/d3/i.txt", "d2/d3/j.txt", "d2/d3/k.txt", "d2/d3/l.txt"];
  const TWELVE_BYTES = TWELVE.reduce((n, _, i) => n + 10 + i, 0);
  async function seeded(label: string): Promise<S3Side> {
    const src = await s3Side(label);
    for (const [i, rel] of TWELVE.entries()) await put(src, `in/${rel}`, testBytes(10 + i, 1500 + i));
    return src;
  }
  const marksOf = async (jobId: string, runId: string): Promise<string[]> =>
    (
      await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? AND seen_run_id = ? ORDER BY path")
        .bind(jobId, runId)
        .all<{ path: string }>()
    ).results.map((r) => r.path);
  /** What a run row says, as "today's" scan and plan would leave it (no files_unchanged, no sentinel). */
  const figures = (r: Run) => ({
    status: r.status,
    filesTotal: r.filesTotal,
    filesDone: r.filesDone,
    filesSkipped: r.filesSkipped,
    filesFailed: r.filesFailed,
    filesDeleted: r.filesDeleted,
    bytesTotal: r.bytesTotal,
    bytesDone: r.bytesDone,
    error: r.error,
    warning: r.warning,
  });
  const written = (t: unknown): number => {
    const m = typeof t === "string" ? /(?:^|;)d1\.written=(\d+)(?:;|$)/.exec(t) : null;
    return m === null ? 0 : Number(m[1]);
  };

  it("the second run of an unchanged job ends succeeded with today's figures, no item at all, and about one row written per file", async () => {
    const src = await seeded("t7-unchanged-src");
    const settling = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("t7-unchanged-s3")).id, dstPath: "out", transform: "plain" });
    // The same tree to WebDAV with plain names: names can clash. Its entries are made to look as
    // entries made before migration 0019 (no clash key stored), so its next run takes today's
    // scan and plan for every file (a row each; the scan stores the keys, Task 8).
    const today = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await davSide("t7-unchanged-dav")).id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(settling), 12, TWELVE_BYTES);
    expectSucceeded(await runJob(today), 12, TWELVE_BYTES);
    await env.DB.prepare("UPDATE index_entries SET fold = NULL WHERE job_id = ?").bind(today).run();

    // The cost of one plain row update (a column in no index), measured here.
    let w = 0;
    const metered = hookedDb(env.DB, {
      meta: (m) => {
        if (typeof m.rows_written === "number") w += m.rows_written;
      },
    });
    await metered.prepare("UPDATE index_entries SET mtime = mtime WHERE job_id = ? AND path = 'a.txt'").bind(settling).run();
    const perEntry = w;
    expect(perEntry).toBeGreaterThan(0);

    const byName = new Map<string, unknown>();
    __testing.onStepCost = (name, _cost, result) => {
      byName.set(name, result.t);
    };
    const second = await runJob(settling);
    __testing.onStepCost = null;
    const baseline = await runJob(today);

    expect(figures(second.run)).toEqual(figures(baseline.run));
    expect(figures(second.run)).toMatchObject({ status: "succeeded", filesTotal: 12, filesSkipped: 12, filesDone: 0, bytesDone: TWELVE_BYTES });
    expect(second.run).toMatchObject({ filesUnchanged: 12, mirrorState: "settled" });
    expect(baseline.run).toMatchObject({ filesUnchanged: 0, mirrorState: null });
    expect(await itemsOf(second.runId)).toEqual([]);
    expect(await itemsOf(baseline.runId)).toHaveLength(12);
    expect(await marksOf(settling, second.runId)).toEqual([...TWELVE].sort());
    expect(await marksOf(today, baseline.runId)).toEqual([]);
    // The keys are stored now: the WebDAV job's next run settles every file too (Task 8).
    const third = await runJob(today);
    expect(figures(third.run)).toEqual(figures(baseline.run));
    expect(third.run).toMatchObject({ filesUnchanged: 12, mirrorState: "settled" });
    expect(await itemsOf(third.runId)).toEqual([]);
    expect(await marksOf(today, third.runId)).toEqual([...TWELVE].sort());
    // Rows written by the run's timed steps (the meter): one mark per file plus a stated overhead
    // for 4 folders (their queue rows, the counters, the cursors, finalize's status and clean-up).
    // Loose for 12 files (a second row per file would pass); the tight pin is the scan's own test
    // (500 files: at most 500 marks plus 10, test/worker/engine/scan.test.ts).
    const total = [...byName].filter(([name]) => TIMED_STEP.test(name)).reduce((n, [, t]) => n + written(t), 0);
    expect(total).toBeGreaterThanOrEqual(12 * perEntry);
    expect(total).toBeLessThanOrEqual(12 * perEntry + 60);
  });

  it("a scan step restarted after its writes resumes with the same figures", async () => {
    const src = await seeded("t7-restart-src");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("t7-restart-dst")).id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(job), 12, TWELVE_BYTES);
    let crashed = false;
    __testing.stepBody = (name, body) => {
      if (name !== "scan:0" || crashed) return body;
      crashed = true;
      return body.then(() => {
        throw new Error("injected restart after the scan's writes");
      });
    };
    const second = await runJob(job);
    expect(crashed).toBe(true);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 12, filesSkipped: 12, filesUnchanged: 12, filesDone: 0, bytesTotal: TWELVE_BYTES, bytesDone: TWELVE_BYTES });
    expect(await itemsOf(second.runId)).toEqual([]);
    expect(await marksOf(job, second.runId)).toHaveLength(12);
  });

  it("a continuation instance that starts in the middle of the scan resumes with the same figures", async () => {
    const src = await seeded("t7-cont-scan-src");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: "in",
      dstRemoteId: (await s3Side("t7-cont-scan-dst")).id,
      dstPath: "out",
      transform: "plain",
      excludeGlob: "*.skip",
    });
    expectSucceeded(await runJob(job), 12, TWELVE_BYTES);
    // The source folder's first page also lists 2,100 names the job's globs exclude: they count
    // toward the step's 2,000 entries, so scan:0 ends before the subfolders are listed.
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string) => {
          const page = await p.src.list(dir, cursor);
          if (dir !== "in" || cursor !== undefined) return page;
          const pad = Array.from({ length: 2100 }, (_, i) => ({ path: `in/pad-${i}.skip`, size: 1, mtime: null, isDir: false, validator: null }));
          return { ...page, entries: [...page.entries, ...pad] };
        },
      }),
      dst: p.dst,
    });
    const names: string[] = [];
    __testing.onStepCost = (name) => {
      names.push(name);
    };
    __testing.stepsPerInstance = 4;
    const second = await runJob(job);
    expect(second.outputs.length).toBeGreaterThanOrEqual(2);
    // The first instance went on in a new one after scan:0, before plan-start.
    const before = names.slice(0, names.indexOf("continue:1"));
    expect(names).toContain("continue:1");
    expect(before).toContain("scan:0");
    expect(before).not.toContain("plan-start");
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 12, filesSkipped: 12, filesUnchanged: 12, bytesDone: TWELVE_BYTES, bytesTotal: TWELVE_BYTES });
    expect(await itemsOf(second.runId)).toEqual([]);
  });

  // The livelock the two continuation tests found (sandbox, d2ac8f6). An instance that resumes
  // in the plan phase with nothing left to plan ran resume, plan-start, plan:0 and dst-check,
  // counted plan:0 as progress, and continued again before transfer-start: the next instance
  // resumed in planning and did the same, for ever, whenever an instance's step limit fell there.
  // Not caused by settling (this run keeps today's scan: its entries look as entries made before
  // migration 0019, with no clash key, so every file gets a row): a plan or scan step that
  // changed nothing is no progress now, as an empty batch step already was not.
  it("(engine) a continuation instance that resumes in planning with nothing left to plan goes on to transfer-start, also on a run that keeps today's scan", async () => {
    const src = await seeded("t7-livelock-src");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await davSide("t7-livelock-dav")).id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(job), 12, TWELVE_BYTES);
    await env.DB.prepare("UPDATE index_entries SET fold = NULL WHERE job_id = ?").bind(job).run();
    const results: { name: string; result: Record<string, unknown> }[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      results.push({ name, result: { ...result } });
    };
    __testing.stepsPerInstance = 4;
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 12, filesSkipped: 12, filesUnchanged: 0, bytesDone: TWELVE_BYTES });
    expect(second.outputs.length).toBeGreaterThanOrEqual(2);
    // An instance resumed in planning, and its plan step found nothing to plan.
    expect(results.some((r) => r.name === "plan:0" && r.result.idle === true)).toBe(true);
    expect(await itemsOf(second.runId)).toHaveLength(12);
  });

  it("a continuation that resumes in planning runs plan-start again and adds nothing to bytes_done", async () => {
    const src = await seeded("t7-cont-plan-src");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("t7-cont-plan-dst")).id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(job), 12, TWELVE_BYTES);
    // Where the continuation falls depends on how many steps an instance may take: try a few,
    // until one instance ends right after plan-start (the next one then runs it again).
    let landed = false;
    for (const steps of [4, 5, 6, 7, 8]) {
      const names: string[] = [];
      __testing.onStepCost = (name) => {
        names.push(name);
      };
      __testing.stepsPerInstance = steps;
      const run = await runJob(job);
      expect(run.run, `stepsPerInstance ${steps}`).toMatchObject({
        status: "succeeded",
        filesSkipped: 12,
        filesUnchanged: 12,
        bytesTotal: TWELVE_BYTES,
        bytesDone: TWELVE_BYTES,
      });
      for (let i = 0; i < names.length; i++) {
        if (/^continue:\d+$/.test(names[i]!) && names.indexOf(names[i]!) === i && names[i - 1] === "plan-start") landed = true;
      }
      __testing.reset();
      if (landed) break;
    }
    expect(landed).toBe(true);
  });

  it("(C1) a scan attempt of a cancelled run, released while the job's next run is in its mirror phase, changes none of that run's marks; nothing but the removed file is deleted", async () => {
    const { src, dst, job } = await mirrorSetup("t7-c1", [["a.txt", 10], ["b.txt", 20], ["c.txt", 30]]);
    expectSucceeded(await runJob(job), 3, 60);
    const jobRow = (await getJob(env.DB, job))!;
    // Run 1: a scan attempt held inside its listing, as a step attempt the platform gave up on.
    const run1 = await createRun(env.DB, job, ACTOR);
    expect(await setStatus(env.DB, run1.id, "scanning")).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let listing!: () => void;
    const listed = new Promise<void>((resolve) => {
      listing = resolve;
    });
    const held = wrap(src.provider, {
      list: async (dir: string, cursor?: string) => {
        listing();
        await gate;
        return src.provider.list(dir, cursor);
      },
    });
    const late = scanStep(env.DB, run1, jobRow, held, { maxEntries: 1000 }, undefined, {
      jobId: job,
      decide: async (f, e) => f.size === e.size,
    });
    await listed;
    // Run 1 ends (its engine is gone); b goes at the source; run 2 runs, and in its mirror phase
    // run 1's attempt is released and runs to its end.
    expect(await setStatus(env.DB, run1.id, "cancelled")).toBe(true);
    await src.provider.delete("in/b.txt");
    let released = false;
    // How the late attempt ended (review M6: it must run to its end, not fail before its marks).
    let lateOutcome: unknown;
    __testing.mirrorPlanStep = async (ctx, afterId, limit) => {
      if (!released) {
        released = true;
        release();
        lateOutcome = await late.then(
          (r) => r,
          (err: unknown) => err,
        );
      }
      return mirrorPlanStep(ctx, afterId, limit);
    };
    const f2 = await runJob(job);
    expect(released).toBe(true);
    expect(lateOutcome).toMatchObject({ done: true });
    expect(f2.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesUnchanged: 2, mirrorState: "go", warning: null });
    expect(await marksOf(job, f2.runId)).toEqual(["a.txt", "c.txt"]);
    expect(await marksOf(job, run1.id)).toEqual([]);
    expect(await itemsOf(run1.id)).toEqual([]);
    expect(outNames(dst, await s3Dump(dst))).toEqual(["a.txt", "c.txt"]);
  });

  it("a file that failed is copied by the next run while the others are settled", async () => {
    const src = await seeded("t7-retry-src");
    const dst = await s3Side("t7-retry-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    await fault(S3, "PUT", dst.controlPath("out/d1/c.txt"), 401, 1);
    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, filesDone: 11 });
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 12, filesDone: 1, filesSkipped: 11, filesUnchanged: 11, filesFailed: 0 });
    expect((await itemsOf(second.runId)).map((i) => [i.path, i.status])).toEqual([["d1/c.txt", "done"]]);
    expect(await marksOf(job, second.runId)).toHaveLength(11);
  });

  it("a decrypt run of unchanged files and one stray succeeds: the settled files count as names of this key", async () => {
    const src = await s3Side("t7-dec-src");
    await put(src, "in/a.txt", testBytes(40, 1601));
    await put(src, "in/docs/b.txt", testBytes(50, 1602));
    const vault = await s3Side("t7-dec-vault");
    const enc = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
    expectSucceeded(await runJob(enc), 2, 90);
    const restore = await s3Side("t7-dec-restore");
    const dec = await createJob({ srcRemoteId: vault.id, srcPath: "vault", dstRemoteId: restore.id, dstPath: "restored", transform: "decrypt", encryptNames: true });
    const first = await runJob(dec);
    expect(first.run).toMatchObject({ status: "succeeded", filesDone: 2 });
    await put(vault, "vault/README.txt", testBytes(10, 1603));
    const second = await runJob(dec);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({
      status: "succeeded",
      error: null,
      filesTotal: 3,
      filesSkipped: 3,
      filesUnchanged: 2,
      warning: notEncryptedWarning(1),
    });
    expect((await itemsOf(second.runId)).map((i) => [i.path, i.status, i.error])).toEqual([["README.txt", "skipped", NOT_ENCRYPTED_BY_APP]]);
  });

  it("percent is 0 while the run scans (the settled files' bytes are credited when it moves to planning)", async () => {
    const src = await seeded("t7-percent-src");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: (await s3Side("t7-percent-dst")).id, dstPath: "out", transform: "plain" });
    expectSucceeded(await runJob(job), 12, TWELVE_BYTES);
    // The run as each scan step leaves it.
    const seen: Run[] = [];
    __testing.stepBody = (name, body) =>
      name.startsWith("scan:")
        ? body.then(async (r) => {
            const id = await env.DB.prepare("SELECT id FROM runs WHERE job_id = ? AND status = 'scanning'").bind(job).first<string>("id");
            if (id !== null) seen.push((await getRun(env.DB, id))!);
            return r;
          })
        : body;
    const second = await runJob(job);
    expect(seen.length).toBeGreaterThan(0);
    for (const r of seen) {
      expect(r).toMatchObject({ status: "scanning", bytesDone: 0 });
      expect(percentOf(r)).toBe(0);
    }
    expect(seen.at(-1)).toMatchObject({ filesUnchanged: 12, bytesTotal: TWELVE_BYTES });
    expect(second.run).toMatchObject({ status: "succeeded", bytesDone: TWELVE_BYTES });
    expect(percentOf(second.run)).toBe(100);
  });
});

describe("(speed-v01, Task 3) the WebDAV probe at transfer-start, and a new file's MOVE with Overwrite: F", LONG, () => {
  /** One request a run's destination adapter sent: method, the last segment of its path and of its Destination, Overwrite. */
  interface DavSent {
    method: string;
    name: string;
    to: string | null;
    overwrite: string | null;
  }

  /** Records every request the destination providers of every step send (their `send`, as `countDstRequests`). */
  function davSends(): DavSent[] {
    const sent: DavSent[] = [];
    const last = (u: string) => decodeURIComponent(new URL(u).pathname).replace(/\/$/, "").split("/").pop()!;
    __testing.wrapProviders = (p) => {
      const q = p.dst as unknown as { send: unknown };
      const send = q.send;
      if (typeof send !== "function") throw new Error("davSends: the adapter has no send");
      q.send = (r: Request): Promise<Response> => {
        const dest = r.headers.get("destination");
        sent.push({ method: r.method, name: last(r.url), to: dest === null ? null : last(dest), overwrite: r.headers.get("overwrite") });
        return (send as (r: Request) => Promise<Response>)(r);
      };
      return p;
    };
    return sent;
  }
  /** The probe's MOVEs (their Destination is a temp name) and the files' own (onto their names). */
  const probeMoves = (sent: DavSent[]) => sent.filter((s) => s.method === "MOVE" && s.to !== null && isTempName(s.to));
  const fileMoves = (sent: DavSent[]) => sent.filter((s) => s.method === "MOVE" && s.to !== null && !isTempName(s.to));

  /**
   * Every result `transfer-start` answered (copied), and the subrequests it was counted at, in
   * order. A replayed step reports its cached result again: compare the first, or as a set.
   */
  function startResults(): { results: Record<string, unknown>[]; counted: number[] } {
    const seen = { results: [] as Record<string, unknown>[], counted: [] as number[] };
    __testing.onStepCost = (name, cost, result) => {
      if (name !== "transfer-start") return;
      seen.results.push({ ...result });
      seen.counted.push(cost);
    };
    return seen;
  }

  it("15. S3 → WebDAV on a conforming server: transfer-start answers moveF true with its estimate; every new file is moved with Overwrite: F; no temp name is left", async () => {
    const src = await s3Side("t3-15-src");
    const rels = ["a.txt", "d/b.txt", "d/e/c.txt"];
    for (const [i, rel] of rels.entries()) await put(src, `in/${rel}`, testBytes(50 + i, 900 + i));
    const dst = await davSide("t3-15-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out/sub", transform: "plain" });
    const starts = startResults();
    const sent = davSends();
    const done = await runJob(job);
    expectSucceeded(done, 3, 50 + 51 + 52);
    // 2 (status, item read) + 11 (the probe's requests) + 6 (resends) + 2 × 2 (the folder's levels).
    expect(starts.results[0]).toEqual({ ok: true, moveF: true, subrequests: 23 });
    expect(starts.counted[0]).toBe(BASE_COST + 23);
    expect(probeMoves(sent).map((s) => s.overwrite)).toEqual(["F", "F"]);
    expect(fileMoves(sent).map((s) => [s.to, s.overwrite]).sort()).toEqual([
      ["a.txt", "F"],
      ["b.txt", "F"],
      ["c.txt", "F"],
    ]);
    for (const [i, rel] of rels.entries()) {
      expect(await digest(await readAll(dst.provider, `out/sub/${rel}`)), rel).toBe(await digest(testBytes(50 + i, 900 + i)));
    }
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("15a. a run with nothing to copy: no probe, transfer-start answers { ok: true } and does not create the destination folder", async () => {
    const src = await davSide("t3-15a-src");
    await src.provider.mkdirs("nothing");
    const dst = await davSide("t3-15a-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "nothing", dstRemoteId: dst.id, dstPath: "never/made", transform: "plain" });
    const starts = startResults();
    const sent = davSends();
    const done = await runJob(job);
    expectSucceeded(done, 0, 0);
    expect(starts.results[0]).toEqual({ ok: true });
    expect(starts.counted[0]).toBe(COST.other);
    expect(sent.filter((s) => isTempName(s.name) || (s.to !== null && isTempName(s.to)))).toEqual([]);
    expect(sent.filter((s) => ["MKCOL", "PUT", "MOVE", "DELETE"].includes(s.method))).toEqual([]);
    expect(await dst.provider.stat("never")).toBeNull();
  });

  /**
   * Run 1 copies `a/b`; then the source gets a file `a` beside the folder `a/` and run 2 copies it:
   * a new file (no index entry) whose name is a folder at the destination. With `ignores`, the
   * destination server ignores Overwrite (the fake's switch for this remote's folder).
   */
  async function fileOntoFolder(label: string, ignores: boolean) {
    const src = await s3Side(`${label}-src`);
    const inner = testBytes(11, 951);
    await put(src, "in/a/b", inner);
    const dst = await davSide(`${label}-dst`);
    if (ignores) await control(DAV, "__config", { pathPrefix: dst.controlPath(""), ignoreOverwrite: true });
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const starts = startResults();
    const sent = davSends();
    const first = await runJob(job);
    expectSucceeded(first, 1, 11);
    await put(src, "in/a", testBytes(10, 950));
    const second = await runJob(job);
    return { dst, inner, starts, sent, second };
  }

  it("16. a server that ignores Overwrite: moveF false; no file's MOVE carries F; the new file `a` fails as a folder in the way, `a/b` keeps its content", async () => {
    const { dst, inner, starts, sent, second } = await fileOntoFolder("t3-16", true);
    expect(starts.results.length).toBeGreaterThanOrEqual(2); // both runs probed (each had a file to copy)
    expect(new Set(starts.results.map((r) => r.moveF))).toEqual(new Set([false]));
    expect(fileMoves(sent).filter((s) => s.overwrite === "F")).toEqual([]);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect((await itemsOf(second.runId)).find((i) => i.path === "a")).toMatchObject({ status: "failed", error: IN_THE_WAY });
    expect(await digest(await readAll(dst.provider, "out/a/b"))).toBe(await digest(inner));
    expect(await dst.provider.stat("out/a")).toMatchObject({ isDir: true });
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("17. the same on a conforming server (moveF true): `a`'s MOVE with F is refused (412), the folder found, no MOVE with T sent for it; `a/b` keeps its content", async () => {
    const { dst, inner, starts, sent, second } = await fileOntoFolder("t3-17", false);
    expect(starts.results.length).toBeGreaterThanOrEqual(2);
    expect(new Set(starts.results.map((r) => r.moveF))).toEqual(new Set([true]));
    expect(fileMoves(sent).map((s) => [s.to, s.overwrite])).toEqual([
      ["b", "F"], // run 1: a/b, new
      ["a", "F"], // run 2: a, refused; no "T" follows
    ]);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect((await itemsOf(second.runId)).find((i) => i.path === "a")).toMatchObject({ status: "failed", error: IN_THE_WAY });
    expect(await digest(await readAll(dst.provider, "out/a/b"))).toBe(await digest(inner));
    expect(await dst.provider.stat("out/a")).toMatchObject({ isDir: true });
    expect(temps(await davDump(dst))).toEqual([]);
  });

  it("18. a persisted transfer-start result without moveF ({ ok: true }, as an older build answered): no file's MOVE carries F", async () => {
    const src = await s3Side("t3-18-src");
    for (const [i, rel] of ["x.txt", "y/z.txt"].entries()) await put(src, `in/${rel}`, testBytes(40 + i, 960 + i));
    const dst = await davSide("t3-18-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    __testing.stepBody = (name, body) => (name === "transfer-start" ? body.then(() => ({ ok: true })) : body);
    const sent = davSends();
    const done = await runJob(job);
    expectSucceeded(done, 2, 81);
    expect(fileMoves(sent).map((s) => s.overwrite)).toEqual(["T", "T"]);
  });

  it("18a. a continuation instance probes again, and its own batches move new files with F", { timeout: 300_000 }, async () => {
    const src = await s3Side("t3-18a-src");
    const n = 60;
    for (let i = 0; i < n; i++) await put(src, `in/f${String(i).padStart(2, "0")}.txt`, testBytes(20, 970 + i));
    const dst = await davSide("t3-18a-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const sent = davSends();
    // Instance 0 continues right after batch:0 (its step budget lowered while batch:0 is counted,
    // put back by the continuation step), so batch:0 of the next instance moves the last 10 files.
    let armed = false;
    const results: string[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      if (name === "transfer-start") results.push(JSON.stringify(result));
      if (name === "batch:0" && !armed) {
        armed = true;
        __testing.stepsPerInstance = 1;
      }
      if (name === "continue:1") __testing.stepsPerInstance = STEPS_PER_INSTANCE;
    };
    const done = await runJob(job);
    expectSucceeded(done, n, 20 * n);
    expect(done.outputs).toHaveLength(2);
    // Two probes (two MOVEs each), one per instance.
    expect(probeMoves(sent)).toHaveLength(4);
    expect(new Set(results)).toEqual(new Set([JSON.stringify({ ok: true, moveF: true, subrequests: 2 + 11 + 6 + 2 })]));
    expect(fileMoves(sent)).toHaveLength(n);
    expect(fileMoves(sent).every((s) => s.overwrite === "F")).toBe(true);
  });

  it("19. the probe's temp names appear in no log line and no step result; transfer-start's result holds ok, moveF and subrequests only", async () => {
    const src = await s3Side("t3-19-src");
    await put(src, "in/p.txt", testBytes(30, 990));
    const dst = await davSide("t3-19-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const results: string[] = [];
    let start: Record<string, unknown> | null = null;
    __testing.onStepCost = (name, _cost, result) => {
      results.push(JSON.stringify(result));
      if (name === "transfer-start") start = { ...result };
    };
    const sent = davSends();
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    const spies = [
      vi.spyOn(console, "log").mockImplementation(capture),
      vi.spyOn(console, "warn").mockImplementation(capture),
      vi.spyOn(console, "error").mockImplementation(capture),
      vi.spyOn(console, "info").mockImplementation(capture),
      vi.spyOn(console, "debug").mockImplementation(capture),
    ];
    let done: Finished;
    try {
      done = await runJob(job);
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expectSucceeded(done, 1, 30);
    const names = probeMoves(sent).flatMap((s) => [s.name, s.to!]);
    expect(names).toHaveLength(4);
    expect(Object.keys(start ?? {}).sort()).toEqual(["moveF", "ok", "subrequests"]);
    for (const text of [...lines, ...results]) {
      expect(text).not.toContain(".ecs-tmp-");
      expect(text).not.toContain(dst.root);
      for (const name of names) expect(text).not.toContain(name.slice(".ecs-tmp-".length));
    }
  });
});

// Plan 2026-11-29-pcloud-api, 10.7 (R26, I2, m2, m5): the part watch through the Workflow. The
// source crawls (never sends a byte of a part) on every try it is asked to, and the part watch's
// clock and timers are the test's: a timer moves the clock by its delay and fires a moment later,
// so each slow try gets its verdict at once.
describe("(10.7) a part that crawls ends in minutes, with a text", LONG, () => {
  const ONE_MBIT = { bytesPerSecond: 125_000, floorMs: 300_000 };

  /**
   * The step clock and the part watch's timers: every timer moves the clock by its delay. With
   * `stalling`, a timer fires only while it answers true (the source is stalling); otherwise it is
   * kept and never fires (`clear` still removes it), so a try that runs is never judged on a clock
   * that moved while its bytes were still on their way.
   */
  function instantWatch(stalling: () => boolean = () => true, start = 50_000_000): { now: () => number } {
    let now = start;
    const clock = () => now;
    __testing.wholeStepClock = clock;
    __testing.partWatchTimers = {
      set: (fn, ms) =>
        setTimeout(() => {
          if (!stalling()) return;
          now += ms;
          fn();
        }, 100),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    return { now: clock };
  }

  /** A part's range read (not a decrypt header's) that never sends a byte, while `stall()` says so. */
  function stalling(p: Provider, stall: () => boolean): Provider {
    return wrap(p, {
      read: async (path: string, range?: { start: number; end: number }, opts?: ReadOptions) => {
        if (range === undefined || (range.start === 0 && range.end <= HEADER_LENGTH) || !stall()) return p.read(path, range, opts);
        return new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) }, { highWaterMark: 0 });
      },
    });
  }

  /** A part's range read that sends its bytes (zeros) at once: a fast source. */
  function zeros(p: Provider): Provider {
    return wrap(p, {
      read: async (path: string, range?: { start: number; end: number }, opts?: ReadOptions) => {
        if (range === undefined || (range.start === 0 && range.end <= HEADER_LENGTH)) return p.read(path, range, opts);
        let left = range.end - range.start;
        return new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (left <= 0) return controller.close();
              const n = Math.min(MiB, left);
              left -= n;
              controller.enqueue(new Uint8Array(n));
            },
          },
          { highWaterMark: 0 },
        );
      },
    });
  }

  /** A destination that takes one piece of a part and then nothing (its deadline: 1 Mbit/s, 5 minutes). */
  function takingOnePiece(p: Provider): Provider {
    return wrap(p, {
      capabilities: { ...p.capabilities, uploadDeadline: ONE_MBIT },
      uploadPart: async (_s: UploadSession, _n: number, body: ReadableStream<Uint8Array>) => {
        const reader = body.getReader();
        try {
          await reader.read();
          await reader.closed;
        } catch {
          throw new Transient("s3 UploadPart failed: network error");
        }
        throw new Error("the test's destination saw the body end");
      },
    });
  }

  /** Records the options of every part try, then runs the real transferPart (or `before` first). */
  function recordParts(before?: (n: number) => void): TransferPartOptions[] {
    const tries: TransferPartOptions[] = [];
    __testing.transferPart = async (ctx, item, k, opts) => {
      tries.push({ ...opts });
      before?.(tries.length);
      return transferPart(ctx, item, k, opts);
    };
    return tries;
  }

  const slowFailsOf = (tries: TransferPartOptions[]) => tries.map((t) => t.slowFails === true);

  it("the constants: three slow tries; the part budgets under the step's hour, the failing try's under the other", () => {
    expect(SLOW_PART_TRIES).toBe(3);
    expect(STEP_CONFIG.timeout).toBe("1 hour");
    expect(PART_STEP_BUDGET_MIN).toBeLessThan(60);
    expect(PART_STEP_BUDGET_FAIL_MIN).toBeLessThan(PART_STEP_BUDGET_MIN);
  });

  async function slowJob(label: string, transform: "plain" | "encrypt" | "decrypt") {
    const src = await s3Side(`${label}-src`);
    const plain = testBytes(17 * MiB, 9100 + label.length);
    if (transform === "decrypt") {
      const { subkeys } = await getAppKeys(env);
      const plan = await prepareFile(subkeys, { plaintextSize: plain.length });
      await put(src, "in/big.bin", new Uint8Array(await new Response(streamOf(plain).pipeThrough(encryptFile(plan))).arrayBuffer()));
    } else {
      await put(src, "in/big.bin", plain);
    }
    const dst = await s3Side(`${label}-dst`);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform, encryptNames: false, partSizeMib: 16 });
    return { src, dst, job };
  }

  for (const transform of ["plain", "decrypt", "encrypt"] as const) {
    it(`${transform}${transform === "encrypt" ? " from a source that can be re-sealed (S3)" : ""}: try 1 answers retry SourceTooSlow and the step sleeps 10 s, try 2 the same and 20 s, try 3 fails the item partTooSlow("source"); the upload aborted; three tries, no restart`, async () => {
      instantWatch();
      const { dst, job } = await slowJob(`slow-${transform}`, transform);
      __testing.wrapProviders = (p) => ({ src: stalling(p.src, () => true), dst: p.dst });
      const tries = recordParts();
      const sleeps = recordSleeps();
      const done = await runJob(job);
      const hash = await pathHash("big.bin");
      expect(slowFailsOf(tries)).toEqual([false, false, true]);
      expect(sleeps.filter((s) => s.name.startsWith(`part:${hash}:`))).toEqual([
        { name: `part:${hash}:g0:0~wait1`, ms: 10_000 },
        { name: `part:${hash}:g0:0~wait2`, ms: 20_000 },
      ]);
      expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
      expect(done.run).toMatchObject({ filesTotal: 1, filesDone: 0, filesFailed: 1, bytesDone: 0 });
      const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
      expect(big).toMatchObject({ status: "failed", error: partTooSlow("source"), sessionSealed: null, attempts: 0 });
      expect((await s3Dump(dst)).uploads).toEqual([]);
    });
  }

  it("encrypt from a source that cannot be re-sealed: verdict 1, the retry starts the file over; verdict 2 in the second generation, the retry starts it over; verdict 3 in the third fails the item partTooSlow(\"source\"), not UPLOAD_KEPT_RESTARTING, after 3 generations, not 10", async () => {
    instantWatch();
    const { dst, job } = await slowJob("slow-noreseal", "encrypt");
    const begun: number[] = [];
    __testing.wrapProviders = (p) => ({
      src: stalling(wrap(p.src, { capabilities: notAtomic(p.src.capabilities) }), () => true),
      dst: wrap(p.dst, {
        beginUpload: async (...args: Parameters<Provider["beginUpload"]>) => {
          begun.push(1);
          return p.dst.beginUpload(...args);
        },
      }),
    });
    const tries = recordParts();
    const done = await runJob(job);
    // Generation 0: the verdict, then its retry restarts; generation 1 the same (that retry already
    // passes slowFails); generation 2's first try fails the item.
    expect(slowFailsOf(tries)).toEqual([false, false, false, true, true]);
    expect(begun).toHaveLength(3);
    expect(MAX_RESTARTS_NO_RESEAL).toBe(10);
    const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
    expect(big).toMatchObject({ status: "failed", error: partTooSlow("source"), sessionSealed: null, attempts: 2 });
    expect(big!.error).not.toBe(UPLOAD_KEPT_RESTARTING);
    expect((await s3Dump(dst)).uploads).toEqual([]);
  });

  it("a part that is slow once and then runs: the item is done, and its row shows nothing of the slow try", async () => {
    // The first part read stalls; the watch fires only for the try whose read stalled.
    let stalls = 1;
    let stallingNow = false;
    instantWatch(() => stallingNow);
    const { dst, job } = await slowJob("slow-once", "plain");
    __testing.wrapProviders = (p) => ({
      src: stalling(p.src, () => {
        stallingNow = stalls-- > 0;
        return stallingNow;
      }),
      dst: p.dst,
    });
    const tries = recordParts(() => {
      stallingNow = false;
    });
    const done = await runJob(job);
    expect(slowFailsOf(tries)).toEqual([false, false, false]); // part 0 twice, then part 1
    expectSucceeded(done, 1, 17 * MiB);
    expect((await itemsOf(done.runId))[0]).toMatchObject({ status: "done", error: null, attempts: 0, sessionSealed: null });
    expect(await digest(await readAll(dst.provider, "out/big.bin"))).toBe(await digest(testBytes(17 * MiB, 9100 + "slow-once".length)));
  });

  for (const side of ["source", "destination"] as const) {
    it(`(m2) { exhausted: "${side === "source" ? "SourceTooSlow" : "DestinationTooSlow"}" } in one instance: tries 1 to 4 meet another Transient, tries 5 and 6 are slow; try 6 answers retry, and the item reads partTooSlow("${side}"), never stillFailing`, async () => {
      instantWatch();
      const { job } = await slowJob(`slow-exhausted-${side}`, "plain");
      __testing.wrapProviders = (p) =>
        side === "source" ? { src: stalling(p.src, () => true), dst: p.dst } : { src: zeros(p.src), dst: takingOnePiece(p.dst) };
      const tries: TransferPartOptions[] = [];
      __testing.transferPart = async (ctx, item, k, opts) => {
        tries.push({ ...opts });
        if (tries.length <= 4) throw new Transient("s3 UploadPart failed: HTTP 503", { status: 503, code: "Busy" });
        return transferPart(ctx, item, k, opts);
      };
      const sleeps = recordSleeps();
      const done = await runJob(job);
      expect(tries).toHaveLength(RETRIES + 1);
      // The count is 1 before try 6, and the last try never passes slowFails.
      expect(slowFailsOf(tries)).toEqual([false, false, false, false, false, false]);
      const hash = await pathHash("big.bin");
      expect(sleeps.filter((s) => s.name.startsWith(`part:${hash}:`))).toHaveLength(RETRIES);
      const big = (await itemsOf(done.runId)).find((i) => i.path === "big.bin");
      expect(big).toMatchObject({ status: "failed", error: partTooSlow(side), sessionSealed: null });
      expect(big!.error).not.toBe(stillFailing(side === "source" ? "SourceTooSlow" : "DestinationTooSlow"));
    });
  }

  it("(m5) the part step reads its clock before the run is loaded and the providers are built: with an enter that moves the clock 3 minutes, D is the step's start + 58 minutes, not 61", async () => {
    let now = 70_000_000;
    const clock = () => now;
    __testing.wholeStepClock = clock;
    const src = await s3Side("m5-src");
    const bytes = testBytes(17 * MiB, 9200);
    await put(src, "in/big.bin", bytes);
    const dst = await s3Side("m5-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain", partSizeMib: 16 });
    // Every step's enter (contextFor builds the providers) takes 3 minutes of the clock.
    __testing.wrapProviders = (p) => {
      now += 3 * 60_000;
      return p;
    };
    const seen: { opts: TransferPartOptions; at: number }[] = [];
    __testing.transferPart = async (ctx, item, k, opts) => {
      seen.push({ opts: { ...opts }, at: now });
      return transferPart(ctx, item, k, opts);
    };
    const done = await runJob(job);
    expectSucceeded(done, 1, bytes.length);
    expect(seen).toHaveLength(2);
    for (const { opts, at } of seen) {
      expect(opts.now).toBe(clock);
      expect(opts.stepStartedAt).toBe(at - 3 * 60_000);
      // The watch's step deadline: 55 minutes after the part began, 58 after the step's start.
      expect(opts.stepStartedAt! + PART_STEP_BUDGET_MIN * 60_000).toBe(at + 55 * 60_000);
      expect(opts.slowFails).toBeUndefined();
    }
  });
});
