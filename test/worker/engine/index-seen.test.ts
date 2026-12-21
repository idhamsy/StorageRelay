// Index entries seen by a run (plan 2026-12-02 "fewer D1 writes"): what the entry types read back
// (Task 2: `seenRunId`, `fold`), and the statements that mark, count, back-fill and look up
// entries (Task 4).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  SEEN_PATHS,
  SEEN_PATH_BYTES,
  backfillFoldStmts,
  countSeen,
  entriesSharingCopy,
  getEntries,
  getEntry,
  markSeenStmts,
  markedPaths,
  removeSharedEntryStmt,
  sharedFolds,
  upsertEntry,
  upsertEntryStmt,
  type IndexEntry,
  type SeenGroup,
} from "../../../src/db/index-entries.js";
import { insertDeletionStmts, insertScannedStmts } from "../../../src/db/items.js";
import { type Run, type RunStatus, getRun, setStatus } from "../../../src/db/runs.js";
import type { Job } from "../../../src/db/jobs.js";
import { PLAN_PATH_BYTES } from "../../../src/engine/plan.js";
import { hookedDb } from "../d1-hooks.js";
import { newRun, storedJob } from "./helpers.js";

describe("the entry types read the columns of migration 0019 (Task 2)", () => {
  it("getEntry answers seenRunId; getEntries answers repair, seenRunId and fold", async () => {
    const job = await storedJob({ transform: "plain" });
    const earlier = await newRun(job.id);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    const base = { jobId: job.id, size: 1, mtime: 5, validator: null, dstSize: 1, lastRunId: earlier.id, keyId: null };
    await upsertEntry(env.DB, { ...base, path: "a.txt", dstPath: "out/a.txt" });
    await upsertEntry(env.DB, { ...base, path: "B.txt", dstPath: "out/B.txt" });
    const run = await newRun(job.id);
    await env.DB.prepare("UPDATE index_entries SET seen_run_id = ?, fold = 'b.txt', repair = 1 WHERE job_id = ? AND path = 'B.txt'")
      .bind(run.id, job.id)
      .run();

    expect(await getEntry(env.DB, job.id, "a.txt")).toEqual({ ...base, path: "a.txt", dstPath: "out/a.txt", seenRunId: null });
    expect(await getEntry(env.DB, job.id, "B.txt")).toEqual({ ...base, path: "B.txt", dstPath: "out/B.txt", seenRunId: run.id });
    const planned = await getEntries(env.DB, job.id, ["a.txt", "B.txt", "absent.txt"]);
    expect([...planned.keys()].sort()).toEqual(["B.txt", "a.txt"]);
    expect(planned.get("a.txt")).toEqual({ ...base, path: "a.txt", dstPath: "out/a.txt", repair: false, seenRunId: null, fold: null });
    expect(planned.get("B.txt")).toEqual({ ...base, path: "B.txt", dstPath: "out/B.txt", repair: true, seenRunId: run.id, fold: "b.txt" });
  });
});

// ------------------------------------------------------------------------------------- Task 4

/** The run's counters and mirror state, as the mark's counter changes them. */
async function counters(runId: string) {
  return env.DB.prepare(
    `SELECT files_total, files_skipped, files_unchanged, bytes_total, bytes_unchanged, bytes_done, mirror_state
       FROM runs WHERE id = ?`,
  )
    .bind(runId)
    .first<Record<string, number | string | null>>();
}

/** The paths of the job's entries the run marked, sorted. */
async function marksOf(jobId: string, runId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? AND seen_run_id = ? ORDER BY path")
    .bind(jobId, runId)
    .all<{ path: string }>();
  return results.map((r) => r.path);
}

/** An entry of `jobId` at `path` as an earlier run (`lastRunId`) left it; `size` bytes. */
const entryAt = (jobId: string, path: string, size: number, lastRunId: string): IndexEntry => ({
  jobId,
  path,
  size,
  mtime: 1_700_000_000_000,
  validator: null,
  dstPath: `out/${path}`,
  dstSize: size,
  lastRunId,
  keyId: null,
});

/**
 * A plain job whose index holds `n` entries (`d/f<i>.txt`, i + 1 bytes each) left by a finished
 * run, and its new run in `status` (scanning by default).
 */
async function indexed(n: number, status: RunStatus = "scanning"): Promise<{ job: Job; run: Run; paths: string[]; bytes: number }> {
  const job = await storedJob({ transform: "plain" });
  const earlier = await newRun(job.id);
  expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
  const paths = Array.from({ length: n }, (_, i) => `d/f${String(i).padStart(4, "0")}.txt`);
  for (let i = 0; i < n; i += 50) {
    await env.DB.batch(paths.slice(i, i + 50).map((p, k) => upsertEntryStmt(env.DB, entryAt(job.id, p, i + k + 1, earlier.id), earlier.id)));
  }
  const run = await newRun(job.id);
  for (const s of ["scanning", "planning", "transferring"] as const) {
    if (status === "queued") break;
    expect(await setStatus(env.DB, run.id, s)).toBe(true);
    if (s === status) break;
  }
  expect((await getRun(env.DB, run.id))?.status).toBe(status);
  return { job, run, paths, bytes: (n * (n + 1)) / 2 };
}

/** Runs each group in a batch of its own; per group what its counter and its mark changed. */
async function apply(groups: readonly SeenGroup[], db: D1Database = env.DB): Promise<{ counted: number; marked: number }[]> {
  const out: { counted: number; marked: number }[] = [];
  for (const g of groups) {
    const [counter, mark] = await db.batch(g.stmts);
    out.push({ counted: counter!.meta.changes, marked: mark!.meta.changes });
  }
  return out;
}

describe("markSeenStmts: the scan marks the entries of unchanged files and counts exactly those (Task 4)", () => {
  it("marks and counts N entries, sets the sentinel once; applied again it changes and counts nothing", async () => {
    const { job, run, paths, bytes } = await indexed(10);
    const groups = markSeenStmts(env.DB, run.id, job.id, paths);
    expect(groups.map((g) => g.paths)).toEqual([paths]);
    expect(await apply(groups)).toEqual([{ counted: 1, marked: 10 }]);
    const after = {
      files_total: 10,
      files_skipped: 10,
      files_unchanged: 10,
      bytes_total: bytes,
      bytes_unchanged: bytes,
      bytes_done: 0,
      mirror_state: "settled",
    };
    expect(await counters(run.id)).toEqual(after);
    expect(await marksOf(job.id, run.id)).toEqual(paths);
    expect(await countSeen(env.DB, job.id, run.id)).toBe(10);
    expect((await getEntry(env.DB, job.id, paths[0]!))?.seenRunId).toBe(run.id);

    // A page listed again, or a retried step: nothing changes, nothing counts twice.
    expect(await apply(markSeenStmts(env.DB, run.id, job.id, paths))).toEqual([{ counted: 0, marked: 0 }]);
    expect(await counters(run.id)).toEqual(after);
  });

  it("a path given twice is marked and counted once", async () => {
    const { job, run, paths } = await indexed(3);
    const groups = markSeenStmts(env.DB, run.id, job.id, [...paths, paths[0]!, paths[2]!]);
    expect(groups.map((g) => g.paths)).toEqual([paths]);
    await apply(groups);
    expect(await counters(run.id)).toMatchObject({ files_total: 3, files_unchanged: 3, bytes_total: 6 });
  });

  it("two batches started together end as one", async () => {
    const { job, run, paths, bytes } = await indexed(20);
    const groups = markSeenStmts(env.DB, run.id, job.id, paths);
    const [a, b] = await Promise.all([apply(groups), apply(groups)]);
    expect([a![0]!.marked, b![0]!.marked].sort()).toEqual([0, 20]);
    expect(await counters(run.id)).toMatchObject({ files_total: 20, files_skipped: 20, files_unchanged: 20, bytes_total: bytes });
  });

  it("a path the run has a row for is neither marked nor counted; a path without an entry changes nothing; the mark tells the shortfall (I1)", async () => {
    const { job, run, paths } = await indexed(10);
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, ?, 1)").bind(run.id, paths[0]).run();
    const groups = markSeenStmts(env.DB, run.id, job.id, [...paths, "absent.txt"]);
    expect(groups[0]!.paths).toHaveLength(11);
    expect(await apply(groups)).toEqual([{ counted: 1, marked: 9 }]);
    expect(await marksOf(job.id, run.id)).toEqual(paths.slice(1));
    expect(await counters(run.id)).toMatchObject({ files_total: 9, files_unchanged: 9, files_skipped: 9 });
    // What the scan's check after the batch reads: which of the group's paths carry the mark.
    expect([...(await markedPaths(env.DB, job.id, run.id, groups[0]!.paths))].sort()).toEqual(paths.slice(1));
  });

  it("(I1) an entry removed between the decision and the batch: the mark falls short by exactly that path, which nothing counts", async () => {
    const { job, run, paths, bytes } = await indexed(5);
    const groups = markSeenStmts(env.DB, run.id, job.id, paths);
    await env.DB.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ?").bind(job.id, paths[3]).run();
    expect(await apply(groups)).toEqual([{ counted: 1, marked: 4 }]);
    expect(await counters(run.id)).toMatchObject({ files_total: 4, files_unchanged: 4, bytes_total: bytes - 4, bytes_unchanged: bytes - 4 });
    const marked = await markedPaths(env.DB, job.id, run.id, paths);
    expect(paths.filter((p) => !marked.has(p))).toEqual([paths[3]]);
  });

  it("(C1) a run that is not active marks and counts nothing; a run of another job marks nothing; a late group of a cancelled run never takes the next run's marks", async () => {
    const { job, run, paths } = await indexed(4);
    const late = markSeenStmts(env.DB, run.id, job.id, paths);
    expect(await setStatus(env.DB, run.id, "cancelled")).toBe(true);
    expect(await apply(late)).toEqual([{ counted: 0, marked: 0 }]);
    expect(await counters(run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });
    expect(await marksOf(job.id, run.id)).toEqual([]);

    // The job's next run marks the entries; the cancelled run's late group, applied again, changes nothing.
    const next = await newRun(job.id);
    expect(await setStatus(env.DB, next.id, "scanning")).toBe(true);
    expect(await apply(markSeenStmts(env.DB, next.id, job.id, paths))).toEqual([{ counted: 1, marked: 4 }]);
    expect(await apply(late)).toEqual([{ counted: 0, marked: 0 }]);
    expect(await marksOf(job.id, next.id)).toEqual(paths);

    // The active run of another job, given this job's id: nothing (the run is not this job's).
    const other = await indexed(1);
    expect(await apply(markSeenStmts(env.DB, other.run.id, job.id, paths))).toEqual([{ counted: 0, marked: 0 }]);
    expect(await marksOf(job.id, next.id)).toEqual(paths);
    expect(await counters(other.run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });
  });

  it("an active run with nothing to count writes nothing: the sentinel stays NULL; this job's run with another job's id marks and counts nothing", async () => {
    const { job, run } = await indexed(2);
    expect(await apply(markSeenStmts(env.DB, run.id, job.id, ["absent-1.txt", "absent-2.txt"]))).toEqual([{ counted: 0, marked: 0 }]);
    expect(await counters(run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });

    // Another job whose index holds the same paths: this run, given that job's id, changes nothing there.
    const other = await indexed(2);
    expect(await apply(markSeenStmts(env.DB, run.id, other.job.id, other.paths))).toEqual([{ counted: 0, marked: 0 }]);
    expect(await marksOf(other.job.id, run.id)).toEqual([]);
    expect(await counters(run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });
    expect(await counters(other.run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });
  });

  it("an existing mirror state is not overwritten", async () => {
    const { job, run, paths } = await indexed(2);
    await env.DB.prepare("UPDATE runs SET mirror_state = 'skipped:scan_incomplete' WHERE id = ?").bind(run.id).run();
    await apply(markSeenStmts(env.DB, run.id, job.id, paths));
    expect(await counters(run.id)).toMatchObject({ files_unchanged: 2, mirror_state: "skipped:scan_incomplete" });
  });

  it("bytes: while the run is queued, scanning or cancelling only bytes_unchanged grows (the move to planning credits it; a run cancelled while scanning stays at 0 %); in planning or later, bytes_done grows too", async () => {
    for (const status of ["queued", "scanning", "cancelling", "planning", "transferring"] as const) {
      const { job, run, paths, bytes } = await indexed(3, status === "cancelling" ? "scanning" : status);
      // A cancel requested during the scan; the step in flight still commits its marks.
      if (status === "cancelling") await env.DB.prepare("UPDATE runs SET status = 'cancelling' WHERE id = ?").bind(run.id).run();
      await apply(markSeenStmts(env.DB, run.id, job.id, paths));
      const late = status === "planning" || status === "transferring";
      expect(await counters(run.id), status).toMatchObject({
        bytes_total: bytes,
        bytes_unchanged: bytes,
        bytes_done: late ? bytes : 0,
        files_unchanged: 3,
      });
    }
  });

  it("groups hold at most SEEN_PATH_BYTES of paths (as a plan step: PLAN_PATH_BYTES), never fewer than one path", () => {
    expect(SEEN_PATH_BYTES).toBe(PLAN_PATH_BYTES);
    const big = (c: string) => c.repeat(100_000);
    const paths = [big("a"), big("b"), big("c"), big("d"), "e", big("f").repeat(3)];
    const groups = markSeenStmts(env.DB, "run", "job", paths);
    expect(groups.map((g) => g.paths)).toEqual([[paths[0], paths[1]], [paths[2], paths[3], "e"], [paths[5]]]);
    for (const g of groups) expect(g.stmts).toHaveLength(2);
    expect(markSeenStmts(env.DB, "run", "job", [])).toEqual([]);
  });

  it("(final review I2) groups also hold at most SEEN_PATHS paths, however short; a repeated path counts once", () => {
    expect(SEEN_PATHS).toBe(5000);
    const paths = Array.from({ length: 2 * SEEN_PATHS + 1 }, (_, i) => `p${i}`);
    const groups = markSeenStmts(env.DB, "run", "job", [...paths, paths[0]!]);
    expect(groups.map((g) => g.paths.length)).toEqual([SEEN_PATHS, SEEN_PATHS, 1]);
    expect(groups.flatMap((g) => g.paths)).toEqual(paths);
    // The bound JSON stays far inside D1's 2 MB per value with any names (6× escaping of
    // SEEN_PATH_BYTES, plus quotes and a comma per path).
    expect(SEEN_PATH_BYTES * 6 + SEEN_PATHS * 3 + 2).toBeLessThan(2_000_000);
  });

  it("rows written: 100 entries cost 100 marks plus one counter row per group, each as much as one plain row update (no index entry)", async () => {
    const { job, run, paths } = await indexed(100);
    let written = 0;
    const db = hookedDb(env.DB, {
      meta: (m) => {
        if (typeof m.rows_written === "number") written += m.rows_written;
      },
    });
    // What one row update of a column in no index costs, on each table, measured here (mtime, not
    // seen_run_id itself: an index on seen_run_id, which Ruling 1 forbids, would then show).
    const spare = await indexed(1);
    written = 0;
    await db.prepare("UPDATE index_entries SET mtime = mtime + 1 WHERE job_id = ? AND path = ?").bind(spare.job.id, spare.paths[0]).run();
    const perEntry = written;
    written = 0;
    await db.prepare("UPDATE runs SET files_total = files_total + 1 WHERE id = ?").bind(spare.run.id).run();
    const perRun = written;
    expect(perEntry).toBeGreaterThan(0);
    expect(perRun).toBeGreaterThan(0);

    const groups = markSeenStmts(env.DB, run.id, job.id, paths);
    written = 0;
    await apply(groups, db);
    expect(written).toBe(100 * perEntry + groups.length * perRun);
    // Again: nothing to mark, nothing written.
    written = 0;
    await apply(markSeenStmts(env.DB, run.id, job.id, paths), db);
    expect(written).toBe(0);
  });

  it("query plans: the mark and its counter seek index_entries by its primary key per path; no scan", async () => {
    const { job, run, paths } = await indexed(2);
    const [group] = markSeenStmts(env.DB, run.id, job.id, paths);
    expect(group).toBeDefined();
    // The two statements' SQL, read back through a recording database.
    const sql: string[] = [];
    const recording = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") {
          return (q: string) => {
            sql.push(q);
            return target.prepare(q);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    markSeenStmts(recording, run.id, job.id, paths);
    expect(sql).toHaveLength(2);
    for (const q of sql) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${q}`).bind(run.id, job.id, JSON.stringify(paths)).all<{ detail: string }>();
      const details = results.map((r) => r.detail);
      expect(
        details.some((d) =>
          /^SEARCH (TABLE )?(index_entries|index_entries AS e|e) USING (COVERING )?INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)/.test(d),
        ),
        details.join(" | "),
      ).toBe(true);
      expect(details.filter((d) => /^SCAN (TABLE )?(index_entries|index_entries AS e|e)\b|^SCAN (TABLE )?run_items\b/.test(d)), details.join(" | ")).toEqual([]);
    }
  });
});

describe("the scan's guarded insert (insertScannedStmts with unlessSeenBy) (final review m2)", () => {
  it("query plans: the insert and its counter test the mark by a primary-key seek of index_entries per path; no scan", async () => {
    const { job, run, paths } = await indexed(2);
    // The SQL and the binds of each statement, read back through a recording database.
    const made: { sql: string; binds: unknown[] }[] = [];
    const recording = {
      prepare: (sql: string) => ({
        bind: (...binds: unknown[]) => {
          made.push({ sql, binds });
          return env.DB.prepare(sql).bind(...binds);
        },
      }),
    } as unknown as D1Database;
    const entries = [...paths, "new.txt"].map((path) => ({ path, size: 1, mtime: null, isDir: false, validator: null }));
    const folds = new Map(entries.map((e) => [e.path, e.path.toLowerCase()]));
    // As the scan calls it: a new file's rows (with and without clash keys) and an ordinary
    // placeholder's (failed) rows.
    insertScannedStmts(recording, run.id, entries, null, undefined, job.id);
    insertScannedStmts(recording, run.id, entries, null, folds, job.id);
    insertScannedStmts(recording, run.id, entries, "a placeholder", undefined, job.id);
    expect(made).toHaveLength(6);
    const onEntries = /^(SEARCH|SCAN) (TABLE )?(index_entries|index_entries AS e|e)\b/;
    const bySeek = /^SEARCH (TABLE )?(index_entries|index_entries AS e|e) USING (COVERING )?INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)/;
    for (const { sql, binds } of made) {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
      const details = results.map((r) => r.detail);
      const reads = details.filter((d) => onEntries.test(d));
      // The counter reads the mark once per counted column; the insert once.
      expect(reads.length, details.join(" | ")).toBeGreaterThan(0);
      expect(reads.filter((d) => !bySeek.test(d)), details.join(" | ")).toEqual([]);
      expect(details.filter((d) => /^SCAN (TABLE )?(run_items|run_items AS i|i)\b/.test(d)), details.join(" | ")).toEqual([]);
    }
  });
});

describe("index entries store the clash key of their item when inserted, never when replaced (Task 4, Ruling 6)", () => {
  it("a new entry takes the fold of the run's item; a replaced one keeps its fold and its mark; an entry without an item row stores none", async () => {
    const job = await storedJob({ transform: "plain" });
    const run = await newRun(job.id);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO run_items (run_id, path, size, fold) VALUES (?, 'A.txt', 1, 'a.txt')").bind(run.id),
      env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'plain.txt', 1)").bind(run.id),
    ]);
    const row = (path: string) =>
      env.DB.prepare("SELECT fold, seen_run_id, size FROM index_entries WHERE job_id = ? AND path = ?").bind(job.id, path).first();

    await upsertEntryStmt(env.DB, entryAt(job.id, "A.txt", 1, run.id), run.id).run();
    await upsertEntryStmt(env.DB, entryAt(job.id, "plain.txt", 1, run.id), run.id).run();
    await upsertEntryStmt(env.DB, entryAt(job.id, "no-item.txt", 1, run.id), run.id).run();
    expect(await row("A.txt")).toEqual({ fold: "a.txt", seen_run_id: null, size: 1 });
    expect(await row("plain.txt")).toEqual({ fold: null, seen_run_id: null, size: 1 });
    expect(await row("no-item.txt")).toEqual({ fold: null, seen_run_id: null, size: 1 });

    await env.DB.prepare("UPDATE index_entries SET fold = 'stored', seen_run_id = 'r-earlier' WHERE job_id = ? AND path = 'A.txt'").bind(job.id).run();
    await upsertEntryStmt(env.DB, entryAt(job.id, "A.txt", 7, run.id), run.id).run();
    expect(await row("A.txt")).toEqual({ fold: "stored", seen_run_id: "r-earlier", size: 7 });
    // upsertEntry (seeding helper) defaults the run to the entry's lastRunId.
    await upsertEntry(env.DB, entryAt(job.id, "seeded.txt", 1, run.id));
    expect(await row("seeded.txt")).toEqual({ fold: null, seen_run_id: null, size: 1 });
  });

  it("rows written: inserting an entry with a fold costs one more row (its fold index entry); replacing one costs the same with a stored fold as without", async () => {
    const job = await storedJob({ transform: "plain" });
    const run = await newRun(job.id);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO run_items (run_id, path, size, fold) VALUES (?, 'f.txt', 1, 'f.txt')").bind(run.id),
      env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'n.txt', 1)").bind(run.id),
    ]);
    let written = 0;
    const db = hookedDb(env.DB, {
      meta: (m) => {
        if (typeof m.rows_written === "number") written += m.rows_written;
      },
    });
    const cost = async (path: string, size: number) => {
      written = 0;
      await upsertEntryStmt(db, entryAt(job.id, path, size, run.id), run.id).run();
      return written;
    };
    const insertWithFold = await cost("f.txt", 1);
    const insertWithout = await cost("n.txt", 1);
    expect(insertWithFold).toBe(insertWithout + 1);
    const replaceWithFold = await cost("f.txt", 2);
    const replaceWithout = await cost("n.txt", 2);
    expect(replaceWithFold).toBe(replaceWithout);
    expect(replaceWithFold).toBeGreaterThan(0);
  });
});

describe("backfillFoldStmts, sharedFolds, countSeen (Task 4)", () => {
  async function folded(rows: readonly [string, string | null][]): Promise<Job> {
    const job = await storedJob({ transform: "plain" });
    const run = await newRun(job.id);
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
    for (const [path, fold] of rows) {
      await upsertEntry(env.DB, entryAt(job.id, path, 1, run.id));
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ? AND path = ?").bind(fold, job.id, path).run();
    }
    return job;
  }
  const foldOf = async (jobId: string, path: string) =>
    (await env.DB.prepare("SELECT fold FROM index_entries WHERE job_id = ? AND path = ?").bind(jobId, path).first<string | null>("fold")) ?? null;

  it("backfillFoldStmts sets a fold only where it differs", async () => {
    const job = await folded([
      ["A.txt", null],
      ["b.txt", "b.txt"],
      ["C.txt", "old"],
    ]);
    const stmts = backfillFoldStmts(env.DB, job.id, [
      { path: "A.txt", fold: "a.txt" },
      { path: "b.txt", fold: "b.txt" },
      { path: "C.txt", fold: "c.txt" },
      { path: "absent.txt", fold: "absent.txt" },
    ]);
    const res = await env.DB.batch(stmts);
    expect(res.map((r) => r.meta.changes)).toEqual([1, 0, 1, 0]);
    expect(await foldOf(job.id, "A.txt")).toBe("a.txt");
    expect(await foldOf(job.id, "b.txt")).toBe("b.txt");
    expect(await foldOf(job.id, "C.txt")).toBe("c.txt");
    expect(backfillFoldStmts(env.DB, job.id, [])).toEqual([]);
  });

  it("sharedFolds answers the folds of `folds` that more than one entry of the job stores, through index_entries_fold", async () => {
    const job = await folded([
      ["A.txt", "a.txt"],
      ["a.txt", "a.txt"],
      ["b.txt", "b.txt"],
      ["c.txt", null],
    ]);
    const other = await folded([
      ["B.txt", "b.txt"],
      ["b.TXT", "b.txt"],
    ]);
    expect([...(await sharedFolds(env.DB, job.id, ["a.txt", "b.txt", "c.txt", "z.txt"]))]).toEqual(["a.txt"]);
    expect([...(await sharedFolds(env.DB, other.id, ["b.txt"]))]).toEqual(["b.txt"]);
    expect((await sharedFolds(env.DB, job.id, [])).size).toBe(0);
  });

  it("countSeen counts the job's entries the run marked", async () => {
    const { job, run, paths } = await indexed(6);
    expect(await countSeen(env.DB, job.id, run.id)).toBe(0);
    await apply(markSeenStmts(env.DB, run.id, job.id, paths.slice(0, 4)));
    expect(await countSeen(env.DB, job.id, run.id)).toBe(4);
    expect(await countSeen(env.DB, job.id, "another-run")).toBe(0);
  });

  it("query plans: the backfill seeks by primary key; sharedFolds uses index_entries_fold; countSeen uses index_entries_job; nothing scans index_entries", async () => {
    const plan = async (sql: string, ...binds: unknown[]) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail);
    const sqlOf = async (make: (db: D1Database) => unknown): Promise<string[]> => {
      const sql: string[] = [];
      const recording = new Proxy(env.DB, {
        get(target, key) {
          if (key === "prepare") {
            return (q: string) => {
              sql.push(q);
              return target.prepare(q);
            };
          }
          const v = Reflect.get(target, key) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      await make(recording);
      return sql;
    };
    const noScan = (details: string[]) =>
      expect(details.filter((d) => /^SCAN (TABLE )?index_entries\b/.test(d)), details.join(" | ")).toEqual([]);

    const [backfill] = await sqlOf((db) => backfillFoldStmts(db, "job", [{ path: "a", fold: "a" }]));
    const b = await plan(backfill!, "job", "a", "a");
    expect(b.some((d) => /^SEARCH (TABLE )?index_entries USING INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)/.test(d)), b.join(" | ")).toBe(true);
    noScan(b);

    const job = await folded([["x", "x"]]);
    const shared = await sqlOf((db) => sharedFolds(db, job.id, ["x"]));
    const s = await plan(shared[0]!, job.id, JSON.stringify(["x"]));
    expect(s.some((d) => /index_entries USING (COVERING )?INDEX index_entries_fold \(job_id=\? AND fold=\?\)/.test(d)), s.join(" | ")).toBe(true);
    noScan(s);

    const counted = await sqlOf((db) => countSeen(db, job.id, "r"));
    const c = await plan(counted[0]!, job.id, "r");
    expect(c.some((d) => /index_entries USING INDEX index_entries_job \(job_id=\?\)/.test(d)), c.join(" | ")).toBe(true);
    noScan(c);
  });
});

// ------------------------------------------------------- plan 2026-12-04, Task 3b, Ruling 17

describe("entriesSharingCopy and removeSharedEntryStmt (plan 2026-12-04 Ruling 17)", () => {
  /**
   * A decrypt job with encrypted names whose finished earlier run left `rows` (path, destination
   * path, key or NULL), and its new run.
   */
  async function copies(rows: readonly (readonly [string, string, string | null])[]): Promise<{ job: Job; run: Run }> {
    const job = await storedJob({ transform: "decrypt", encryptNames: true });
    const earlier = await newRun(job.id);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    for (const [path, dstPath, fold] of rows) {
      await upsertEntry(env.DB, { ...entryAt(job.id, path, 1, earlier.id), dstPath });
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ? AND path = ?").bind(fold, job.id, path).run();
    }
    return { job, run: await newRun(job.id) };
  }
  const paths = async (jobId: string) =>
    (await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? ORDER BY path").bind(jobId).all<{ path: string }>()).results.map(
      (r) => r.path,
    );
  /** The SQL `make` prepares on a recording proxy of env.DB. */
  async function sqlOf(make: (db: D1Database) => unknown): Promise<string[]> {
    const sql: string[] = [];
    const recording = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") {
          return (q: string) => {
            sql.push(q);
            return target.prepare(q);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await make(recording);
    return sql;
  }

  it("entriesSharingCopy answers the asked paths whose key another entry of the job stores", async () => {
    const { job } = await copies([
      ["a", "out/P", "P"],
      ["b", "out/P", "P"],
      ["c", "out/Q", "Q"],
      ["n", "out/S", null], // written before keys were stored
      ["m", "out/S", "S"],
      ["t", "out/T", "T"],
      ["u", "out/T", null],
    ]);
    const other = await copies([["x", "out/Q", "Q"]]);
    const asked = (path: string, fold: string) => ({ path, fold });
    const answer = await entriesSharingCopy(env.DB, job.id, [
      asked("a", "P"), // true: b stores P
      asked("c", "Q"), // false: alone (x stores Q in another job)
      asked("n", "S"), // true: its own key is NULL, m stores S
      asked("u", "T"), // true: its own key is NULL, t stores T
      asked("t", "T"), // false: the only other entry's key (u) is NULL
      asked("m", "S"), // false: the same (n)
    ]);
    expect([...answer].sort()).toEqual(["a", "n", "u"]);
    // Another job sees only its own entries.
    expect([...(await entriesSharingCopy(env.DB, other.job.id, [asked("x", "Q"), asked("y", "Q")]))]).toEqual(["y"]);
    // Nothing asked: no query.
    expect(await sqlOf((db) => entriesSharingCopy(db, job.id, []))).toEqual([]);
    expect((await entriesSharingCopy(env.DB, job.id, [])).size).toBe(0);
  });

  it("entriesSharingCopy asks in chunks of at most SEEN_PATHS pairs", async () => {
    const { job } = await copies([
      ["a", "out/P", "P"],
      ["b", "out/P", "P"],
    ]);
    const pairs = Array.from({ length: SEEN_PATHS + 1 }, (_, i) => ({ path: `p${i}`, fold: "P" }));
    let answer = new Set<string>();
    const sql = await sqlOf(async (db) => {
      answer = await entriesSharingCopy(db, job.id, pairs);
    });
    expect(sql).toHaveLength(2);
    expect(answer.size).toBe(SEEN_PATHS + 1);
  });

  it("removeSharedEntryStmt removes the entry when the other entry of the copy is marked by this run, has a non-delete item of this run, or sorts after it", async () => {
    // "0-before" sorts before "a", "z-after" after it (code-point order).
    const marked = await copies([
      ["0-before", "out/P", "P"],
      ["a", "out/P", "P"],
    ]);
    await env.DB.prepare("UPDATE index_entries SET seen_run_id = ? WHERE job_id = ? AND path = '0-before'").bind(marked.run.id, marked.job.id).run();
    expect((await removeSharedEntryStmt(env.DB, marked.job.id, marked.run.id, "a", "out/P", "P").run()).meta.changes).toBe(1);
    expect(await paths(marked.job.id)).toEqual(["0-before"]);
    // Repeated: harmless.
    expect((await removeSharedEntryStmt(env.DB, marked.job.id, marked.run.id, "a", "out/P", "P").run()).meta.changes).toBe(0);

    const item = await copies([
      ["0-before", "out/P", "P"],
      ["a", "out/P", "P"],
    ]);
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, '0-before', 1)").bind(item.run.id).run();
    expect((await removeSharedEntryStmt(env.DB, item.job.id, item.run.id, "a", "out/P", "P").run()).meta.changes).toBe(1);
    expect(await paths(item.job.id)).toEqual(["0-before"]);

    const after = await copies([
      ["a", "out/P", "P"],
      ["z-after", "out/P", "P"],
    ]);
    expect((await removeSharedEntryStmt(env.DB, after.job.id, after.run.id, "a", "out/P", "P").run()).meta.changes).toBe(1);
    expect(await paths(after.job.id)).toEqual(["z-after"]);
  });

  it("removeSharedEntryStmt removes nothing when the only other entry sorts before it and is not at the source, when the entry's destination path is another, or when no other entry stores the key", async () => {
    const before = await copies([
      ["0-before", "out/P", "P"],
      ["a", "out/P", "P"],
    ]);
    // A delete item of this run at the other's path is not "at the source"; nor is a mark of another run.
    await env.DB.batch(insertDeletionStmts(env.DB, before.run.id, [{ path: "0-before", dstPath: "out/P", size: 1 }]));
    await env.DB.prepare("UPDATE index_entries SET seen_run_id = 'an-earlier-run' WHERE job_id = ? AND path = '0-before'").bind(before.job.id).run();
    expect((await removeSharedEntryStmt(env.DB, before.job.id, before.run.id, "a", "out/P", "P").run()).meta.changes).toBe(0);
    expect(await paths(before.job.id)).toEqual(["0-before", "a"]);

    // The entry names another destination path now: not this copy's entry.
    const moved = await copies([
      ["a", "out/elsewhere", "P"],
      ["z-after", "out/P", "P"],
    ]);
    expect((await removeSharedEntryStmt(env.DB, moved.job.id, moved.run.id, "a", "out/P", "P").run()).meta.changes).toBe(0);
    expect(await paths(moved.job.id)).toEqual(["a", "z-after"]);

    // The other entry's key is NULL, or the other entry is another job's.
    const nullKey = await copies([
      ["a", "out/P", null],
      ["z-after", "out/P", null],
    ]);
    expect((await removeSharedEntryStmt(env.DB, nullKey.job.id, nullKey.run.id, "a", "out/P", "P").run()).meta.changes).toBe(0);
    const alone = await copies([["a", "out/P", "P"]]);
    await copies([["z-after", "out/P", "P"]]);
    expect((await removeSharedEntryStmt(env.DB, alone.job.id, alone.run.id, "a", "out/P", "P").run()).meta.changes).toBe(0);
    expect(await paths(alone.job.id)).toEqual(["a"]);
  });

  it("query plans: entriesSharingCopy searches index_entries_fold; removeSharedEntryStmt finds the row by the primary key, the other entry through index_entries_fold, the run's item by the primary key of run_items; nothing scans index_entries", async () => {
    const plan = async (sql: string, ...binds: unknown[]) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail);
    // A row's detail may carry SQLite's EXISTS marker ("SEARCH o EXISTS USING …", an EXISTS
    // subquery run as a join). The only SCAN allowed is of a virtual table: json_each over the
    // bound pairs (`SCAN j VIRTUAL TABLE …`); never of a table such as index_entries or run_items.
    const tableScans = (details: string[]) =>
      expect(details.filter((d) => /^SCAN /.test(d) && !/^SCAN \w+ VIRTUAL TABLE\b/.test(d)), details.join(" | ")).toEqual([]);
    const has = (details: string[], row: RegExp) => expect(details.some((d) => row.test(d)), details.join(" | ")).toBe(true);
    const OTHER_ENTRY = /^SEARCH (TABLE index_entries AS )?o (EXISTS )?USING (COVERING )?INDEX index_entries_fold \(job_id=\? AND fold=\?\)$/;
    const { job, run } = await copies([["x", "out/P", "P"]]);

    const [sharing] = await sqlOf((db) => entriesSharingCopy(db, job.id, [{ path: "a", fold: "P" }]));
    const s = await plan(sharing!, job.id, JSON.stringify([["a", "P"]]));
    has(s, /^SCAN j VIRTUAL TABLE\b/);
    has(s, OTHER_ENTRY);
    tableScans(s);

    const [removal] = await sqlOf((db) => removeSharedEntryStmt(db, job.id, run.id, "a", "out/P", "P"));
    const r = await plan(removal!, job.id, run.id, "a", "out/P", "P");
    has(r, /^SEARCH (TABLE )?index_entries USING INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)$/);
    has(r, OTHER_ENTRY);
    has(r, /^SEARCH (TABLE run_items AS )?i (EXISTS )?USING (COVERING )?INDEX sqlite_autoindex_run_items_\d+ \(run_id=\? AND path=\?\)$/);
    // No bound list here: no SCAN at all.
    expect(r.filter((d) => /^SCAN /.test(d)), r.join(" | ")).toEqual([]);
  });
});
