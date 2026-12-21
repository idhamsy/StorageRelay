// The `janitor` step (cleanUpDeadRuns) called directly (review N5): items whose abort keeps
// answering a retryable error are passed over, so they never hide the dead items after them, and
// one step examines a bounded number of items and stops starting new ones after a wall-clock
// budget (fake clock through `__testing.janitorClock`).
//
// Dead items are real multipart sessions (beginParts, plain transform, one-part files) under runs
// then set `failed` (or, plan 2026-12-04 Task 5, sessions `failItem` kept because their abort
// answered 503), on private fakes (test/worker/engine/helpers.ts, or a private fake S3 built
// here for two providers of one bucket): nothing here touches the routed singletons other test
// files share.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { selectItems, upsertScanned } from "../../../src/db/items.js";
import { getRun, setStatus, type Run } from "../../../src/db/runs.js";
import type { Job } from "../../../src/db/jobs.js";
import { pathMapper } from "../../../src/engine/paths.js";
import { tempPathFor } from "../../../src/engine/streams.js";
import { beginParts, failItem } from "../../../src/engine/transfer-parts.js";
import type { TransferCtx } from "../../../src/engine/transfer-whole.js";
import type { Entry, Provider } from "../../../src/providers/types.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { getAppKeys } from "../../../src/secrets.js";
import { __testing, cleanUpDeadRuns } from "../../../src/workflows/transfer-run.js";
import { newRun, privateS3, privateWebdav, storedJob } from "../engine/helpers.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";

const LONG = { timeout: 120_000 };

afterEach(() => __testing.reset());

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

const names = (n: number) => Array.from({ length: n }, (_, i) => `f${String(i).padStart(3, "0")}.bin`);

/** `p`, counting its abortUpload calls; every other member is `p`'s own, bound to it. */
function countingAborts(p: Provider): { provider: Provider; aborts: () => number } {
  let n = 0;
  const provider = new Proxy(p, {
    get(target, key) {
      if (key === "abortUpload") {
        return (s: Parameters<Provider["abortUpload"]>[0]) => {
          n++;
          return target.abortUpload(s);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { provider, aborts: () => n };
}

async function setup() {
  const src = privateS3(unique("jan-src"));
  const dst = privateS3(unique("jan-dst"));
  const job = await storedJob({ transform: "plain", srcPath: "in", dstPath: "out", encryptNames: false });
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  const counted = countingAborts(dst.provider);
  const ctxFor = (run: Run): TransferCtx => ({
    db: env.DB,
    run,
    job,
    src: src.provider,
    dst: counted.provider,
    subkeys: keys.subkeys,
    sessionKey: keys.sessionKey,
    mapper,
    dstType: "s3",
  });
  return { src, dst, job, ctxFor, aborts: counted.aborts };
}

/** A run of `job` ended `failed` (as the scheduler leaves a run whose Workflow ended). */
async function deadRun(job: Job): Promise<Run> {
  const run = await newRun(job.id);
  expect(await setStatus(env.DB, run.id, "failed", "the run stopped unexpectedly")).toBe(true);
  return run;
}

/**
 * Gives `run` one item per file under `in/<folder>/` (paths `<folder>/<name>`, copies to
 * `out/<folder>/<name>`), each with an upload session begun by beginParts.
 */
async function seedSessions(ctx: TransferCtx, folder: string): Promise<number> {
  const entries: Entry[] = [];
  let cursor: string | undefined;
  do {
    const page = await ctx.src.list(`in/${folder}`, cursor);
    entries.push(...page.entries.filter((e) => !e.isDir));
    cursor = page.cursor;
  } while (cursor !== undefined);
  await upsertScanned(
    env.DB,
    ctx.run.id,
    entries.map((e) => ({ ...e, path: e.path.slice("in/".length) })),
  );
  await env.DB.prepare(`UPDATE run_items SET action = 'copy', dst_path = 'out/' || path WHERE run_id = ?`)
    .bind(ctx.run.id)
    .run();
  const items = await selectItems(env.DB, ctx.run.id, { where: "1 = 1", limit: 1000 });
  for (const item of items) await beginParts(ctx, item);
  expect(await sessionsLeft(ctx.run)).toBe(items.length);
  return items.length;
}

async function sessionsLeft(run: Run): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND session_sealed IS NOT NULL")
    .bind(run.id)
    .first<{ n: number }>();
  return row!.n;
}

describe("(N5) the janitor does not stall behind items that keep failing", LONG, () => {
  it("(N5) items whose abort keeps answering 503 do not hide the dead items after them", async () => {
    const { src, dst, job, ctxFor, aborts } = await setup();
    await src.putMany(names(55).map((n) => ({ path: `in/a/${n}`, size: 1 })));
    await src.putMany(names(3).map((n) => ({ path: `in/b/${n}`, size: 1 })));
    // Run ids are random: the run with the smaller id gets the 55 failing items, so the janitor
    // reads them first.
    const [runA, runB] = [await deadRun(job), await deadRun(job)].sort((x, y) => (x.id < y.id ? -1 : 1)) as [Run, Run];
    expect(await seedSessions(ctxFor(runA), "a")).toBe(55);
    expect(await seedSessions(ctxFor(runB), "b")).toBe(3);
    // Every AbortMultipartUpload of run A's uploads answers 503, retries included.
    await dst.fault({ method: "DELETE", rel: "out/a/", status: 503, count: 1_000_000 });
    const current = await newRun(job.id);

    const out = await cleanUpDeadRuns(ctxFor(current));
    expect(out).toEqual({ cleaned: 3 });
    expect(await sessionsLeft(runB)).toBe(0);
    expect(await sessionsLeft(runA)).toBe(55); // kept for the next run
    expect(aborts()).toBe(58);
  });

  it("examines at most 200 items in one step", async () => {
    const { src, dst, job, ctxFor, aborts } = await setup();
    await src.putMany(names(205).map((n) => ({ path: `in/a/${n}`, size: 1 })));
    const dead = await deadRun(job);
    expect(await seedSessions(ctxFor(dead), "a")).toBe(205);
    await dst.fault({ method: "DELETE", rel: "out/a/", status: 503, count: 1_000_000 });
    __testing.janitorClock = () => 0; // the time budget never ends here, however slow the machine
    const current = await newRun(job.id);

    const out = await cleanUpDeadRuns(ctxFor(current));
    expect(out).toEqual({ cleaned: 0 });
    expect(aborts()).toBe(200);
    expect(await sessionsLeft(dead)).toBe(205);
  });

  it("starts no further item once 60 s have passed since the step began", async () => {
    const { src, job, ctxFor, aborts } = await setup();
    await src.putMany(names(10).map((n) => ({ path: `in/a/${n}`, size: 1 })));
    const dead = await deadRun(job);
    expect(await seedSessions(ctxFor(dead), "a")).toBe(10);
    // The clock reads 0 until the 4th abort, then exactly the budget.
    __testing.janitorClock = () => (aborts() >= 4 ? 60_000 : 0);
    const current = await newRun(job.id);

    const out = await cleanUpDeadRuns(ctxFor(current));
    expect(out).toEqual({ cleaned: 4 });
    expect(aborts()).toBe(4); // the other 6 are not attempted
    expect(await sessionsLeft(dead)).toBe(6); // kept for the next run
  });
});

describe("(C2 M-1) the janitor names a dead item's temp by the claim its row holds", LONG, () => {
  it("the janitor deletes the temp of the stored claim (and the run-id name for a NULL claim), and clears the claim of the items it puts back to pending", async () => {
    const src = privateS3(unique("janc-src"));
    const dst = privateWebdav(unique("janc-dst"));
    const job = await storedJob({ transform: "plain", srcPath: "in", dstPath: "out", encryptNames: false });
    const keys = await getAppKeys(env);
    const mapper = await pathMapper(job, keys.subkeys);
    const ctxFor = (run: Run): TransferCtx => ({
      db: env.DB,
      run,
      job,
      src: src.provider,
      dst: dst.provider,
      subkeys: keys.subkeys,
      sessionKey: keys.sessionKey,
      mapper,
      dstType: "webdav",
    });
    const dead = await newRun(job.id);
    // An item a fenced batch attempt held (claim set), one the version before migration 0013 held
    // (claim NULL), and a failed one (its claim kept; not the janitor's: the run's own sweep).
    await env.DB.prepare(
      `INSERT INTO run_items (run_id, path, size, action, status, dst_path, claim)
       VALUES (?1, 'c.bin', 5, 'copy', 'active', 'out/c.bin', 'c0ffee00'),
              (?1, 'n.bin', 5, 'copy', 'active', 'out/n.bin', NULL),
              (?1, 'f.bin', 5, 'copy', 'failed', 'out/f.bin', 'f00df00d')`,
    )
      .bind(dead.id)
      .run();
    const claimed = await tempPathFor("out/c.bin", dead.id, "c0ffee00");
    const legacy = await tempPathFor("out/n.bin", dead.id);
    // The run-id name of the claimed item: not its temp, so it stays.
    const other = await tempPathFor("out/c.bin", dead.id);
    for (const temp of [claimed, legacy, other]) await dst.putBytes(temp, new Uint8Array([1, 2, 3]));
    expect(await setStatus(env.DB, dead.id, "failed", "the run stopped unexpectedly")).toBe(true);
    const listed = async () => (await dst.provider.list("out")).entries.map((e) => e.path).sort();
    expect(await listed()).toEqual([claimed, legacy, other].sort());

    const current = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(current))).toEqual({ cleaned: 2 });

    expect(await listed()).toEqual([other]);
    const { results } = await env.DB.prepare("SELECT path, status, claim FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(dead.id)
      .all();
    expect(results).toEqual([
      { path: "c.bin", status: "pending", claim: null },
      { path: "f.bin", status: "failed", claim: "f00df00d" },
      { path: "n.bin", status: "pending", claim: null },
    ]);
  });
});

describe("(Task 7) the janitor aborts a dead run's S3 upload under the key it began with", LONG, () => {
  it("after the option was flipped, the next run's janitor aborts the dead run's S3 upload", async () => {
    const src = privateS3(unique("janf-src"));
    // One fake bucket, two providers of the same remote: before and after "Encode special names" was turned off.
    const fake = createFakeS3();
    const bucket = `t10-${unique("janf-dst")}`;
    const dstWith = (encodeNames: boolean) =>
      createS3Provider(
        {
          endpoint: "https://s3.fake.test",
          region: "us-east-1",
          bucket,
          accessKeyId: "AK",
          secretAccessKey: "SK",
          pathStyle: true,
          prefix: "",
          fixedPartSize: true,
          encodeNames,
        },
        { fetch: (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch, retry: { sleep: async () => {} } },
      );
    const uploads = async () => {
      const r = await fake.handle(new Request(`https://s3.fake.test/__dump?prefix=${encodeURIComponent(`/${bucket}/`)}`));
      return ((await r.json()) as { uploads: { path: string }[] }).uploads.map((u) => u.path);
    };
    const job = await storedJob({ transform: "plain", srcPath: "in", dstPath: "out", encryptNames: false });
    const keys = await getAppKeys(env);
    const mapper = await pathMapper(job, keys.subkeys);
    const ctxFor = (run: Run, dst: Provider): TransferCtx => ({
      db: env.DB,
      run,
      job,
      src: src.provider,
      dst,
      subkeys: keys.subkeys,
      sessionKey: keys.sessionKey,
      mapper,
      dstType: "s3",
    });

    // The dead run began its upload with the option on: the name ‛ is the empty native name.
    await src.put("in/‛/f.bin", 1);
    const dead = await deadRun(job);
    const before = ctxFor(dead, dstWith(true));
    expect(await seedSessions(before, "‛")).toBe(1);
    expect(await uploads()).toEqual([`/${bucket}/out//f.bin`]);
    const column = (await env.DB.prepare("SELECT session_sealed AS s FROM run_items WHERE run_id = ?")
      .bind(dead.id)
      .first<{ s: string }>())!.s;
    expect((JSON.parse(column) as { upload: Record<string, unknown> }).upload).toMatchObject({
      kind: "s3",
      path: "out/‛/f.bin",
      key: "out//f.bin",
    });

    // The option turned off, the next run's janitor: by its path the upload would be "out/‛/f.bin".
    const current = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(current, dstWith(false)))).toEqual({ cleaned: 1 });
    expect(await uploads()).toEqual([]);
    expect(await sessionsLeft(dead)).toBe(0);
  });
});

describe("(final review, A11) the janitor drops a recorded S3 key outside the remote's prefix", LONG, () => {
  it("a session whose recorded key is outside the destination's root prefix is dropped with no request to the storage", async () => {
    const src = privateS3(unique("jank-src"));
    const fake = createFakeS3();
    const bucket = `t10-${unique("jank-dst")}`;
    let requests = 0;
    const dst = createS3Provider(
      {
        endpoint: "https://s3.fake.test",
        region: "us-east-1",
        bucket,
        accessKeyId: "AK",
        secretAccessKey: "SK",
        pathStyle: true,
        prefix: "root",
        fixedPartSize: true,
      },
      {
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          requests++;
          return fake.handle(new Request(input, init));
        }) as typeof fetch,
        retry: { sleep: async () => {} },
      },
    );
    const job = await storedJob({ transform: "plain", srcPath: "in", dstPath: "out", encryptNames: false });
    const keys = await getAppKeys(env);
    const mapper = await pathMapper(job, keys.subkeys);
    const ctxFor = (run: Run): TransferCtx => ({
      db: env.DB,
      run,
      job,
      src: src.provider,
      dst,
      subkeys: keys.subkeys,
      sessionKey: keys.sessionKey,
      mapper,
      dstType: "s3",
    });
    await src.put("in/k/f.bin", 1);
    const dead = await deadRun(job);
    expect(await seedSessions(ctxFor(dead), "k")).toBe(1);
    // The handle is in clear in the column (Decision 5): a key outside "root/" (tampered, or
    // written for another remote) must never be addressed.
    const row = (await env.DB.prepare("SELECT path, session_sealed AS s FROM run_items WHERE run_id = ?")
      .bind(dead.id)
      .first<{ path: string; s: string }>())!;
    const envelope = JSON.parse(row.s) as { upload: Record<string, unknown> };
    expect(envelope.upload).toMatchObject({ kind: "s3", key: "root/out/k/f.bin" });
    envelope.upload.key = "elsewhere/out/k/f.bin";
    await env.DB.prepare("UPDATE run_items SET session_sealed = ? WHERE run_id = ? AND path = ?")
      .bind(JSON.stringify(envelope), dead.id, row.path)
      .run();

    const current = await newRun(job.id);
    requests = 0;
    expect(await cleanUpDeadRuns(ctxFor(current))).toEqual({ cleaned: 1 });
    expect(requests).toBe(0); // the key was refused before any request
    expect(await sessionsLeft(dead)).toBe(0);
  });
});

describe("(plan 2026-12-04 Task 5) sessions failItem kept because the abort could not reach the storage", LONG, () => {
  /** AbortMultipartUpload requests one adapter call makes against a 503: the first try and withRetry's 3 retries. */
  const ATTEMPTS = 4;

  async function runOf(id: string): Promise<Run> {
    const r = await getRun(env.DB, id);
    expect(r).not.toBeNull();
    return r!;
  }

  /**
   * Ends `run` (its janitor step done, nothing else to do): a job has one active run at most, so
   * the next run can be created only then. A finished run with no items gives the janitor nothing.
   */
  async function ended(run: Run): Promise<void> {
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
  }

  /**
   * A run of `job` with one item per file under `in/<folder>/` (one-part sessions, as
   * seedSessions), its bytes_total their sizes, each failed by `failItem` while every abort
   * answers 503: the items failed and counted, their sessions kept. The run then ends `failed`.
   */
  async function failedWithKeptSessions(
    job: Job,
    ctxFor: (run: Run) => TransferCtx,
    dst: ReturnType<typeof privateS3>,
    folder: string,
  ): Promise<{ run: Run; total: number }> {
    const run = await newRun(job.id);
    const ctx = ctxFor(run);
    const total = await seedSessions(ctx, folder);
    await env.DB.prepare("UPDATE runs SET bytes_total = ? WHERE id = ?").bind(total, run.id).run();
    await dst.fault({ method: "DELETE", rel: `out/${folder}/`, status: 503, count: total * ATTEMPTS });
    for (const item of await selectItems(env.DB, run.id, { where: "1 = 1", limit: 1000 })) {
      expect(await failItem(ctx, item, "given up"), item.path).toBe(true);
    }
    expect(await sessionsLeft(run)).toBe(total);
    const failed = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND status = 'failed'")
      .bind(run.id)
      .first<{ n: number }>();
    expect(failed!.n).toBe(total);
    // Today's count: every file failed once, its size (1 byte) out of bytes_total.
    expect(await runOf(run.id)).toMatchObject({ filesFailed: total, filesDone: 0, bytesDone: 0, bytesTotal: 0 });
    expect(await setStatus(env.DB, run.id, "failed", "the run stopped unexpectedly")).toBe(true);
    return { run: await runOf(run.id), total };
  }

  it("a kept session whose janitor abort is retryable again stays for the run after: that run goes on, no counter of either run moves; the run after clears it", async () => {
    const { src, dst, job, ctxFor, aborts } = await setup();
    await src.putMany(names(1).map((n) => ({ path: `in/r/${n}`, size: 1 })));
    const { run: first } = await failedWithKeptSessions(job, ctxFor, dst, "r");
    expect(aborts()).toBe(1);
    const sealed = (await selectItems(env.DB, first.id, { where: "1 = 1", limit: 10 }))[0]!.sessionSealed;
    expect(sealed).not.toBeNull();

    // The second run: the abort answers 503 again (retries included). Passed over, not thrown:
    // the janitor step answers and the run goes on as it would have.
    await dst.fault({ method: "DELETE", rel: "out/r/", status: 503, count: ATTEMPTS });
    const second = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(second))).toEqual({ cleaned: 0 });
    expect(aborts()).toBe(2);
    const [kept] = await selectItems(env.DB, first.id, { where: "1 = 1", limit: 10 });
    expect(kept).toMatchObject({ status: "failed", error: "given up", sessionSealed: sealed });
    expect(await runOf(first.id)).toEqual(first);
    expect(await runOf(second.id)).toEqual(second);
    expect((await dst.dump<{ uploads: unknown[] }>()).uploads).toHaveLength(1);
    await ended(second);

    // The run after: the storage answers, the upload is aborted and the session cleared.
    const third = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(third))).toEqual({ cleaned: 1 });
    expect(aborts()).toBe(3);
    expect(await sessionsLeft(first)).toBe(0);
    expect((await selectItems(env.DB, first.id, { where: "1 = 1", limit: 10 }))[0]).toMatchObject({ status: "failed", error: "given up" });
    expect((await dst.dump<{ uploads: unknown[] }>()).uploads).toEqual([]);
    expect(await runOf(first.id)).toEqual(first);
    expect(await runOf(third.id)).toEqual(third);
    await ended(third);
  });

  it("250 kept sessions on a destination that stays down: each run's janitor step starts again from the first item, examines at most 200 and stops at the time budget, and the run goes on; once the storage answers, that run clears the first 200 and the next run clears the 50 after them", async () => {
    const { src, dst, job, ctxFor, aborts } = await setup();
    await src.putMany(names(250).map((n) => ({ path: `in/d/${n}`, size: 1 })));
    const { run: first } = await failedWithKeptSessions(job, ctxFor, dst, "d");
    expect(aborts()).toBe(250);
    const left = async () =>
      (
        await env.DB.prepare("SELECT path FROM run_items WHERE run_id = ? AND session_sealed IS NOT NULL ORDER BY path")
          .bind(first.id)
          .all<{ path: string }>()
      ).results.map((r) => r.path);

    // Down, the clock never moving: 200 examined, every one passed over.
    await dst.fault({ method: "DELETE", rel: "out/d/", status: 503, count: 200 * ATTEMPTS });
    __testing.janitorClock = () => 0;
    const second = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(second))).toEqual({ cleaned: 0 });
    expect(aborts()).toBe(450);
    expect(await sessionsLeft(first)).toBe(250);
    expect(await runOf(second.id)).toEqual(second);
    await ended(second);

    // Down, the clock at the budget after the 4th abort: no further item is started.
    await dst.fault({ method: "DELETE", rel: "out/d/", status: 503, count: 4 * ATTEMPTS });
    __testing.janitorClock = () => (aborts() >= 454 ? 60_000 : 0);
    const third = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(third))).toEqual({ cleaned: 0 });
    expect(aborts()).toBe(454);
    expect(await sessionsLeft(first)).toBe(250);
    expect(await runOf(third.id)).toEqual(third);
    await ended(third);

    // The storage answers again: a step still examines at most 200, the first in path order.
    __testing.janitorClock = () => 0;
    const fourth = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(fourth))).toEqual({ cleaned: 200 });
    expect(aborts()).toBe(654);
    expect(await left()).toEqual(names(250).slice(200).map((n) => `d/${n}`));
    expect(await runOf(fourth.id)).toEqual(fourth);
    await ended(fourth);

    // The next run clears the 50 after them.
    const fifth = await newRun(job.id);
    expect(await cleanUpDeadRuns(ctxFor(fifth))).toEqual({ cleaned: 50 });
    expect(aborts()).toBe(704);
    expect(await left()).toEqual([]);
    expect((await dst.dump<{ uploads: unknown[] }>()).uploads).toEqual([]);
    expect(await runOf(first.id)).toEqual(first);
    expect(await runOf(fifth.id)).toEqual(fifth);
    await ended(fifth);
  });
});
