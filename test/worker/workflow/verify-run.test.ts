// Plan 3D Task 7: verify runs in the TransferRun Workflow. Each test backs a small tree up with an
// ordinary run ("Run now" through the API), then starts a verify run of the job (createRun with
// `verify`, then the run's Workflow instance) and drives every instance to its end with
// `introspectWorkflow` (sleeps and retry delays disabled).
//
// The routed fakes are singletons shared by every test file: this file only uses the bucket
// "t3d7-verify" and the folder "/dav/t3d7-verify/", each test under its own fresh prefix, and
// resets only those. Provider answers a fake cannot give (a connect failure, an error on one
// object only) are injected through `__testing.wrapVerifyDst`, which sees the destination's
// provider after the step tracked it and before it is made read-only. Test seams are reset after
// every test.
import { createDecryptStream } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { cancelRun, createRun, getRun, type Run, type VerifyMode } from "../../../src/db/runs.js";
import { listFindings, parseVerifyState, type Finding } from "../../../src/db/verify.js";
import { listVersions } from "../../../src/db/versions.js";
import { TOO_MANY_FINDINGS, VERIFY_KEPT_FAILING, VERIFY_OBJECT_COST } from "../../../src/engine/verify.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import {
  AuthExpired,
  Fatal,
  Transient,
  connectFatal,
  type Entry,
  type Provider,
  type ReadOptions,
} from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import {
  BASE_COST,
  COST,
  HOST_KEY_CHANGED,
  VERIFY_ACCESS_REFUSED,
  VERIFY_NOTHING_READ,
  __testing,
} from "../../../src/workflows/transfer-run.js";
import { ACTOR, api } from "../api/jobs-helpers.js";
import { readOnlyGuard } from "../engine/helpers.js";

const BUCKET = "t3d7-verify";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const DAV_ROOT = "/dav/t3d7-verify/";
const noSleep = { sleep: async () => {} };
const DST_REFUSED = "destination refused access — reconnect the remote";
const LONG = { timeout: 120_000 };

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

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
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

// ------------------------------------------------------------------------------------ remotes

interface Side {
  kind: "s3" | "webdav";
  id: string;
  /** A provider of the test's own, on the same storage (to seed and to damage objects). */
  provider: Provider;
  /** The control-endpoint path of `rel` ("/<bucket>/<prefix>/<rel>" or "/dav/…/<rel>"). */
  controlPath(rel: string): string;
}

async function createRemote(type: "s3" | "webdav", config: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique(`t3d7 ${type}`), type, config });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

async function s3Side(label: string): Promise<Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t3d7-AK",
    secretAccessKey: "t3d7-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: false,
  };
  const id = await createRemote("s3", config);
  const provider = createS3Provider(config, { retry: noSleep });
  return { kind: "s3", id, provider, controlPath: (rel) => `/${BUCKET}/${prefix}/${rel}` };
}

async function davSide(label: string): Promise<Side> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`t3d7-verify/${root}`);
  const baseUrl = `${DAV}${DAV_ROOT}${root}/`;
  const id = await createRemote("webdav", { baseUrl, ...creds });
  const provider = createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep });
  return { kind: "webdav", id, provider, controlPath: (rel) => `${DAV_ROOT}${root}/${rel}` };
}

async function put(side: Side, rel: string, bytes: Uint8Array): Promise<void> {
  if (rel.includes("/")) await side.provider.mkdirs(rel.slice(0, rel.lastIndexOf("/")));
  await side.provider.write(rel, streamOf(bytes), bytes.length);
}

async function fault(origin: string, method: string, pathPrefix: string, status: number, count: number): Promise<void> {
  await control(origin, "__fault", { method, pathPrefix, status, count });
}

async function dump(side: Side): Promise<unknown> {
  const r = await fetch(`${side.kind === "s3" ? S3 : DAV}/__dump?prefix=${encodeURIComponent(side.controlPath(""))}`);
  return r.json();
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

/** Wraps the destination of every verify step with `stat` replaced; counts the providers built. */
function onStat(stat: (path: string, next: () => Promise<Entry | null>, build: number) => Promise<Entry | null>): { builds: () => number } {
  let builds = 0;
  __testing.wrapVerifyDst = (p) => {
    const build = ++builds;
    return wrap(p, { stat: (path: string) => stat(path, () => p.stat(path), build) });
  };
  return { builds: () => builds };
}

/** Counts every provider pair a transfer-run context builds (contextFor): a verify run must build none. */
function countTransferContexts(): () => number {
  let n = 0;
  __testing.wrapProviders = (p) => {
    n++;
    return p;
  };
  return () => n;
}

const transient503 = () => new Transient("s3 HeadObject failed: HTTP 503", { status: 503 });

// ------------------------------------------------------------------------------------ runs

/** The instance's output, copied: the RPC result it came in is disposed (workerd warns otherwise). */
async function outputOf(instance: { getOutput(): Promise<unknown> }): Promise<{ status: string; continuedAs?: string }> {
  const raw = (await instance.getOutput()) as { status: string; continuedAs?: string };
  const out = { ...raw };
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined) (raw as unknown as Record<symbol, (() => void) | undefined>)[dispose]?.();
  return out;
}

interface Finished {
  runId: string;
  run: Run;
  outputs: { status: string; continuedAs?: string }[];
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

/** A verify run of `jobId`; `beforeInstance` runs between creating the run and its instance. */
const verifyRun = (
  jobId: string,
  opts: { mode?: VerifyMode; versions?: boolean; beforeInstance?: (runId: string) => Promise<void> } = {},
) =>
  drive(async () => {
    const run = await createRun(env.DB, jobId, ACTOR, "manual", {
      verify: { mode: opts.mode ?? "quick", versions: opts.versions ?? true },
    });
    await opts.beforeInstance?.(run.id);
    await env.TRANSFER_RUN.create({ id: run.id, params: { runId: run.id } });
    return run.id;
  });

interface Step {
  name: string;
  cost: number;
  result: Record<string, unknown>;
}

/** Records every step attempt (name, counted cost, result) from now on. */
function recordSteps(): Step[] {
  const steps: Step[] = [];
  __testing.onStepCost = (name, cost, result) => steps.push({ name, cost, result: { ...result } });
  return steps;
}

/** Records every retry sleep the Workflow asks for. */
function recordSleeps(): string[] {
  const sleeps: string[] = [];
  __testing.onSleep = (name) => sleeps.push(name);
  return sleeps;
}

const namesOf = (steps: Step[]) => [...new Set(steps.map((s) => s.name))];

/** The step names a verify run may use, and nothing else. */
const VERIFY_STEP = /^(start|resume|verify-start|verify:\d+(~\d+)?|verify-finish|continue:\d+|fail-run(~\d+)?)$/;

const findingsOf = async (runId: string): Promise<Finding[]> => (await listFindings(env.DB, runId, { limit: 100 })).items;

/** A tree of `files` under the source's "in/", backed up (encrypt, names kept) to the destination's "out/". */
async function backedUp(
  label: string,
  files: readonly (readonly [string, number])[],
  opts: { dst?: "s3" | "webdav"; job?: Record<string, unknown> } = {},
): Promise<{ src: Side; dst: Side; job: string }> {
  const src = await s3Side(`${label}-src`);
  for (const [i, [rel, size]] of files.entries()) await put(src, `in/${rel}`, testBytes(size, 7000 + i));
  const dst = opts.dst === "webdav" ? await davSide(`${label}-dst`) : await s3Side(`${label}-dst`);
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: unique("t3d7 job"),
    kind: "backup",
    concurrency: 2,
    srcRemoteId: src.id,
    srcPath: "in",
    dstRemoteId: dst.id,
    dstPath: "out",
    transform: "encrypt",
    encryptNames: false,
    ...opts.job,
  });
  expect(res.status, res.text).toBe(201);
  const job = res.json.id;
  const b = await transferRun(job);
  expect(b.run.status, b.run.error ?? "").toBe("succeeded");
  return { src, dst, job };
}

const THREE: readonly (readonly [string, number])[] = [
  ["a.txt", 1000],
  ["b.bin", 2000],
  ["docs/c.txt", 300],
];

/** Breaks the source remote's stored credentials: any code that opens it fails. */
async function breakRemote(id: string): Promise<void> {
  await env.DB.prepare("UPDATE remotes SET config_sealed = 'not-a-sealed-config' WHERE id = ?").bind(id).run();
}

// ------------------------------------------------------------------------------------ tests

describe("verify runs: the flow", LONG, () => {
  it("a verify run of a clean backup ends succeeded; the recorded step names are start, verify-start, verify:*, verify-finish and nothing else", async () => {
    const { job } = await backedUp("clean", THREE);
    const contexts = countTransferContexts();
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "succeeded" }]);
    expect(done.run).toMatchObject({
      kind: "verify",
      verifyMode: "quick",
      status: "succeeded",
      filesTotal: 3,
      filesDone: 3,
      filesFailed: 0,
      filesSkipped: 0,
      error: null,
      warning: null,
    });
    expect(done.run.startedAt).not.toBeNull();
    expect(done.run.endedAt).not.toBeNull();
    const names = namesOf(steps);
    expect(names[0]).toBe("start");
    expect(names[1]).toBe("verify-start");
    expect(names.at(-1)).toBe("verify-finish");
    expect(names.slice(2, -1).length).toBeGreaterThanOrEqual(1);
    for (const n of names.slice(2, -1)) expect(n).toMatch(/^verify:\d+$/);
    expect(await findingsOf(done.runId)).toEqual([]);
    expect(contexts()).toBe(0);
  });

  it("the destination's fake saw only HEAD/GET/list requests during the run (S3 and WebDAV dumps unchanged byte for byte)", async () => {
    for (const kind of ["s3", "webdav"] as const) {
      const { dst, job } = await backedUp(`ro-${kind}`, THREE, { dst: kind });
      const before = await dump(dst);
      const mutations: string[] = [];
      const called = new Set<string>();
      __testing.wrapVerifyDst = (p) => {
        const guarded = readOnlyGuard(p);
        return new Proxy(guarded.provider, {
          get(target, key) {
            const v = Reflect.get(target, key) as unknown;
            if (typeof v !== "function") return v;
            return (...args: unknown[]) => {
              called.add(String(key));
              const r = (v as (...a: unknown[]) => unknown).apply(target, args);
              mutations.push(...guarded.mutations.splice(0));
              return r;
            };
          },
        });
      };
      const done = await verifyRun(job, { mode: "full" });
      expect(done.run, kind).toMatchObject({ status: "succeeded", filesDone: 3, filesFailed: 0, filesSkipped: 0 });
      expect(done.run.bytesDone).toBe(done.run.bytesTotal);
      expect(mutations, kind).toEqual([]);
      for (const m of called) expect(["stat", "read", "list"], kind).toContain(m);
      expect(await dump(dst), kind).toEqual(before);
      __testing.reset();
    }
  });

  it("a corrupted object ends the run succeeded_with_errors with one finding and files_failed 1", async () => {
    const { dst, job } = await backedUp("corrupt", THREE);
    const stored = new Uint8Array(await new Response(await dst.provider.read("out/b.bin")).arrayBuffer());
    stored[500] = stored[500]! ^ 0x01; // inside the first chunk: its tag no longer verifies
    await dst.provider.write("out/b.bin", streamOf(stored), stored.length);
    const done = await verifyRun(job, { mode: "full" });
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 2, filesFailed: 1, filesSkipped: 0 });
    expect(await findingsOf(done.runId)).toEqual([{ path: "b.bin", versionAt: 0, size: stored.length, code: "corrupt" }]);
  });

  it("a verify run with stepsPerInstance 3 continues in fresh instances and counts every object exactly once", async () => {
    const files = [1, 2, 3, 4, 5].map((i) => [`f${i}.txt`, 100 + i] as const);
    const { job } = await backedUp("cont", files);
    const contexts = countTransferContexts();
    __testing.stepsPerInstance = 3;
    __testing.verifyLimits = { quickPage: 2 };
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(done.outputs.length).toBeGreaterThanOrEqual(3);
    done.outputs.slice(0, -1).forEach((o, n) => {
      expect(o.continuedAs).toBe(`${done.runId}-c${n + 1}`);
    });
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded" });
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 5, filesDone: 5, filesFailed: 0, filesSkipped: 0 });
    for (const n of namesOf(steps)) expect(n).toMatch(VERIFY_STEP);
    expect(namesOf(steps)).toContain("resume");
    expect(contexts()).toBe(0);
  });

  it("a verify step that fails transiently is retried with backoff and counts once", async () => {
    const { job } = await backedUp("retry", THREE);
    // Every object of the first verify:0 attempt (the second provider built: verify-start builds the first).
    onStat(async (_path, next, build) => {
      if (build === 2) throw transient503();
      return next();
    });
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(sleeps).toEqual(["verify:0~wait1"]);
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 3, filesFailed: 0, filesSkipped: 0 });
    expect(await findingsOf(done.runId)).toEqual([]);
  });

  it("a destination that keeps answering 503 ends the run failed 'the verify step kept failing', with no object reported as damaged (files_failed 0)", async () => {
    const files = [1, 2, 3, 4].map((i) => [`g${i}.txt`, 50 + i] as const);
    const { job } = await backedUp("down", files);
    __testing.verifyLimits = { quickPage: 2 };
    onStat(async () => {
      throw transient503();
    });
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: VERIFY_KEPT_FAILING, filesFailed: 0, filesDone: 0 });
    for (const f of await findingsOf(done.runId)) expect(f.code).toBe("unreadable");
  });

  it("refused destination credentials end the run failed with the reconnect message", async () => {
    const { dst, job } = await backedUp("refused", THREE, { dst: "webdav" });
    await fault(DAV, "*", dst.controlPath(""), 401, 1000);
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0, filesSkipped: 0 });
    expect(sleeps).toEqual([]);
    expect(await findingsOf(done.runId)).toEqual([]);
  });

  it("(controller note) a page refused object by object (HTTP 403 without an account-wide code) ends the run with VERIFY_ACCESS_REFUSED; a 403 that refuses the account's key says reconnect", async () => {
    expect(VERIFY_ACCESS_REFUSED).toBe("the destination refused access to the objects being checked (HTTP 403)");
    const { dst, job } = await backedUp("objects-403", THREE);
    await fault(S3, "HEAD", dst.controlPath("out/"), 403, 1000);
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: VERIFY_ACCESS_REFUSED, filesFailed: 0, filesSkipped: 0 });
    expect(sleeps).toEqual([]);

    onStat(async () => {
      throw new AuthExpired("s3 HeadObject failed: HTTP 403 (InvalidAccessKeyId)", { status: 403, code: "InvalidAccessKeyId" });
    });
    const again = await verifyRun(job);
    expect(again.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesFailed: 0, filesSkipped: 0 });
  });
});

describe("verify runs: cancel", LONG, () => {
  it("cancelling a verify run ends it cancelled, with no provider call after the cancel and no cancel-sweep step", async () => {
    const { job } = await backedUp("cancel", THREE);
    __testing.verifyLimits = { quickPage: 1 };
    const contexts = countTransferContexts();
    let builds = 0;
    let cancelled = false;
    let callsAfterCancel = 0;
    __testing.wrapVerifyDst = (p, runId) => {
      builds++;
      return wrap(p, {
        stat: async (path: string) => {
          if (cancelled) callsAfterCancel++;
          return p.stat(path);
        },
        list: (path: string, cursor?: string) => {
          if (cancelled) callsAfterCancel++;
          return p.list(path, cursor);
        },
        // The user cancels as the first object's header comes back.
        read: async (path: string, range?: { start: number; end: number }, opts?: ReadOptions) => {
          if (cancelled) callsAfterCancel++;
          const body = await p.read(path, range, opts);
          if (!cancelled) {
            cancelled = true;
            expect((await cancelRun(env.DB, runId, ACTOR)).status).toBe("cancelling");
          }
          return body;
        },
      });
    };
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(cancelled).toBe(true);
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run.status).toBe("cancelled");
    expect(callsAfterCancel).toBe(0);
    expect(builds).toBe(2); // verify-start and verify:0; the next step stops before it builds one
    const names = namesOf(steps);
    expect(names).not.toContain("cancel-sweep:0");
    for (const n of names) expect(n).toMatch(VERIFY_STEP);
    expect(contexts()).toBe(0);
  });

  it("a verify run cancelled while still queued: its instance runs start only, ends cancelled, makes no provider call and runs no cancel-sweep", async () => {
    const { job } = await backedUp("queued", THREE);
    const contexts = countTransferContexts();
    let builds = 0;
    __testing.wrapVerifyDst = (p) => {
      builds++;
      return p;
    };
    const steps = recordSteps();
    const done = await verifyRun(job, {
      beforeInstance: async (runId) => {
        expect((await cancelRun(env.DB, runId, ACTOR)).status).toBe("cancelling");
      },
    });
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run).toMatchObject({ status: "cancelled", startedAt: null, filesTotal: 0, filesDone: 0 });
    expect(done.run.endedAt).not.toBeNull();
    expect(steps.map((s) => s.name)).toEqual(["start"]);
    expect(builds).toBe(0);
    expect(contexts()).toBe(0);
  });
});

describe("verify runs: the source is never opened", LONG, () => {
  it("a verify run works when the source remote's credentials cannot be opened", async () => {
    const { src, job } = await backedUp("nosrc", THREE);
    await breakRemote(src.id);
    const done = await verifyRun(job, { mode: "full" });
    expect(done.run).toMatchObject({ status: "succeeded", filesDone: 3, filesFailed: 0, filesSkipped: 0, error: null });
  });

  it("a verify run with a broken source remote and stepsPerInstance 3 continues through resume and continue:<n> and finishes", async () => {
    const files = [1, 2, 3, 4, 5].map((i) => [`h${i}.txt`, 200 + i] as const);
    const { src, job } = await backedUp("nosrc-cont", files);
    await breakRemote(src.id);
    __testing.stepsPerInstance = 3;
    __testing.verifyLimits = { quickPage: 2 };
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(done.outputs.length).toBeGreaterThanOrEqual(3);
    expect(done.outputs.at(-1)).toEqual({ status: "succeeded" });
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 5, filesDone: 5 });
    const names = namesOf(steps);
    expect(names).toContain("resume");
    expect(names).toContain("continue:1");
    for (const n of names) expect(n).toMatch(VERIFY_STEP);
  });

  it("a verify run that fails (destination credentials refused) records the failure through fail-run without opening the source and without any abort or delete", async () => {
    const { dst, job } = await backedUp("failrun", THREE);
    const before = await dump(dst);
    const contexts = countTransferContexts();
    const mutations: string[] = [];
    __testing.wrapVerifyDst = (p) => {
      const guarded = readOnlyGuard(p);
      return wrap(guarded.provider, {
        stat: async () => {
          mutations.push(...guarded.mutations);
          throw connectFatal("AuthFailed", "login refused");
        },
      });
    };
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesFailed: 0 });
    expect(namesOf(steps)).toContain("fail-run");
    expect(contexts()).toBe(0);
    expect(mutations).toEqual([]);
    expect(await dump(dst)).toEqual(before);
  });
});

describe("verify runs: unreadable objects and outages", LONG, () => {
  it("one object that answers 503 on every attempt is retried, then recorded 'not verified' on the last attempt, and the run ends succeeded_with_errors", async () => {
    const { job } = await backedUp("one-bad", [
      ["a.txt", 10],
      ["bad.bin", 20],
      ["c.txt", 30],
    ]);
    __testing.verifyLimits = { quickPage: 1 };
    onStat(async (path, next) => {
      if (path === "out/bad.bin") throw transient503();
      return next();
    });
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 2, filesFailed: 0, filesSkipped: 1 });
    expect(sleeps).toHaveLength(5);
    const page = /^(verify:\d+)~wait1$/.exec(sleeps[0]!)?.[1];
    expect(page).toBeDefined();
    expect(sleeps).toEqual([1, 2, 3, 4, 5].map((a) => `${page}~wait${a}`));
    expect(await findingsOf(done.runId)).toEqual([{ path: "bad.bin", versionAt: 0, size: expect.any(Number), code: "unreadable" }]);
  });

  it("(fix round 1, controller ruling) a destination that keeps answering 503 on one default page fails the run 'nothing was verified'; its findings stay, all unreadable", async () => {
    expect(VERIFY_NOTHING_READ).toBe("the destination could not be read: nothing was verified");
    const { job } = await backedUp("unread", THREE);
    onStat(async () => {
      throw transient503();
    });
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: VERIFY_NOTHING_READ, filesDone: 0, filesFailed: 0, filesSkipped: 3 });
    const findings = await findingsOf(done.runId);
    expect(findings).toHaveLength(3);
    for (const f of findings) expect(f.code).toBe("unreadable");
  });

  it("(fix round 1) the only object answering a permanent error of its own is not an outage: the run ends succeeded_with_errors", async () => {
    const { job } = await backedUp("one-permanent", [["only.txt", 10]]);
    onStat(async () => {
      throw new Fatal("s3 HeadObject failed: HTTP 400", { status: 400 });
    });
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 0, filesSkipped: 1, error: null });
    expect(sleeps).toEqual([]);
    expect((await findingsOf(done.runId)).map((f) => f.code)).toEqual(["unreadable"]);
  });

  it("two pages in a row that stay unreadable end the run failed 'the verify step kept failing'", async () => {
    const { job } = await backedUp("two-bad", [
      ["x1.txt", 10],
      ["x2.txt", 20],
      ["x3.txt", 30],
    ]);
    __testing.verifyLimits = { quickPage: 1 };
    const statted = new Set<string>();
    onStat(async (path) => {
      statted.add(path);
      throw transient503();
    });
    const done = await verifyRun(job);
    expect(done.outputs).toEqual([{ status: "failed" }]);
    expect(done.run).toMatchObject({ status: "failed", error: VERIFY_KEPT_FAILING, filesDone: 0, filesFailed: 0, filesSkipped: 2 });
    expect(statted.size).toBe(2); // the third object is never tried
    expect((await findingsOf(done.runId)).map((f) => f.code)).toEqual(["unreadable", "unreadable"]);
  });

  it("a destination error made by connectFatal('AuthFailed') ends the run failed 'destination refused access — reconnect the remote' with no finding and files_failed 0; one made with 'HostKeyMismatch' ends it with HOST_KEY_CHANGED", async () => {
    const { job } = await backedUp("connect", THREE);
    for (const [code, error] of [
      ["AuthFailed", DST_REFUSED],
      ["HostKeyMismatch", HOST_KEY_CHANGED],
    ] as const) {
      onStat(async () => {
        throw connectFatal(code, "connect failed");
      });
      const sleeps = recordSleeps();
      const done = await verifyRun(job);
      expect(done.outputs, code).toEqual([{ status: "failed" }]);
      expect(done.run, code).toMatchObject({ status: "failed", error, filesDone: 0, filesFailed: 0, filesSkipped: 0 });
      expect(sleeps, code).toEqual([]);
      expect(await findingsOf(done.runId), code).toEqual([]);
    }
  });

  it("the fail-run of a verify run that met a connect failure builds no provider (the destination is not dialled again)", async () => {
    const { job } = await backedUp("connect-failrun", THREE);
    const contexts = countTransferContexts();
    const counter = onStat(async () => {
      throw connectFatal("HostKeyMismatch", "host key changed");
    });
    const builtBy: Record<string, number> = {};
    __testing.onStepCost = (name) => {
      builtBy[name] = counter.builds();
    };
    const done = await verifyRun(job);
    expect(done.run).toMatchObject({ status: "failed", error: HOST_KEY_CHANGED });
    expect(builtBy["verify:0"]).toBe(2); // verify-start and verify:0
    expect(builtBy["fail-run"]).toBe(2);
    expect(contexts()).toBe(0);
  });
});

describe("verify runs: the warning for more than 1,000 problems", LONG, () => {
  /** Counts 1001 problems before the run starts (as if more were found than stored). */
  const manyProblems = (runId: string) =>
    env.DB.prepare("UPDATE runs SET files_skipped = 1001 WHERE id = ?").bind(runId).run().then(() => {});

  it("(fix round 1) a run that counted more problems than it stores ends succeeded_with_errors with TOO_MANY_FINDINGS", async () => {
    const { job } = await backedUp("many", THREE);
    const done = await verifyRun(job, { beforeInstance: manyProblems });
    expect(done.outputs).toEqual([{ status: "succeeded_with_errors" }]);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 3, filesSkipped: 1001, warning: TOO_MANY_FINDINGS });
  });

  it("(fix round 1) a cancel that lands in the finishing step wins: the run ends cancelled and the warning stays null", async () => {
    const { job } = await backedUp("many-cancel", THREE);
    let cancelled = false;
    __testing.wrapVerifyDst = async (p, runId) => {
      // The step that builds a provider once the position is done is verify-finish.
      const run = await getRun(env.DB, runId);
      if (!cancelled && run !== null && parseVerifyState(run.verifyState).phase === "done") {
        cancelled = true;
        expect((await cancelRun(env.DB, runId, ACTOR)).status).toBe("cancelling");
      }
      return p;
    };
    const steps = recordSteps();
    const done = await verifyRun(job, { beforeInstance: manyProblems });
    expect(cancelled).toBe(true);
    expect(steps.at(-1)?.name).toBe("verify-finish");
    expect(done.outputs).toEqual([{ status: "cancelled" }]);
    expect(done.run).toMatchObject({ status: "cancelled", warning: null });
  });
});

describe("verify runs: seams", LONG, () => {
  it("a transfer run after a verify run runs its janitor as before and finds nothing to clean", async () => {
    const { src, job } = await backedUp("janitor", THREE);
    const verified = await verifyRun(job);
    expect(verified.run.status).toBe("succeeded");
    await put(src, "in/new.txt", testBytes(77, 7700));
    const steps = recordSteps();
    const next = await transferRun(job);
    expect(next.run).toMatchObject({ kind: "transfer", status: "succeeded", filesDone: 1 });
    expect(steps.find((s) => s.name === "janitor")?.result).toEqual({ cleaned: 0 });
    expect(namesOf(steps)).toContain("scan:0");
    expect(await getRun(env.DB, verified.runId)).toEqual(verified.run);
  });

  it("no step result of a verify run contains a path, a validator or a key", async () => {
    const { src, dst, job } = await backedUp("results", THREE, { job: { keepVersions: 1 } });
    // A previous version (so the versions phase runs too) and a finding, so that a path, a
    // version's name or a validator would each have a chance to leak.
    await put(src, "in/a.txt", testBytes(1100, 7100));
    expect((await transferRun(job)).run.status).toBe("succeeded");
    const stored = new Uint8Array(await new Response(await dst.provider.read("out/a.txt")).arrayBuffer());
    stored[200] = stored[200]! ^ 0x80;
    await dst.provider.write("out/a.txt", streamOf(stored), stored.length);
    const etags = ((await dump(dst)) as { objects: { etag: string | null }[] }).objects
      .map((o) => (o.etag ?? "").replace(/"/g, ""))
      .filter((e) => e !== "");
    const steps = recordSteps();
    const done = await verifyRun(job, { mode: "full" });
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 3, filesFailed: 1 });
    const ALLOWED_KEYS = new Set(["phase", "kind", "files", "done", "failed", "subrequests", "final", "retry", "after"]);
    const ALLOWED_STRINGS = new Set(["transferring", "verify", "succeeded_with_errors"]);
    for (const s of steps) {
      for (const [k, v] of Object.entries(s.result)) {
        expect(ALLOWED_KEYS.has(k), `${s.name}: ${k}`).toBe(true);
        if (typeof v === "string") expect(ALLOWED_STRINGS.has(v), `${s.name}: ${k}=${v}`).toBe(true);
        else expect(["number", "boolean"]).toContain(typeof v);
      }
    }
    const text = JSON.stringify(steps.map((s) => s.result));
    for (const secret of ["a.txt", "b.bin", "c.txt", ".ecs-versions", "out/", BUCKET, ...etags]) expect(text).not.toContain(secret);
  });

  it("the provider a verify step builds is closed when the step ends, also when the step fails (a provider with close(), through wrapVerifyDst; the test fails when enterVerify's track is removed)", async () => {
    const { job } = await backedUp("close", THREE);
    let built = 0;
    const closed = new Set<Provider>();
    __testing.wrapVerifyDst = (p) => {
      const build = ++built;
      // The provider providerFor returned (enterVerify tracked it before this hook ran): given a
      // close() here, the step's scope closes it when the step settles.
      (p as { close?: () => Promise<void> }).close = async () => {
        closed.add(p);
      };
      // The first verify:0 attempt fails (every object 503).
      return build === 2
        ? wrap(p, {
            stat: async () => {
              throw transient503();
            },
          })
        : p;
    };
    const sleeps = recordSleeps();
    const done = await verifyRun(job);
    expect(done.run.status).toBe("succeeded");
    expect(sleeps).toEqual(["verify:0~wait1"]);
    expect(built).toBeGreaterThanOrEqual(4); // verify-start, verify:0, verify:0~2, verify-finish
    expect(closed.size).toBe(built);
  });

  it("a step that answers counts the subrequests it reports (onStepCost), a step that failed counts COST.verify", async () => {
    const { job } = await backedUp("cost", THREE);
    expect(COST.verify).toBe(BASE_COST + 10 * 200 + 8);
    onStat(async (_path, next, build) => {
      if (build === 2) throw transient503();
      return next();
    });
    const steps = recordSteps();
    const done = await verifyRun(job);
    expect(done.run.status).toBe("succeeded");
    const cost = (name: string) => steps.find((s) => s.name === name)?.cost;
    expect(cost("verify:0")).toBe(COST.verify); // answered { retry }: no count of its own
    expect(steps.find((s) => s.name === "verify:0~2")?.result).toMatchObject({ subrequests: 3 * VERIFY_OBJECT_COST });
    expect(cost("verify:0~2")).toBe(BASE_COST + 3 * VERIFY_OBJECT_COST);
    expect(cost("verify-start")).toBe(COST.verify);
  });
});

// ------------------------------------------------------------------------------------ repair

/** The plaintext of the encrypted file at `path`, through `p` (fails on any damage). */
async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  // Settled together: a stream that fails rejects both, and neither is left unhandled.
  const [bytes] = await Promise.all([new Response((await p.read(path)).pipeThrough(d)).arrayBuffer(), d.done]);
  return new Uint8Array(bytes);
}

const bytesAt = async (p: Provider, path: string): Promise<Uint8Array> =>
  new Uint8Array(await new Response(await p.read(path)).arrayBuffer());

/** Every index entry of the job: its path → its `repair` column. */
const repairOf = async (jobId: string): Promise<Record<string, number>> =>
  Object.fromEntries(
    (
      await env.DB.prepare("SELECT path, repair FROM index_entries WHERE job_id = ? ORDER BY path")
        .bind(jobId)
        .all<{ path: string; repair: number }>()
    ).results.map((r) => [r.path, r.repair]),
  );

/** A run's items: path → "action/status". */
const itemsOf = async (runId: string): Promise<Record<string, string>> =>
  Object.fromEntries(
    (
      await env.DB.prepare("SELECT path, action, status FROM run_items WHERE run_id = ?")
        .bind(runId)
        .all<{ path: string; action: string; status: string }>()
    ).results.map((r) => [r.path, `${r.action}/${r.status}`]),
  );

/** The paths of the job's index entries the run marked as unchanged (settled by its scan, no item), sorted. */
const settledBy = async (jobId: string, runId: string): Promise<string[]> =>
  (
    await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? AND seen_run_id = ? ORDER BY path")
      .bind(jobId, runId)
      .all<{ path: string }>()
  ).results.map((r) => r.path);

/** Flips one bit of the stored object at `rel` (inside its first chunk), keeping its size; answers the damaged bytes. */
async function damage(side: Side, rel: string): Promise<Uint8Array> {
  const stored = await bytesAt(side.provider, rel);
  stored[500] = stored[500]! ^ 0x01;
  await side.provider.write(rel, streamOf(stored), stored.length);
  return stored;
}

describe("verify runs: the next backup repairs what a verify run found", LONG, () => {
  it("a copy damaged at the destination is found by a full verify, copied again by the next backup, and the verify after that is clean", async () => {
    const { dst, job } = await backedUp("repair", THREE);
    const damaged = await damage(dst, "out/b.bin");

    const found = await verifyRun(job, { mode: "full" });
    expect(found.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 2, filesFailed: 1, filesSkipped: 0 });
    expect(await findingsOf(found.runId)).toEqual([{ path: "b.bin", versionAt: 0, size: damaged.length, code: "corrupt" }]);
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 1, "docs/c.txt": 0 });

    const repaired = await transferRun(job);
    expect(repaired.run).toMatchObject({ kind: "transfer", status: "succeeded", filesDone: 1, filesSkipped: 2, filesFailed: 0 });
    // The unchanged files are settled by the scan (plan 2026-12-02 "fewer D1 writes"); the flagged
    // one is not (a flagged entry is never settled): it is the run's one item.
    expect(await itemsOf(repaired.runId)).toEqual({ "b.bin": "copy/done" });
    expect(await settledBy(job, repaired.runId)).toEqual(["a.txt", "docs/c.txt"]);
    expect(await decryptAll(dst.provider, "out/b.bin")).toEqual(testBytes(2000, 7001));
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 0, "docs/c.txt": 0 });

    const clean = await verifyRun(job, { mode: "full" });
    expect(clean.run).toMatchObject({ status: "succeeded", filesTotal: 3, filesDone: 3, filesFailed: 0, filesSkipped: 0 });
    expect(await findingsOf(clean.runId)).toEqual([]);
  });

  it("a copy deleted at the destination is copied again after a quick verify", async () => {
    const { dst, job } = await backedUp("repair-missing", THREE);
    await dst.provider.delete("out/a.txt");

    const found = await verifyRun(job);
    expect(found.run).toMatchObject({ verifyMode: "quick", status: "succeeded_with_errors", filesDone: 2, filesFailed: 1 });
    const findings = await findingsOf(found.runId);
    expect(findings).toEqual([expect.objectContaining({ path: "a.txt", versionAt: 0, code: "missing" })]);
    expect(await repairOf(job)).toEqual({ "a.txt": 1, "b.bin": 0, "docs/c.txt": 0 });

    const repaired = await transferRun(job);
    expect(repaired.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 2, filesFailed: 0 });
    expect(await itemsOf(repaired.runId)).toEqual({ "a.txt": "copy/done" });
    expect(await settledBy(job, repaired.runId)).toEqual(["b.bin", "docs/c.txt"]);
    expect(await decryptAll(dst.provider, "out/a.txt")).toEqual(testBytes(1000, 7000));
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 0, "docs/c.txt": 0 });

    const clean = await verifyRun(job);
    expect(clean.run).toMatchObject({ status: "succeeded", filesDone: 3, filesFailed: 0 });
    expect(await findingsOf(clean.runId)).toEqual([]);
  });

  it("(review M2) on a job that keeps previous versions, a missing copy is copied again with no version (nothing to keep)", async () => {
    const { dst, job } = await backedUp("repair-missing-versions", THREE, { job: { keepVersions: 2 } });
    await dst.provider.delete("out/a.txt");

    const found = await verifyRun(job, { versions: false });
    expect(await findingsOf(found.runId)).toEqual([expect.objectContaining({ path: "a.txt", versionAt: 0, code: "missing" })]);
    expect(await repairOf(job)).toEqual({ "a.txt": 1, "b.bin": 0, "docs/c.txt": 0 });

    const repaired = await transferRun(job);
    expect(repaired.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 2, filesFailed: 0 });
    expect(await itemsOf(repaired.runId)).toEqual({ "a.txt": "copy/done" });
    expect(await settledBy(job, repaired.runId)).toEqual(["b.bin", "docs/c.txt"]);
    for (const path of ["a.txt", "b.bin", "docs/c.txt"]) expect(await listVersions(env.DB, job, path), path).toEqual([]);
    expect(await decryptAll(dst.provider, "out/a.txt")).toEqual(testBytes(1000, 7000));
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 0, "docs/c.txt": 0 });
  });

  it("(review M2) on an atomic-move destination (WebDAV) keeping versions, the repaired entry is written again with the flag 0", async () => {
    const { dst, job } = await backedUp("repair-dav", THREE, { dst: "webdav", job: { keepVersions: 1 } });
    const damaged = await damage(dst, "out/b.bin");

    const found = await verifyRun(job, { mode: "full", versions: false });
    expect(await findingsOf(found.runId)).toEqual([{ path: "b.bin", versionAt: 0, size: damaged.length, code: "corrupt" }]);
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 1, "docs/c.txt": 0 });

    // The move keeps the damaged copy as a version and deletes the entry; the copy inserts it again.
    // Plain names on WebDAV can clash: the scan settles a.txt and docs/c.txt all the same (each
    // entry stores its clash key and shares it with no other; plan 2026-12-02, Task 8).
    const repaired = await transferRun(job);
    expect(repaired.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 2, filesFailed: 0 });
    expect(await itemsOf(repaired.runId)).toEqual({ "b.bin": "copy/done" });
    expect(await settledBy(job, repaired.runId)).toEqual(["a.txt", "docs/c.txt"]);
    const versions = await listVersions(env.DB, job, "b.bin");
    expect(versions).toMatchObject([{ reason: "replaced", dstPath: "out/b.bin" }]);
    expect(await bytesAt(dst.provider, versions[0]!.versionPath)).toEqual(damaged);
    const row = await env.DB.prepare("SELECT repair, last_run_id FROM index_entries WHERE job_id = ? AND path = 'b.bin'")
      .bind(job)
      .first<{ repair: number; last_run_id: string }>();
    expect(row).toEqual({ repair: 0, last_run_id: repaired.runId });
    expect(await decryptAll(dst.provider, "out/b.bin")).toEqual(testBytes(2000, 7001));
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 0, "docs/c.txt": 0 });

    const clean = await verifyRun(job, { mode: "full", versions: false });
    expect(clean.run).toMatchObject({ status: "succeeded", filesDone: 3, filesFailed: 0 });
  });

  it("on a job that keeps previous versions, the damaged copy replaced by the repair is kept as a previous version", async () => {
    // OWNER QUESTION 1, option A: the repair copy is an ordinary overwrite.
    const { dst, job } = await backedUp("repair-versions", THREE, { job: { keepVersions: 2 } });
    expect(await listVersions(env.DB, job, "b.bin")).toEqual([]);
    const damaged = await damage(dst, "out/b.bin");

    const found = await verifyRun(job, { mode: "full", versions: false });
    expect(found.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 1, "docs/c.txt": 0 });

    const repaired = await transferRun(job);
    expect(repaired.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 2, filesFailed: 0 });
    const versions = await listVersions(env.DB, job, "b.bin");
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ reason: "replaced", dstPath: "out/b.bin", size: damaged.length });
    expect(await bytesAt(dst.provider, versions[0]!.versionPath)).toEqual(damaged);
    expect(await decryptAll(dst.provider, "out/b.bin")).toEqual(testBytes(2000, 7001));
    expect(await repairOf(job)).toEqual({ "a.txt": 0, "b.bin": 0, "docs/c.txt": 0 });
    for (const other of ["a.txt", "docs/c.txt"]) expect(await listVersions(env.DB, job, other), other).toEqual([]);
  });
});
