// Plan 3D Task 3: the verify engine (src/engine/verify.ts). Every destination here is a private S3
// or WebDAV fake of this isolate wrapped in `readOnlyGuard` (any mutating call fails the test's
// `mutations` check) and then in `readOnly()`, as the Workflow hands it over. Answers specific to
// one provider type (Drive's error codes and exported documents, a connect failure, a provider
// without ranged reads) are injected by a thin wrapper over the fake's provider (`hooks`); the
// real adapters are covered by test/worker/all-providers-read.test.ts.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  chunkCiphertextOffset,
  deriveSubkeys,
  encryptFile,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import { upsertEntry, upsertEntryStmt } from "../../../src/db/index-entries.js";
import type { Job } from "../../../src/db/jobs.js";
import { createRun, getRun, setStatus, type VerifyMode } from "../../../src/db/runs.js";
import {
  NOT_VERIFIED_CODES,
  VERIFY_MAX_FINDINGS,
  countFindings,
  listFindings,
  parseVerifyState,
  type Finding,
  type VerifyState,
} from "../../../src/db/verify.js";
import { insertVersionStmt } from "../../../src/db/versions.js";
import { DbError } from "../../../src/engine/errors.js";
import {
  FINDING_TEXT,
  NOT_VERIFIED,
  OBJECT_ERROR_CODES,
  VERIFY_FULL_BYTES,
  VERIFY_FULL_FILES,
  VERIFY_MAX_EXHAUSTED,
  VERIFY_OBJECT_COST,
  VERIFY_PART_BYTES,
  VERIFY_QUICK_PAGE,
  VERIFY_RANGE_COST,
  checkObject,
  verifyStart,
  verifyStep,
  type VerifyCtx,
  type VerifyLimits,
} from "../../../src/engine/verify.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { createPcloudProvider } from "../../../src/providers/pcloud.js";
import { readOnly } from "../../../src/providers/read-only.js";
import { PCLOUD_FAKE_USERID, createFakePcloud } from "../../fakes/fake-pcloud.js";
import {
  AuthExpired,
  Fatal,
  RateLimited,
  Transient,
  connectFatal,
  type Entry,
  type Provider,
} from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { ACTOR } from "../api/jobs-helpers.js";
import { privateS3, privateWebdav, readOnlyGuard, storedJob } from "./helpers.js";

/** Chunk size of the test files: small, so a few hundred bytes make many chunks. */
const CHUNK = 64;
/** A plaintext of 647 bytes in 64-byte chunks: 11 chunks, 919 stored bytes. */
const LARGE_PLAIN = 647;
const LARGE_STORED = 96 + LARGE_PLAIN + 11 * 16;
/** Three chunks of 64 + 16 bytes per range: ranges [0,3) [3,6) [6,9) [9,11). */
const PART = { partBytes: 240 } satisfies Partial<VerifyLimits>;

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

async function seal(subkeys: Subkeys, plain: Uint8Array, chunkSize = CHUNK): Promise<Uint8Array> {
  const plan = await prepareFile(subkeys, { plaintextSize: plain.length, chunkSize });
  return new Uint8Array(await new Response(streamOf(plain).pipeThrough(encryptFile(plan))).arrayBuffer());
}

type Range = { start: number; end: number };

/**
 * A body that sends the first `keep` bytes of `bytes`, then breaks (as a dropped connection does,
 * with the runtime's own error, whose text may quote a URL) or ends cleanly.
 */
function cutBody(bytes: Uint8Array, keep: number, end: "break" | "close"): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(bytes.slice(0, keep));
        return;
      }
      if (end === "break") controller.error(new TypeError("Network connection lost: https://host.example/secret"));
      else controller.close();
    },
  });
}

/** Provider answers a test injects; `next` is the fake's own answer. */
interface Hooks {
  stat?: (path: string, next: () => Promise<Entry | null>) => Promise<Entry | null>;
  read?: (path: string, range: Range | undefined, next: () => Promise<ReadableStream<Uint8Array>>) => Promise<ReadableStream<Uint8Array>>;
  rangeRead?: boolean;
}

interface Call {
  op: "stat" | "read";
  path: string;
  range?: Range;
}

interface Stored {
  path: string;
  dstPath: string;
  bytes: Uint8Array;
  plain: Uint8Array;
}

type Answer = Awaited<ReturnType<typeof verifyStep>>;

let seq = 0;

async function setup(
  opts: { transform?: "encrypt" | "plain"; mode?: VerifyMode; versions?: boolean; dav?: boolean; concurrency?: 1 | 2 | 3 } = {},
) {
  const transform = opts.transform ?? "encrypt";
  const job: Job = await storedJob({ transform, encryptNames: false, concurrency: opts.concurrency ?? 1 });
  const { subkeys } = await getAppKeys(env);
  const label = `verify-${++seq}`;
  const fake = opts.dav === true ? privateWebdav(label) : privateS3(label);
  const hooks: Hooks = {};
  const calls: Call[] = [];
  const inner = fake.provider;
  const hooked = new Proxy(inner, {
    get(target, key) {
      if (key === "capabilities") {
        return hooks.rangeRead === undefined ? target.capabilities : { ...target.capabilities, rangeRead: hooks.rangeRead };
      }
      if (key === "stat") {
        return async (path: string) => {
          calls.push({ op: "stat", path });
          const next = () => target.stat(path);
          return hooks.stat === undefined ? next() : hooks.stat(path, next);
        };
      }
      if (key === "read") {
        return async (path: string, range?: Range, o?: { ifMatch?: string }) => {
          calls.push(range === undefined ? { op: "read", path } : { op: "read", path, range: { ...range } });
          const next = () => target.read(path, range, o);
          return hooks.read === undefined ? next() : hooks.read(path, range, next);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as Provider;
  const guard = readOnlyGuard(hooked);
  const run = await createRun(env.DB, job.id, ACTOR, "manual", {
    verify: { mode: opts.mode ?? "quick", versions: opts.versions ?? false },
  });
  const ctx: VerifyCtx = { db: env.DB, run, job, dst: readOnly(guard.provider), subkeys };

  const record = (path: string, size: number, dstPath: string, dstSize: number) =>
    upsertEntry(env.DB, { jobId: job.id, path, size, mtime: null, validator: null, dstPath, dstSize, lastRunId: "seed", keyId: null });

  const rawState = async (): Promise<string> => (await getRun(env.DB, ctx.run.id))!.verifyState!;
  const findings = async (): Promise<Finding[]> => (await listFindings(env.DB, ctx.run.id, { limit: 2000 })).items;

  const fx = {
    job,
    fake,
    subkeys,
    ctx,
    hooks,
    calls,
    mutations: guard.mutations,
    /** Stores `plain` (sealed for an encrypt job) at out/<path> and records its index entry. */
    async put(path: string, plain: Uint8Array, o: { recordSize?: number; keys?: Subkeys } = {}): Promise<Stored> {
      const dstPath = `out/${path}`;
      const bytes = transform === "encrypt" ? await seal(o.keys ?? subkeys, plain) : plain;
      await fake.putBytes(dstPath, bytes);
      await record(path, o.recordSize ?? plain.length, dstPath, bytes.length);
      return { path, dstPath, bytes, plain };
    },
    /** Stores exactly `bytes` and records them as the copy of a `recordSize`-byte source file. */
    async putRaw(path: string, bytes: Uint8Array, recordSize: number): Promise<Stored> {
      const dstPath = `out/${path}`;
      await fake.putBytes(dstPath, bytes);
      await record(path, recordSize, dstPath, bytes.length);
      return { path, dstPath, bytes, plain: new Uint8Array(0) };
    },
    /**
     * A previous version of `path` kept at `createdAt` by run `runId`; `append` zero bytes after
     * the copy (recorded as part of its stored size).
     */
    async version(path: string, plain: Uint8Array, createdAt: number, o: { runId?: string; append?: number } = {}): Promise<Stored> {
      const dstPath = `out/.ecs-versions/${path}.${createdAt}`;
      const copy = transform === "encrypt" ? await seal(subkeys, plain) : plain;
      const bytes = new Uint8Array(copy.length + (o.append ?? 0));
      bytes.set(copy);
      await fake.putBytes(dstPath, bytes);
      await insertVersionStmt(env.DB, {
        jobId: job.id,
        path,
        dstPath: `out/${path}`,
        versionPath: dstPath,
        size: bytes.length,
        validator: null,
        reason: "replaced",
        createdAt,
        runId: o.runId ?? `seed-${createdAt}`,
      }).run();
      return { path, dstPath, bytes, plain };
    },
    step: (o: { lastAttempt?: boolean } = {}, limits: Partial<VerifyLimits> = {}): Promise<Answer> =>
      verifyStep(ctx, { lastAttempt: o.lastAttempt ?? false }, limits),
    /** Steps until done (or failed); the answers in order. */
    async all(limits: Partial<VerifyLimits> = {}, lastAttempt = false): Promise<Answer[]> {
      const answers: Answer[] = [];
      for (;;) {
        const a = await verifyStep(ctx, { lastAttempt }, limits);
        answers.push(a);
        if (a.done || a.failed === true) return answers;
        if (answers.length > 200) throw new Error("verify did not finish");
      }
    },
    async counters() {
      const r = (await getRun(env.DB, ctx.run.id))!;
      return { done: r.filesDone, failed: r.filesFailed, skipped: r.filesSkipped, bytes: r.bytesDone };
    },
    async totals() {
      const r = (await getRun(env.DB, ctx.run.id))!;
      return { files: r.filesTotal, bytes: r.bytesTotal };
    },
    rawState,
    async state(): Promise<VerifyState> {
      return parseVerifyState(await rawState());
    },
    findings,
    async codes(): Promise<Array<[string, string]>> {
      return (await findings()).map((f) => [f.path, f.code]);
    },
    /** Ends the current verify run and starts another (the job's active slot is free again). */
    async restart(mode: VerifyMode, versions = false): Promise<void> {
      await setStatus(env.DB, ctx.run.id, "succeeded");
      ctx.run = await createRun(env.DB, job.id, ACTOR, "manual", { verify: { mode, versions } });
      calls.length = 0;
    },
    reads: (dstPath: string) => calls.filter((c) => c.op === "read" && c.path === dstPath),
    stats: (dstPath: string) => calls.filter((c) => c.op === "stat" && c.path === dstPath),
  };
  return fx;
}

const zeroCounters = { done: 0, failed: 0, skipped: 0, bytes: 0 };

describe("verify on pCloud (the pCloud plan of 2026-11-29, 10.6, R25)", () => {
  it("a quick verify of N encrypted objects on the fake makes 2 N pCloud calls: verify's stat and one readfile each (the read takes the stat's note in place of its own stat)", async () => {
    const job: Job = await storedJob({ transform: "encrypt", encryptNames: false, concurrency: 1 });
    const { subkeys } = await getAppKeys(env);
    const fake = createFakePcloud({ region: "us" });
    const sent: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      sent.push(new URL(req.url).pathname.slice(1));
      return fake.handle(req);
    }) as typeof fetch;
    const provider = createPcloudProvider(
      { clientId: "verify-pcloud", clientSecret: "s", accessToken: "verify-token", region: "us", userId: PCLOUD_FAKE_USERID.us, account: "a@example.com" },
      { fetch: fetchFn, tokens: staticTokens("verify-token"), retry: { sleep: async () => {} } },
    );
    const N = 5;
    for (let i = 0; i < N; i++) {
      const plain = testBytes(100 + i, 40 + i);
      const bytes = await seal(subkeys, plain);
      let b64 = "";
      for (const x of bytes) b64 += String.fromCharCode(x);
      const r = await fake.handle(
        new Request("https://api.pcloud.com/__seed", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: `/out/f${i}.bin`, bytes: btoa(b64) }),
        }),
      );
      expect(r.status).toBe(204);
      await upsertEntry(env.DB, {
        jobId: job.id,
        path: `f${i}.bin`,
        size: plain.length,
        mtime: null,
        validator: null,
        dstPath: `out/f${i}.bin`,
        dstSize: bytes.length,
        lastRunId: "seed",
        keyId: null,
      });
    }
    const run = await createRun(env.DB, job.id, ACTOR, "manual", { verify: { mode: "quick", versions: false } });
    const ctx: VerifyCtx = { db: env.DB, run, job, dst: readOnly(provider), subkeys };
    expect(await verifyStart(ctx)).toEqual({ files: N });
    for (let i = 0; i < 50; i++) if ((await verifyStep(ctx, { lastAttempt: false }, {})).done) break;
    expect((await getRun(env.DB, run.id))!.filesDone).toBe(N);
    expect(sent.filter((m) => m === "stat")).toHaveLength(N);
    expect(sent.filter((m) => m === "readfile")).toHaveLength(N);
    expect(sent).toHaveLength(2 * N);
  });
});

describe("the verify engine's constants", () => {
  it("NOT_VERIFIED is the database layer's list, every code has its fixed sentence, and the budgets are the plan's", () => {
    expect([...NOT_VERIFIED]).toEqual([...NOT_VERIFIED_CODES]);
    expect([...NOT_VERIFIED].sort()).toEqual(["changed", "duplicate", "too_large", "unreadable"]);
    for (const code of [...NOT_VERIFIED, ...Object.values(OBJECT_ERROR_CODES)]) expect(FINDING_TEXT[code]).toBeTypeOf("string");
    expect(OBJECT_ERROR_CODES).toEqual({ duplicate_name: "duplicate", native: "not_a_copy", export_too_large: "not_a_copy" });
    expect(NOT_VERIFIED).not.toContain("not_a_copy");
    for (const text of Object.values(FINDING_TEXT)) expect(text).not.toMatch(/\//);
    expect([VERIFY_QUICK_PAGE, VERIFY_FULL_FILES, VERIFY_FULL_BYTES, VERIFY_PART_BYTES]).toEqual([200, 50, 1024 ** 3, 1024 ** 3]);
    expect([VERIFY_OBJECT_COST, VERIFY_RANGE_COST, VERIFY_MAX_EXHAUSTED]).toEqual([10, 3, 2]);
  });
});

describe("verify: checks", () => {
  it("a clean backup verifies in quick and in full mode: files_done = n, no finding, and the guard counted no mutating call", async () => {
    const fx = await setup({ versions: true });
    const files = [
      await fx.put("a.bin", testBytes(0, 1)),
      await fx.put("b.bin", testBytes(1, 2)),
      await fx.put("dir/c.bin", testBytes(CHUNK * 3, 3)),
      await fx.put("dir/d.bin", testBytes(CHUNK * 5 + 9, 4)),
    ];
    const kept = await fx.version("b.bin", testBytes(7, 5), 1_000);
    expect(fx.job.keepVersions).toBe(0); // a job that keeps no versions still verifies the rows that exist

    expect(await verifyStart(fx.ctx)).toEqual({ files: 5 });
    await fx.all();
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 5 });
    expect(await fx.findings()).toEqual([]);
    expect((await fx.state()).phase).toBe("done");

    await fx.restart("full", true);
    expect(await verifyStart(fx.ctx)).toEqual({ files: 5 });
    const stored = [...files, kept].reduce((n, f) => n + f.bytes.length, 0);
    expect(await fx.totals()).toEqual({ files: 5, bytes: stored });
    await fx.all();
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 5, bytes: stored });
    expect(await fx.findings()).toEqual([]);
    expect(fx.mutations).toEqual([]);
  });

  it("quick: a deleted object is missing, a folder in its place is is_folder, a truncated object is size_mismatch", async () => {
    const fx = await setup({ dav: true });
    const a = await fx.put("a.bin", testBytes(100, 1));
    const b = await fx.put("b.bin", testBytes(100, 2));
    const c = await fx.put("c.bin", testBytes(100, 3));
    await fx.put("d.bin", testBytes(100, 4));
    await fx.fake.remove(a.dstPath);
    await fx.fake.remove(b.dstPath);
    await fx.fake.putBytes(`${b.dstPath}/inner`, testBytes(5, 5));
    await fx.fake.putBytes(c.dstPath, c.bytes.subarray(0, c.bytes.length - 1));

    await fx.all();
    expect(await fx.codes()).toEqual([
      ["a.bin", "missing"],
      ["b.bin", "is_folder"],
      ["c.bin", "size_mismatch"],
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, failed: 3 });
    expect((await fx.findings())[0]).toEqual({ path: "a.bin", versionAt: 0, size: a.bytes.length, code: "missing" });
    expect(fx.mutations).toEqual([]);
  });

  it("quick: an object re-encrypted under another key is wrong_key; garbage of the right size is bad_header", async () => {
    const fx = await setup();
    const other = await deriveSubkeys(new Uint8Array(32).fill(0x7e));
    await fx.put("other-key.bin", testBytes(300, 1), { keys: other });
    const g = await fx.put("garbage.bin", testBytes(300, 2));
    await fx.fake.putBytes(g.dstPath, testBytes(g.bytes.length, 99));
    await fx.put("fine.bin", testBytes(300, 3));

    await fx.all();
    expect(await fx.codes()).toEqual([
      ["other-key.bin", "wrong_key"],
      ["garbage.bin", "bad_header"],
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, failed: 2 });
  });

  it("quick: a header stating another plaintext size than the index recorded is plain_size_mismatch", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(200, 1), { recordSize: 201 });
    await fx.all();
    expect(await fx.codes()).toEqual([["a.bin", "plain_size_mismatch"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: 1 });
  });

  it("full: one flipped byte in the last chunk is corrupt, and quick does not see it", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(CHUNK * 4 + 10, 1));
    const flipped = a.bytes.slice();
    flipped[flipped.length - 3]! ^= 0x01;
    await fx.fake.putBytes(a.dstPath, flipped);

    await fx.all();
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1 });

    await fx.restart("full");
    await fx.all();
    expect(await fx.codes()).toEqual([["a.bin", "corrupt"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: 1, bytes: a.bytes.length });
  });

  it("full: two chunks swapped inside one file is corrupt", async () => {
    const fx = await setup({ mode: "full" });
    const a = await fx.put("a.bin", testBytes(CHUNK * 4, 1));
    const c0 = chunkCiphertextOffset(0, CHUNK);
    const c1 = chunkCiphertextOffset(1, CHUNK);
    const c2 = chunkCiphertextOffset(2, CHUNK);
    const swapped = a.bytes.slice();
    swapped.set(a.bytes.subarray(c1, c2), c0);
    swapped.set(a.bytes.subarray(c0, c1), c0 + (c2 - c1));
    await fx.fake.putBytes(a.dstPath, swapped);

    await fx.all();
    expect(await fx.codes()).toEqual([["a.bin", "corrupt"]]);
  });

  it("full: bytes appended after the last chunk give size_mismatch (stat) before any read", async () => {
    const fx = await setup({ mode: "full" });
    const a = await fx.put("a.bin", testBytes(150, 1));
    const longer = new Uint8Array(a.bytes.length + 5);
    longer.set(a.bytes);
    await fx.fake.putBytes(a.dstPath, longer);

    await fx.all();
    expect(await fx.codes()).toEqual([["a.bin", "size_mismatch"]]);
    expect(fx.stats(a.dstPath)).toHaveLength(1);
    expect(fx.reads(a.dstPath)).toEqual([]);
  });

  it("full on a plain job: a shorter object is size_mismatch; an unreadable one is unreadable (files_skipped)", async () => {
    const fx = await setup({ transform: "plain", mode: "full" });
    const a = await fx.put("a.txt", testBytes(120, 1));
    const b = await fx.put("b.txt", testBytes(120, 2));
    const c = await fx.put("c.txt", testBytes(120, 3));
    await fx.fake.putBytes(a.dstPath, a.bytes.subarray(0, 100));
    fx.hooks.read = async (path, _range, next) => {
      if (path === b.dstPath) throw new Fatal("GetObject: 400");
      return next();
    };

    await fx.all();
    expect(await fx.codes()).toEqual([
      ["a.txt", "size_mismatch"],
      ["b.txt", "unreadable"],
    ]);
    expect(await fx.counters()).toEqual({ done: 1, failed: 1, skipped: 1, bytes: 360 });
    expect(fx.reads(c.dstPath)).toEqual([{ op: "read", path: c.dstPath }]); // read to its end, no range
  });

  it("checkObject checks one object completely, a large one through all its ranges", async () => {
    const fx = await setup({ mode: "full" });
    const a = await fx.put("a.bin", testBytes(LARGE_PLAIN, 1));
    const t = { path: "a.bin", versionAt: 0, dstPath: a.dstPath, storedSize: a.bytes.length, plainSize: LARGE_PLAIN, encrypted: true };
    expect(await checkObject(fx.ctx, t, "full", PART)).toBeNull();
    expect(fx.reads(a.dstPath).filter((r) => r.range !== undefined && r.range.start > 0)).toHaveLength(4);
    expect(await checkObject(fx.ctx, { ...t, plainSize: 1 }, "quick")).toBe("plain_size_mismatch");
    fx.hooks.stat = async () => {
      throw new Transient("503");
    };
    expect(await checkObject(fx.ctx, t, "quick")).toBe("unreadable");
  });
});

describe("verify: budgets and large objects", () => {
  it("a step stops at 50 objects or 1 GiB, whichever comes first, and always checks at least one", async () => {
    // 50 objects (the constant), in a full step with the default budgets.
    const many = await setup({ transform: "plain", mode: "full" });
    for (let i = 0; i < 51; i++) await many.put(`f${String(i).padStart(2, "0")}`, testBytes(3, i + 1));
    await many.step();
    expect((await many.counters()).done).toBe(50);
    expect(await many.step()).toMatchObject({ done: true });
    expect((await many.counters()).done).toBe(51);

    // A smaller file budget, and a byte budget (lowered through the test seam).
    const fx = await setup({ transform: "plain", mode: "full" });
    for (const [i, size] of [40, 40, 40, 200, 10].entries()) await fx.put(`g${i}`, testBytes(size, i + 1));
    const done = async () => (await fx.counters()).done;
    await fx.step({}, { fullBytes: 100 });
    expect(await done()).toBe(2); // 40 + 40; a third 40 would pass 100
    await fx.step({}, { fullBytes: 100 });
    expect(await done()).toBe(3); // 40; then 200 would pass it
    await fx.step({}, { fullBytes: 100 });
    expect(await done()).toBe(4); // 200 alone: always at least one
    expect(await fx.step({}, { fullBytes: 100 })).toMatchObject({ done: true });
    expect(await done()).toBe(5);

    // Quick mode: the page is 200 objects whatever their size, and files are the only budget.
    const q = await setup({ transform: "plain" });
    for (let i = 0; i < 3; i++) await q.put(`h${i}`, testBytes(50, i + 1));
    expect(await q.step({}, { fullBytes: 1, fullFiles: 1, quickPage: 2 })).toMatchObject({ done: false });
    expect((await q.counters()).done).toBe(2);
  });

  it(
    "an object over 1 GiB is checked across steps in chunk ranges, counts once, and a flipped byte in its third range is corrupt",
    { timeout: 120_000 },
    async () => {
      const fx = await setup({ mode: "full" });
      const s1 = await fx.put("s1.bin", testBytes(30, 1));
      const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 2));
      const s2 = await fx.put("s2.bin", testBytes(30, 3));
      expect(big.bytes.length).toBe(LARGE_STORED);
      await verifyStart(fx.ctx);

      const chunks: number[] = [];
      const answers: Answer[] = [];
      for (;;) {
        const a = await fx.step({}, PART);
        answers.push(a);
        const s = await fx.state();
        if (s.part !== undefined) chunks.push(s.part.chunk);
        if (a.done) break;
      }
      expect(answers).toHaveLength(6); // s1; four ranges of big; s2
      expect(chunks).toEqual([3, 6, 9]);
      const ranges = fx.reads(big.dstPath).flatMap((r) => (r.range !== undefined && r.range.start > 0 ? [r.range] : []));
      expect(ranges).toEqual([
        { start: 96, end: 336 },
        { start: 336, end: 576 },
        { start: 576, end: 816 },
        { start: 816, end: LARGE_STORED },
      ]);
      const stored = s1.bytes.length + big.bytes.length + s2.bytes.length;
      expect(await fx.counters()).toEqual({ ...zeroCounters, done: 3, bytes: stored });
      expect(await fx.totals()).toEqual({ files: 3, bytes: stored });

      // The same object with one flipped byte in chunk 7: its third range.
      const flipped = big.bytes.slice();
      flipped[chunkCiphertextOffset(7, CHUNK) + 3]! ^= 0x80;
      await fx.fake.putBytes(big.dstPath, flipped);
      await fx.restart("full");
      await verifyStart(fx.ctx);
      const again = await fx.all(PART);
      expect(again).toHaveLength(5); // s1; three ranges of big, the third corrupt; s2
      expect(await fx.codes()).toEqual([["big.bin", "corrupt"]]);
      expect(await fx.counters()).toEqual({ done: 2, failed: 1, skipped: 0, bytes: stored });
    },
  );

  it("a large object whose validator changes between two range steps is changed, not corrupt", async () => {
    const fx = await setup({ mode: "full" });
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    expect(await fx.step({}, PART)).toMatchObject({ done: false });
    const part = (await fx.state()).part!;
    expect(part.chunk).toBe(3);
    expect(part.validator).not.toBeNull();
    // Another copy of the same file: same size, another file key, another ETag.
    await fx.fake.putBytes(big.dstPath, await seal(fx.subkeys, big.plain));
    expect(await fx.step({}, PART)).toMatchObject({ done: true });
    expect(await fx.codes()).toEqual([["big.bin", "changed"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: LARGE_STORED });
  });

  it("an object replaced between two range steps by another valid file of the same size, on a provider without validators, is changed (header hash)", async () => {
    const fx = await setup({ mode: "full", dav: true });
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await fx.step({}, PART);
    await fx.step({}, PART);
    const part = (await fx.state()).part!;
    expect(part).toMatchObject({ chunk: 6, validator: null });
    await fx.fake.putBytes(big.dstPath, await seal(fx.subkeys, big.plain));
    expect(await fx.step({}, PART)).toMatchObject({ done: true });
    expect(await fx.codes()).toEqual([["big.bin", "changed"]]);
  });

  it("a large plain object is read in ranges of partBytes and counts once; one replaced between two range steps is changed", async () => {
    const fx = await setup({ transform: "plain", mode: "full", dav: true });
    const big = await fx.put("big.txt", testBytes(250, 1));
    const limits = { partBytes: 100 };
    expect(await fx.step({}, limits)).toEqual({ done: false, subrequests: 13 });
    expect((await fx.state()).part).toMatchObject({ chunk: 1, validator: null, bytes: 100 });
    expect(await fx.step({}, limits)).toEqual({ done: false, subrequests: 13 });
    expect(await fx.step({}, limits)).toEqual({ done: true, subrequests: 13 });
    expect(fx.reads(big.dstPath).map((r) => r.range)).toEqual([
      { start: 0, end: 96 },
      { start: 0, end: 100 },
      { start: 0, end: 96 },
      { start: 100, end: 200 },
      { start: 0, end: 96 },
      { start: 200, end: 250 },
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, bytes: 250 });

    await fx.restart("full");
    await fx.step({}, limits);
    await fx.fake.putBytes(big.dstPath, testBytes(250, 2)); // same size, other bytes, no validator
    expect(await fx.step({}, limits)).toEqual({ done: true, subrequests: 10 });
    expect(await fx.codes()).toEqual([["big.txt", "changed"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: 250 });
  });

  it("without rangeRead an object over VERIFY_PART_BYTES is too_large, counted as not verified, and its body is never read; quick mode still checks it", async () => {
    const fx = await setup({ mode: "full" });
    fx.hooks.rangeRead = false;
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await fx.all(PART);
    expect(await fx.codes()).toEqual([["big.bin", "too_large"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: LARGE_STORED });
    // Only its header: one read, without a range (the provider cannot read one), cut short.
    expect(fx.reads(big.dstPath)).toEqual([{ op: "read", path: big.dstPath }]);

    await fx.restart("quick");
    await fx.all(PART);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1 });
    expect(fx.reads(big.dstPath)).toEqual([{ op: "read", path: big.dstPath }]);

    // A header whose stated size does not fit is still found without rangeRead.
    await fx.put("big.bin", testBytes(LARGE_PLAIN, 1), { recordSize: LARGE_PLAIN + 1 });
    await fx.restart("full");
    await fx.all(PART);
    expect(await fx.codes()).toEqual([["big.bin", "plain_size_mismatch"]]);
  });

  it("no range ends past the stat's size: a provider that fails every such range sees none, for a 10-byte object, a one-chunk object and the last range of a large one", async () => {
    const fx = await setup();
    const tiny = await fx.putRaw("tiny.bin", testBytes(10, 1), 10);
    const one = await fx.put("one.bin", testBytes(20, 2));
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 3));
    const past: Range[] = [];
    fx.hooks.read = async (path, range, next) => {
      const st = await fx.fake.provider.stat(path);
      if (range !== undefined && range.end > st!.size) {
        past.push(range);
        throw new Fatal("read: range past the end");
      }
      return next();
    };

    await fx.all(PART);
    expect(await fx.codes()).toEqual([["tiny.bin", "bad_header"]]);
    await fx.restart("full");
    await fx.all(PART);
    expect(await fx.codes()).toEqual([["tiny.bin", "bad_header"]]);
    expect(await fx.counters()).toMatchObject({ done: 2, failed: 1, skipped: 0 });
    expect(past).toEqual([]);
    expect(fx.reads(tiny.dstPath)).toEqual([]); // under 96 bytes: no header read at all
    expect(fx.reads(one.dstPath)).toEqual([{ op: "read", path: one.dstPath }]);
    expect(fx.reads(big.dstPath).at(-1)).toEqual({ op: "read", path: big.dstPath, range: { start: 816, end: LARGE_STORED } });
  });

  it("the answer's subrequests is 10 per object checked plus 3 per ranged read", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(10, 1));
    await fx.put("b.bin", testBytes(10, 2));
    await fx.put("big.bin", testBytes(LARGE_PLAIN, 3));
    expect(await fx.step()).toEqual({ done: true, subrequests: 30 });

    await fx.restart("full");
    const answers = await fx.all(PART);
    expect(answers.map((a) => a.subrequests)).toEqual([20, 13, 13, 13, 13]);
  });
});

describe("verify: steps are counted once", () => {
  it("verifyStep run twice from the same stored state counts once: the second call writes nothing", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(10, 1));
    await fx.fake.remove("out/a.bin");
    // Both attempts read the stored state before either advances it.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    fx.hooks.stat = async (_path, next) => {
      if (++arrived === 2) release();
      await both;
      return next();
    };
    const answers = await Promise.all([fx.step(), fx.step()]);
    expect(answers).toEqual([
      { done: true, subrequests: 10 },
      { done: true, subrequests: 10 },
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: 1 });
    expect(await countFindings(env.DB, fx.ctx.run.id)).toBe(1);

    // A replay after the run finished its pages writes nothing either.
    delete fx.hooks.stat;
    expect(await fx.step()).toEqual({ done: true, subrequests: 0 });
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: 1 });
  });

  it("a step that crashes after checking but before advancing is repeated from the same position with the same result", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(10, 1));
    const b = await fx.put("b.bin", testBytes(10, 2));
    await fx.fake.remove(b.dstPath);
    const before = await fx.rawState();
    let fail = true;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch" && fail) {
          return async () => {
            fail = false;
            throw new Error("D1 went away");
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(verifyStep({ ...fx.ctx, db }, { lastAttempt: false })).rejects.toBeInstanceOf(DbError);
    expect(await fx.rawState()).toBe(before);
    expect(await fx.counters()).toEqual(zeroCounters);
    expect(fx.stats(b.dstPath)).toHaveLength(1);

    expect(await fx.step()).toEqual({ done: true, subrequests: 20 });
    expect(await fx.codes()).toEqual([["b.bin", "missing"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, failed: 1 });
  });

  it("previous versions are checked after the entries when versions is true, and not at all when false", async () => {
    const fx = await setup({ versions: true });
    const a = await fx.put("a.bin", testBytes(50, 1));
    const b = await fx.put("b.bin", testBytes(50, 2));
    const v1 = await fx.version("a.bin", testBytes(40, 3), 1_000);
    const v2 = await fx.version("a.bin", testBytes(41, 4), 2_000);
    await fx.fake.remove(v2.dstPath);

    await fx.all({ quickPage: 1 });
    const statted = fx.calls.filter((c) => c.op === "stat").map((c) => c.path);
    expect(statted).toEqual([a.dstPath, b.dstPath, v1.dstPath, v2.dstPath]);
    expect(await fx.findings()).toEqual([{ path: "a.bin", versionAt: 2_000, size: v2.bytes.length, code: "missing" }]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 3, failed: 1 });

    await fx.restart("quick", false);
    await fx.all();
    expect(fx.calls.filter((c) => c.op === "stat").map((c) => c.path)).toEqual([a.dstPath, b.dstPath]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 2 });
  });

  it("the 1001st problem is counted in files_failed but not stored", async () => {
    const fx = await setup();
    const n = VERIFY_MAX_FINDINGS + 1;
    for (let i = 0; i < n; i += 100) {
      const stmts = [];
      for (let k = i; k < Math.min(n, i + 100); k++) {
        const path = `gone/${String(k).padStart(4, "0")}`;
        stmts.push(
          upsertEntryStmt(env.DB, {
            jobId: fx.job.id,
            path,
            size: 1,
            mtime: null,
            validator: null,
            dstPath: `out/${path}`,
            dstSize: 113,
            lastRunId: "seed",
            keyId: null,
          }, "seed"),
        );
      }
      await env.DB.batch(stmts);
    }
    const answers = await fx.all();
    expect(answers).toHaveLength(6);
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: n });
    expect(await countFindings(env.DB, fx.ctx.run.id)).toBe(VERIFY_MAX_FINDINGS);
  });

  it("verifyStart sets the totals once and bytes only in full mode", async () => {
    const fx = await setup({ versions: true });
    const a = await fx.put("a.bin", testBytes(50, 1));
    const b = await fx.put("b.bin", testBytes(60, 2));
    const v = await fx.version("a.bin", testBytes(70, 3), 1_000);
    expect(await verifyStart(fx.ctx)).toEqual({ files: 3 });
    expect(await fx.totals()).toEqual({ files: 3, bytes: 0 });
    const c = await fx.put("c.bin", testBytes(80, 4));
    expect(await verifyStart(fx.ctx)).toEqual({ files: 4 }); // the count it found; the stored totals stay
    expect(await fx.totals()).toEqual({ files: 3, bytes: 0 });

    await fx.restart("full", false);
    expect(await verifyStart(fx.ctx)).toEqual({ files: 3 });
    expect(await fx.totals()).toEqual({ files: 3, bytes: a.bytes.length + b.bytes.length + c.bytes.length });

    await fx.restart("full", true);
    await verifyStart(fx.ctx);
    expect(await fx.totals()).toEqual({
      files: 4,
      bytes: a.bytes.length + b.bytes.length + c.bytes.length + v.bytes.length,
    });
  });
});

describe("verify: provider errors", () => {
  it("a transient or a Fatal error on one object of a page is unreadable and the page advances", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(10, 1));
    const b = await fx.put("b.bin", testBytes(10, 2));
    await fx.put("c.bin", testBytes(10, 3));
    fx.hooks.stat = async (path, next) => {
      if (path === a.dstPath) throw new Transient("HeadObject: 503", { status: 503 });
      if (path === b.dstPath) throw new Fatal("HeadObject: 400", { status: 400 });
      return next();
    };
    expect(await fx.step()).toEqual({ done: true, subrequests: 30 });
    expect(await fx.codes()).toEqual([
      ["a.bin", "unreadable"],
      ["b.bin", "unreadable"],
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, skipped: 2 });
    expect((await fx.state()).exhausted).toBe(0);
  });

  it("every object of a page of two or more failing with the same error class is rethrown and nothing is recorded (503/429 → retryable, a per-object 403, a Fatal)", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(10, 1));
    await fx.put("b.bin", testBytes(10, 2));
    await fx.put("c.bin", testBytes(10, 3));
    const before = await fx.rawState();
    const first = new Transient("HeadObject: 503", { status: 503 });
    fx.hooks.stat = async (path) => {
      if (path === a.dstPath) throw first;
      throw new RateLimited("HeadObject: 429", null, { status: 429 }); // retryable too: the same class
    };
    await expect(fx.step()).rejects.toBe(first);
    expect(await fx.rawState()).toBe(before);
    expect(await fx.counters()).toEqual(zeroCounters);

    // A 403 without an account-wide code is about each object, not run-level: every object is
    // checked (three stats), and only the same-class page rule rethrows it.
    fx.calls.length = 0;
    fx.hooks.stat = async () => {
      throw new AuthExpired("HeadObject: 403", { status: 403 });
    };
    await expect(fx.step()).rejects.toBeInstanceOf(AuthExpired);
    expect(fx.calls.filter((c) => c.op === "stat")).toHaveLength(3);
    expect(await fx.rawState()).toBe(before);

    // A non-retryable Fatal on every object of a first attempt: the same rule.
    fx.calls.length = 0;
    const fatal = new Fatal("HeadObject: 400", { status: 400 });
    fx.hooks.stat = async () => {
      throw fatal;
    };
    await expect(fx.step()).rejects.toBe(fatal);
    expect(fx.calls.filter((c) => c.op === "stat")).toHaveLength(3);
    expect(await fx.rawState()).toBe(before);
    expect(await fx.counters()).toEqual(zeroCounters);
    expect(await fx.findings()).toEqual([]);
  });

  it("a 403 about one object (AccessDenied) on a single-object page is unreadable and the run goes on; a 403 InvalidAccessKeyId ends the step at once", async () => {
    const fx = await setup({ mode: "full" });
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await fx.put("s.bin", testBytes(10, 2));
    fx.hooks.read = async (path, _range, next) => {
      if (path === big.dstPath) throw new AuthExpired("GetObject failed: HTTP 403 (AccessDenied)", { status: 403, code: "AccessDenied" });
      return next();
    };
    expect(await fx.step({}, PART)).toEqual({ done: false, subrequests: 10 });
    expect(await fx.codes()).toEqual([["big.bin", "unreadable"]]);
    expect((await fx.state()).exhausted).toBe(0);
    expect(await fx.step({}, PART)).toEqual({ done: true, subrequests: 10 });
    expect(await fx.counters()).toMatchObject({ done: 1, failed: 0, skipped: 1 });

    const other = await setup({ mode: "full" });
    const big2 = await other.put("big.bin", testBytes(LARGE_PLAIN, 1));
    const refused = new AuthExpired("HeadObject failed: HTTP 403 (InvalidAccessKeyId)", { status: 403, code: "InvalidAccessKeyId" });
    other.hooks.stat = async (path, next) => {
      if (path === big2.dstPath) throw refused;
      return next();
    };
    const before = await other.rawState();
    for (const lastAttempt of [false, true]) {
      await expect(other.step({ lastAttempt }, PART)).rejects.toBe(refused);
      expect(await other.rawState()).toBe(before);
      expect(await other.counters()).toEqual(zeroCounters);
      expect(await other.findings()).toEqual([]);
    }
  });

  it("(final wave) a 403 with an account-wide code on read ends the step at once; a code-less 403 from stat on a single-object page is unreadable; an AuthExpired with no status is run-level", async () => {
    // An account-wide code from the read (not only from the stat): rethrown at once, on the last attempt too.
    const onRead = await setup({ mode: "full" });
    const big = await onRead.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await onRead.put("s.bin", testBytes(10, 2));
    const signature = new AuthExpired("GetObject failed: HTTP 403 (SignatureDoesNotMatch)", { status: 403, code: "SignatureDoesNotMatch" });
    onRead.hooks.read = async (path, _range, next) => {
      if (path === big.dstPath) throw signature;
      return next();
    };
    const before = await onRead.rawState();
    for (const lastAttempt of [false, true]) {
      await expect(onRead.step({ lastAttempt }, PART)).rejects.toBe(signature);
      expect(await onRead.rawState()).toBe(before);
      expect(await onRead.counters()).toEqual(zeroCounters);
      expect(await onRead.findings()).toEqual([]);
    }

    // A HEAD 403 carries no code: it is about the object, so alone on its page it is unreadable.
    const codeless = await setup({ mode: "full" });
    const big2 = await codeless.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await codeless.put("s.bin", testBytes(10, 2));
    codeless.hooks.stat = async (path, next) => {
      if (path === big2.dstPath) throw new AuthExpired("HeadObject failed: HTTP 403", { status: 403 });
      return next();
    };
    expect(await codeless.step({}, PART)).toEqual({ done: false, subrequests: 10 });
    expect(await codeless.codes()).toEqual([["big.bin", "unreadable"]]);
    expect((await codeless.state()).exhausted).toBe(0);
    expect(await codeless.step({}, PART)).toEqual({ done: true, subrequests: 10 });
    expect(await codeless.counters()).toMatchObject({ done: 1, failed: 0, skipped: 1 });

    // An AuthExpired with no HTTP status (a refused token refresh that never reached a status) is run-level.
    const noStatus = await setup({ mode: "full" });
    const big3 = await noStatus.put("big.bin", testBytes(LARGE_PLAIN, 1));
    const expired = new AuthExpired("token refresh refused");
    expect(expired.status).toBeNull();
    noStatus.hooks.stat = async (path, next) => {
      if (path === big3.dstPath) throw expired;
      return next();
    };
    const start = await noStatus.rawState();
    for (const lastAttempt of [false, true]) {
      await expect(noStatus.step({ lastAttempt }, PART)).rejects.toBe(expired);
      expect(await noStatus.rawState()).toBe(start);
      expect(await noStatus.findings()).toEqual([]);
    }
  });

  it("a page of two whose objects fail with different error classes records both unreadable", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(10, 1));
    await fx.put("b.bin", testBytes(10, 2));
    fx.hooks.stat = async (path) => {
      if (path === a.dstPath) throw new Transient("HeadObject: 503", { status: 503 });
      throw new Fatal("HeadObject: 400", { status: 400 });
    };
    expect(await fx.step()).toEqual({ done: true, subrequests: 20 });
    expect(await fx.codes()).toEqual([
      ["a.bin", "unreadable"],
      ["b.bin", "unreadable"],
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 2 });
    expect((await fx.state()).exhausted).toBe(1); // nothing of the page was read
  });

  it("a single poisoned large object: transient on every attempt → rethrown until lastAttempt, then unreadable, exhausted 1, and the next page resets it to 0 and the run goes on", async () => {
    const fx = await setup({ mode: "full" });
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    await fx.put("s.bin", testBytes(10, 2));
    fx.hooks.stat = async (path, next) => {
      if (path === big.dstPath) throw new Transient("HeadObject: 503", { status: 503 });
      return next();
    };
    const before = await fx.rawState();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(fx.step({}, PART)).rejects.toBeInstanceOf(Transient);
      expect(await fx.rawState()).toBe(before);
    }
    expect(await fx.step({ lastAttempt: true }, PART)).toEqual({ done: false, subrequests: 10 });
    expect(await fx.codes()).toEqual([["big.bin", "unreadable"]]);
    expect(await fx.state()).toMatchObject({ phase: "entries", exhausted: 1 });
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: LARGE_STORED });

    expect(await fx.step({}, PART)).toEqual({ done: true, subrequests: 10 });
    expect((await fx.state()).exhausted).toBe(0);
    expect(await fx.counters()).toMatchObject({ done: 1, skipped: 1 });
  });

  it("a single large object that answers a Fatal error is unreadable at once, with no retry", async () => {
    const fx = await setup({ mode: "full" });
    const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
    fx.hooks.read = async (path, range, next) => {
      if (path === big.dstPath && range !== undefined && range.start > 0) throw new Fatal("GetObject: 400");
      return next();
    };
    expect(await fx.step({}, PART)).toEqual({ done: true, subrequests: 13 });
    expect(await fx.codes()).toEqual([["big.bin", "unreadable"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: LARGE_STORED });
    expect((await fx.state()).exhausted).toBe(0); // a page of one counts only on its last attempt
  });

  it("two consecutive single-object pages that answer Fatal on their first attempt are both unreadable, exhausted stays 0 and the run goes on", async () => {
    const fx = await setup({ mode: "full" });
    const b1 = await fx.put("big1.bin", testBytes(LARGE_PLAIN, 1));
    const b2 = await fx.put("big2.bin", testBytes(LARGE_PLAIN, 2));
    await fx.put("s.bin", testBytes(10, 3));
    fx.hooks.stat = async (path, next) => {
      if (path === b1.dstPath || path === b2.dstPath) throw new Fatal("HeadObject: 400", { status: 400 });
      return next();
    };
    expect(await fx.step({}, PART)).toEqual({ done: false, subrequests: 10 });
    expect((await fx.state()).exhausted).toBe(0);
    expect(await fx.step({}, PART)).toEqual({ done: false, subrequests: 10 });
    expect((await fx.state()).exhausted).toBe(0);
    expect(await fx.step({}, PART)).toEqual({ done: true, subrequests: 10 });
    expect(await fx.codes()).toEqual([
      ["big1.bin", "unreadable"],
      ["big2.bin", "unreadable"],
    ]);
    expect(await fx.counters()).toMatchObject({ done: 1, failed: 0, skipped: 2 });
  });

  it("two pages in a row exhausted on their last attempt → failed true, VERIFY_MAX_EXHAUSTED reached", async () => {
    const fx = await setup();
    for (let i = 0; i < 5; i++) await fx.put(`f${i}`, testBytes(10, i + 1));
    fx.hooks.stat = async () => {
      throw new Transient("HeadObject: 503", { status: 503 });
    };
    const limits = { quickPage: 2 };
    expect(await fx.step({ lastAttempt: true }, limits)).toEqual({ done: false, subrequests: 20 });
    expect((await fx.state()).exhausted).toBe(1);
    expect(await fx.step({ lastAttempt: true }, limits)).toEqual({ done: false, failed: true, subrequests: 20 });
    expect((await fx.state()).exhausted).toBe(VERIFY_MAX_EXHAUSTED);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 4 });
    // A replayed step of a failed run checks nothing more.
    expect(await fx.step({ lastAttempt: true }, limits)).toEqual({ done: false, failed: true, subrequests: 0 });
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 4 });
  });

  it("an error made by connectFatal on one object is rethrown at once, on the last attempt too: nothing is recorded, the position does not move, and the objects not yet started are never statted", async () => {
    const fx = await setup();
    const files: Stored[] = [];
    for (let i = 0; i < 4; i++) files.push(await fx.put(`f${i}`, testBytes(10, i + 1)));
    const refused = connectFatal("AuthFailed", "connect: login refused");
    fx.hooks.stat = async (path, next) => {
      if (path === files[1]!.dstPath) throw refused;
      return next();
    };
    const before = await fx.rawState();
    for (const lastAttempt of [false, true]) {
      fx.calls.length = 0;
      await expect(fx.step({ lastAttempt })).rejects.toBe(refused);
      expect(fx.calls.filter((c) => c.op === "stat").map((c) => c.path)).toEqual([files[0]!.dstPath, files[1]!.dstPath]);
      expect(await fx.rawState()).toBe(before);
      expect(await fx.counters()).toEqual(zeroCounters);
      expect(await fx.findings()).toEqual([]);
    }

    // With three objects in flight, the remote is dialled at most three times.
    const wide = await setup({ concurrency: 3 });
    for (let i = 0; i < 8; i++) await wide.put(`f${i}`, testBytes(10, i + 1));
    wide.hooks.stat = async () => {
      throw connectFatal("HostKeyMismatch", "connect: host key changed");
    };
    await expect(wide.step({ lastAttempt: true })).rejects.toMatchObject({ name: "Fatal", code: "HostKeyMismatch" });
    expect(wide.calls.filter((c) => c.op === "stat").length).toBeLessThanOrEqual(3);
  });

  it("a borrowed code is not a connect failure: a Fatal that merely carries the code AuthFailed is unreadable, not rethrown", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(10, 1));
    await fx.put("b.bin", testBytes(10, 2));
    fx.hooks.stat = async (path, next) => {
      if (path === a.dstPath) throw new Fatal("HeadObject: 400", { status: 400, code: "AuthFailed" });
      return next();
    };
    expect(await fx.step()).toEqual({ done: true, subrequests: 20 });
    expect(await fx.codes()).toEqual([["a.bin", "unreadable"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, skipped: 1 });
  });

  it("a stat that throws Fatal duplicate_name is duplicate (files_skipped); a whole page of them is recorded, not rethrown, and exhausted stays 0", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(10, 1));
    await fx.put("b.bin", testBytes(10, 2));
    fx.hooks.stat = async () => {
      throw new Fatal("two items share a name in one folder", { code: "duplicate_name" });
    };
    expect(await fx.step()).toEqual({ done: true, subrequests: 20 });
    expect(await fx.codes()).toEqual([
      ["a.bin", "duplicate"],
      ["b.bin", "duplicate"],
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 2 });
    expect((await fx.state()).exhausted).toBe(0);
  });

  it("a stat answering sizeMayDiffer, or throwing Fatal native or export_too_large, is not_a_copy (files_failed), in quick and in full mode, and no read is made", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(10, 1));
    const b = await fx.put("b.bin", testBytes(10, 2));
    const c = await fx.put("c.bin", testBytes(10, 3));
    fx.hooks.stat = async (path, next) => {
      if (path === a.dstPath) return { ...(await next())!, validator: null, sizeMayDiffer: true };
      if (path === b.dstPath) throw new Fatal("stat: a document has no downloadable form", { code: "native" });
      if (path === c.dstPath) throw new Fatal("export: too large", { code: "export_too_large" });
      return next();
    };
    for (const mode of ["quick", "full"] as const) {
      if (mode === "full") await fx.restart("full");
      await fx.all();
      expect(await fx.codes()).toEqual([
        ["a.bin", "not_a_copy"],
        ["b.bin", "not_a_copy"],
        ["c.bin", "not_a_copy"],
      ]);
      expect(await fx.counters()).toMatchObject({ done: 0, failed: 3, skipped: 0 });
      expect(fx.calls.filter((x) => x.op === "read")).toEqual([]);
      expect((await fx.state()).exhausted).toBe(0);
    }
  });

  it("AuthExpired 401 from stat or from read on a single-object page is rethrown at once, on the last attempt too: nothing is recorded", async () => {
    for (const where of ["stat", "read"] as const) {
      const fx = await setup({ mode: "full" });
      const big = await fx.put("big.bin", testBytes(LARGE_PLAIN, 1));
      await fx.put("s.bin", testBytes(10, 2));
      const refused = new AuthExpired("token refused: 401", { status: 401 });
      if (where === "stat") {
        fx.hooks.stat = async (path, next) => {
          if (path === big.dstPath) throw refused;
          return next();
        };
      } else {
        fx.hooks.read = async (path, _range, next) => {
          if (path === big.dstPath) throw refused;
          return next();
        };
      }
      const before = await fx.rawState();
      for (const lastAttempt of [false, true]) {
        await expect(fx.step({ lastAttempt }, PART)).rejects.toBe(refused);
        expect(await fx.rawState()).toBe(before);
        expect(await fx.counters()).toEqual(zeroCounters);
        expect(await fx.findings()).toEqual([]);
      }
    }
  });

  it("a large plain object whose first-bytes read ends early is retried, then unreadable on the last attempt", async () => {
    const fx = await setup({ transform: "plain", mode: "full" });
    const big = await fx.put("big.txt", testBytes(250, 1));
    const limits = { partBytes: 100 };
    fx.hooks.read = async (path, range, next) =>
      path === big.dstPath && range?.start === 0 && range.end === 96 ? cutBody(big.bytes, 50, "close") : next();
    const before = await fx.rawState();
    await expect(fx.step({}, limits)).rejects.toBeInstanceOf(Transient);
    expect(await fx.rawState()).toBe(before);
    expect(fx.reads(big.dstPath)).toEqual([{ op: "read", path: big.dstPath, range: { start: 0, end: 96 } }]); // no range read
    expect(await fx.step({ lastAttempt: true }, limits)).toEqual({ done: true, subrequests: 10 });
    expect(await fx.codes()).toEqual([["big.txt", "unreadable"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, skipped: 1, bytes: 250 });
    expect((await fx.state()).exhausted).toBe(1);
  });

  it("a connect-fatal error thrown by read, not by stat, is rethrown at once and nothing is recorded", async () => {
    const fx = await setup();
    const files: Stored[] = [];
    for (let i = 0; i < 3; i++) files.push(await fx.put(`f${i}`, testBytes(10, i + 1)));
    const changed = connectFatal("HostKeyMismatch", "connect: host key changed");
    fx.hooks.read = async (path, _range, next) => {
      if (path === files[1]!.dstPath) throw changed;
      return next();
    };
    const before = await fx.rawState();
    await expect(fx.step({ lastAttempt: true })).rejects.toBe(changed);
    expect(fx.calls.map((c) => [c.op, c.path])).toEqual([
      ["stat", files[0]!.dstPath],
      ["read", files[0]!.dstPath],
      ["stat", files[1]!.dstPath],
      ["read", files[1]!.dstPath],
    ]);
    expect(await fx.rawState()).toBe(before);
    expect(await fx.counters()).toEqual(zeroCounters);
    expect(await fx.findings()).toEqual([]);
  });

  it("a header read that ends before 96 bytes while the stat showed more is unreadable, not bad_header", async () => {
    const fx = await setup();
    const a = await fx.put("a.bin", testBytes(100, 1));
    await fx.put("b.bin", testBytes(100, 2));
    fx.hooks.read = async (path, _range, next) => (path === a.dstPath ? cutBody(a.bytes, 50, "close") : next());
    expect(await fx.step()).toEqual({ done: true, subrequests: 20 });
    expect(await fx.codes()).toEqual([["a.bin", "unreadable"]]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, skipped: 1 });
  });

  it("full: a body that breaks mid-read is unreadable, a body that ends early is corrupt (encrypted and plain)", async () => {
    for (const transform of ["encrypt", "plain"] as const) {
      const fx = await setup({ transform, mode: "full" });
      const broken = await fx.put("broken", testBytes(200, 1));
      const short = await fx.put("short", testBytes(200, 2));
      await fx.put("fine", testBytes(200, 3));
      fx.hooks.read = async (path, _range, next) => {
        if (path === broken.dstPath) return cutBody(broken.bytes, 150, "break");
        if (path === short.dstPath) return cutBody(short.bytes, short.bytes.length - 5, "close");
        return next();
      };
      await fx.all();
      expect(await fx.codes()).toEqual([
        ["broken", "unreadable"],
        ["short", "corrupt"],
      ]);
      expect(await fx.counters()).toMatchObject({ done: 1, failed: 1, skipped: 1 });
    }
  });

  it("a step of a run that has ended (cancelled) checks nothing and answers done", async () => {
    const fx = await setup();
    await fx.put("a.bin", testBytes(10, 1));
    const before = await fx.rawState();
    await setStatus(env.DB, fx.ctx.run.id, "cancelled");
    expect(await fx.step()).toEqual({ done: true, subrequests: 0 });
    expect(fx.calls).toEqual([]);
    expect(await fx.rawState()).toBe(before);
    expect(await fx.counters()).toEqual(zeroCounters);
  });
});

describe("verify: version rows", () => {
  it("two versions of one path with the same created_at go to two pages: one stored finding, files_failed 2", async () => {
    const fx = await setup({ versions: true });
    const v1 = await fx.version("a.bin", testBytes(10, 1), 1_000, { runId: "seed-r1" });
    await fx.version("a.bin", testBytes(10, 2), 1_000, { runId: "seed-r2" });
    await fx.fake.remove(v1.dstPath); // both rows name the same object
    const answers = await fx.all();
    expect(answers).toEqual([
      { done: false, subrequests: 10 },
      { done: true, subrequests: 10 },
    ]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, failed: 2 });
    expect(await fx.findings()).toEqual([{ path: "a.bin", versionAt: 1_000, size: v1.bytes.length, code: "missing" }]);
  });

  it("a version whose header states a size that does not fit the stat is size_mismatch", async () => {
    const fx = await setup({ versions: true });
    await fx.put("a.bin", testBytes(50, 1));
    const v = await fx.version("a.bin", testBytes(40, 2), 1_000, { append: 7 });
    await fx.all();
    expect(await fx.findings()).toEqual([{ path: "a.bin", versionAt: 1_000, size: v.bytes.length, code: "size_mismatch" }]);
    expect(await fx.counters()).toEqual({ ...zeroCounters, done: 1, failed: 1 });
  });
});
