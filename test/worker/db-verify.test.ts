// Plan 3D Task 1: verify runs in the database. createRun with `verify`, the compare-and-set that
// advances a verify run together with its counters and findings (src/db/verify.ts), the findings
// pages, and the paging queries a verify run reads (index entries and versions by row id).
// Preview fixes Task 1: the repair flag a verify step sets on index entries.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  NOT_VERIFIED_CODES,
  OWNER_CODES,
  REPAIR_CODES,
  FINDING_TEXT,
  type FindingCode,
} from "../../shared/verify-findings.js";
import {
  entriesAfter,
  getEntries,
  getEntry,
  sumEntries,
  upsertEntryStmt,
  type IndexEntry,
} from "../../src/db/index-entries.js";
import { createRun, getRun, setStatus, type Run } from "../../src/db/runs.js";
import {
  advanceVerify,
  countFindings,
  FINDINGS_CHUNK_BYTES,
  formatVerifyState,
  initialVerifyState,
  listFindings,
  parseVerifyState,
  repairFlagSql,
  setVerifyTotals,
  VERIFY_MAX_FINDINGS,
  type Finding,
  type VerifyState,
} from "../../src/db/verify.js";
import {
  insertVersionStmt,
  sumVersions,
  versionsAfter,
  versionsOfIndexPath,
  type FileVersion,
} from "../../src/db/versions.js";
import { ACTOR, auditRows, createJob } from "./api/jobs-helpers.js";

const HASH = "ab".repeat(32);

const state = (after: number, over: Partial<VerifyState> = {}): string =>
  formatVerifyState({ phase: "entries", after, versions: true, exhausted: 0, ...over });

const verifyRun = async (jobId?: string): Promise<Run> =>
  createRun(env.DB, jobId ?? (await createJob()), ACTOR, "manual", { verify: { mode: "quick", versions: true } });

const finding = (path: string, code = "missing", versionAt = 0, size = 10): Finding => ({ path, versionAt, size, code });

const zero = { done: 0, failed: 0, skipped: 0, bytes: 0 };

const counters = async (runId: string) => {
  const r = (await getRun(env.DB, runId))!;
  return { done: r.filesDone, failed: r.filesFailed, skipped: r.filesSkipped, bytes: r.bytesDone, state: r.verifyState };
};

const allFindings = async (runId: string): Promise<Finding[]> =>
  (await listFindings(env.DB, runId, { limit: VERIFY_MAX_FINDINGS + 1 })).items;

describe("verify runs", () => {
  it("createRun with verify makes a queued verify run with the initial state and a run.verify audit row", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "full", versions: false } });
    expect(run).toMatchObject({
      jobId,
      status: "queued",
      kind: "verify",
      verifyMode: "full",
      verifyState: initialVerifyState(false),
      allowLargeDelete: false,
      filesTotal: 0,
    });
    expect(await getRun(env.DB, run.id)).toEqual(run);
    expect(parseVerifyState(run.verifyState)).toEqual({ phase: "entries", after: 0, versions: false, exhausted: 0 });
    expect(initialVerifyState(true)).toBe('{"phase":"entries","after":0,"versions":true,"exhausted":0}');
    expect(await auditRows(run.id)).toEqual([{ action: "run.verify", actor: ACTOR }]);

    // A transfer run is kind transfer with no verify fields.
    await setStatus(env.DB, run.id, "succeeded");
    const transfer = await createRun(env.DB, jobId, ACTOR);
    expect(transfer).toMatchObject({ kind: "transfer", verifyMode: null, verifyState: null });
    expect(await getRun(env.DB, transfer.id)).toEqual(transfer);
    await setStatus(env.DB, transfer.id, "succeeded");

    // A verify run never carries a deletion approval, and its mode is quick or full: refused before any write.
    const rows = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE job_id = ?").bind(jobId).first<{ n: number }>())!.n;
    const before = await rows();
    await expect(
      createRun(env.DB, jobId, ACTOR, "manual", {
        allowLargeDelete: true,
        approvedCount: 1,
        verify: { mode: "quick", versions: true },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "deep" as string as "quick", versions: true } }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await rows()).toBe(before);
  });

  it("a verify run takes the job's active slot: a transfer run then fails 409 run_active, and the reverse", async () => {
    const jobId = await createJob();
    const verify = await verifyRun(jobId);
    const err = await createRun(env.DB, jobId, ACTOR).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "ApiError", status: 409, code: "run_active" });
    await setStatus(env.DB, verify.id, "succeeded");

    const transfer = await createRun(env.DB, jobId, ACTOR);
    const err2 = await verifyRun(jobId).catch((e: unknown) => e);
    expect(err2).toMatchObject({ name: "ApiError", status: 409, code: "run_active" });
    await setStatus(env.DB, transfer.id, "cancelled");
    expect((await verifyRun(jobId)).kind).toBe("verify");
  });

  it("setVerifyTotals sets the totals of a verify run once", async () => {
    const run = await verifyRun();
    await setVerifyTotals(env.DB, run.id, 7, 700);
    await setVerifyTotals(env.DB, run.id, 9, 900); // a repeated start changes nothing
    expect(await getRun(env.DB, run.id)).toMatchObject({ filesTotal: 7, bytesTotal: 700 });
    const transfer = await createRun(env.DB, await createJob(), ACTOR);
    await setVerifyTotals(env.DB, transfer.id, 3, 3);
    expect(await getRun(env.DB, transfer.id)).toMatchObject({ filesTotal: 0, bytesTotal: 0 });
    await expect(setVerifyTotals(env.DB, run.id, -1, 0)).rejects.toBeInstanceOf(RangeError);
  });
});

describe("advanceVerify", () => {
  it("advanceVerify adds the counters and the findings once: the same call again returns false and changes nothing", async () => {
    const run = await verifyRun();
    const prev = run.verifyState!;
    const next = state(5);
    const delta = { done: 3, failed: 1, skipped: 1, bytes: 100 };
    const found = [finding("a/x.bin", "corrupt", 0, 64), finding("b/y.bin", "unreadable", 1_000, 32)];

    expect(await advanceVerify(env.DB, run.id, prev, next, delta, found)).toBe(true);
    expect(await counters(run.id)).toEqual({ ...delta, state: next });
    expect(await allFindings(run.id)).toEqual(found);

    // A replayed step: same prev, same everything.
    expect(await advanceVerify(env.DB, run.id, prev, next, delta, found)).toBe(false);
    expect(await counters(run.id)).toEqual({ ...delta, state: next });
    expect(await countFindings(env.DB, run.id)).toBe(2);

    // The next step moves on from the stored state.
    expect(await advanceVerify(env.DB, run.id, next, state(9), { ...zero, done: 2 }, [])).toBe(true);
    expect(await counters(run.id)).toEqual({ ...delta, done: 5, state: state(9) });

    // A step that does not move, a bad delta or a malformed next state are refused before any write.
    await expect(advanceVerify(env.DB, run.id, state(9), state(9), zero, [])).rejects.toBeInstanceOf(RangeError);
    await expect(advanceVerify(env.DB, run.id, state(9), state(10), { ...zero, done: -1 }, [])).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(advanceVerify(env.DB, run.id, state(9), '{"phase":"x"}', zero, [])).rejects.toBeInstanceOf(RangeError);
    // A valid state that is not in its canonical form (formatVerifyState) is refused too.
    const valid = parseVerifyState(state(10));
    for (const notCanonical of [
      '{"after":10,"phase":"entries","versions":true,"exhausted":0}', // other key order
      JSON.stringify(valid, null, 1), // whitespace
      '{"phase":"entries","after":10.0,"versions":true,"exhausted":0}', // 10.0 is 10, written otherwise
    ]) {
      expect(formatVerifyState(parseVerifyState(notCanonical))).toBe(state(10));
      await expect(advanceVerify(env.DB, run.id, state(9), notCanonical, { ...zero, done: 1 }, [])).rejects.toBeInstanceOf(
        RangeError,
      );
    }
    expect((await counters(run.id)).state).toBe(state(9));
    expect((await counters(run.id)).done).toBe(5);
  });

  it("advanceVerify on a transfer run, or with a stale prev, returns false and inserts no finding", async () => {
    const transfer = await createRun(env.DB, await createJob(), ACTOR);
    const prev = initialVerifyState(true);
    // Even a transfer run whose verify_state happens to match is not advanced: the kind is part of the gate.
    await env.DB.prepare("UPDATE runs SET verify_state = ? WHERE id = ?").bind(prev, transfer.id).run();
    expect(await advanceVerify(env.DB, transfer.id, prev, state(1), { ...zero, done: 1 }, [finding("a")])).toBe(false);
    expect(await countFindings(env.DB, transfer.id)).toBe(0);
    expect((await getRun(env.DB, transfer.id))!.filesDone).toBe(0);

    const run = await verifyRun();
    expect(await advanceVerify(env.DB, run.id, state(99), state(100), { ...zero, failed: 1 }, [finding("a")])).toBe(false);
    expect(await countFindings(env.DB, run.id)).toBe(0);
    expect(await counters(run.id)).toEqual({ ...zero, state: run.verifyState });
  });

  it("two attempts racing from the same prev with different findings: one wins, the loser's findings are not stored and the counters equal the winner's", async () => {
    const run = await verifyRun();
    const prev = run.verifyState!;
    const a = { next: state(2), delta: { done: 1, failed: 1, skipped: 0, bytes: 0 }, found: [finding("from-a", "corrupt")] };
    const b = {
      next: state(3),
      delta: { done: 0, failed: 0, skipped: 2, bytes: 0 },
      found: [finding("from-b-1", "unreadable"), finding("from-b-2", "unreadable")],
    };
    const [wonA, wonB] = await Promise.all([
      advanceVerify(env.DB, run.id, prev, a.next, a.delta, a.found),
      advanceVerify(env.DB, run.id, prev, b.next, b.delta, b.found),
    ]);
    expect([wonA, wonB].filter(Boolean)).toHaveLength(1);
    const winner = wonA ? a : b;
    expect(await counters(run.id)).toEqual({ ...winner.delta, state: winner.next });
    expect(await allFindings(run.id)).toEqual(winner.found);
  });

  it("advanceVerify on a run that is already failed or cancelled changes nothing and stores nothing", async () => {
    for (const end of ["failed", "cancelled"] as const) {
      const run = await verifyRun();
      expect(await setStatus(env.DB, run.id, end)).toBe(true);
      expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 1 }, [finding("late")])).toBe(
        false,
      );
      expect(await counters(run.id)).toEqual({ ...zero, state: run.verifyState });
      expect(await countFindings(env.DB, run.id)).toBe(0);
    }
  });

  it("listFindings pages by row id; its cursor is a number, never a path", async () => {
    const run = await verifyRun();
    const other = await verifyRun();
    const found = [
      finding("p/1", "missing"),
      finding("p/2", "unreadable"),
      finding("p/3", "corrupt"),
      finding("p/4", "too_large"),
      finding("p/5", "size_mismatch"),
      finding("p/6", "changed"),
      finding("p/7", "duplicate"),
      finding("p/8", "not_a_copy"), // damaged (files_failed), not "not verified"
    ];
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(8), { ...zero, failed: 4, skipped: 4 }, found)).toBe(true);
    expect(await advanceVerify(env.DB, other.id, other.verifyState!, state(1), { ...zero, failed: 1 }, [finding("p/9")])).toBe(
      true,
    );

    const pages: Finding[][] = [];
    let afterId: number | undefined;
    for (;;) {
      const page = await listFindings(env.DB, run.id, { limit: 2, ...(afterId === undefined ? {} : { afterId }) });
      pages.push(page.items);
      if (page.nextId === undefined) break;
      expect(typeof page.nextId).toBe("number");
      expect(Number.isSafeInteger(page.nextId)).toBe(true);
      expect(page.nextId).toBeGreaterThan(afterId ?? 0);
      afterId = page.nextId;
    }
    expect(pages.map((p) => p.map((f) => f.path))).toEqual([
      ["p/1", "p/2"],
      ["p/3", "p/4"],
      ["p/5", "p/6"],
      ["p/7", "p/8"],
    ]);

    const notVerified = await listFindings(env.DB, run.id, { notVerified: true, limit: 10 });
    expect(notVerified.items.map((f) => f.code)).toEqual(["unreadable", "too_large", "changed", "duplicate"]);
    const damaged = await listFindings(env.DB, run.id, { notVerified: false, limit: 10 });
    expect(damaged.items.map((f) => f.code)).toEqual(["missing", "corrupt", "size_mismatch", "not_a_copy"]);
    // Filtered pages follow the same row-id cursor.
    const nv1 = await listFindings(env.DB, run.id, { notVerified: true, limit: 3 });
    expect(nv1.items.map((f) => f.path)).toEqual(["p/2", "p/4", "p/6"]);
    const nv2 = await listFindings(env.DB, run.id, { notVerified: true, limit: 3, afterId: nv1.nextId! });
    expect(nv2.items.map((f) => f.path)).toEqual(["p/7"]);
    expect(nv2.nextId).toBeUndefined();
    await expect(listFindings(env.DB, run.id, { limit: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it("findings stop at 1000 per run; countFindings is 1000 and files_failed keeps counting", async () => {
    const run = await verifyRun();
    const batch = (from: number, n: number) => Array.from({ length: n }, (_, i) => finding(`f/${from + i}`, "corrupt"));
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 600 }, batch(0, 600))).toBe(true);
    expect(await advanceVerify(env.DB, run.id, state(1), state(2), { ...zero, failed: 600 }, batch(600, 600))).toBe(true);
    expect(await countFindings(env.DB, run.id)).toBe(VERIFY_MAX_FINDINGS);
    expect(await advanceVerify(env.DB, run.id, state(2), state(3), { ...zero, failed: 1 }, batch(1200, 1))).toBe(true);
    expect(await countFindings(env.DB, run.id)).toBe(1000);
    expect((await getRun(env.DB, run.id))!.filesFailed).toBe(1201);
    // The first 1000, in order: the rest were only counted.
    const stored = await allFindings(run.id);
    expect(stored.map((f) => f.path)).toEqual(batch(0, 1000).map((f) => f.path));
  });

  /** env.DB with every `batch` call's statement count recorded. */
  function batchSpy(): { db: D1Database; sizes: number[] } {
    const sizes: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return (stmts: D1PreparedStatement[]) => {
            sizes.push(stmts.length);
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { db, sizes };
  }

  it("a page whose findings JSON exceeds the chunk size is split into several INSERTs, and every finding lands exactly once", async () => {
    // Long multi-byte paths: 150 findings of about 8 KB of JSON each, 1.2 MB in all, over the
    // default chunk size: three INSERTs, three repair UPDATEs (corrupt live copies; no index entry
    // has these paths, so they change nothing), then the run's UPDATE, in one batch.
    const run = await verifyRun();
    const long = Array.from({ length: 150 }, (_, i) => finding(`${"é".repeat(3_990)}/${String(i).padStart(3, "0")}`, "corrupt"));
    const bytes = long.reduce((n, f) => n + new TextEncoder().encode(JSON.stringify(f)).length, 0);
    expect(bytes).toBeGreaterThan(2 * FINDINGS_CHUNK_BYTES);
    const spy = batchSpy();
    expect(await advanceVerify(spy.db, run.id, run.verifyState!, state(1), { ...zero, failed: 150 }, long)).toBe(true);
    expect(spy.sizes).toEqual([7]);
    expect(await allFindings(run.id)).toEqual(long);
    // The replay writes nothing, chunk by chunk.
    expect(await advanceVerify(spy.db, run.id, run.verifyState!, state(1), { ...zero, failed: 150 }, long)).toBe(false);
    expect(await countFindings(env.DB, run.id)).toBe(150);
    expect((await getRun(env.DB, run.id))!.filesFailed).toBe(150);

    // Small chunks across the cap: the cap stays exact (each INSERT sees what the ones before it added).
    const capped = await verifyRun();
    const batch = (from: number, n: number) => Array.from({ length: n }, (_, i) => finding(`c/${from + i}`, "missing"));
    expect(await advanceVerify(env.DB, capped.id, capped.verifyState!, state(1), { ...zero, failed: 990 }, batch(0, 990))).toBe(true);
    const small = batchSpy();
    expect(await advanceVerify(small.db, capped.id, state(1), state(2), { ...zero, failed: 30 }, batch(990, 30), 120)).toBe(true);
    expect(small.sizes[0]).toBeGreaterThan(5); // several INSERTs and the UPDATE
    expect(await countFindings(env.DB, capped.id)).toBe(VERIFY_MAX_FINDINGS);
    expect((await allFindings(capped.id)).map((f) => f.path)).toEqual(batch(0, 1000).map((f) => f.path));
    expect((await getRun(env.DB, capped.id))!.filesFailed).toBe(1020);
    await expect(advanceVerify(env.DB, capped.id, state(2), state(3), zero, [], 0)).rejects.toBeInstanceOf(RangeError);
  });
});

describe("advanceVerify and the repair flag of index entries", () => {
  /** An index entry of `jobId` at `path`, as a finished copy leaves it. */
  const indexEntry = (jobId: string, path: string): IndexEntry => ({
    jobId,
    path,
    size: 100,
    mtime: 1,
    validator: null,
    dstPath: `out/${path}`,
    dstSize: 164,
    lastRunId: "run-x",
    keyId: null,
  });

  const seedEntries = async (jobId: string, paths: readonly string[]): Promise<void> => {
    await env.DB.batch(paths.map((p) => upsertEntryStmt(env.DB, indexEntry(jobId, p), "run-x")));
  };

  /** Every entry of the job: its path → its `repair` column. */
  const repairOf = async (jobId: string): Promise<Record<string, number>> =>
    Object.fromEntries(
      (
        await env.DB.prepare("SELECT path, repair FROM index_entries WHERE job_id = ? ORDER BY path")
          .bind(jobId)
          .all<{ path: string; repair: number }>()
      ).results.map((r) => [r.path, r.repair]),
    );

  it("every finding code is in exactly one of REPAIR_CODES, OWNER_CODES and NOT_VERIFIED_CODES", () => {
    const lists: readonly (readonly FindingCode[])[] = [REPAIR_CODES, OWNER_CODES, NOT_VERIFIED_CODES];
    const codes = Object.keys(FINDING_TEXT) as FindingCode[];
    for (const code of codes) expect(lists.filter((l) => l.includes(code)), code).toHaveLength(1);
    expect(lists.reduce((n, l) => n + l.length, 0)).toBe(codes.length);
    expect([...REPAIR_CODES]).toEqual(["missing", "size_mismatch", "bad_header", "wrong_key", "corrupt", "plain_size_mismatch"]);
    expect([...OWNER_CODES]).toEqual(["is_folder", "not_a_copy"]);
    expect(Object.isFrozen(REPAIR_CODES)).toBe(true);
    expect(Object.isFrozen(OWNER_CODES)).toBe(true);
  });

  it("advanceVerify flags the index entry of each live copy found with a repair code, and no other entry", async () => {
    const jobId = await createJob();
    const codes: FindingCode[] = [...REPAIR_CODES, ...OWNER_CODES, ...NOT_VERIFIED_CODES];
    expect(codes).toHaveLength(12);
    await seedEntries(jobId, [...codes.map((c) => `e/${c}`), "e/clean"]);
    const run = await verifyRun(jobId);
    const found = codes.map((c) => finding(`e/${c}`, c));
    const delta = { ...zero, done: 1, failed: 8, skipped: 4 };
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(13), delta, found)).toBe(true);
    expect(await repairOf(jobId)).toEqual({
      "e/missing": 1,
      "e/size_mismatch": 1,
      "e/bad_header": 1,
      "e/wrong_key": 1,
      "e/corrupt": 1,
      "e/plain_size_mismatch": 1,
      "e/is_folder": 0,
      "e/not_a_copy": 0,
      "e/unreadable": 0,
      "e/too_large": 0,
      "e/changed": 0,
      "e/duplicate": 0,
      "e/clean": 0,
    });
    // The findings themselves are stored as before.
    expect(await allFindings(run.id)).toEqual(found);
    expect(await counters(run.id)).toEqual({ ...delta, state: state(13) });
  });

  it("advanceVerify never flags for a previous version's finding", async () => {
    const jobId = await createJob();
    await seedEntries(jobId, ["v.txt", "w.txt"]);
    const run = await verifyRun(jobId);
    const found = [finding("v.txt", "corrupt", 1_700_000_000_000), finding("w.txt", "missing", 1)];
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(2), { ...zero, failed: 2 }, found)).toBe(true);
    expect(await allFindings(run.id)).toEqual(found);
    expect(await repairOf(jobId)).toEqual({ "v.txt": 0, "w.txt": 0 });
  });

  it("advanceVerify with a stale prev, on a transfer run, or on an ended run flags nothing", async () => {
    // A stale prev, and a replay of a step that won (its flag cleared since by a copy).
    const staleJob = await createJob();
    await seedEntries(staleJob, ["s.txt", "r.txt"]);
    const stale = await verifyRun(staleJob);
    expect(await advanceVerify(env.DB, stale.id, state(99), state(100), { ...zero, failed: 1 }, [finding("s.txt", "corrupt")])).toBe(
      false,
    );
    expect(await repairOf(staleJob)).toEqual({ "r.txt": 0, "s.txt": 0 });
    const won = [finding("r.txt", "corrupt")];
    expect(await advanceVerify(env.DB, stale.id, stale.verifyState!, state(1), { ...zero, failed: 1 }, won)).toBe(true);
    expect(await repairOf(staleJob)).toEqual({ "r.txt": 1, "s.txt": 0 });
    await upsertEntryStmt(env.DB, indexEntry(staleJob, "r.txt"), "run-x").run();
    expect(await advanceVerify(env.DB, stale.id, stale.verifyState!, state(1), { ...zero, failed: 1 }, won)).toBe(false);
    expect(await repairOf(staleJob)).toEqual({ "r.txt": 0, "s.txt": 0 });

    // A transfer run whose verify_state happens to match: the kind is part of the gate.
    const transferJob = await createJob();
    await seedEntries(transferJob, ["t.txt"]);
    const transfer = await createRun(env.DB, transferJob, ACTOR);
    const prev = initialVerifyState(true);
    await env.DB.prepare("UPDATE runs SET verify_state = ? WHERE id = ?").bind(prev, transfer.id).run();
    expect(await advanceVerify(env.DB, transfer.id, prev, state(1), { ...zero, failed: 1 }, [finding("t.txt")])).toBe(false);
    expect(await repairOf(transferJob)).toEqual({ "t.txt": 0 });

    // A run that already ended.
    for (const end of ["failed", "cancelled", "succeeded"] as const) {
      const jobId = await createJob();
      await seedEntries(jobId, ["late.txt"]);
      const run = await verifyRun(jobId);
      expect(await setStatus(env.DB, run.id, end)).toBe(true);
      expect(
        await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 1 }, [finding("late.txt", "corrupt")]),
        end,
      ).toBe(false);
      expect(await repairOf(jobId), end).toEqual({ "late.txt": 0 });
    }
  });

  it("advanceVerify flags only inside the run's job", async () => {
    const jobId = await createJob();
    const other = await createJob();
    await seedEntries(jobId, ["same.txt"]);
    await seedEntries(other, ["same.txt"]);
    const run = await verifyRun(jobId);
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 1 }, [finding("same.txt", "corrupt")])).toBe(
      true,
    );
    expect(await repairOf(jobId)).toEqual({ "same.txt": 1 });
    expect(await repairOf(other)).toEqual({ "same.txt": 0 });
  });

  it("the flag is set for findings beyond the 1,000 stored", async () => {
    const jobId = await createJob();
    await seedEntries(jobId, ["beyond.txt"]);
    const run = await verifyRun(jobId);
    const full = Array.from({ length: VERIFY_MAX_FINDINGS }, (_, i) => finding(`f/${i}`, "corrupt"));
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: full.length }, full)).toBe(true);
    expect(await countFindings(env.DB, run.id)).toBe(VERIFY_MAX_FINDINGS);

    expect(await advanceVerify(env.DB, run.id, state(1), state(2), { ...zero, failed: 1 }, [finding("beyond.txt", "missing")])).toBe(true);
    expect(await countFindings(env.DB, run.id)).toBe(VERIFY_MAX_FINDINGS);
    expect((await allFindings(run.id)).some((f) => f.path === "beyond.txt")).toBe(false);
    expect(await repairOf(jobId)).toEqual({ "beyond.txt": 1 });
  });

  it("a page of repair paths larger than the chunk size is split, and every entry is flagged once", async () => {
    const jobId = await createJob();
    // 30 paths of 44 or 45 characters: at 120 bytes, one finding per INSERT and two paths per flag UPDATE.
    const paths = Array.from({ length: 30 }, (_, i) => `c/${"x".repeat(40)}/${i}`);
    await seedEntries(jobId, [...paths, "c/untouched"]);
    const run = await verifyRun(jobId);
    const found = paths.map((p) => finding(p, "missing"));

    const changes: number[][] = [];
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            changes.push(res.map((r) => r.meta.changes));
            return res;
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(await advanceVerify(db, run.id, run.verifyState!, state(1), { ...zero, failed: 30 }, found, 120)).toBe(true);
    // 30 INSERTs of one finding, 15 flag UPDATEs of two entries (no entry twice), then the run's UPDATE.
    expect(changes).toEqual([[...Array<number>(30).fill(1), ...Array<number>(15).fill(2), 1]]);
    expect(await repairOf(jobId)).toEqual({ ...Object.fromEntries(paths.map((p) => [p, 1])), "c/untouched": 0 });
    expect(await allFindings(run.id)).toEqual(found);

    // The replay changes nothing, chunk by chunk.
    expect(await advanceVerify(db, run.id, run.verifyState!, state(1), { ...zero, failed: 30 }, found, 120)).toBe(false);
    expect(changes[1]).toEqual(Array<number>(46).fill(0));
  });

  it("(review M3) the flag UPDATE seeks index_entries by its primary key (job_id, path): no scan, not index_entries_job", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${repairFlagSql()}`)
      .bind("run", initialVerifyState(true), '["a","b"]')
      .all<{ detail: string }>();
    const details = results.map((r) => r.detail);
    const onEntries = details.filter((d) => /\bindex_entries\b/.test(d));
    expect(
      onEntries.some((d) =>
        /^SEARCH (TABLE )?index_entries USING (COVERING )?INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)/.test(d),
      ),
      details.join(" | "),
    ).toBe(true);
    expect(
      onEntries.filter((d) => /^SCAN (TABLE )?index_entries\b|index_entries_job/.test(d)),
      details.join(" | "),
    ).toEqual([]);
    // A temp b-tree line does not name the table, so it is checked across the whole plan.
    expect(details.filter((d) => /TEMP B-TREE/.test(d)), details.join(" | ")).toEqual([]);
  });

  it("(review M4) a repeated verify does not rewrite an entry already flagged", async () => {
    const jobId = await createJob();
    await seedEntries(jobId, ["twice.txt", "fresh.txt"]);
    const first = await verifyRun(jobId);
    expect(await advanceVerify(env.DB, first.id, first.verifyState!, state(1), { ...zero, failed: 1 }, [finding("twice.txt", "corrupt")])).toBe(
      true,
    );
    expect(await setStatus(env.DB, first.id, "succeeded_with_errors")).toBe(true);

    const second = await verifyRun(jobId);
    const changes: number[][] = [];
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            const res = await target.batch(stmts);
            changes.push(res.map((r) => r.meta.changes));
            return res;
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const found = [finding("twice.txt", "missing"), finding("fresh.txt", "corrupt")];
    expect(await advanceVerify(db, second.id, second.verifyState!, state(2), { ...zero, failed: 2 }, found)).toBe(true);
    // One INSERT of two findings, one flag UPDATE that changes only the entry not yet flagged, the run's UPDATE.
    expect(changes).toEqual([[2, 1, 1]]);
    expect(await repairOf(jobId)).toEqual({ "fresh.txt": 1, "twice.txt": 1 });
  });

  it("a later step with no findings leaves the flag set", async () => {
    const jobId = await createJob();
    await seedEntries(jobId, ["kept.txt"]);
    const run = await verifyRun(jobId);
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 1 }, [finding("kept.txt", "corrupt")])).toBe(
      true,
    );
    expect(await advanceVerify(env.DB, run.id, state(1), state(2), { ...zero, done: 1 }, [])).toBe(true);
    // A not-verified finding of the same path later on does not clear it either.
    expect(await advanceVerify(env.DB, run.id, state(2), state(3), { ...zero, skipped: 1 }, [finding("kept.txt", "unreadable", 0, 11)])).toBe(
      true,
    );
    expect(await repairOf(jobId)).toEqual({ "kept.txt": 1 });

    // Nor does a later verify run that finds nothing.
    expect(await setStatus(env.DB, run.id, "succeeded_with_errors")).toBe(true);
    const again = await verifyRun(jobId);
    expect(await advanceVerify(env.DB, again.id, again.verifyState!, state(0, { phase: "done" }), { ...zero, done: 1 }, [])).toBe(true);
    expect(await repairOf(jobId)).toEqual({ "kept.txt": 1 });
  });

  it("upsertEntryStmt clears repair; getEntries reports it; getEntry and entriesAfter return the same objects as before", async () => {
    // Migration 0019 (plan 2026-12-02 "fewer D1 writes"): getEntries also reads seenRunId and fold,
    // getEntry seenRunId (Ruling 14); neither is set here. Map equality ignores key order.
    const planned0019 = { seenRunId: null, fold: null };
    const jobId = await createJob();
    const a = indexEntry(jobId, "u.txt");
    const b = indexEntry(jobId, "other.txt");
    await env.DB.batch([upsertEntryStmt(env.DB, a, a.lastRunId), upsertEntryStmt(env.DB, b, b.lastRunId)]);
    expect(await getEntries(env.DB, jobId, ["u.txt", "other.txt", "none.txt"])).toEqual(
      new Map([
        ["u.txt", { ...a, repair: false, ...planned0019 }],
        ["other.txt", { ...b, repair: false, ...planned0019 }],
      ]),
    );

    const run = await verifyRun(jobId);
    expect(await advanceVerify(env.DB, run.id, run.verifyState!, state(1), { ...zero, failed: 1 }, [finding("u.txt", "corrupt")])).toBe(true);
    expect(await setStatus(env.DB, run.id, "succeeded_with_errors")).toBe(true);
    const planned = await getEntries(env.DB, jobId, ["u.txt", "other.txt"]);
    expect(planned.get("u.txt")).toEqual({ ...a, repair: true, ...planned0019 });
    expect(planned.get("other.txt")).toEqual({ ...b, repair: false, ...planned0019 });

    // The other readers return exactly what they returned before migration 0011 (getEntry, since
    // 0019, with the run that last settled the entry: none here).
    const one = await getEntry(env.DB, jobId, "u.txt");
    expect(one).toEqual({ ...a, seenRunId: null });
    expect(Object.hasOwn(one!, "repair")).toBe(false);
    const page = await entriesAfter(env.DB, jobId, 0, 10);
    expect(page).toEqual([
      { ...a, id: expect.any(Number) },
      { ...b, id: expect.any(Number) },
    ]);
    expect(page.every((r) => !Object.hasOwn(r, "repair"))).toBe(true);

    // A successful copy (the index upsert) clears the flag.
    const copied: IndexEntry = { ...a, size: 101, dstSize: 165, lastRunId: "run-y" };
    await upsertEntryStmt(env.DB, copied, copied.lastRunId).run();
    expect((await getEntries(env.DB, jobId, ["u.txt"])).get("u.txt")).toEqual({ ...copied, repair: false, ...planned0019 });
    expect(await repairOf(jobId)).toEqual({ "other.txt": 0, "u.txt": 0 });
  });
});

describe("paging queries of a verify run", () => {
  const entry = (jobId: string, path: string, dstSize: number): IndexEntry => ({
    jobId,
    path,
    size: dstSize,
    mtime: 1,
    validator: null,
    dstPath: `out/${path}`,
    dstSize,
    lastRunId: "run-x",
    keyId: null,
  });

  it("entriesAfter pages a job's entries by row id and never returns another job's", async () => {
    const job = await createJob();
    const other = await createJob();
    // Interleaved, so the other job's rows sit between this job's row ids.
    for (const p of ["e", "c", "a", "d", "b"]) {
      await env.DB.batch([upsertEntryStmt(env.DB, entry(job, p, 100), "seed"), upsertEntryStmt(env.DB, entry(other, p, 1), "seed")]);
    }
    const seen: string[] = [];
    const ids: number[] = [];
    let after = 0;
    for (;;) {
      const page = await entriesAfter(env.DB, job, after, 2);
      if (page.length === 0) break;
      expect(page.every((r) => r.jobId === job)).toBe(true);
      seen.push(...page.map((r) => r.path));
      ids.push(...page.map((r) => r.id));
      after = page.at(-1)!.id;
    }
    expect(seen).toEqual(["e", "c", "a", "d", "b"]); // insertion (row id) order, not path order
    expect([...ids].sort((x, y) => x - y)).toEqual(ids);
    expect((await entriesAfter(env.DB, job, 0, 1))[0]).toEqual({ ...entry(job, "e", 100), id: ids[0] });
    expect(await sumEntries(env.DB, job)).toEqual({ files: 5, bytes: 500 });
    expect(await sumEntries(env.DB, crypto.randomUUID())).toEqual({ files: 0, bytes: 0 });
    await expect(entriesAfter(env.DB, job, 0, 0)).rejects.toBeInstanceOf(RangeError);
  });

  it("versionsAfter skips expired rows and filters by reason; versionsOfIndexPath returns one path's non-expired versions, newest first", async () => {
    const job = await createJob();
    const other = await createJob();
    const version = (jobId: string, path: string, createdAt: number, reason: FileVersion["reason"] = "replaced") => ({
      jobId,
      path,
      dstPath: `out/${path}`,
      versionPath: `out/.ecs-versions/${path}.${createdAt}`,
      size: createdAt / 500,
      validator: null,
      reason,
      createdAt,
      runId: `run-${createdAt}`,
    });
    await env.DB.batch([
      insertVersionStmt(env.DB, version(job, "a", 1_000)),
      insertVersionStmt(env.DB, version(other, "a", 1_500)),
      insertVersionStmt(env.DB, version(job, "a", 3_000)),
      insertVersionStmt(env.DB, version(job, "b", 2_000, "deleted")),
      insertVersionStmt(env.DB, version(job, "a", 4_000)),
      insertVersionStmt(env.DB, version(job, "a", 2_500)),
    ]);
    // The version at 3000 is expired: no query here returns it.
    await env.DB.prepare("UPDATE file_versions SET expired = 1 WHERE job_id = ? AND created_at = 3000").bind(job).run();

    const all = await versionsAfter(env.DB, job, 0, 10);
    expect(all.map((v) => v.createdAt)).toEqual([1_000, 2_000, 4_000, 2_500]); // by id
    expect(all.every((v) => !v.expired && v.jobId === job)).toBe(true);
    const page1 = await versionsAfter(env.DB, job, 0, 2);
    const page2 = await versionsAfter(env.DB, job, page1.at(-1)!.id, 2);
    expect([...page1, ...page2]).toEqual(all);
    expect(await versionsAfter(env.DB, job, page2.at(-1)!.id, 2)).toEqual([]);

    expect((await versionsAfter(env.DB, job, 0, 10, { reason: "deleted" })).map((v) => v.path)).toEqual(["b"]);
    const newest = await versionsAfter(env.DB, job, 0, 2, { newestFirst: true });
    expect(newest.map((v) => v.createdAt)).toEqual([2_500, 4_000]);
    const older = await versionsAfter(env.DB, job, newest.at(-1)!.id, 10, { newestFirst: true });
    expect(older.map((v) => v.createdAt)).toEqual([2_000, 1_000]);
    expect(await sumVersions(env.DB, job)).toEqual({ files: 4, bytes: 2 + 4 + 8 + 5 });

    const ofA = await versionsOfIndexPath(env.DB, job, "a");
    expect(ofA.map((v) => v.createdAt)).toEqual([4_000, 2_500, 1_000]);
    expect(await versionsOfIndexPath(env.DB, job, "missing")).toEqual([]);
    expect((await versionsOfIndexPath(env.DB, other, "a")).map((v) => v.createdAt)).toEqual([1_500]);
  });

  it("parseVerifyState refuses unknown phases, negative cursors, a part without headerHash and extra keys", () => {
    const valid: VerifyState = {
      phase: "versions",
      after: 12,
      versions: true,
      exhausted: 1,
      part: { chunk: 3, validator: '"etag"', headerHash: HASH, bytes: 4096 },
    };
    expect(parseVerifyState(formatVerifyState(valid))).toEqual(valid);
    expect(parseVerifyState(state(0, { phase: "done" }))).toEqual({ phase: "done", after: 0, versions: true, exhausted: 0 });

    const json = (v: unknown) => JSON.stringify(v);
    const { part, ...plain } = valid;
    const refused = [
      null,
      "",
      "not json",
      "[]",
      json({ ...plain, phase: "scan" }),
      json({ ...plain, after: -1 }),
      json({ ...plain, after: 1.5 }),
      json({ ...plain, exhausted: -1 }),
      json({ ...plain, versions: "yes" }),
      json({ ...plain, x: 1 }),
      json({ phase: "entries", after: 0, versions: true }), // exhausted missing
      json({ ...plain, part: { chunk: 1, validator: null, bytes: 0 } }), // no headerHash
      json({ ...plain, part: { ...part, headerHash: "AB".repeat(32) } }), // not lower-case hex
      json({ ...plain, part: { ...part, extra: true } }),
      json({ ...plain, part: { ...part, validator: 5 } }),
      json({ ...plain, part: { ...part, chunk: -1 } }),
      json({ ...plain, phase: "done", part }), // a finished state has no part
    ];
    for (const raw of refused) expect(() => parseVerifyState(raw), String(raw)).toThrow(RangeError);
  });
});
