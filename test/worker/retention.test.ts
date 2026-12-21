// Retention (I2; history trim 2026-11-28): each tick deletes a bounded batch of history. Every job
// keeps its newest KEEP_RUNS runs of each kind (transfer, verify: Plan 3D decision 22); of those,
// a finished transfer run older than the newest KEEP_FULL_RUNS is trimmed (it keeps what was
// copied, failed or deleted, and the rows the next run's clean-up reads; unchanged, skipped and
// unreached files go); older finished runs lose their items, their verify findings (and leftover
// scan_queue rows), then their rows, even when an index entry still names them (review N2);
// audit rows go after 90 days; active runs and index entries are never touched.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { countSeen, hasEntries, markSeenStmts } from "../../src/db/index-entries.js";
import type { ItemAction, ItemStatus } from "../../src/db/items.js";
import {
  AUDIT_DAYS,
  itemsTrimmed,
  KEEP_FULL_RUNS,
  KEEP_RUNS,
  PRUNE_BUDGET_MS,
  PRUNE_ITEMS_SQL,
  pruneChunk,
  pruneHistory,
  RETENTION_LIMITS,
  type RetentionLimits,
  type RetentionResult,
  TRIM_PENDING_SQL,
  TRIM_SKIPPED_SQL,
} from "../../src/db/retention.js";
import { getRun, setStatus, type RunKind, type RunStatus } from "../../src/db/runs.js";
import { createJob } from "./api/jobs-helpers.js";
import { hookedDb } from "./d1-hooks.js";

const DAY = 86_400_000;
const T0 = 1_750_000_000_000;
let seq = 0;

type Chunk = Awaited<ReturnType<typeof pruneChunk>>;

const total = (r: RetentionResult) => r.items + r.trimmed + r.queue + r.findings + r.runs + r.audit;
/**
 * A chunk's counts of rows deleted, without the database size (its value is the database's, not a
 * count) and without `written` (rows written as D1 bills them, not rows deleted).
 */
const countsOf = ({ size: _size, written: _written, ...counts }: Chunk): RetentionResult => counts;
const NOTHING: RetentionResult = { items: 0, trimmed: 0, queue: 0, findings: 0, runs: 0, audit: 0 };

/** Chunks until nothing is left to prune (history earlier tests in this file may have left). */
async function drain(now = Date.now(), limits?: RetentionLimits): Promise<Chunk[]> {
  const ticks: Chunk[] = [];
  for (;;) {
    const r = await pruneChunk(env.DB, now, limits);
    ticks.push(r);
    if (total(r) === 0) return ticks;
    if (ticks.length > 500) throw new Error("retention did not finish");
  }
}

/**
 * Inserts runs of `jobId`, oldest first (created one minute apart, from T0 + `offsetMs`), each
 * with `items` items and `findings` verify findings, of `kind`.
 */
async function seedRuns(
  jobId: string,
  statuses: RunStatus[],
  items = 2,
  opts: { kind?: RunKind; offsetMs?: number; findings?: number } = {},
): Promise<string[]> {
  const ids: string[] = [];
  const kind = opts.kind ?? "transfer";
  for (const [i, status] of statuses.entries()) {
    const id = `ret-${++seq}-${crypto.randomUUID()}`;
    const created = T0 + (opts.offsetMs ?? 0) + i * 60_000;
    const ended = ["succeeded", "succeeded_with_errors", "failed", "cancelled"].includes(status) ? created + 1000 : null;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at, kind, verify_mode, verify_state)
         VALUES (?, ?, ?, 'schedule', 'scheduler', ?, ?, ?, ?, ?)`,
      ).bind(id, jobId, status, created, ended, kind, kind === "verify" ? "quick" : null, kind === "verify" ? "{}" : null),
      ...Array.from({ length: items }, (_, k) =>
        env.DB.prepare("INSERT INTO run_items (run_id, path, size, status) VALUES (?, ?, 1, 'done')").bind(id, `f${k}`),
      ),
      ...Array.from({ length: opts.findings ?? 0 }, (_, k) =>
        env.DB.prepare("INSERT INTO verify_findings (run_id, path, size, code) VALUES (?, ?, 1, 'missing')").bind(id, `v${k}`),
      ),
    ]);
    ids.push(id);
  }
  return ids;
}

interface ItemSeed {
  status: ItemStatus;
  action: ItemAction;
  error?: string;
  session?: string;
  claim?: string;
}

/** One item of `runId` at `path`, as the engine leaves it. */
async function seedItem(runId: string, path: string, s: ItemSeed): Promise<void> {
  await env.DB.prepare(
    "INSERT INTO run_items (run_id, path, size, status, action, error, session_sealed, claim) VALUES (?, ?, 1, ?, ?, ?, ?, ?)",
  )
    .bind(runId, path, s.status, s.action, s.error ?? null, s.session ?? null, s.claim ?? null)
    .run();
}

/**
 * One item of every kind a run can leave (the plan's table "What survives"), named by its kind.
 * `failed`/`pending` is what finalize leaves for a file that was never planned (it changes the
 * status only); `failed`/`copy` what the plan, and a file that failed at scan, write.
 */
const EVERY_KIND: Record<string, ItemSeed> = {
  "done-copy": { status: "done", action: "copy" },
  "failed-copy": { status: "failed", action: "copy", error: "refused" },
  "failed-pending": { status: "failed", action: "pending", error: "unreadable" },
  "skipped-skip": { status: "skipped", action: "skip" },
  "skipped-skip-reason": { status: "skipped", action: "skip", error: "a link" },
  "pending-pending": { status: "pending", action: "pending" },
  "pending-copy": { status: "pending", action: "copy" },
  "pending-delete": { status: "pending", action: "delete" },
  "pending-copy-session": { status: "pending", action: "copy", session: "sealed-session" },
  "active-copy-claim": { status: "active", action: "copy", claim: "0a1b2c3d" },
  "done-delete": { status: "done", action: "delete" },
  "skipped-delete-reason": { status: "skipped", action: "delete", error: "too many" },
  "failed-delete": { status: "failed", action: "delete", error: "refused" },
};
const ALL_KINDS = Object.keys(EVERY_KIND).sort();
/** What a trimmed run keeps of EVERY_KIND: what happened, and the rows the janitor reads. */
const KEPT_KINDS = [
  "active-copy-claim",
  "done-copy",
  "done-delete",
  "failed-copy",
  "failed-delete",
  "failed-pending",
  "pending-copy-session",
  "skipped-delete-reason",
];

async function seedEveryKind(runId: string): Promise<void> {
  for (const [path, s] of Object.entries(EVERY_KIND)) await seedItem(runId, path, s);
}

/** What the next run's clean-up (cleanUpDeadRuns) writes once it has cleared a dead run's rows. */
async function janitorClears(runId: string): Promise<void> {
  await env.DB.prepare(
    `UPDATE run_items SET session_sealed = NULL, unsent_sealed = NULL, part_in_flight = NULL,
       status = CASE WHEN status = 'active' THEN 'pending' ELSE status END,
       claim = CASE WHEN status = 'active' THEN NULL ELSE claim END
     WHERE run_id = ? AND (session_sealed IS NOT NULL OR status = 'active')`,
  )
    .bind(runId)
    .run();
}

const finished = (n: number): RunStatus[] => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? "succeeded" : "failed"));

async function runIds(jobId: string, kind?: RunKind): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT id FROM runs WHERE job_id = ?1 AND (?2 IS NULL OR kind = ?2) ORDER BY created_at",
  )
    .bind(jobId, kind ?? null)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

async function count(sql: string, ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...binds).first<{ n: number }>();
  return row?.n ?? 0;
}

const itemsOf = (runId: string) => count("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ?", runId);
const findingsOf = (runId: string) => count("SELECT COUNT(*) AS n FROM verify_findings WHERE run_id = ?", runId);
const queueOf = (runId: string) => count("SELECT COUNT(*) AS n FROM scan_queue WHERE run_id = ?", runId);

async function pathsOf(runId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT path FROM run_items WHERE run_id = ? ORDER BY path")
    .bind(runId)
    .all<{ path: string }>();
  return results.map((r) => r.path);
}

describe("pruneHistory", () => {
  it("keeps each job's newest runs with their items; older finished runs and their items go", async () => {
    await drain();
    const busy = await createJob();
    const small = await createJob();
    const busyRuns = await seedRuns(busy, finished(KEEP_RUNS + 3));
    const smallRuns = await seedRuns(small, finished(KEEP_RUNS));
    await drain();

    expect(await runIds(busy)).toEqual(busyRuns.slice(3));
    // Copied files: a trimmed run keeps them too.
    for (const id of busyRuns.slice(3)) expect(await itemsOf(id)).toBe(2);
    for (const id of busyRuns.slice(0, 3)) expect(await itemsOf(id)).toBe(0);
    expect(await runIds(small)).toEqual(smallRuns);
    for (const id of smallRuns) expect(await itemsOf(id)).toBe(2);
  });

  it("never touches an active run, however old, nor its items or scan queue", async () => {
    await drain();
    const job = await createJob();
    // The oldest run is still active (an engine that is slow, or stuck until the scheduler finds it).
    const [active, ...rest] = await seedRuns(job, ["transferring", ...finished(KEEP_RUNS + 1)]);
    await env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, 'x', NULL)").bind(active).run();
    await drain();

    expect(await runIds(job)).toEqual([active!, ...rest.slice(1)]);
    expect(await itemsOf(active!)).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM scan_queue WHERE run_id = ?", active)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM runs WHERE id = ? AND status = 'transferring'", active)).toBe(1);
  });

  it("(N2) a finished run beyond the newest runs is deleted even while an index entry names it", async () => {
    const jobId = await createJob();
    const ids = await seedRuns(jobId, Array(KEEP_RUNS + 1).fill("succeeded"), 1);
    await env.DB.prepare("INSERT INTO index_entries (job_id, path, size, dst_path, dst_size, last_run_id) VALUES (?, 'a', 1, 'a', 1, ?)").bind(jobId, ids[0]).run();
    await drain();
    expect(await env.DB.prepare("SELECT 1 FROM runs WHERE id = ?").bind(ids[0]).first()).toBeNull();
    expect(await hasEntries(env.DB, jobId, "another-run")).toBe(true);              // the entry itself stays
  });

  it("deletes the scan queue a finished run left behind, then the run", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1));
    const leftover = runs[0]!;
    // A scan queue a run that died mid-scan left behind.
    await env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, 'a', NULL), (?, 'b', NULL)")
      .bind(leftover, leftover)
      .run();
    await drain();

    expect(await runIds(job)).toEqual(runs.slice(1));
    expect(await count("SELECT COUNT(*) AS n FROM scan_queue WHERE run_id = ?", leftover)).toBe(0);
  });

  it(`deletes audit rows older than ${AUDIT_DAYS} days, and only those`, async () => {
    const now = Date.now();
    const cutoff = now - AUDIT_DAYS * DAY;
    const target = `ret-audit-${crypto.randomUUID()}`;
    const ages = { old: cutoff - DAY, justOld: cutoff - 1, atCutoff: cutoff, recent: now - DAY };
    for (const [action, at] of Object.entries(ages)) {
      await env.DB.prepare("INSERT INTO audit (at, actor, action, target) VALUES (?, 'scheduler', ?, ?)")
        .bind(at, action, target)
        .run();
    }
    await drain(now);
    const { results } = await env.DB.prepare("SELECT action FROM audit WHERE target = ? ORDER BY at")
      .bind(target)
      .all<{ action: string }>();
    expect(results.map((r) => r.action)).toEqual(["atCutoff", "recent"]);
  });

  it("each chunk deletes at most its limits, makes progress chunk after chunk, and is idempotent", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 4), 5); // 4 prunable runs, 20 items
    const target = `ret-bounds-${crypto.randomUUID()}`;
    for (let i = 0; i < 5; i++) {
      await env.DB.prepare("INSERT INTO audit (at, actor, action, target) VALUES (?, 'scheduler', 'old', ?)")
        .bind(T0 - AUDIT_DAYS * DAY - i, target)
        .run();
    }
    const limits: RetentionLimits = { items: 3, trim: 3, queue: 3, findings: 3, runs: 1, audit: 2 };
    const ticks = await drain(Date.now(), limits);

    for (const t of ticks) {
      expect(t.items).toBeLessThanOrEqual(limits.items);
      expect(t.trimmed).toBeLessThanOrEqual(2 * limits.trim);
      expect(t.queue).toBeLessThanOrEqual(limits.queue);
      expect(t.findings).toBeLessThanOrEqual(limits.findings);
      expect(t.runs).toBeLessThanOrEqual(limits.runs);
      expect(t.audit).toBeLessThanOrEqual(limits.audit);
    }
    const sum = (k: keyof RetentionResult) => ticks.reduce((n, t) => n + t[k], 0);
    expect(sum("items")).toBe(20);
    expect(sum("runs")).toBe(4);
    expect(sum("audit")).toBe(5);
    expect(ticks.length).toBeGreaterThanOrEqual(Math.ceil(20 / limits.items) + 1);
    expect(await runIds(job)).toEqual(runs.slice(4));
    // Nothing left: another tick changes nothing.
    expect(countsOf(await pruneChunk(env.DB, Date.now(), limits))).toEqual(NOTHING);
  });
});

describe("pruneHistory per run kind (Plan 3D)", () => {
  it("a job with five transfer runs and five verify runs more than it keeps keeps the newest of each", async () => {
    await drain();
    const job = await createJob();
    const transfers = await seedRuns(job, finished(KEEP_RUNS + 5), 1);
    // Interleaved in time with the transfer runs, half a minute after each.
    const verifies = await seedRuns(job, finished(KEEP_RUNS + 5), 0, { kind: "verify", offsetMs: 30_000, findings: 2 });
    await drain();

    expect(await runIds(job, "transfer")).toEqual(transfers.slice(5));
    expect(await runIds(job, "verify")).toEqual(verifies.slice(5));
    for (const id of transfers.slice(5)) expect(await itemsOf(id)).toBe(1);
    for (const id of verifies.slice(5)) expect(await findingsOf(id)).toBe(2);
    for (const id of verifies.slice(0, 5)) expect(await findingsOf(id)).toBe(0);
  });

  it("the findings of a pruned verify run are deleted in chunks before the run row", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1), 0, { kind: "verify", findings: 5 });
    const oldest = runs[0]!;
    const limits: RetentionLimits = { items: 10, trim: 10, queue: 10, findings: 2, runs: 10, audit: 10 };
    const exists = async () => (await env.DB.prepare("SELECT 1 FROM runs WHERE id = ?").bind(oldest).first()) !== null;

    // Two findings per chunk: the run row stays while any finding of it is left.
    expect(await pruneChunk(env.DB, Date.now(), limits)).toMatchObject({ findings: 2, runs: 0 });
    expect(await findingsOf(oldest)).toBe(3);
    expect(await exists()).toBe(true);
    expect(await pruneChunk(env.DB, Date.now(), limits)).toMatchObject({ findings: 2, runs: 0 });
    expect(await exists()).toBe(true);
    // The last finding and then, in the same batch, the run (whose cascades delete nothing: the count is exact).
    expect(await pruneChunk(env.DB, Date.now(), limits)).toMatchObject({ findings: 1, runs: 1 });
    expect(await exists()).toBe(false);
    expect(countsOf(await pruneChunk(env.DB, Date.now(), limits))).toEqual(NOTHING);
    expect(await runIds(job)).toEqual(runs.slice(1));
    for (const id of runs.slice(1)) expect(await findingsOf(id)).toBe(5);
  });

  it("a verify run keeps every finding until the run itself goes; transfer and verify runs rank apart", async () => {
    await drain();
    const job = await createJob();
    const verifies = await seedRuns(job, finished(KEEP_RUNS + 1), 0, { kind: "verify", findings: 3 });
    // Interleaved in time with the verify runs, half a minute after each: ranked together, the
    // second newest transfer run would be third and trimmed, and most verify runs deleted.
    const transfers = await seedRuns(job, finished(KEEP_RUNS + 1), 0, { offsetMs: 30_000 });
    for (const id of transfers) await seedEveryKind(id);
    await drain();

    expect(await runIds(job, "verify")).toEqual(verifies.slice(1));
    for (const id of verifies.slice(1)) expect(await findingsOf(id)).toBe(3);
    expect(await runIds(job, "transfer")).toEqual(transfers.slice(1));
    for (const id of transfers.slice(-KEEP_FULL_RUNS)) expect(await pathsOf(id)).toEqual(ALL_KINDS);
    for (const id of transfers.slice(1, -KEEP_FULL_RUNS)) expect(await pathsOf(id)).toEqual(KEPT_KINDS);
  });
});

describe("history trim: older finished transfer runs keep only what happened (2026-11-28)", () => {
  it("a finished transfer run older than the newest 2 keeps what happened and loses what did not", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1), 0);
    for (const id of runs) await seedEveryKind(id);
    expect(ALL_KINDS).toHaveLength(13);
    await drain();

    // The oldest run is gone with every row; the newest two are whole; ranks 3 to 5 keep exactly
    // `done`/`copy`, every `failed` row, the janitor's two rows and the three deletion outcomes.
    expect(await runIds(job)).toEqual(runs.slice(1));
    expect(await itemsOf(runs[0]!)).toBe(0);
    for (const id of runs.slice(-KEEP_FULL_RUNS)) expect(await pathsOf(id)).toEqual(ALL_KINDS);
    const trimmed = runs.slice(1, -KEEP_FULL_RUNS);
    expect(trimmed).toHaveLength(KEEP_RUNS - KEEP_FULL_RUNS);
    for (const id of trimmed) expect(await pathsOf(id)).toEqual(KEPT_KINDS);
  });

  it("a trimmed run's figures do not change", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS), 0);
    const target = runs[1]!; // rank 4
    await env.DB.prepare(
      `UPDATE runs SET files_total = 13, files_done = 3, files_skipped = 2, files_failed = 3, bytes_total = 1300,
         bytes_done = 300, files_deleted = 1, warning = 'scan_empty_folders', mirror_state = 'skipped:too_many',
         mirror_pending = 12
       WHERE id = ?`,
    )
      .bind(target)
      .run();
    await seedEveryKind(target);
    const row = () => env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(target).first<Record<string, unknown>>();
    const before = await row();
    expect(before).toMatchObject({ files_total: 13, warning: "scan_empty_folders", mirror_pending: 12 });

    const ticks = await drain();
    expect(ticks.reduce((n, t) => n + t.trimmed, 0)).toBe(ALL_KINDS.length - KEPT_KINDS.length);
    expect(await pathsOf(target)).toEqual(KEPT_KINDS);
    expect(await row()).toEqual(before);
  });

  it("never trims an active run, whatever its rank", async () => {
    await drain();
    const job = await createJob();
    // The active run is the oldest, at rank KEEP_RUNS; the run after it is a finished one at rank 4.
    const [active, older, ...rest] = await seedRuns(job, ["transferring", ...finished(KEEP_RUNS - 1)], 0);
    expect(rest).toHaveLength(KEEP_RUNS - 2);
    for (const name of ["pending-pending", "skipped-skip", "active-copy-claim"]) await seedItem(active!, name, EVERY_KIND[name]!);
    await seedItem(older!, "skipped-skip", EVERY_KIND["skipped-skip"]!);
    await drain();

    expect(await pathsOf(active!)).toEqual(["active-copy-claim", "pending-pending", "skipped-skip"]);
    expect(await itemsOf(older!)).toBe(0);
    expect(await runIds(job)).toEqual([active!, older!, ...rest]);
  });

  it("the janitor's rows go once it has cleared them", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_FULL_RUNS + 1), 0);
    const old = runs[0]!; // rank 3
    await seedEveryKind(old);
    await drain();
    expect(await pathsOf(old)).toEqual(KEPT_KINDS);

    // The next run's clean-up aborts the upload and deletes the temp, then clears both rows: they
    // are plain `pending` rows now, and the next chunk drops them.
    await janitorClears(old);
    expect(countsOf(await pruneChunk(env.DB, Date.now()))).toEqual({ ...NOTHING, trimmed: 2 });
    expect(await pathsOf(old)).toEqual(KEPT_KINDS.filter((k) => k !== "active-copy-claim" && k !== "pending-copy-session"));
    expect(countsOf(await pruneChunk(env.DB, Date.now()))).toEqual(NOTHING);
  });

  it("the scan queue a finished run left goes once it is older than the newest 2; an active run's stays", async () => {
    await drain();
    const job = await createJob();
    // Ranks: the active run 4, then 3, 2 and 1.
    const runs = await seedRuns(job, ["transferring", ...finished(KEEP_FULL_RUNS + 1)], 0);
    for (const id of runs.slice(0, 3)) {
      await env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, 'd', NULL)").bind(id).run();
    }
    await drain();

    expect(await queueOf(runs[0]!)).toBe(1);
    expect(await queueOf(runs[1]!)).toBe(0);
    expect(await queueOf(runs[2]!)).toBe(1);
    expect(await runIds(job)).toEqual(runs);
  });

  it("each trim statement deletes at most its limit, chunk after chunk, and a second drain deletes nothing", async () => {
    await drain();
    const job = await createJob();
    // Two trimmed runs, each with 4 unchanged files, 3 it never reached and 1 it copied.
    const runs = await seedRuns(job, finished(KEEP_FULL_RUNS + 2), 1);
    for (const id of runs.slice(0, 2)) {
      for (let k = 0; k < 4; k++) await seedItem(id, `s${k}`, { status: "skipped", action: "skip" });
      for (let k = 0; k < 3; k++) await seedItem(id, `p${k}`, { status: "pending", action: "copy" });
    }
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };
    const ofJob = (status: string) =>
      count("SELECT COUNT(*) AS n FROM run_items i JOIN runs r ON r.id = i.run_id WHERE r.job_id = ? AND i.status = ?", job, status);
    const left = async () => ({ skipped: await ofJob("skipped"), pending: await ofJob("pending") });

    let before = await left();
    expect(before).toEqual({ skipped: 8, pending: 6 });
    let chunks = 0;
    for (;;) {
      const r = await pruneChunk(env.DB, Date.now(), limits);
      chunks++;
      const after = await left();
      expect(before.skipped - after.skipped).toBeLessThanOrEqual(limits.trim);
      expect(before.pending - after.pending).toBeLessThanOrEqual(limits.trim);
      expect(r.trimmed).toBe(before.skipped - after.skipped + (before.pending - after.pending));
      before = after;
      if (total(r) === 0) break;
      if (chunks > 50) throw new Error("the trim did not finish");
    }
    // 8 unchanged files at 2 a chunk: 4 chunks, then an empty one.
    expect(chunks).toBe(5);
    expect(before).toEqual({ skipped: 0, pending: 0 });
    for (const id of runs) expect(await itemsOf(id)).toBe(1);
    expect((await drain(Date.now(), limits)).map(countsOf)).toEqual([NOTHING]);
  });

  it("two chunks started together leave the same rows as two in a row", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_FULL_RUNS + 2), 0);
    const old = runs.slice(0, 2);
    const seed = async () => {
      for (const id of old) {
        for (let k = 0; k < 4; k++) await seedItem(id, `s${k}`, { status: "skipped", action: "skip" });
        for (let k = 0; k < 3; k++) await seedItem(id, `p${k}`, { status: "pending", action: "pending" });
      }
    };
    const left = () => Promise.all(old.map(pathsOf));
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };

    await seed();
    await pruneChunk(env.DB, Date.now(), limits);
    await pruneChunk(env.DB, Date.now(), limits);
    const inARow = await left();
    // Two chunks of 2 unchanged and 2 unreached files each: 8 of the 14 rows are gone.
    expect(inARow.flat()).toHaveLength(14 - 8);

    await env.DB.prepare("DELETE FROM run_items WHERE run_id IN (?, ?)").bind(old[0], old[1]).run();
    await seed();
    await Promise.all([pruneChunk(env.DB, Date.now(), limits), pruneChunk(env.DB, Date.now(), limits)]);
    expect(await left()).toEqual(inARow);
  });
});

describe("pruneHistory (one tick: chunks within a time budget)", () => {
  /** A clock that moves `step` ms each time it is read, from 0. */
  const steppingClock = (step: number) => {
    let t = -step;
    return () => (t += step);
  };

  it("stops once the budget has elapsed and leaves the rest for the next tick", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 2), 10); // 2 prunable runs, 20 items
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };
    // Read at the start, then after each chunk: 4 s, 8 s, then 12 s ≥ 10 s ends the tick.
    const tick = await pruneHistory(env.DB, Date.now(), { limits, budgetMs: PRUNE_BUDGET_MS, clock: steppingClock(4_000) });
    expect(tick).toMatchObject({ chunks: 3, items: 6 });
    const left = (await itemsOf(runs[0]!)) + (await itemsOf(runs[1]!));
    expect(left).toBe(14);
    // The next tick, with time to spare, finishes the job: both runs and their items are gone.
    const next = await pruneHistory(env.DB, Date.now(), { limits, clock: steppingClock(0) });
    expect(next).toMatchObject({ items: 14, runs: 2 });
    expect(await runIds(job)).toEqual(runs.slice(2));
  });

  it("stops as soon as a chunk finds nothing to delete, and at MAX chunks whatever the clock says", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1), 6);
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };
    expect(await pruneHistory(env.DB, Date.now(), { limits, clock: steppingClock(0), maxChunks: 2 })).toMatchObject({
      chunks: 2,
      items: 4,
    });
    const rest = await pruneHistory(env.DB, Date.now(), { limits, clock: steppingClock(0) });
    // 2 items, then the run row, then an empty chunk ends the tick.
    expect(rest.items).toBe(2);
    expect(rest.runs).toBe(1);
    expect(await runIds(job)).toEqual(runs.slice(1));
    expect(await pruneHistory(env.DB, Date.now(), { clock: steppingClock(0) })).toMatchObject({ chunks: 1, items: 0, trimmed: 0, runs: 0 });
  });

  it("a tick goes on while only the trim has work, and stops on the budget", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_FULL_RUNS + 1), 0);
    const old = runs[0]!; // rank 3: trimmed, never deleted
    for (let k = 0; k < 10; k++) await seedItem(old, `s${k}`, { status: "skipped", action: "skip" });
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };
    // 2 rows a chunk; the clock reads 4 s, 8 s, then 12 s ≥ 10 s ends the tick after 3 chunks.
    const tick = await pruneHistory(env.DB, Date.now(), { limits, budgetMs: PRUNE_BUDGET_MS, clock: steppingClock(4_000) });
    expect(tick).toMatchObject({ chunks: 3, items: 0, trimmed: 6, runs: 0 });
    // The local D1 (miniflare's D1 object) sets meta.size_after on every statement, so the size is
    // really read here: null would mean sizeAfter lost it (a renamed field, a changed result shape).
    expect(typeof tick.size).toBe("number");
    expect(tick.size).toBeGreaterThan(0);
    expect(await itemsOf(old)).toBe(4);
    // The next tick: 2, 2, then an empty chunk.
    expect(await pruneHistory(env.DB, Date.now(), { limits, clock: steppingClock(0) })).toMatchObject({ chunks: 3, trimmed: 4 });
    expect(await itemsOf(old)).toBe(0);
    expect(await runIds(job)).toEqual(runs);
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 1: the cleanup says how many rows it wrote, as D1
// reports them (`meta.rows_written`). Measured on the local runtime (sandbox run of 1282091): a
// DELETE counts 1 per deleted row, without its index entries (an INSERT counts its index entry:
// timing.test.ts M1), and a statement that deletes nothing reports 0, its window and
// `IN (SELECT …)` temporaries included. What the production D1 bills for a delete is Gate A's.
describe("rows written (the meter)", () => {
  /** A database that adds every result's meta.rows_written to `sum.n` and keeps each in `each`. */
  function metered(): { db: D1Database; sum: { n: number; each: number[] } } {
    const sum = { n: 0, each: [] as number[] };
    const db = hookedDb(env.DB, {
      meta: (m) => {
        const n = typeof m.rows_written === "number" ? m.rows_written : 0;
        sum.n += n;
        sum.each.push(n);
      },
    });
    return { db, sum };
  }

  it("pruneChunk answers `written`, the rows its batch wrote as D1 reports them: locally 1 per deleted row, all of it from the statement that deleted; a chunk that deletes nothing writes nothing", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_FULL_RUNS + 1), 0);
    const old = runs[0]!; // rank 3: trimmed
    for (let k = 0; k < 4; k++) await seedItem(old, `s${k}`, { status: "skipped", action: "skip" });
    const { db, sum } = metered();
    const r = await pruneChunk(db, Date.now());
    expect(countsOf(r)).toEqual({ ...NOTHING, trimmed: 4 });
    expect(r.written).toBe(sum.n);
    // The batch's seven statements in order: items, trim skipped, trim pending, queue, findings,
    // runs, audit. Only the trim of the 4 skipped rows wrote, 1 per row (run_items has four
    // indexes besides its rowid table: none of their entries is counted for a delete, locally).
    expect(sum.each).toEqual([0, 4, 0, 0, 0, 0, 0]);
    expect(r.written).toBe(4);
    sum.n = 0;
    sum.each.length = 0;
    const again = await pruneChunk(db, Date.now());
    expect(countsOf(again)).toEqual(NOTHING);
    expect(again.written).toBe(0);
    expect(sum.each).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("pruneHistory answers `written` for the whole tick: every chunk and the email queue's delete", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1), 3); // one prunable run: 3 items, then its row
    const limits: RetentionLimits = { items: 2, trim: 2, queue: 2, findings: 2, runs: 1, audit: 1 };
    const { db, sum } = metered();
    const tick = await pruneHistory(db, Date.now(), { limits, clock: () => 0 });
    expect(tick).toMatchObject({ items: 3, runs: 1 });
    expect(tick.chunks).toBeGreaterThan(1);
    expect(tick.written).toBe(sum.n);
    expect(tick.written).toBeGreaterThanOrEqual(tick.items + tick.runs);
    expect(await runIds(job)).toEqual(runs.slice(1));
    sum.n = 0;
    const idle = await pruneHistory(db, Date.now(), { limits, clock: () => 0 });
    expect(idle).toMatchObject({ chunks: 1, items: 0, runs: 0, notifications: 0, written: 0 });
    expect(sum.n).toBe(0);
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 9: a run whose scan settled its unchanged files has no
// item for them (its index entries carry its mark instead, `seen_run_id`), so the trims find
// nothing of them; the run row still goes at rank KEEP_RUNS + 1, and the marks stay with the index.
describe("runs that settled their unchanged files (plan 2026-12-02, Task 9)", () => {
  /** `n` index entries of `jobId`, each marked by `seenRunId` (as the scan leaves them). */
  async function seedMarked(jobId: string, lastRunId: string, seenRunId: string | null, n: number): Promise<void> {
    await env.DB.batch(
      Array.from({ length: n }, (_, k) =>
        env.DB.prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, seen_run_id)
           VALUES (?, ?, 1, NULL, NULL, ?, 1, ?, NULL, ?)
           ON CONFLICT (job_id, path) DO UPDATE SET seen_run_id = excluded.seen_run_id`,
        ).bind(jobId, `u${k}`, `out/u${k}`, lastRunId, seenRunId),
      ),
    );
  }

  // The rows only: the result's `meta` (duration, timings) differs between two reads.
  const entriesOf = async (jobId: string) =>
    (await env.DB.prepare("SELECT path, last_run_id, seen_run_id FROM index_entries WHERE job_id = ? ORDER BY path").bind(jobId).all()).results;

  it("a finished run with settled files and no skipped rows costs the trims nothing (0 rows written) and is deleted at rank 6 as today; the index entries are untouched", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS + 1), 0);
    // Every run settled 3 files: counted on its row, no item. The newest marked the entries last.
    await env.DB.prepare(
      `UPDATE runs SET files_total = 3, files_skipped = 3, files_unchanged = 3, bytes_total = 3, bytes_unchanged = 3,
         bytes_done = 3, mirror_state = 'settled' WHERE job_id = ?`,
    )
      .bind(job)
      .run();
    await seedMarked(job, runs[0]!, runs.at(-1)!, 3);
    const entries = await entriesOf(job);
    const sum = { each: [] as number[] };
    const db = hookedDb(env.DB, {
      meta: (m) => {
        sum.each.push(typeof m.rows_written === "number" ? m.rows_written : 0);
      },
    });
    const ticks: Chunk[] = [];
    for (;;) {
      const r = await pruneChunk(db, Date.now());
      ticks.push(r);
      if (total(r) === 0) break;
      if (ticks.length > 20) throw new Error("retention did not finish");
    }
    // Seven statements a chunk: items, trim skipped, trim pending, queue, findings, runs, audit.
    expect(sum.each.length % 7).toBe(0);
    for (let i = 0; i < sum.each.length; i += 7) {
      expect(sum.each[i + 1], `chunk ${i / 7}: trim skipped`).toBe(0);
      expect(sum.each[i + 2], `chunk ${i / 7}: trim pending`).toBe(0);
    }
    expect(ticks.reduce((n, t) => n + t.trimmed, 0)).toBe(0);
    expect(ticks.reduce((n, t) => n + t.runs, 0)).toBe(1);
    expect(await runIds(job)).toEqual(runs.slice(1));
    // The kept runs keep their figures; the entries (and the newest run's marks) are as they were.
    for (const id of runs.slice(1)) expect(await getRun(env.DB, id)).toMatchObject({ filesSkipped: 3, filesUnchanged: 3, bytesDone: 3 });
    expect(await entriesOf(job)).toEqual(entries);
    expect(await countSeen(env.DB, job, runs.at(-1)!)).toBe(3);
  });

  it("legacy skipped rows (a run scanned before the change) are still trimmed at rank 3, beside newer runs that have none", async () => {
    await drain();
    const job = await createJob();
    const runs = await seedRuns(job, finished(KEEP_RUNS), 0);
    const legacy = runs[1]!; // rank 4: its unchanged files are rows
    for (let k = 0; k < 4; k++) await seedItem(legacy, `s${k}`, { status: "skipped", action: "skip" });
    await seedItem(legacy, "copied", { status: "done", action: "copy" });
    await seedMarked(job, runs[0]!, runs.at(-1)!, 4);
    const ticks = await drain();
    expect(ticks.reduce((n, t) => n + t.trimmed, 0)).toBe(4);
    expect(await pathsOf(legacy)).toEqual(["copied"]);
    expect(await runIds(job)).toEqual(runs);
    expect(await countSeen(env.DB, job, runs.at(-1)!)).toBe(4);
  });

  it("a run cancelled during its scan leaves nothing the next run miscounts: its marks carry its own id, and the next run marks and counts every file again", async () => {
    await drain();
    const job = await createJob();
    const [earlier] = await seedRuns(job, ["succeeded"], 0);
    await seedMarked(job, earlier!, null, 3);
    const paths = ["u0", "u1", "u2"];
    // The first run settles two files, then is cancelled.
    const [cancelled] = await seedRuns(job, ["scanning"], 0, { offsetMs: 60_000 });
    for (const g of markSeenStmts(env.DB, cancelled!, job, paths.slice(0, 2))) await env.DB.batch(g.stmts);
    expect(await setStatus(env.DB, cancelled!, "cancelled")).toBe(true);
    // A late attempt of the cancelled run marks and counts nothing.
    for (const g of markSeenStmts(env.DB, cancelled!, job, paths)) await env.DB.batch(g.stmts);
    expect(await countSeen(env.DB, job, cancelled!)).toBe(2);
    expect(await getRun(env.DB, cancelled!)).toMatchObject({ filesTotal: 2, filesUnchanged: 2 });
    // The next run settles all three: its own marks, its own count.
    const [next] = await seedRuns(job, ["scanning"], 0, { offsetMs: 120_000 });
    for (const g of markSeenStmts(env.DB, next!, job, paths)) await env.DB.batch(g.stmts);
    expect(await countSeen(env.DB, job, next!)).toBe(3);
    expect(await countSeen(env.DB, job, cancelled!)).toBe(0);
    expect(await getRun(env.DB, next!)).toMatchObject({ filesTotal: 3, filesSkipped: 3, filesUnchanged: 3, bytesTotal: 3 });
    // Retention of the cancelled run (when its turn comes) changes no entry.
    const entries = await entriesOf(job);
    await drain();
    expect(await entriesOf(job)).toEqual(entries);
  });
});

describe("the item statements' query plans", () => {
  async function plan(sql: string, bound = KEEP_FULL_RUNS, limit = RETENTION_LIMITS.trim): Promise<string[]> {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(bound, limit).all<{ detail: string }>();
    return results.map((r) => r.detail);
  }
  // The window over `runs` sorts, as it does in every retention statement: no temp B-tree check
  // for the whole plan. What matters is that run_items is only ever sought by the index.
  const scansItems = (d: string) => /^SCAN (TABLE run_items AS )?i\b/.test(d);

  it("unchanged files: seeks run_items_status by (run_id, status, action) from the index alone", async () => {
    const details = await plan(TRIM_SKIPPED_SQL);
    expect(
      details.some((d) =>
        /SEARCH (TABLE run_items AS )?i USING (COVERING )?INDEX run_items_status \(run_id=\? AND status=\? AND action=\?\)/.test(d),
      ),
      details.join(" | "),
    ).toBe(true);
    expect(details.filter(scansItems), details.join(" | ")).toEqual([]);
  });

  it("unreached files: seeks run_items_status by (run_id, status)", async () => {
    const details = await plan(TRIM_PENDING_SQL);
    expect(
      details.some((d) => /SEARCH (TABLE run_items AS )?i USING (COVERING )?INDEX run_items_status \(run_id=\? AND status=\?\)/.test(d)),
      details.join(" | "),
    ).toBe(true);
    expect(details.filter(scansItems), details.join(" | ")).toEqual([]);
  });

  // Review M4 (Task 1), M-3 (Task 2): the statement that empties runs beyond KEEP_RUNS writes
  // CROSS JOIN, so the runs subquery is the outer loop whatever statistics a database holds. Its
  // first real run is on about a million rows: this pins that run_items is then sought by run_id
  // under that loop and never scanned (whichever index serves the seek).
  it("items of runs beyond the newest: seeks run_items by run_id, never scans it", async () => {
    const details = await plan(PRUNE_ITEMS_SQL, KEEP_RUNS, RETENTION_LIMITS.items);
    expect(
      details.some((d) => /SEARCH (TABLE run_items AS )?i USING (COVERING )?INDEX \S+ \(run_id=\?/.test(d)),
      details.join(" | "),
    ).toBe(true);
    expect(details.filter(scansItems), details.join(" | ")).toEqual([]);
  });
});

describe("itemsTrimmed", () => {
  const trimmedOf = async (id: string) => itemsTrimmed(env.DB, (await getRun(env.DB, id))!);

  it("false for a job's newest 2 transfer runs, true for ranks 3 to 5; false for an active run and a verify run", async () => {
    const job = await createJob();
    const transfers = await seedRuns(job, finished(KEEP_RUNS), 0); // oldest first: ranks 5 to 1
    // Verify runs after all of them: they do not move the transfer ranks, and are never trimmed.
    const verifies = await seedRuns(job, finished(KEEP_RUNS), 0, { kind: "verify", offsetMs: DAY });
    const expected = transfers.map((_, i) => KEEP_RUNS - i > KEEP_FULL_RUNS);
    expect(expected).toEqual([true, true, true, false, false]);
    expect(await Promise.all(transfers.map(trimmedOf))).toEqual(expected);
    expect(await Promise.all(verifies.map(trimmedOf))).toEqual(verifies.map(() => false));

    const busy = await createJob();
    const [active, ...rest] = await seedRuns(busy, ["transferring", ...finished(KEEP_RUNS - 1)], 0);
    expect(await trimmedOf(active!)).toBe(false);
    expect(await trimmedOf(rest[0]!)).toBe(true);
  });

  it("two runs with the same created_at: it agrees with the run the trim empties", async () => {
    await drain();
    const job = await createJob();
    const at = T0 + 3_600_000;
    // Inserted in this order, so rowid order (the tie-break) is the opposite of id order.
    const older = `ret-tie-z-${crypto.randomUUID()}`;
    const newer = `ret-tie-a-${crypto.randomUUID()}`;
    for (const id of [older, newer]) {
      await env.DB.prepare(
        `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at, kind)
         VALUES (?, ?, 'succeeded', 'schedule', 'scheduler', ?, ?, 'transfer')`,
      )
        .bind(id, job, at, at + 1000)
        .run();
      await seedItem(id, "s", { status: "skipped", action: "skip" });
    }
    // The job's newest run, so the tied pair are ranks 2 (`newer`) and 3 (`older`).
    const [newest] = await seedRuns(job, ["succeeded"], 0, { offsetMs: 2 * 3_600_000 });
    await drain();

    expect(await trimmedOf(older)).toBe(true);
    expect(await itemsOf(older)).toBe(0);
    expect(await trimmedOf(newer)).toBe(false);
    expect(await itemsOf(newer)).toBe(1);
    expect(await trimmedOf(newest!)).toBe(false);
  });
});
