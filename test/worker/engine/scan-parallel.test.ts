// The scan in waves (plan 2026-11-22-scan-parallel, Task 3): a step picks up to `concurrency`
// pending folders, lists them at the same time and records them together. Whatever the wave size,
// the step's entry budget or the batch size, a scan ends with the same items, counters, warning
// and queue as the scan one folder at a time; errors keep what the wave listed fine (R7), the
// too-deep cap holds across a wave (R6), and a wave makes fewer D1 round trips.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Job } from "../../../src/db/jobs.js";
import type { Run } from "../../../src/db/runs.js";
import {
  LINK_LOOP,
  LINK_LOOP_CODE,
  MAX_SCAN_CONCURRENCY,
  MAX_TOO_DEEP_FOLDERS,
  SKIPPED_VERSIONS_FOLDER,
  TOO_DEEP_FOLDER,
  UNSUPPORTED_FOLDER,
  UNUSABLE_CURSOR,
  scanStep,
  type ScanBudget,
} from "../../../src/engine/scan.js";
import { Fatal, NotFound, Transient, type Entry, type ListPage, type Provider } from "../../../src/providers/types.js";
import { hookedDb } from "../d1-hooks.js";
import { newRun, privateS3, reload, storedJob } from "./helpers.js";

const TEMP = ".ecs-tmp-1a2b3c4d-0123456789abcdef";

const file = (path: string, size = 1): Entry => ({ path, size, mtime: null, isDir: false, validator: null });
const folder = (path: string): Entry => ({ path, size: 0, mtime: null, isDir: true, validator: null });

/** Folders by path, each a list of pages; a folder not in it is one empty page. */
type Tree = Record<string, ListPage[]>;

/**
 * An in-memory source over `tree`: page i of a folder is answered for cursor `String(i)` (none
 * for the first), with the next one's cursor unless the page sets its own. `errors[dir]` makes
 * every listing of that folder throw.
 */
function memory(tree: Tree, errors: Record<string, () => Error> = {}): Provider {
  return {
    list: async (dir: string, cursor?: string): Promise<ListPage> => {
      const fail = errors[dir];
      if (fail !== undefined) throw fail();
      const pages = tree[dir] ?? [{ entries: [] }];
      const i = cursor === undefined ? 0 : Number(cursor);
      const page = pages[i] ?? { entries: [] };
      if (page.cursor !== undefined || i + 1 >= pages.length) return page;
      return { ...page, cursor: String(i + 1) };
    },
  } as unknown as Provider;
}

interface Watch {
  provider: Provider;
  /** List calls made, calls in flight now, and the most ever in flight at once. */
  stats: { lists: number; inFlight: number; most: number };
}

/**
 * `inner` with its `list` calls counted. Each call waits a timer tick (so calls of one wave
 * overlap), then `before(dir, cursor)` (which may throw or hold), then lists.
 */
function watched(inner: Provider, before?: (dir: string, cursor: string | undefined) => Promise<void> | void): Watch {
  const stats = { lists: 0, inFlight: 0, most: 0 };
  const provider = new Proxy(inner, {
    get(target, key) {
      if (key === "list") {
        return async (dir: string, cursor?: string) => {
          stats.lists++;
          stats.inFlight++;
          stats.most = Math.max(stats.most, stats.inFlight);
          try {
            await new Promise((resolve) => setTimeout(resolve, 0));
            await before?.(dir, cursor);
            return await target.list(dir, cursor);
          } finally {
            stats.inFlight--;
          }
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { provider, stats };
}

/** A D1Database whose `nth` batch (1-based) throws once, as an isolate dying between batches. */
function crashingDb(nth: number): D1Database {
  let batches = 0;
  let failed = false;
  return new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (++batches === nth && !failed) {
            failed = true;
            throw new Error("D1_ERROR: the isolate died");
          }
          return target.batch(stmts);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

type FoldOf = (rel: string) => Promise<string | null>;

/** Steps until the scan is done; the steps taken and their summed subrequests. */
async function scanToEnd(
  run: Run,
  job: Job,
  provider: Provider,
  budget: ScanBudget,
  opts: { db?: D1Database; foldOf?: FoldOf } = {},
): Promise<{ steps: number; subrequests: number }> {
  let subrequests = 0;
  for (let steps = 1; ; steps++) {
    if (steps > 2000) throw new Error("scan did not finish");
    const r = await scanStep(opts.db ?? env.DB, run, job, provider, budget, opts.foldOf);
    subrequests += r.subrequests;
    if (r.done) return { steps, subrequests };
  }
}

interface ItemRow {
  path: string;
  size: number;
  action: string;
  status: string;
  error: string | null;
  fold: string | null;
}

async function itemRows(runId: string): Promise<ItemRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT path, size, action, status, error, fold FROM run_items WHERE run_id = ? ORDER BY path",
  )
    .bind(runId)
    .all<ItemRow>();
  return results;
}

async function queueRows(runId: string): Promise<{ dir: string; cursor: string | null }[]> {
  const { results } = await env.DB.prepare("SELECT dir, cursor FROM scan_queue WHERE run_id = ? ORDER BY dir")
    .bind(runId)
    .all<{ dir: string; cursor: string | null }>();
  return results;
}

const DONE = "\u0000done";

/** Puts the run's `scan_queue` back to `rows` (a crash that lost a step's queue progress). */
async function restoreQueue(runId: string, rows: { dir: string; cursor: string | null }[]): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM scan_queue WHERE run_id = ?").bind(runId),
    ...rows.map((q) => env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, ?)").bind(runId, q.dir, q.cursor)),
  ]);
}

interface Outcome {
  items: ItemRow[];
  filesTotal: number;
  bytesTotal: number;
  filesFailed: number;
  filesSkipped: number;
  scan_empty_folders: number;
  scan_temp_files: number;
  warning: string | null;
  queue: { dir: string; finished: number }[];
}

async function snapshot(run: Run): Promise<Outcome> {
  const r = await reload(run);
  const notes = await env.DB.prepare("SELECT scan_empty_folders, scan_temp_files FROM runs WHERE id = ?")
    .bind(run.id)
    .first<{ scan_empty_folders: number; scan_temp_files: number }>();
  const { results: queue } = await env.DB.prepare(
    "SELECT dir, (cursor IS (char(0) || 'done')) AS finished FROM scan_queue WHERE run_id = ? ORDER BY dir",
  )
    .bind(run.id)
    .all<{ dir: string; finished: number }>();
  return {
    items: await itemRows(run.id),
    filesTotal: r.filesTotal,
    bytesTotal: r.bytesTotal,
    filesFailed: r.filesFailed,
    filesSkipped: r.filesSkipped,
    scan_empty_folders: notes!.scan_empty_folders,
    scan_temp_files: notes!.scan_temp_files,
    warning: r.warning,
    queue,
  };
}

const freshRun = async (jobFields: Record<string, unknown> = {}): Promise<{ job: Job; run: Run }> => {
  const job = await storedJob({ srcPath: "src", dstPath: "backup", ...jobFields });
  return { job, run: await newRun(job.id) };
};

/** Scans `provider` to the end on a fresh job and run; what the run holds then. */
async function outcome(
  provider: Provider,
  budget: ScanBudget,
  opts: { job?: Record<string, unknown>; foldOf?: FoldOf; db?: D1Database } = {},
): Promise<Outcome> {
  const { job, run } = await freshRun(opts.job);
  await scanToEnd(run, job, provider, budget, opts);
  return snapshot(run);
}

// ------------------------------------------------------------------------------------- trees

/** The wide tree's folders: src, 4 below it, 2 below each, 6 below each of those (61 in all). */
function wideFolders(): string[] {
  const dirs = ["src"];
  for (let i = 0; i < 4; i++) {
    dirs.push(`src/d${i}`);
    for (let j = 0; j < 2; j++) {
      dirs.push(`src/d${i}/e${j}`);
      for (let k = 0; k < 6; k++) dirs.push(`src/d${i}/e${j}/f${k}`);
    }
  }
  return dirs;
}

/** (b) mixed: pages, a link, every unsupported reason, versions folders, temp names, empty folders, errors. */
const MIXED: Tree = {
  src: [
    {
      entries: [file("src/a.txt", 3), file("src/b.bin", 4), file("src/c.jpg", 5), folder("src/x"), folder("src/m"), folder("src/e1")],
      unsupported: [
        { path: "src/lnk", isDir: true, reason: "link" },
        { path: "src/bad.txt", isDir: false, reason: "name" },
      ],
    },
    {
      entries: [folder("src/v"), folder("src/gone"), folder("src/dup"), file(`src/${TEMP}`, 6), folder("src/e2")],
      unsupported: [
        { path: "src/und", isDir: false, reason: "undescribed" },
        { path: "src/twin.txt", isDir: false, reason: "duplicate" },
        { path: "src/twinDir", isDir: true, reason: "duplicate" },
      ],
    },
  ],
  "src/x": [{ entries: [file("src/x/excluded.txt", 7)] }],
  "src/m": [
    {
      entries: [file("src/m/1.txt", 8), file("src/m/n\u0000ul.txt", 9), folder("src/m/.ECS-Versions"), folder("src/m/.ecs-versions")],
    },
    {
      entries: [file("src/m/2.txt", 10), file(`src/m/${TEMP}`, 11)],
      unsupported: [
        { path: "src/m/sz.bin", isDir: false, reason: "size" },
        { path: "src/m/unaddr", isDir: false, reason: "unaddressable" },
      ],
    },
    { entries: [file("src/m/3.txt", 12), folder("src/m/e3"), folder("src/m/e4")] },
  ],
  "src/v": [
    { entries: [folder("src/v/.ecs-versions"), file("src/v/k.txt", 13), file(`src/v/${TEMP}`, 14)] },
    { entries: [file("src/v/k2.bin", 15)] },
  ],
};
const MIXED_ERRORS: Record<string, () => Error> = {
  "src/gone": () => new NotFound("gone"),
  "src/dup": () => new Fatal("a duplicate on the path", { code: "duplicate_name" }),
};
const MIXED_JOB = { includeGlob: "**/*.txt,**/*.bin", excludeGlob: "x/**" };

/** (c) deep: a chain to depth 66, side branches past depth 64 (four TOO_DEEP_FOLDER, no loop). */
function deepTree(): Tree {
  const tree: Tree = {};
  let dir = "src";
  let side = "";
  for (let d = 1; d <= 66; d++) {
    const entries = [file(`${dir}/f${d}.txt`, d), folder(`${dir}/d${d}`)];
    if (d === 1) for (let w = 1; w <= 5; w++) entries.push(folder(`src/w${w}`));
    if (d === 64) {
      side = `${dir}/t64`; // at depth 64: its child is too deep
      entries.push(folder(side));
    }
    if (d === 65) entries.push(folder(`${dir}/s65a`), folder(`${dir}/s65b`)); // dir is at depth 64
    tree[dir] = [{ entries }];
    dir = `${dir}/d${d}`;
  }
  tree[side] = [{ entries: [file(`${side}/g.txt`, 2), folder(`${side}/t65`)] }];
  for (let w = 1; w <= 5; w++) tree[`src/w${w}`] = [{ entries: [file(`src/w${w}/a.txt`, w)] }];
  return tree;
}

/** (d) one path listed as a refused name and as a real file, on two pages of one folder, both orders. */
const ORDER: Tree = {
  src: [{ entries: [folder("src/p"), folder("src/q"), ...[1, 2, 3, 4, 5].map((i) => folder(`src/r${i}`))] }],
  "src/p": [{ entries: [file("src/p/n\u0000x.txt", 5)] }, { entries: [file("src/p/n�x.txt", 7)] }],
  "src/q": [{ entries: [file("src/q/n�x.txt", 7)] }, { entries: [file("src/q/n\u0000x.txt", 5)] }],
  ...Object.fromEntries([1, 2, 3, 4, 5].map((i): [string, ListPage[]] => [`src/r${i}`, [{ entries: [file(`src/r${i}/a.txt`, i)] }]])),
};

const foldOf: FoldOf = async (rel) => (rel.endsWith(".bin") ? null : `fold:${rel.toLowerCase()}`);

/** The budgets of test 1: maxEntries 1000 and 3, batchStatements default and 4. */
const BUDGETS: Omit<ScanBudget, "concurrency">[] = [
  { maxEntries: 1000 },
  { maxEntries: 1000, batchStatements: 4 },
  { maxEntries: 3 },
  { maxEntries: 3, batchStatements: 4 },
];

describe("scanStep in waves", { timeout: 180_000 }, () => {
  let wide: Provider;
  let wideBaseline: Outcome;

  beforeAll(async () => {
    const fake = privateS3("scan-waves");
    const files: { path: string; size: number }[] = [];
    const dirs = wideFolders();
    for (let n = 0; n < dirs.length; n++) {
      for (let f = 0; f < 3 + (n % 3); f++) files.push({ path: `${dirs[n]}/file${f}.bin`, size: n + f + 1 });
    }
    await fake.putMany(files);
    wide = fake.provider;
    wideBaseline = await outcome(wide, { maxEntries: 1000 });
  });

  // --------------------------------------------------------------- 1. the same results

  const trees: { name: string; provider: () => Provider; opts?: { job?: Record<string, unknown>; foldOf?: FoldOf } }[] = [
    { name: "(b) mixed", provider: () => memory(MIXED, MIXED_ERRORS), opts: { job: MIXED_JOB } },
    { name: "(c) deep", provider: () => memory(deepTree()) },
    { name: "(d) a path refused and real on two pages of one folder", provider: () => memory(ORDER) },
    { name: "(e) with foldOf", provider: () => memory(MIXED, MIXED_ERRORS), opts: { job: MIXED_JOB, foldOf } },
  ];

  for (const concurrency of [2, 4, 6]) {
    it(`(a) wide, on S3: concurrency ${concurrency} ends as one folder at a time, whatever the budget`, async () => {
      expect(wideBaseline.items.length).toBeGreaterThan(200);
      expect(wideBaseline.queue).toHaveLength(61);
      for (const budget of BUDGETS) {
        expect(await outcome(wide, { ...budget, concurrency }), JSON.stringify(budget)).toEqual(wideBaseline);
      }
    });

    for (const t of trees) {
      it(`${t.name}: concurrency ${concurrency} ends as one folder at a time, whatever the budget`, async () => {
        const baseline = await outcome(t.provider(), { maxEntries: 1000 }, t.opts);
        for (const budget of BUDGETS) {
          expect(await outcome(t.provider(), { ...budget, concurrency }, t.opts), JSON.stringify(budget)).toEqual(baseline);
        }
      });
    }
  }

  it("the trees hold what they are meant to (the baselines are not trivial)", async () => {
    const mixed = await outcome(memory(MIXED, MIXED_ERRORS), { maxEntries: 1000 }, { job: MIXED_JOB });
    expect(mixed.scan_empty_folders).toBe(4);
    expect(mixed.scan_temp_files).toBe(3);
    expect(mixed.filesSkipped).toBe(1);
    expect(mixed.warning).toContain(SKIPPED_VERSIONS_FOLDER);
    expect(mixed.items.map((i) => i.path)).toEqual(
      expect.arrayContaining(["gone/", "dup/", "twinDir/", "twin.txt", "und", "bad.txt", "m/unaddr", "m/sz.bin", "m/n�ul.txt", "m/.ECS-Versions/"]),
    );
    expect(mixed.items.some((i) => i.path.startsWith("x/") || i.path === "c.jpg")).toBe(false);
    const deep = await outcome(memory(deepTree()), { maxEntries: 1000 });
    expect(deep.items.filter((i) => i.error === TOO_DEEP_FOLDER)).toHaveLength(4);
    const order = await outcome(memory(ORDER), { maxEntries: 1000 });
    expect(order.items.filter((i) => i.path.endsWith("n�x.txt"))).toEqual([
      { path: "p/n�x.txt", size: 5, action: "copy", status: "failed", error: expect.any(String), fold: null },
      { path: "q/n�x.txt", size: 7, action: "pending", status: "pending", error: null, fold: null },
    ]);
    const folded = await outcome(memory(MIXED, MIXED_ERRORS), { maxEntries: 1000 }, { job: MIXED_JOB, foldOf });
    expect(folded.items.find((i) => i.path === "m/1.txt")?.fold).toBe("fold:m/1.txt");
  });

  // --------------------------------------------------------------------------- 2. the limit

  it("never lists more folders at once than the concurrency, and reaches it", async () => {
    expect(MAX_SCAN_CONCURRENCY).toBe(6);
    const most = async (budget: ScanBudget) => {
      const w = watched(wide);
      await outcome(w.provider, budget);
      expect(w.stats.lists).toBe(61);
      return w.stats.most;
    };
    for (const concurrency of [2, 4, 6]) expect(await most({ maxEntries: 1000, concurrency }), `concurrency ${concurrency}`).toBe(concurrency);
    expect(await most({ maxEntries: 1000 })).toBe(1);
    expect(await most({ maxEntries: 1000, concurrency: 50 })).toBe(6);
    for (const concurrency of [0, -1, 2.5, Number.NaN]) {
      expect(await most({ maxEntries: 1000, concurrency }), `concurrency ${concurrency}`).toBe(1);
    }
    expect(await most({ maxEntries: 1, concurrency: 6 })).toBe(1);
  });

  // ----------------------------------------------- 3. a step run again after it died midway

  it("a step that dies between batches counts nothing twice; scanning on ends as one at a time", async () => {
    const { job, run } = await freshRun();
    const db = crashingDb(3);
    const budget = { maxEntries: 1000, batchStatements: 4, concurrency: 4 };
    await expect(scanStep(db, run, job, wide, budget)).rejects.toThrow("the isolate died");
    const items = await itemRows(run.id);
    expect(items.length).toBeGreaterThan(0);
    expect((await reload(run)).filesTotal).toBe(items.length);
    await scanToEnd(run, job, wide, budget, { db });
    expect(await snapshot(run)).toEqual(wideBaseline);
  });

  it("a step whose queue progress was lost lists its folders again and counts nothing twice", async () => {
    const { job, run } = await freshRun();
    const budget = { maxEntries: 20, concurrency: 4 };
    expect((await scanStep(env.DB, run, job, wide, budget)).done).toBe(false);
    const before = await queueRows(run.id);
    expect((await scanStep(env.DB, run, job, wide, budget)).done).toBe(false);
    const recorded = (await itemRows(run.id)).length;
    await restoreQueue(run.id, before);
    await scanStep(env.DB, run, job, wide, budget); // the same folders again
    expect((await itemRows(run.id)).length).toBe(recorded);
    expect((await reload(run)).filesTotal).toBe(recorded);
    await scanToEnd(run, job, wide, budget);
    expect(await snapshot(run)).toEqual(wideBaseline);
  });

  // ------------------------------------------------------------------ 4. two attempts at once

  it("two attempts listing the same wave at once count every file once", async () => {
    const { job, run } = await freshRun();
    // The source folder first: its 4 subfolders are the next wave of both attempts.
    expect((await scanStep(env.DB, run, job, wide, { maxEntries: 1 })).done).toBe(false);
    expect((await queueRows(run.id)).filter((q) => q.cursor !== DONE)).toHaveLength(4);
    // Each attempt picks the 4, and every listing is held until all 8 have listed, so neither
    // sees the other's rows.
    let release!: () => void;
    const all = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    const w = watched(wide, async () => {
      if (++held === 8) release();
      await all;
    });
    const budget = { maxEntries: 4, concurrency: 4 };
    await Promise.all([scanStep(env.DB, run, job, w.provider, budget), scanStep(env.DB, run, job, w.provider, budget)]);
    expect(w.stats.lists).toBe(8);
    expect(w.stats.most).toBe(8);
    await scanToEnd(run, job, wide, budget);
    expect(await snapshot(run)).toEqual(wideBaseline);
  });

  // ------------------------------------------------------- 5. one folder of a wave fails to list

  it("a folder whose listing fails stays pending with nothing written; the rest of the wave is recorded", async () => {
    const { job, run } = await freshRun();
    expect((await scanStep(env.DB, run, job, wide, { maxEntries: 1 })).done).toBe(false);
    const down = new Transient("d1 is down");
    let failed = false;
    const w = watched(wide, (dir) => {
      if (dir === "src/d1" && !failed) {
        failed = true;
        throw down;
      }
    });
    const budget = { maxEntries: 4, concurrency: 4 };
    await expect(scanStep(env.DB, run, job, w.provider, budget)).rejects.toBe(down);
    expect(w.stats.lists).toBe(4);
    const queue = await queueRows(run.id);
    const cursorOf = (dir: string) => queue.find((q) => q.dir === dir)?.cursor;
    for (const d of ["src/d0", "src/d2", "src/d3"]) expect(cursorOf(d), d).toBe(DONE);
    expect(cursorOf("src/d1")).toBeNull();
    const items = await itemRows(run.id);
    for (const d of ["d0/", "d2/", "d3/"]) expect(items.some((i) => i.path.startsWith(d)), d).toBe(true);
    expect(items.some((i) => i.path.startsWith("d1/"))).toBe(false);
    expect(queue.some((q) => q.dir.startsWith("src/d1/"))).toBe(false);
    expect(queue.some((q) => q.dir.startsWith("src/d2/"))).toBe(true);
    await scanToEnd(run, job, w.provider, budget);
    expect(await snapshot(run)).toEqual(wideBaseline);
  });

  it("with two folders of a wave failing, the first one's error (in path order) is thrown", async () => {
    const { job, run } = await freshRun();
    expect((await scanStep(env.DB, run, job, wide, { maxEntries: 1 })).done).toBe(false);
    const errors = new Map<string, Error>([
      ["src/d2", new Transient("d2 is down")],
      ["src/d1", new Transient("d1 is down")],
    ]);
    // d2 fails before d1 does: the order of failures in time does not matter.
    const w = watched(wide, async (dir) => {
      const err = errors.get(dir);
      if (err === undefined) return;
      errors.delete(dir);
      if (dir === "src/d1") await new Promise((resolve) => setTimeout(resolve, 5));
      throw err;
    });
    await expect(scanStep(env.DB, run, job, w.provider, { maxEntries: 4, concurrency: 4 })).rejects.toThrow("d1 is down");
    const queue = await queueRows(run.id);
    expect(queue.filter((q) => q.dir === "src/d1" || q.dir === "src/d2")).toEqual([
      { dir: "src/d1", cursor: null },
      { dir: "src/d2", cursor: null },
    ]);
    expect(queue.filter((q) => q.dir === "src/d0" || q.dir === "src/d3").map((q) => q.cursor)).toEqual([DONE, DONE]);
    await scanToEnd(run, job, w.provider, { maxEntries: 1000, concurrency: 4 });
    expect(await snapshot(run)).toEqual(wideBaseline);
  });

  // --------------------------------------------------------------- 6. loops with concurrency 6

  const tooDeepCount = async (runId: string) => (await itemRows(runId)).filter((r) => r.error === TOO_DEEP_FOLDER).length;
  const loopBudget = { maxEntries: 1000, concurrency: 6 };

  /** A source whose folders "src", "src/<link>", "src/<link>/<link>"… each list a.txt and every link. */
  function selfLinked(links: string[]) {
    const stats = { lists: 0 };
    const level = new RegExp(`^src(/(${links.join("|")}))*$`);
    const provider = {
      list: async (d: string): Promise<ListPage> => {
        stats.lists++;
        if (!level.test(d)) return { entries: [] };
        return { entries: [file(`${d}/a.txt`), ...links.map((l) => folder(`${d}/${l}`))] };
      },
    } as unknown as Provider;
    return { provider, stats };
  }

  it("a folder listing itself as a child fails LINK_LOOP within 66 lists; a retried step fails the same and writes nothing", async () => {
    const { provider, stats } = selfLinked(["l"]);
    const { job, run } = await freshRun();
    const err = await scanToEnd(run, job, provider, loopBudget).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    expect((err as Fatal).code).toBe(LINK_LOOP_CODE);
    expect(stats.lists).toBeLessThanOrEqual(66);
    expect(await tooDeepCount(run.id)).toBe(0);
    const items = await itemRows(run.id);
    const queue = await queueRows(run.id);
    await expect(scanStep(env.DB, run, job, provider, loopBudget)).rejects.toThrow(LINK_LOOP);
    expect(await itemRows(run.id)).toEqual(items);
    expect(await queueRows(run.id)).toEqual(queue);
  });

  it("two self-links in one folder fail LINK_LOOP within 65 waves of 6", async () => {
    const { provider, stats } = selfLinked(["l1", "l2"]);
    const { job, run } = await freshRun();
    const err = await scanToEnd(run, job, provider, loopBudget).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    expect(stats.lists).toBeLessThanOrEqual(65 * 6);
  });

  it("branching with new names at each level fails LINK_LOOP with at most 16 too-deep placeholders; a retried step adds none", async () => {
    let lists = 0;
    const branching = {
      list: async (d: string) => {
        lists++;
        const depth = d.split("/").length;
        return { entries: [folder(`${d}/x${depth}a`), folder(`${d}/x${depth}b`)] };
      },
    } as unknown as Provider;
    const { job, run } = await freshRun();
    const err = await scanToEnd(run, job, branching, loopBudget).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    const held = await tooDeepCount(run.id);
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(MAX_TOO_DEEP_FOLDERS);
    expect(lists).toBeLessThanOrEqual(66 * 6);
    await expect(scanStep(env.DB, run, job, branching, loopBudget)).rejects.toThrow(LINK_LOOP);
    expect(await tooDeepCount(run.id)).toBe(held);
  });

  it("the folder of a wave that brings the too-deep count above 16 is not written, nor any after it; the ones before it are", async () => {
    const { job, run } = await freshRun();
    const base = `src/${Array.from({ length: 63 }, (_, i) => `d${i + 1}`).join("/")}`;
    const wave = [1, 2, 3, 4].map((i) => `${base}/w${i}`); // at depth 64
    // Six too-deep children each: 6, 12, then 18 at the third folder.
    const tree: Tree = Object.fromEntries(
      wave.map((d): [string, ListPage[]] => [d, [{ entries: [file(`${d}/f.txt`), ...[1, 2, 3, 4, 5, 6].map((c) => folder(`${d}/c${c}`))] }]]),
    );
    await env.DB.batch([
      env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, 'src', ?)").bind(run.id, DONE),
      ...wave.map((d) => env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, NULL)").bind(run.id, d)),
    ]);
    const err = await scanStep(env.DB, run, job, memory(tree), loopBudget).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    const rel = (d: string) => d.slice("src/".length);
    const items = await itemRows(run.id);
    expect(items.filter((i) => i.error === TOO_DEEP_FOLDER)).toHaveLength(12);
    for (const d of wave.slice(0, 2)) expect(items.some((i) => i.path === `${rel(d)}/f.txt`), d).toBe(true);
    for (const d of wave.slice(2)) expect(items.some((i) => i.path.startsWith(`${rel(d)}/`)), d).toBe(false);
    expect(await queueRows(run.id)).toEqual([
      { dir: "src", cursor: DONE },
      { dir: wave[0]!, cursor: DONE },
      { dir: wave[1]!, cursor: DONE },
      { dir: wave[2]!, cursor: null },
      { dir: wave[3]!, cursor: null },
    ]);
    // A retried step picks the third again and fails the same way.
    await expect(scanStep(env.DB, run, job, memory(tree), loopBudget)).rejects.toThrow(LINK_LOOP);
    expect(await itemRows(run.id)).toEqual(items);
  });

  // ------------------------------------------- 7. a classification error drops the rest of the wave

  it("a page with an unusable cursor drops its folder and the ones after it; the ones before it are recorded", async () => {
    const tree: Tree = {
      src: [{ entries: ["a", "b", "c", "d"].map((n) => folder(`src/${n}`)) }],
      "src/a": [{ entries: [file("src/a/1.txt")] }],
      "src/b": [{ entries: [file("src/b/1.txt")], cursor: "\u0000x" }],
      "src/c": [{ entries: [file("src/c/1.txt")] }],
      "src/d": [{ entries: [file("src/d/1.txt")] }],
    };
    const { job, run } = await freshRun();
    expect((await scanStep(env.DB, run, job, memory(tree), { maxEntries: 1 })).done).toBe(false);
    const err = await scanStep(env.DB, run, job, memory(tree), { maxEntries: 1000, concurrency: 4 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(UNUSABLE_CURSOR);
    expect((await itemRows(run.id)).map((i) => i.path)).toEqual(["a/1.txt"]);
    expect(await queueRows(run.id)).toEqual([
      { dir: "src", cursor: DONE },
      { dir: "src/a", cursor: DONE },
      { dir: "src/b", cursor: null },
      { dir: "src/c", cursor: null },
      { dir: "src/d", cursor: null },
    ]);
  });

  // ------------------------------------------------------------------ 8. fewer round trips

  it("a wave of 6 makes at most a quarter of the D1 round trips, with as many list calls", async () => {
    const tree: Tree = Object.fromEntries(
      wideFolders().map((d): [string, ListPage[]] => {
        const subs = wideFolders().filter((s) => s.startsWith(`${d}/`) && !s.slice(d.length + 1).includes("/"));
        return [d, [{ entries: [file(`${d}/1.txt`), file(`${d}/2.txt`), file(`${d}/3.txt`), ...subs.map(folder)] }]];
      }),
    );
    const measure = async (concurrency: number) => {
      let trips = 0;
      let batches = 0;
      const db = hookedDb(env.DB, {
        before: () => {
          trips++;
        },
        beforeBatch: () => {
          trips++;
          batches++;
        },
      });
      const w = watched(memory(tree));
      const { job, run } = await freshRun();
      const r = await scanToEnd(run, job, w.provider, { maxEntries: 1000, concurrency }, { db });
      expect(await snapshot(run)).toMatchObject({ filesTotal: 61 * 3 });
      return { ...r, trips, batches, lists: w.stats.lists };
    };
    const one = await measure(1);
    const six = await measure(6);
    expect(one.lists).toBe(61);
    expect(six.lists).toBe(61);
    expect(six.trips).toBeLessThanOrEqual(one.trips / 4);
    for (const m of [one, six]) expect(m.subrequests).toBeGreaterThanOrEqual(m.trips + m.lists);
    // The one-folder formula: 1 for the source row; per folder the pick, the list call, one
    // existence lookup (3 files, ≤ 99 a query) and its batches; at the end the empty pick, as
    // counted (+2), and the warning (+1).
    expect(one.steps).toBe(1);
    const lookups = one.lists;
    expect(one.subrequests).toBe(1 + 2 * one.lists + lookups + one.batches + 3);
  });

  // ------------------------------------------------------- 9. notes and the versions warning

  it("two folders of one wave each skipping .ecs-versions set the warning once", async () => {
    const tree: Tree = {
      src: [{ entries: [folder("src/a"), folder("src/b")] }],
      "src/a": [{ entries: [file("src/a/1.txt"), folder("src/a/.ecs-versions")] }],
      "src/b": [{ entries: [file("src/b/1.txt"), folder("src/b/.ecs-versions")] }],
    };
    const { job, run } = await freshRun();
    expect((await scanStep(env.DB, run, job, memory(tree), { maxEntries: 1 })).done).toBe(false);
    const w = watched(memory(tree));
    await scanToEnd(run, job, w.provider, { maxEntries: 1000, concurrency: 2 });
    expect(w.stats.most).toBe(2);
    expect((await reload(run)).warning).toBe(SKIPPED_VERSIONS_FOLDER);
  });

  it("the empty folders and temp files of a wave listed twice are counted once", async () => {
    const tree: Tree = {
      src: [{ entries: ["e1", "e2", "t1", "t2"].map((n) => folder(`src/${n}`)) }],
      "src/t1": [{ entries: [file("src/t1/a.txt"), file(`src/t1/${TEMP}`)] }],
      "src/t2": [{ entries: [file("src/t2/a.txt"), file(`src/t2/${TEMP}`)] }],
    };
    const notes = async (of: Run) => {
      const s = await snapshot(of);
      return { empty: s.scan_empty_folders, temp: s.scan_temp_files, files: s.filesTotal };
    };
    const budget = { maxEntries: 4, concurrency: 4 };

    // Two attempts list the same wave at once (each listing held until all 8 have listed): both
    // write it; only the first moves each folder's cursor, and only it counts.
    const { job, run } = await freshRun();
    expect((await scanStep(env.DB, run, job, memory(tree), { maxEntries: 1 })).done).toBe(false);
    let release!: () => void;
    const all = new Promise<void>((resolve) => (release = resolve));
    let held = 0;
    const w = watched(memory(tree), async () => {
      if (++held === 8) release();
      await all;
    });
    await Promise.all([scanStep(env.DB, run, job, w.provider, budget), scanStep(env.DB, run, job, w.provider, budget)]);
    expect(w.stats.lists).toBe(8);
    expect(await notes(run)).toEqual({ empty: 2, temp: 2, files: 2 });
    await scanToEnd(run, job, memory(tree), budget);
    expect(await notes(run)).toEqual({ empty: 2, temp: 2, files: 2 });

    // A wave that dies on any of its batches. With 3 statements a batch the wave is 6 batches:
    // [e1 notes, finish], [e2 notes, finish], [t1 file], [t1 notes, finish], [t2 file],
    // [t2 notes, finish]; so t1's and t2's items commit one batch before their notes and cursor.
    // Whichever batch dies, nothing is counted without its rows, and the retry ends with each
    // note counted once.
    const small = { ...budget, batchStatements: 3 };
    const sizes: number[] = [];
    const counted = await freshRun();
    expect((await scanStep(env.DB, counted.run, counted.job, memory(tree), { maxEntries: 1 })).done).toBe(false);
    const counting = hookedDb(env.DB, {
      beforeBatch: (size) => {
        sizes.push(size);
      },
    });
    await scanStep(counting, counted.run, counted.job, memory(tree), small);
    expect(sizes).toEqual([2, 2, 2, 2, 2, 2]);
    for (let nth = 1; nth <= sizes.length; nth++) {
      const { job, run } = await freshRun();
      expect((await scanStep(env.DB, run, job, memory(tree), { maxEntries: 1 })).done).toBe(false);
      await expect(scanStep(crashingDb(nth), run, job, memory(tree), small), `batch ${nth}`).rejects.toThrow("the isolate died");
      const after = await notes(run);
      expect(after.files, `batch ${nth}`).toBe((await itemRows(run.id)).length);
      // Batches 1–2 hold e1's and e2's notes; 4 and 6 t1's and t2's; 3 and 5 t1's and t2's files.
      expect(after, `batch ${nth}`).toEqual({
        empty: Math.min(nth - 1, 2),
        temp: (nth > 4 ? 1 : 0) + (nth > 6 ? 1 : 0),
        files: (nth > 3 ? 1 : 0) + (nth > 5 ? 1 : 0),
      });
      await scanToEnd(run, job, memory(tree), small);
      expect(await notes(run), `batch ${nth}`).toEqual({ empty: 2, temp: 2, files: 2 });
    }
  });

  it("a wave that dies on any batch, a folder split across batches or sharing one with the next, counts nothing twice", async () => {
    // 13 folders; one empty, one with a temp-named file. With 3 statements a batch a folder's
    // items and subfolders commit before its cursor, and that cursor shares a batch with the next
    // folder's items; with 5, two leaf folders share a batch whole.
    const tree: Tree = {};
    const dirs = ["src", ...[0, 1, 2, 3].map((i) => `src/d${i}`)];
    const put = (dir: string, files: number, subs: string[], extra: Entry[] = []) => {
      tree[dir] = [
        { entries: [...Array.from({ length: files }, (_, f) => file(`${dir}/f${f}.bin`, f + dir.length)), ...subs.map(folder), ...extra] },
      ];
    };
    put("src", 2, dirs.slice(1));
    for (let i = 0; i < 4; i++) {
      const d = `src/d${i}`;
      put(d, 3 + (i % 3), [`${d}/e0`, `${d}/e1`]);
      put(`${d}/e0`, 3, []);
      if (i === 2) put(`${d}/e1`, 2, [], [file(`${d}/e1/${TEMP}`, 9)]);
      else if (i !== 1) put(`${d}/e1`, 3, []); // src/d1/e1 is empty
    }
    const files = (dir: string) =>
      (tree[dir] ?? []).flatMap((p) => p.entries).filter((e) => !e.isDir && !e.path.endsWith(TEMP)).map((e) => e.path.slice("src/".length));
    const baseline = await outcome(memory(tree), { maxEntries: 1000 });
    expect(baseline).toMatchObject({ scan_empty_folders: 1, scan_temp_files: 1 });
    expect(baseline.queue).toHaveLength(13);

    for (const batchStatements of [3, 5]) {
      const budget = { maxEntries: 1000, batchStatements, concurrency: 4 };
      let total = 0;
      const counting = hookedDb(env.DB, {
        beforeBatch: () => {
          total++;
        },
      });
      const measured = await freshRun();
      await scanToEnd(measured.run, measured.job, memory(tree), budget, { db: counting });
      expect(total).toBeGreaterThan(5);
      for (let nth = 1; nth <= total; nth++) {
        const label = `batchStatements ${batchStatements}, batch ${nth}`;
        const { job, run } = await freshRun();
        const db = crashingDb(nth);
        await expect(scanToEnd(run, job, memory(tree), budget, { db }), label).rejects.toThrow("the isolate died");
        // Counted exactly what was recorded: no double count, no count without its row.
        const items = await itemRows(run.id);
        const r = await reload(run);
        expect(r.filesTotal, label).toBe(items.length);
        expect(r.bytesTotal, label).toBe(items.reduce((n, i) => n + i.size, 0));
        // A finished folder has all its items (its cursor never commits before them).
        const recorded = new Set(items.map((i) => i.path));
        for (const q of await queueRows(run.id)) {
          if (q.cursor !== DONE) continue;
          for (const p of files(q.dir)) expect(recorded.has(p), `${label}: ${p} of finished ${q.dir}`).toBe(true);
        }
        await scanToEnd(run, job, memory(tree), budget, { db });
        expect(await snapshot(run), label).toEqual(baseline);
      }
    }
  });

  it("a too-deep placeholder another folder of the wave records first, under another error, does not count toward the cap", async () => {
    // Two folders at depth 64; "a" (first) reports b/c as an unsupported folder, and "b" lists c
    // and 16 more subfolders, all too deep. One at a time, "a" is committed before "b" is
    // checked, so b/c is an existing path and "b" adds 16: the cap holds. A wave must agree.
    const base = `src/${Array.from({ length: 63 }, (_, i) => `d${i + 1}`).join("/")}`;
    const [a, b] = [`${base}/a`, `${base}/b`];
    const tree: Tree = {
      [a]: [{ entries: [file(`${a}/f.txt`)], unsupported: [{ path: `${b}/c`, isDir: true, reason: "name" }] }],
      [b]: [{ entries: [folder(`${b}/c`), ...Array.from({ length: 16 }, (_, i) => folder(`${b}/c${i + 1}`))] }],
    };
    const scan = async (concurrency: number) => {
      const { job, run } = await freshRun();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, 'src', ?)").bind(run.id, DONE),
        ...[a, b].map((d) => env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, NULL)").bind(run.id, d)),
      ]);
      await scanToEnd(run, job, memory(tree), { maxEntries: 1000, concurrency });
      return snapshot(run);
    };
    const one = await scan(1);
    expect(one.items.filter((i) => i.error === TOO_DEEP_FOLDER)).toHaveLength(MAX_TOO_DEEP_FOLDERS);
    expect(one.items.find((i) => i.path === `${b.slice("src/".length)}/c/`)?.error).toBe(UNSUPPORTED_FOLDER);
    expect(await scan(2)).toEqual(one);
  });
});
