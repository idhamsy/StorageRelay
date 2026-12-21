// Mirror deletions (src/engine/mirror.ts): the guards, the candidate rules, the size limit, the
// rename deferral and the delete step. Each test has its own private fakes (helpers.ts): an S3
// source and an S3 or WebDAV destination. Index entries are made by real runs (scanStep,
// planStep, transferWhole) unless a test needs entries no real run could make.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { encryptPath } from "@storagerelay/crypto";
import {
  NOT_ENCRYPTED_BY_APP,
  emptyFoldersWarning,
  nameTooLong,
  notEncryptedWarning,
} from "../../../shared/item-messages.js";
import { getEntry, markSeenStmts, upsertEntry, type IndexEntry } from "../../../src/db/index-entries.js";
import { insertDeletionStmts, insertScannedStmts, listItems, updateItem } from "../../../src/db/items.js";
import type { Job } from "../../../src/db/jobs.js";
import { createRun, setStatus, type Run } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { DbError } from "../../../src/engine/errors.js";
import {
  LEGACY_DUPLICATE_FOLDER,
  LEGACY_FOLDER_NOT_FOUND,
  LEGACY_SKIPPED_LINK,
  LEGACY_UNDESCRIBED_FILE,
  LEGACY_UNADDRESSABLE_FOLDER,
  LEGACY_UNADDRESSABLE_NAME,
  LEGACY_UNDESCRIBED_FOLDER,
  MIRROR_PLAN_PAGE,
  MIRROR_WARNINGS,
  NOT_DELETED_CHANGED,
  NOT_DELETED_FOLDER,
  NOT_DELETED_MAYBE_RENAMED,
  NOT_DELETED_RESERVED,
  NOT_DELETED_SHARED,
  NOT_DELETED_SKIPPED,
  mirrorCheck,
  mirrorDecide,
  mirrorDeleteStep,
  mirrorLimit,
  mirrorPlanStep,
  PLAN_SQL,
  tooManyWarning,
} from "../../../src/engine/mirror.js";
import { UNSUPPORTED_NAME, pathMapper, type PathMapper } from "../../../src/engine/paths.js";
import { planStep } from "../../../src/engine/plan.js";
import {
  DUPLICATE_FOLDER,
  DUPLICATE_NAME,
  EXPORT_FAILED,
  EXPORT_TOO_LARGE,
  FOLDER_NOT_FOUND,
  INVALID_SIZE,
  NOT_DOWNLOADABLE,
  SKIPPED_LINK,
  SKIPPED_VERSIONS_FOLDER,
  TOO_DEEP_FOLDER,
  TRAILING_SLASH,
  UNADDRESSABLE_NAME,
  UNDESCRIBED_FILE,
  UNDESCRIBED_FOLDER,
  UNSUPPORTED_FOLDER,
  UNSUPPORTED_FOLDER_ENCODABLE,
  UNSUPPORTED_NAME_ENCODABLE,
  exportTooLargeWarning,
  scanStep,
  skippedLinksWarning,
} from "../../../src/engine/scan.js";
import { transferWhole, type TransferCtx } from "../../../src/engine/transfer-whole.js";
import { RESERVED_NAME, VERSION_KEEP_FAILED, versionPathFor } from "../../../src/engine/versions.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { createS3Provider, type S3Config } from "../../../src/providers/s3.js";
import { Fatal, NotFound, Transient, type ListPage, type Provider } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";
import { ACTOR } from "../api/jobs-helpers.js";
import { privateS3, privateWebdav, reload, storedJob } from "./helpers.js";

type Fake = ReturnType<typeof privateS3>;
type Keys = Awaited<ReturnType<typeof getAppKeys>>;

interface World {
  src: Fake;
  dst: Fake;
  job: Job;
  keys: Keys;
  mapper: PathMapper;
  /** The destination's type (TransferCtx `dstType`). */
  dstType: RemoteType;
}

let seq = 0;

/** A mirror job ("in" → "out", plain copies, plaintext names unless `job` says otherwise). */
async function world(opts: { dav?: boolean; job?: Record<string, unknown> } = {}): Promise<World> {
  const name = `mirror-${++seq}`;
  const src = privateS3(`${name}-src`);
  const dst = opts.dav ? privateWebdav(`${name}-dst`) : privateS3(`${name}-dst`);
  if (opts.dav) await dst.put("seed", 1); // creates the remote's root collection; outside "out"
  const job = await storedJob({
    transform: "plain",
    srcPath: "in",
    dstPath: "out",
    encryptNames: false,
    mirror: true,
    ...opts.job,
  });
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  return { src, dst, job, keys, mapper, dstType: opts.dav ? "webdav" : "s3" };
}

const ctxOf = (w: World, run: Run, job: Job = w.job): TransferCtx => ({
  db: env.DB,
  run,
  job,
  src: w.src.provider,
  dst: w.dst.provider,
  subkeys: w.keys.subkeys,
  sessionKey: w.keys.sessionKey,
  mapper: w.mapper,
  dstType: w.dstType,
});

/** `ctx` with its run as stored now (what a Workflow step reads first). */
const fresh = async (ctx: TransferCtx): Promise<TransferCtx> => ({ ...ctx, run: await reload(ctx.run) });

/** Puts source files under "in/" (sizes in bytes). */
async function source(w: World, files: Record<string, number>): Promise<void> {
  for (const [rel, size] of Object.entries(files)) await w.src.put(`in/${rel}`, size);
}

async function removeSource(w: World, ...rels: string[]): Promise<void> {
  for (const rel of rels) await w.src.remove(`in/${rel}`);
}

/** Marks a planned copy failed, as a transfer that could not write it would. */
const failCopy = (runId: string, path: string) =>
  updateItem(env.DB, runId, path, { status: "failed", error: "destination error: s3 PutObject failed (400)" });

/**
 * One run of `job` up to its mirror phase: scan (through `src` when given), plan, copy; the
 * paths in `fail` are failed instead of copied. `approvedCount`: the run is created as "Run now
 * and allow large deletions" creates it, confirming that count (createRun approves it only when
 * the job's latest finished run skipped exactly that many as too many). `approve`: an approval of
 * that many deletions, written directly on the run.
 */
async function runToMirror(
  w: World,
  opts: { fail?: string[]; src?: Provider; job?: Job; approvedCount?: number; approve?: number; settle?: string[] } = {},
): Promise<TransferCtx> {
  const job = opts.job ?? w.job;
  const run = await createRun(
    env.DB,
    job.id,
    ACTOR,
    "manual",
    opts.approvedCount === undefined ? {} : { allowLargeDelete: true, approvedCount: opts.approvedCount },
  );
  if (opts.approve !== undefined) {
    await env.DB.prepare("UPDATE runs SET allow_large_delete = 1, allow_delete_max = ? WHERE id = ?").bind(opts.approve, run.id).run();
  }
  for (let i = 0; ; i++) {
    if (i > 100) throw new Error("scan did not finish");
    if ((await scanStep(env.DB, run, job, opts.src ?? w.src.provider, { maxEntries: 2000 })).done) break;
  }
  if (opts.settle !== undefined) await settle(run, opts.settle);
  for (let i = 0; ; i++) {
    if (i > 100) throw new Error("plan did not finish");
    if ((await planStep(env.DB, run, job, w.mapper, w.dst.provider, { maxItems: 500 }, w.keys.subkeys, w.dstType)).done) break;
  }
  const ctx = ctxOf(w, run, job);
  const { items } = await listItems(env.DB, run.id, { status: "pending", action: "copy", limit: 1000 });
  for (const item of items) {
    if (opts.fail?.includes(item.path)) expect(await failCopy(run.id, item.path)).toBe(true);
    else expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
  }
  return fresh(ctx);
}

/**
 * In place of a scan that settles unchanged files (plan 2026-12-02 "fewer D1 writes"; the scan
 * does it from Task 7): the unplanned items of `paths` are taken back out of the run as if the
 * scan had never inserted them (their counts too), and their index entries are marked through
 * markSeenStmts, which counts them as the scan will (`settle` of runToMirror).
 */
async function settle(run: Run, paths: readonly string[]): Promise<void> {
  const json = JSON.stringify(paths);
  const unplanned = `FROM run_items WHERE run_id = ?1 AND action = 'pending' AND status = 'pending'
    AND path IN (SELECT value FROM json_each(?2))`;
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE runs SET files_total = files_total - (SELECT COUNT(*) ${unplanned}),
         bytes_total = bytes_total - (SELECT COALESCE(SUM(size), 0) ${unplanned}) WHERE id = ?1`,
    ).bind(run.id, json),
    env.DB.prepare(`DELETE ${unplanned}`).bind(run.id, json),
  ]);
  for (const g of markSeenStmts(env.DB, run.id, run.jobId, paths)) {
    const [, mark] = await env.DB.batch(g.stmts);
    expect(mark!.meta.changes).toBe(g.paths.length);
  }
}

/** Removes run `runId`'s mark from the job's entry at `path` (lost marks: a state that should not exist). */
const unmark = (w: World, path: string) =>
  env.DB.prepare("UPDATE index_entries SET seen_run_id = NULL WHERE job_id = ? AND path = ?").bind(w.job.id, path).run();

/** Ends the run (another run of the job can then start). */
async function endRun(ctx: TransferCtx): Promise<void> {
  expect(await setStatus(env.DB, ctx.run.id, "succeeded")).toBe(true);
}

/** A first run that copies `files` and ends; the job's index then holds them. */
async function backedUp(w: World, files: Record<string, number>): Promise<void> {
  await source(w, files);
  const ctx = await runToMirror(w);
  await endRun(ctx);
}

async function entry(w: World, path: string): Promise<IndexEntry> {
  const e = await getEntry(env.DB, w.job.id, path);
  expect(e).not.toBeNull();
  return e!;
}

/** mirrorPlanStep from the start until done; returns the number of steps. */
async function planAll(ctx: TransferCtx, limit = MIRROR_PLAN_PAGE): Promise<number> {
  let after = 0;
  for (let steps = 1; steps < 1000; steps++) {
    const r = await mirrorPlanStep(ctx, after, limit);
    after = r.after;
    if (r.done) return steps;
  }
  throw new Error("mirror plan did not finish");
}

/** mirrorDeleteStep until done; returns the number of steps. */
async function deleteAll(ctx: TransferCtx): Promise<number> {
  for (let steps = 1; steps < 100; steps++) {
    if ((await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).done) return steps;
  }
  throw new Error("mirror delete did not finish");
}

/** check → plan → decide → delete, as the Workflow runs them. */
async function mirrorAll(ctx: TransferCtx): Promise<void> {
  const { next } = await mirrorCheck(await fresh(ctx));
  if (next === "none") return;
  if (next === "plan") {
    await planAll(ctx);
    if (!(await mirrorDecide(ctx)).go) return;
  }
  await deleteAll(ctx);
}

interface DeleteItem {
  path: string;
  dstPath: string | null;
  size: number;
  status: string;
  error: string | null;
}

async function deleteItems(runId: string): Promise<DeleteItem[]> {
  const { results } = await env.DB.prepare(
    "SELECT path, dst_path, size, status, error FROM run_items WHERE run_id = ? AND action = 'delete' ORDER BY path",
  )
    .bind(runId)
    .all<{ path: string; dst_path: string | null; size: number; status: string; error: string | null }>();
  return results.map((r) => ({ path: r.path, dstPath: r.dst_path, size: r.size, status: r.status, error: r.error }));
}

/** Every file under "out" at the destination (full paths, sorted). */
async function files(f: Fake, dir = "out"): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    let page: ListPage;
    try {
      page = await f.provider.list(dir, cursor);
    } catch (e) {
      if (e instanceof NotFound) return out;
      throw e;
    }
    for (const e of page.entries) {
      if (e.isDir) out.push(...(await files(f, e.path)));
      else out.push(e.path);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out.sort();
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

/** `p`, recording every call as "<method> <first argument>". */
function recording(p: Provider): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push(`${String(key)} ${String(args[0])}`);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, calls };
}

/** env.DB, recording the SQL of every prepared statement. */
function sqlRecording(): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (q: string) => {
          sql.push(q);
          return target.prepare(q);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, sql };
}

/** env.DB whose `n`-th `batch` call fails once without committing anything. */
function batchFails(n: number): D1Database {
  let calls = 0;
  return new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (++calls === n) throw new Error("D1_ERROR: Network connection lost");
          return target.batch(stmts);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** Adds a failed placeholder item (as the scan writes them) to the run. */
async function placeholder(runId: string, path: string, error: string): Promise<void> {
  await env.DB.batch(
    insertScannedStmts(env.DB, runId, [{ path, size: 0, mtime: null, isDir: false, validator: null }], error).flat(),
  );
}

const TOO_MANY = (n: number, total: number) =>
  `mirror deletions skipped: ${n} of ${total} backed-up files would be deleted, more than half — check the source, then approve once to go ahead`;

const pad = (i: number) => String(i).padStart(2, "0");

/** f01 … f12, sizes 11 … 22. */
const TWELVE = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${pad(i + 1)}`, 11 + i]));

describe("mirrorLimit", () => {
  it("(owner's decision) mirrorLimit: half the entries, rounded down, with no minimum", () => {
    expect([0, 1, 2, 3, 4, 12, 21, 9000].map(mirrorLimit)).toEqual([0, 0, 1, 1, 2, 6, 10, 4500]);
  });

  it("the warnings are the fixed texts", () => {
    expect(MIRROR_WARNINGS).toEqual({
      plain_names:
        "mirror deletions skipped: this destination may treat names that differ only in case as one file — use encrypted names to mirror here",
      empty_scan: "mirror deletions skipped: the source scan found no files — check the source folder",
      scan_incomplete:
        "mirror deletions skipped: part of the source could not be listed in this run — nothing is deleted until a scan is complete",
      too_many:
        "mirror deletions skipped: {n} of {total} backed-up files would be deleted, more than half — check the source, then approve once to go ahead",
      // Plan 2026-12-02 "fewer D1 writes", Q4b (Ruling 7).
      seen_mismatch:
        "mirror deletions skipped: the run's record of unchanged files changed while it ran; nothing was deleted. Run the job again",
    });
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 5: a file the run settled (its entry marked, no item)
// counts as present; the guards fail closed; the sentinel `settled` reads as undecided.
describe("mirror and files the scan settled (marked, no item)", () => {
  it("9 marked entries and 1 unmarked: exactly one delete item, the unmarked one", async () => {
    const w = await world();
    const names = Array.from({ length: 10 }, (_, i) => `f${i}`);
    await backedUp(w, Object.fromEntries(names.map((n, i) => [n, i + 1])));
    await removeSource(w, "f3");
    const ctx = await runToMirror(w, { settle: names.filter((n) => n !== "f3") });
    expect(await reload(ctx.run)).toMatchObject({ filesTotal: 9, filesUnchanged: 9, filesSkipped: 9, mirrorState: "settled" });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["f3"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(names.filter((n) => n !== "f3").map((n) => `out/${n}`));
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go", warning: null });
  });

  it("empty_scan: no item and nothing settled → skipped; no item but files settled → not empty, nothing to delete", async () => {
    const empty = await world();
    await backedUp(empty, { a: 10, b: 20 });
    await removeSource(empty, "a", "b");
    const c1 = await runToMirror(empty);
    expect(await mirrorCheck(c1)).toEqual({ next: "none" });
    expect(await reload(c1.run)).toMatchObject({ mirrorState: "skipped:empty_scan", warning: MIRROR_WARNINGS.empty_scan });

    const settled = await world();
    await backedUp(settled, { a: 10, b: 20 });
    const c2 = await runToMirror(settled, { settle: ["a", "b"] });
    expect(await deleteItems(c2.run.id)).toEqual([]);
    expect((await listItems(env.DB, c2.run.id, { limit: 10 })).items).toEqual([]);
    expect(await mirrorCheck(await fresh(c2))).toEqual({ next: "plan" });
    await planAll(c2);
    expect(await deleteItems(c2.run.id)).toEqual([]);
    expect(await mirrorDecide(c2)).toEqual({ go: false });
    expect(await reload(c2.run)).toMatchObject({ warning: null, mirrorState: "settled", filesDeleted: 0 });
    expect(await files(settled.dst)).toEqual(["out/a", "out/b"]);
  });

  it("marks of an earlier run never count as present", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30 });
    // The second run settles all three and ends; then b goes at the source.
    const second = await runToMirror(w, { settle: ["a", "b", "c"] });
    await endRun(second);
    expect((await getEntry(env.DB, w.job.id, "b"))?.seenRunId).toBe(second.run.id);
    await removeSource(w, "b");
    const third = await runToMirror(w, { settle: ["a", "c"] });
    expect(await mirrorCheck(await fresh(third))).toEqual({ next: "plan" });
    await planAll(third);
    expect((await deleteItems(third.run.id)).map((i) => i.path)).toEqual(["b"]);
  });

  it("too_many: the same n and total as when the unchanged files had items", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30, d: 40 });
    await removeSource(w, "b", "c", "d");
    const ctx = await runToMirror(w, { settle: ["a"] });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:too_many", mirrorPending: 3, warning: tooManyWarning(3, 4) });
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([
      ["b", "skipped", NOT_DELETED_SKIPPED],
      ["c", "skipped", NOT_DELETED_SKIPPED],
      ["d", "skipped", NOT_DELETED_SKIPPED],
    ]);
  });

  it("the sentinel `settled` is undecided for mirrorCheck (a guard's skip is recorded over it) and for mirrorDecide (go is stored over it)", async () => {
    const dav = await world({ dav: true });
    await backedUp(dav, { a: 10, b: 20 });
    await removeSource(dav, "b");
    const c1 = await runToMirror(dav, { settle: ["a"] });
    expect((await reload(c1.run)).mirrorState).toBe("settled");
    expect(await mirrorCheck(await fresh(c1))).toEqual({ next: "none" });
    expect(await reload(c1.run)).toMatchObject({ mirrorState: "skipped:plain_names", warning: MIRROR_WARNINGS.plain_names });

    const s3 = await world();
    await backedUp(s3, { a: 10, b: 20, c: 30 });
    await removeSource(s3, "b");
    const c2 = await runToMirror(s3, { settle: ["a", "c"] });
    expect(await mirrorCheck(await fresh(c2))).toEqual({ next: "plan" });
    await planAll(c2);
    expect((await reload(c2.run)).mirrorState).toBe("settled");
    expect(await mirrorDecide(await fresh(c2))).toEqual({ go: true });
    expect((await reload(c2.run)).mirrorState).toBe("go");
  });

  it("an older Worker's rule on a settled run: a decided state that is not go → no mirror phase, nothing deleted", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w, { settle: ["a"] });
    const state = (await reload(ctx.run)).mirrorState;
    expect(state).toBe("settled");
    // mirrorCheck of main 6abc120: "go" → delete; any other non-null state → none.
    const oldNext = state === "go" ? "delete" : state !== null ? "none" : "plan";
    expect(oldNext).toBe("none");
    // And its delete step's defence: anything but "go" deletes nothing.
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("(Ruling 7) at mirrorCheck: marks that do not add up to files_unchanged → skipped:seen_mismatch, nothing planned or deleted", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30 });
    await removeSource(w, "c");
    const ctx = await runToMirror(w, { settle: ["a", "b"] });
    await unmark(w, "b"); // b now has neither an item nor a mark: it would look deleted
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:seen_mismatch", warning: MIRROR_WARNINGS.seen_mismatch });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await mirrorDecide(await fresh(ctx))).toEqual({ go: false });
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c"]);
  });

  it("(Ruling 7) at mirrorDecide: marks lost between the check and the decision → skipped:seen_mismatch, every pending delete item skipped, nothing deleted", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30, d: 40 });
    await removeSource(w, "d");
    const ctx = await runToMirror(w, { settle: ["a", "b", "c"] });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["d"]);
    await unmark(w, "a");
    expect(await mirrorDecide(await fresh(ctx))).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:seen_mismatch", warning: MIRROR_WARNINGS.seen_mismatch });
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([["d", "skipped", NOT_DELETED_SKIPPED]]);
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c", "out/d"]);
  });

  it("(Ruling 7, review M4) at the go update: marks lost between mirrorDecide's check and the statement that stores go → skipped:seen_mismatch, nothing deleted", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30, d: 40 });
    await removeSource(w, "d");
    const ctx = await runToMirror(w, { settle: ["a", "b", "c"] });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "plan" });
    await planAll(ctx);
    // The mark of a is lost right before the go update is prepared (after the check passed).
    let lost = false;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") {
          return (q: string) => {
            if (!lost && q.includes("SET mirror_state = 'go'")) {
              lost = true;
              return {
                bind: (...values: unknown[]) => {
                  const stmt = target.prepare(q).bind(...values);
                  return {
                    run: async () => {
                      await unmark(w, "a");
                      return stmt.run();
                    },
                  };
                },
              };
            }
            return target.prepare(q);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    expect(await mirrorDecide({ ...(await fresh(ctx)), db })).toEqual({ go: false });
    expect(lost).toBe(true);
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:seen_mismatch", warning: MIRROR_WARNINGS.seen_mismatch });
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([["d", "skipped", NOT_DELETED_SKIPPED]]);
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c", "out/d"]);
  });

  it("(Ruling 7, review M4) the check is one statement: both figures read together, through index_entries_job", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w, { settle: ["a"] });
    const sql: string[] = [];
    const db = new Proxy(env.DB, {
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
    expect(await mirrorCheck({ ...(await fresh(ctx)), db })).toEqual({ next: "plan" });
    const checks = sql.filter((q) => q.includes("seen_run_id"));
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain("files_unchanged");
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${checks[0]!}`).bind(ctx.run.id, w.job.id).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    expect(plan).toMatch(/SEARCH index_entries USING INDEX index_entries_job \(job_id=\?\)/);
    expect(plan).not.toMatch(/SCAN index_entries\b/);
  });

  it("(Ruling 14) a delete item whose entry the run marked is never deleted: the item fails NOT_DELETED_CHANGED, counted in files_failed and files_total; the copy stays", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30, d: 40, e: 50 });
    await removeSource(w, "e");
    const ctx = await runToMirror(w, { settle: ["a", "b", "c", "d"] });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "plan" });
    await planAll(ctx);
    // A delete item for a settled file: a state no real run makes (Ruling 14 is the third line of defence).
    const a = await entry(w, "a");
    await env.DB.batch(insertDeletionStmts(env.DB, ctx.run.id, [{ path: "a", dstPath: a.dstPath, size: a.dstSize }]));
    expect(await mirrorDecide(await fresh(ctx))).toEqual({ go: true });
    const before = await reload(ctx.run);
    await deleteAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([
      ["a", "failed", NOT_DELETED_CHANGED],
      ["e", "done", null],
    ]);
    expect(await reload(ctx.run)).toMatchObject({
      filesDeleted: 1,
      filesFailed: before.filesFailed + 1,
      filesTotal: before.filesTotal + 1,
    });
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c", "out/d"]);
    expect(await getEntry(env.DB, w.job.id, "a")).not.toBeNull();
  });
});

describe("mirrorCheck: guards", () => {
  it("mirror off → 'none' and nothing written; an empty index → 'none'", async () => {
    const off = await world({ job: { mirror: false } });
    await backedUp(off, { a: 10, b: 20 });
    await removeSource(off, "b");
    const ctx = await runToMirror(off);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: null, warning: null });
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: true });
    expect(await deleteItems(ctx.run.id)).toEqual([]);

    const empty = await world();
    const run = await createRun(env.DB, empty.job.id, ACTOR);
    expect(await mirrorCheck(ctxOf(empty, run))).toEqual({ next: "none" });
    expect(await reload(run)).toMatchObject({ mirrorState: null, warning: null });
  });

  it("plaintext names on WebDAV → skipped:plain_names with its warning; encrypted names on WebDAV → 'plan'; plaintext on S3 → 'plan'", async () => {
    const plainDav = await world({ dav: true });
    await backedUp(plainDav, { a: 10, b: 20 });
    await removeSource(plainDav, "b");
    const c1 = await runToMirror(plainDav);
    expect(await mirrorCheck(c1)).toEqual({ next: "none" });
    expect(await reload(c1.run)).toMatchObject({
      mirrorState: "skipped:plain_names",
      warning: MIRROR_WARNINGS.plain_names,
    });
    expect(await mirrorCheck(await fresh(c1))).toEqual({ next: "none" }); // sticky

    const encDav = await world({ dav: true, job: { transform: "encrypt", encryptNames: true } });
    await backedUp(encDav, { a: 10, b: 20 });
    await removeSource(encDav, "b");
    const c2 = await runToMirror(encDav);
    expect(await mirrorCheck(c2)).toEqual({ next: "plan" });
    expect(await reload(c2.run)).toMatchObject({ mirrorState: null, warning: null });

    const plainS3 = await world();
    await backedUp(plainS3, { a: 10, b: 20 });
    await removeSource(plainS3, "b");
    const c3 = await runToMirror(plainS3);
    expect(await mirrorCheck(c3)).toEqual({ next: "plan" });
  });

  it("fails closed: a destination that does not declare caseSensitiveNames === true skips plaintext deletions", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    const caps = { ...w.dst.provider.capabilities } as Record<string, unknown>;
    delete caps.caseSensitiveNames;
    const unknownCase = wrap(w.dst.provider, { capabilities: caps });
    expect(await mirrorCheck({ ...ctx, dst: unknownCase })).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:plain_names" });
  });

  it("a scan that found no files → skipped:empty_scan, and no delete item exists", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    const run = await createRun(env.DB, w.job.id, ACTOR); // its scan listed nothing
    const ctx = ctxOf(w, run);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(run)).toMatchObject({ mirrorState: "skipped:empty_scan", warning: MIRROR_WARNINGS.empty_scan });
    expect(await deleteItems(run.id)).toEqual([]);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("(owner's ruling) a file that failed to copy does not block deletions of other files", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30 });
    const entryB = await entry(w, "b");
    const entryC = await entry(w, "c");
    await removeSource(w, "b");
    await source(w, { c: 31 }); // changed: planned as a copy, which then fails
    const ctx = await runToMirror(w, { fail: ["c"] });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false });
    expect(await w.dst.provider.stat(entryB.dstPath)).toBeNull();
    expect(await w.dst.provider.stat(entryC.dstPath)).not.toBeNull(); // the failed file's old copy is not a candidate
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go", warning: null });
  });

  it("(owner's ruling) a subfolder that could not be listed blocks every deletion: skipped:scan_incomplete", async () => {
    const w = await world();
    await backedUp(w, { "docs/x": 10, b: 20, k: 5 });
    const entryDocsX = await entry(w, "docs/x");
    const entryB = await entry(w, "b");
    await removeSource(w, "b");
    // The scan of docs/ answers NotFound: scanStep writes the placeholder "docs/" (FOLDER_NOT_FOUND).
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        if (dir === "in/docs") throw new NotFound("s3 ListObjectsV2 failed (404)");
        return w.src.provider.list(dir, cursor);
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["docs/", FOLDER_NOT_FOUND],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await w.dst.provider.stat(entryDocsX.dstPath)).not.toBeNull();
    expect(await w.dst.provider.stat(entryB.dstPath)).not.toBeNull();
  });

  it("a DUPLICATE_FOLDER placeholder makes the scan incomplete: nothing is deleted", async () => {
    const w = await world();
    await backedUp(w, { "docs/x": 10, b: 20, k: 5 });
    const entryDocsX = await entry(w, "docs/x");
    const entryB = await entry(w, "b");
    await removeSource(w, "b");
    // A cloud drive refuses to list docs/ (a folder on its path has a twin): scanStep writes "docs/" (DUPLICATE_FOLDER).
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        if (dir === "in/docs") throw new Fatal("gdrive files.list failed: two items share a name", { code: "duplicate_name" });
        return w.src.provider.list(dir, cursor);
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["docs/", DUPLICATE_FOLDER],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await w.dst.provider.stat(entryDocsX.dstPath)).not.toBeNull();
    expect(await w.dst.provider.stat(entryB.dstPath)).not.toBeNull();
  });

  it("a DUPLICATE_FOLDER placeholder listed by the provider (reason duplicate, isDir) blocks deletions", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    await placeholder(ctx.run.id, "twins/", DUPLICATE_FOLDER);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:scan_incomplete" });
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("a DUPLICATE_NAME file item does not block deletions, and keeps its own path from being a candidate", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, twin: 30 });
    const entryB = await entry(w, "b");
    const entryTwin = await entry(w, "twin");
    await removeSource(w, "b");
    // The source now lists "twin" twice: the provider reports it as a duplicate, never as an entry.
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        const page = await w.src.provider.list(dir, cursor);
        if (dir !== "in") return page;
        return {
          ...page,
          entries: page.entries.filter((e) => e.path !== "in/twin"),
          unsupported: [...(page.unsupported ?? []), { path: "in/twin", isDir: false, reason: "duplicate" as const }],
        };
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["twin", DUPLICATE_NAME],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await w.dst.provider.stat(entryB.dstPath)).toBeNull();
    expect(await w.dst.provider.stat(entryTwin.dstPath)).not.toBeNull(); // its path has an item: not a candidate
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go" });
  });

  it("mirror: a document that became too large keeps its destination copy (its failed item sits at the indexed path; nothing is deleted)", async () => {
    const w = await world();
    await backedUp(w, { "Report.docx": 30, b: 20 });
    const entryReport = await entry(w, "Report.docx");
    const entryB = await entry(w, "b");
    await removeSource(w, "b");
    // The source now reports the document as too large to export, under its exported name, the
    // path the first run indexed (Plan 3C review C1), never as an entry.
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        const page = await w.src.provider.list(dir, cursor);
        if (dir !== "in") return page;
        return {
          ...page,
          entries: page.entries.filter((e) => e.path !== "in/Report.docx"),
          unsupported: [...(page.unsupported ?? []), { path: "in/Report.docx", isDir: false, reason: "export_too_large" as const }],
        };
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["Report.docx", EXPORT_TOO_LARGE],
    ]);
    expect((await reload(ctx.run)).warning).toBe(exportTooLargeWarning(1));
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await w.dst.provider.stat(entryB.dstPath)).toBeNull();
    expect(await w.dst.provider.stat(entryReport.dstPath)).not.toBeNull(); // its path has an item: not a candidate
    expect((await entry(w, "Report.docx")).dstPath).toBe(entryReport.dstPath);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go", warning: exportTooLargeWarning(1) });
  });

  it.each([UNDESCRIBED_FOLDER, UNDESCRIBED_FILE])("a placeholder with %s blocks deletions", async (error) => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    await placeholder(ctx.run.id, error === UNDESCRIBED_FOLDER ? "hidden/" : "hidden", error);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:scan_incomplete" });
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  // Final review I-1: a run scanned before this version and mirrored after the deploy holds the
  // old placeholder texts; they must block deletions as the new ones do.
  it.each([
    ["LEGACY_FOLDER_NOT_FOUND", LEGACY_FOLDER_NOT_FOUND, "docs/"],
    ["LEGACY_UNDESCRIBED_FOLDER", LEGACY_UNDESCRIBED_FOLDER, "docs/"],
    ["LEGACY_UNDESCRIBED_FILE", LEGACY_UNDESCRIBED_FILE, "docs"],
    ["LEGACY_DUPLICATE_FOLDER", LEGACY_DUPLICATE_FOLDER, "docs/"],
    ["LEGACY_UNADDRESSABLE_NAME", LEGACY_UNADDRESSABLE_NAME, "docs"],
    ["LEGACY_UNADDRESSABLE_FOLDER", LEGACY_UNADDRESSABLE_FOLDER, "docs/"],
  ])("(final review I-1) a placeholder with the old text %s blocks deletions: nothing deleted", async (_name, error, path) => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, k: 5 });
    const entryB = await entry(w, "b");
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    await placeholder(ctx.run.id, path, error);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await getEntry(env.DB, w.job.id, "b")).toEqual(entryB);
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/k"]);
  });

  it("(review I-1) an undescribed name the include glob does not match still blocks deletions: skipped:scan_incomplete, nothing deleted", async () => {
    const w = await world({ job: { includeGlob: "**/*.jpg" } });
    await backedUp(w, { "album/x.jpg": 10, "album/y.jpg": 11, "b.jpg": 20, "k.jpg": 5 });
    await removeSource(w, "b.jpg");
    // The source no longer describes "album" (a status-only answer without a trailing slash: guessed a file).
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        const page = await w.src.provider.list(dir, cursor);
        if (dir !== "in") return page;
        return {
          ...page,
          entries: page.entries.filter((e) => e.path !== "in/album"),
          unsupported: [...(page.unsupported ?? []), { path: "in/album", isDir: false, reason: "undescribed" as const }],
        };
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["album", UNDESCRIBED_FILE],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await files(w.dst)).toEqual(["out/album/x.jpg", "out/album/y.jpg", "out/b.jpg", "out/k.jpg"]);
  });

  it("a too-deep folder blocks deletions", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, k: 5 });
    const entryB = await entry(w, "b");
    await removeSource(w, "b");
    // A tree 65 levels deep: the scan fails its 65th folder (TOO_DEEP_FOLDER) and goes on.
    const deep = Array.from({ length: 65 }, (_, i) => `d${i + 1}`).join("/");
    await source(w, { [`${deep}/f`]: 1 });
    const ctx = await runToMirror(w);
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      [`${deep}/`, TOO_DEEP_FOLDER],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await w.dst.provider.stat(entryB.dstPath)).not.toBeNull();
  });

  it("an unaddressable name blocks deletions", async () => {
    // The include glob matches neither name: an unaddressable name still blocks (its real name is unknown).
    const w = await world({ job: { includeGlob: "**/*.jpg" } });
    await backedUp(w, { "a.jpg": 10, "b.jpg": 20, "k.jpg": 5 });
    await removeSource(w, "b.jpg");
    const src = wrap(w.src.provider, {
      list: async (dir: string, cursor?: string) => {
        const page = await w.src.provider.list(dir, cursor);
        if (dir !== "in") return page;
        return {
          ...page,
          unsupported: [...(page.unsupported ?? []), { path: "in/caf%E9.txt", isDir: false, reason: "unaddressable" as const }],
        };
      },
    });
    const ctx = await runToMirror(w, { src });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["caf%E9.txt", UNADDRESSABLE_NAME],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await files(w.dst)).toEqual(["out/a.jpg", "out/b.jpg", "out/k.jpg"]);
  });

  it("(Task 8) with names encoded, an S3 listing that ignores the delimiter blocks deletions: skipped:scan_incomplete, nothing deleted", async () => {
    // The source: an S3 bucket with "Encode special names" on. One provider lists as S3 does; the
    // other goes to a server that ignores the delimiter, so "in//x.jpg" (the file ‛/x.jpg) comes
    // back under "in/" as the name "/x.jpg", whose standard path is unknown.
    const fake = createFakeS3();
    const cfg: S3Config = {
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket: "t10-mirror-flat",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
      prefix: "",
      fixedPartSize: true,
      encodeNames: true,
    };
    const direct = (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;
    const flat = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (u.searchParams.get("list-type") !== "2") return fake.handle(req);
      u.searchParams.delete("delimiter");
      return fake.handle(new Request(u.toString(), { method: req.method, headers: req.headers }));
    }) as typeof fetch;
    const noSleep = { sleep: async () => {} };
    const onSrc = createS3Provider(cfg, { fetch: direct, retry: noSleep });
    const flatSrc = createS3Provider(cfg, { fetch: flat, retry: noSleep });

    const w0 = await world();
    const w: World = { ...w0, src: { ...w0.src, provider: onSrc } };
    const seeds: Array<[string, number]> = [
      ["in/a.jpg", 10],
      ["in/b.jpg", 20],
      ["in/c.jpg", 11],
      ["in/d.jpg", 12],
      ["in/e.jpg", 13],
      ["in//x.jpg", 5],
    ];
    for (const [key, n] of seeds) {
      const r = await fake.handle(
        new Request("https://s3.fake.test/__mutate", {
          method: "POST",
          body: JSON.stringify({ path: `/${cfg.bucket}/${key}`, bytes: btoa("x".repeat(n)) }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(r.status).toBe(204);
    }
    await endRun(await runToMirror(w));
    const backup = ["out/a.jpg", "out/b.jpg", "out/c.jpg", "out/d.jpg", "out/e.jpg", "out/‛/x.jpg"];
    expect(await files(w.dst)).toEqual(backup);

    // b.jpg really goes; the next scan lists through the server that ignores the delimiter.
    await onSrc.delete("in/b.jpg");
    const ctx = await runToMirror(w, { src: flatSrc });
    expect((await listItems(env.DB, ctx.run.id, { status: "failed", limit: 10 })).items.map((i) => [i.path, i.error])).toEqual([
      ["/x.jpg", UNADDRESSABLE_NAME],
    ]);
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:scan_incomplete",
      warning: MIRROR_WARNINGS.scan_incomplete,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await files(w.dst)).toEqual(backup);
  });

  it("a source that holds only empty folders still trips empty_scan", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    // Every file is gone; three empty folders remain (a source whose listing keeps folders).
    const folder = (path: string) => ({ path, size: 0, mtime: null, isDir: true, validator: null });
    const src = wrap(w.src.provider, {
      list: async (dir: string): Promise<ListPage> =>
        dir === "in" ? { entries: [folder("in/e1"), folder("in/e2"), folder("in/e3")] } : { entries: [] },
    });
    const ctx = await runToMirror(w, { src });
    const counts = await env.DB.prepare("SELECT scan_empty_folders AS n FROM runs WHERE id = ?").bind(ctx.run.id).first<{ n: number }>();
    expect(counts).toEqual({ n: 3 });
    expect(await listItems(env.DB, ctx.run.id, { limit: 10 })).toMatchObject({ items: [] });
    expect(await mirrorCheck(ctx)).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:empty_scan",
      warning: `${MIRROR_WARNINGS.empty_scan}; also ${emptyFoldersWarning(3)}`,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it.each([
    UNSUPPORTED_FOLDER,
    UNSUPPORTED_NAME,
    UNSUPPORTED_FOLDER_ENCODABLE,
    UNSUPPORTED_NAME_ENCODABLE,
    TRAILING_SLASH,
    INVALID_SIZE,
    DUPLICATE_NAME,
    NOT_DOWNLOADABLE,
    EXPORT_TOO_LARGE,
    EXPORT_FAILED,
    nameTooLong(300, 255, false),
  ])(
    "a failed item with %s does not block deletions",
    async (error) => {
      const w = await world();
      await backedUp(w, { a: 10, b: 20 });
      const entryB = await entry(w, "b");
      await removeSource(w, "b");
      const ctx = await runToMirror(w);
      await placeholder(ctx.run.id, "odd/", error);
      expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
      await planAll(ctx);
      expect(await mirrorDecide(ctx)).toEqual({ go: true });
      await deleteAll(ctx);
      expect(await w.dst.provider.stat(entryB.dstPath)).toBeNull();
      expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go" });
    },
  );

  it("a decision already made: 'go' → 'delete', a skip → 'none' (a continuation resumes here)", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "delete" });
  });
});

describe("mirrorPlanStep: candidates", () => {
  it("(Review Focus 1) only index entries missing from this run's scan become delete items", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30 });
    const entryB = await entry(w, "b");
    await w.dst.put("out/stranger.txt", 7); // no entry names it
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([
      { path: "b", dstPath: entryB.dstPath, size: entryB.dstSize, status: "pending", error: null },
    ]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/a", "out/c", "out/stranger.txt"]);
  });

  it("a path the job's globs now exclude is not a candidate", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    const job = { ...w.job, excludeGlob: "b" }; // the scan no longer records b
    const ctx = await runToMirror(w, { job });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: null });
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("mirrorPlanStep pages by row id and is idempotent when run again from 0", async () => {
    const w = await world();
    await backedUp(w, { e1: 1, e2: 2, e3: 3, e4: 4, e5: 5, k: 6 });
    await removeSource(w, "e1", "e2", "e3", "e4", "e5");
    const ctx = await runToMirror(w);
    const first = await mirrorPlanStep(ctx, 0, 2);
    expect(first.done).toBe(false);
    expect(Number.isSafeInteger(first.after) && first.after > 0).toBe(true);
    expect(await planAll(ctx, 2)).toBe(4); // pages of 2, 2, 2, then an empty one
    const once = await deleteItems(ctx.run.id);
    expect(once.map((i) => [i.path, i.status])).toEqual([
      ["e1", "pending"],
      ["e2", "pending"],
      ["e3", "pending"],
      ["e4", "pending"],
      ["e5", "pending"],
    ]);
    expect(await planAll(ctx, 2)).toBe(4);
    expect(await planAll(ctx)).toBe(1);
    expect(await deleteItems(ctx.run.id)).toEqual(once);
  });

  it("(review C-1) mirrorPlanStep pages by row id even when row ids run against path order: every candidate, and the cursor only grows", async () => {
    const w = await world();
    await backedUp(w, { e1: 1, e2: 2, e3: 3, e4: 4, e5: 5, k: 6 });
    // Re-insert the entries in reverse path order: their row ids now run the other way.
    const { results } = await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ? ORDER BY path DESC")
      .bind(w.job.id)
      .all<Record<string, unknown>>();
    const cols = Object.keys(results[0]!);
    const insert = `INSERT INTO index_entries (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM index_entries WHERE job_id = ?").bind(w.job.id),
      ...results.map((r) => env.DB.prepare(insert).bind(...cols.map((c) => r[c] ?? null))),
    ]);
    const { results: byRowid } = await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? ORDER BY rowid")
      .bind(w.job.id)
      .all<{ path: string }>();
    expect(byRowid.map((r) => r.path)).toEqual(["k", "e5", "e4", "e3", "e2", "e1"]);

    await removeSource(w, "e1", "e2", "e3", "e4", "e5");
    const ctx = await runToMirror(w);
    let after = 0;
    for (let steps = 1; ; steps++) {
      expect(steps).toBeLessThanOrEqual(4); // pages of 2, 2, 2, then an empty one
      const r = await mirrorPlanStep(ctx, after, 2);
      if (r.done) {
        expect(r.after).toBeGreaterThanOrEqual(after);
        break;
      }
      expect(r.after).toBeGreaterThan(after);
      after = r.after;
    }
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status])).toEqual([
      ["e1", "pending"],
      ["e2", "pending"],
      ["e3", "pending"],
      ["e4", "pending"],
      ["e5", "pending"],
    ]);
  });

  it("(review C-1) the plan query seeks index_entries_job by (job_id, rowid): no table scan, no sort", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${PLAN_SQL}`)
      .bind("job", "run", 0, MIRROR_PLAN_PAGE)
      .all<{ detail: string }>();
    const details = results.map((r) => r.detail);
    expect(
      details.some((d) =>
        /SEARCH (TABLE index_entries AS )?e USING (COVERING )?INDEX index_entries_job \(job_id=\? AND rowid>\?\)/.test(d),
      ),
      details.join(" | "),
    ).toBe(true);
    expect(details.filter((d) => /TEMP B-TREE|^SCAN (TABLE index_entries AS )?e\b/.test(d)), details.join(" | ")).toEqual([]);
  });

  /** Index entries no current run could make, as a job from before 3A may have left them. */
  async function seedEntries(w: World, lastRunId: string, rows: readonly [string, string][]): Promise<void> {
    for (const [path, dstPath] of rows) {
      await w.dst.put(dstPath, 3);
      await upsertEntry(env.DB, {
        jobId: w.job.id,
        path,
        size: 3,
        mtime: null,
        validator: null,
        dstPath,
        dstSize: 3,
        lastRunId,
        keyId: null,
      });
    }
  }

  it("(Review Focus 4, rule a) an entry with a versions-folder segment in its source path, exact or folded, at any depth, is never a candidate", async () => {
    const w = await world();
    await backedUp(w, { a: 10, k: 5 });
    const odd: [string, string][] = [
      [".ecs-versions/y", "out/.ecs-versions/y"],
      ["sub/.ecs-versions/x", "out/sub/.ecs-versions/x"],
      ["sub/.ECS-Versions/w", "out/sub/.ECS-Versions/w"],
      ["q/.Ecs-Versions. /v", "out/q/.Ecs-Versions. /v"],
      ["z/.ecs-versions", "out/z/.ecs-versions"],
      ["deep/er/.ECS-VERSIONS", "out/deep/er/.ECS-VERSIONS"],
    ];
    await seedEntries(w, (await entry(w, "a")).lastRunId, odd);
    await removeSource(w, "a");
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["a"]);

    // Defence in depth: a delete item for such an entry is refused by the delete step too.
    await env.DB.batch(insertDeletionStmts(env.DB, ctx.run.id, [{ path: "sub/.ECS-Versions/w", dstPath: "out/sub/.ECS-Versions/w", size: 3 }]));
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([
      { path: "a", status: "done" },
      { path: "sub/.ECS-Versions/w", status: "failed", error: NOT_DELETED_RESERVED },
    ]);
    for (const [path, dstPath] of odd) {
      expect(await w.dst.provider.stat(dstPath)).not.toBeNull();
      expect(await getEntry(env.DB, w.job.id, path)).not.toBeNull();
    }
    expect(await listVersions(env.DB, w.job.id, "sub/.ECS-Versions/w")).toEqual([]);
  });

  it("(Review Focus 4, rule c) an entry whose destination lies in <dstPath>/.ecs-versions/ is never a candidate nor deleted, also with encrypted names", async () => {
    const w = await world({ job: { transform: "encrypt", encryptNames: true } });
    await backedUp(w, { a: 10, k: 5 });
    const entryA = await entry(w, "a");
    const odd: [string, string][] = [
      ["plainsrc", "out/.ecs-versions/plainsrc"],
      ["folded", "out/.ECS-Versions/folded"],
    ];
    await seedEntries(w, entryA.lastRunId, odd);
    await removeSource(w, "a");
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["a"]);

    await env.DB.batch(insertDeletionStmts(env.DB, ctx.run.id, [{ path: "plainsrc", dstPath: "out/.ecs-versions/plainsrc", size: 3 }]));
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([
      { path: "a", status: "done" },
      { path: "plainsrc", status: "failed", error: NOT_DELETED_RESERVED },
    ]);
    expect(await w.dst.provider.stat(entryA.dstPath)).toBeNull();
    for (const [path, dstPath] of odd) {
      expect(await w.dst.provider.stat(dstPath)).not.toBeNull();
      expect(await getEntry(env.DB, w.job.id, path)).not.toBeNull();
    }
  });

  it("(rule b) an entry under a failed folder placeholder is never a candidate, whatever the placeholder's error; other entries still are", async () => {
    const w = await world();
    await backedUp(w, { "photos/a": 10, "photos/deep/b": 20, "x/c": 30, "photosX/z": 40, other: 50, k: 5 });
    await removeSource(w, "photos/a", "photos/deep/b", "x/c", "photosX/z", "other");
    const ctx = await runToMirror(w);
    await placeholder(ctx.run.id, "photos/", UNSUPPORTED_FOLDER);
    await placeholder(ctx.run.id, "x/", RESERVED_NAME);
    await placeholder(ctx.run.id, "photosX", UNSUPPORTED_NAME); // a failed file shields nothing
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" }); // neither kind skips the whole run
    const rec = sqlRecording();
    await planAll({ ...ctx, db: rec.db });
    expect(rec.sql.filter((q) => q.includes("SELECT path FROM run_items")).length).toBeGreaterThan(0);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["other", "photosX/z"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/k", "out/photos/a", "out/photos/deep/b", "out/x/c"]);
  });

  it("(Review Focus 4) a decrypt-skipped file is never a deletion candidate", async () => {
    const w = await world({ job: { transform: "decrypt", encryptNames: true } });
    const enc = (plain: string) => encryptPath(w.keys.subkeys, plain);
    const kept = await enc("kept");
    const gone = await enc("gone");
    // Entries no real run could make (a stray is never indexed): the worst case, a stray at an
    // indexed path. Each copy is 3 bytes at the destination.
    const earlier = await createRun(env.DB, w.job.id, ACTOR);
    await endRun(ctxOf(w, earlier));
    for (const [path, dstPath] of [
      [".DS_Store", "out/.DS_Store"],
      [kept, "out/kept"],
      [gone, "out/gone"],
    ] as const) {
      await w.dst.put(dstPath, 3);
      await upsertEntry(env.DB, {
        jobId: w.job.id,
        path,
        size: 3,
        mtime: null,
        validator: null,
        dstPath,
        dstSize: 3,
        lastRunId: earlier.id,
        keyId: null,
      });
    }
    // The source: the stray and `kept` (another size than the entries': no rename deferral); `gone` is gone.
    await source(w, { ".DS_Store": 3, [kept]: 50 });
    const ctx = await runToMirror(w, { fail: [kept] });
    const { items } = await listItems(env.DB, ctx.run.id, { limit: 10 });
    expect(items.find((i) => i.path === ".DS_Store")).toMatchObject({
      action: "skip",
      status: "skipped",
      dstPath: null,
      error: NOT_ENCRYPTED_BY_APP,
    });
    expect(await reload(ctx.run)).toMatchObject({ filesSkipped: 1, warning: notEncryptedWarning(1) });

    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual([gone]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/.DS_Store", "out/kept"]);
    expect(await getEntry(env.DB, w.job.id, ".DS_Store")).not.toBeNull();
    expect(await getEntry(env.DB, w.job.id, gone)).toBeNull();
  });
});

/**
 * The job's source, whose first page of each link's parent folder also lists it as a link
 * (reason "link", as SFTP lists a link to a folder).
 */
function withLinks(w: World, ...rels: string[]): Provider {
  const parentDir = (rel: string) => (rel.includes("/") ? `in/${rel.slice(0, rel.lastIndexOf("/"))}` : "in");
  return wrap(w.src.provider, {
    list: async (dir: string, cursor?: string) => {
      const page = await w.src.provider.list(dir, cursor);
      if (cursor !== undefined) return page;
      const links = rels
        .filter((rel) => parentDir(rel) === dir)
        .map((rel) => ({ path: `in/${rel}`, isDir: true, reason: "link" as const }));
      return links.length === 0 ? page : { ...page, unsupported: [...(page.unsupported ?? []), ...links] };
    },
  });
}

/** The recorded folder-link lookups (src/engine/mirror.ts linkedFolders). */
const linkLookups = (sql: string[]) => sql.filter((q) => q.includes("action = 'skip' AND error IN (?2, ?3)"));

describe("mirror and skipped links (Plan 3B ruling 3)", () => {
  it("a file that was backed up and is now a skipped link is not a deletion candidate; its index entry and copy stay", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30 });
    const entryB = await entry(w, "b");
    await removeSource(w, "b"); // "b" is now a link to a folder (or a broken link)
    const ctx = await runToMirror(w, { src: withLinks(w, "b") });
    expect((await listItems(env.DB, ctx.run.id, { limit: 10 })).items.find((i) => i.path === "b")).toMatchObject({
      action: "skip",
      status: "skipped",
      error: SKIPPED_LINK,
    });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await mirrorDecide(ctx)).toEqual({ go: false }); // nothing to delete
    expect(await getEntry(env.DB, w.job.id, "b")).toEqual(entryB);
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c"]);
    // a and c unchanged (skipped by the plan), b the link.
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: 0, filesSkipped: 3 });
  });

  it("a backed-up folder that becomes a folder link: no delete items for anything under it, copies kept", async () => {
    const w = await world();
    await backedUp(w, { "photos/a": 10, "photos/deep/b": 20, "photosX/z": 40, k: 5, other: 50, x: 60, y: 70 });
    // "photos" is now a link to a folder: nothing under it is listed. "photosX/z" and "other" are gone.
    await removeSource(w, "photos/a", "photos/deep/b", "photosX/z", "other");
    const ctx = await runToMirror(w, { src: withLinks(w, "photos") });
    expect((await reload(ctx.run)).warning).toBe(skippedLinksWarning(1));
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    const rec = sqlRecording();
    await planAll({ ...ctx, db: rec.db });
    expect(linkLookups(rec.sql).length).toBeGreaterThan(0); // the folder-link lookup ran
    // Only the entries outside the linked folder are candidates ("photosX" is another folder).
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["other", "photosX/z"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/k", "out/photos/a", "out/photos/deep/b", "out/x", "out/y"]);
    expect(await getEntry(env.DB, w.job.id, "photos/a")).not.toBeNull();
    expect(await getEntry(env.DB, w.job.id, "photos/deep/b")).not.toBeNull();
  });

  it("(final review I-1) a folder link recorded with the old SKIPPED_LINK text still shields everything under it", async () => {
    const w = await world();
    await backedUp(w, { "photos/a": 10, "photos/deep/b": 20, k: 5, other: 50, x: 60, y: 70 });
    await removeSource(w, "photos/a", "photos/deep/b", "other");
    const ctx = await runToMirror(w, { src: withLinks(w, "photos") });
    // The run was scanned before this version: its link item holds the old text.
    await env.DB.prepare("UPDATE run_items SET error = ? WHERE run_id = ? AND path = ?")
      .bind(LEGACY_SKIPPED_LINK, ctx.run.id, "photos")
      .run();
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["other"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/k", "out/photos/a", "out/photos/deep/b", "out/x", "out/y"]);
    expect(await getEntry(env.DB, w.job.id, "photos/a")).not.toBeNull();
    expect(await getEntry(env.DB, w.job.id, "photos/deep/b")).not.toBeNull();
  });

  it("(fix 2) every page with nested candidates looks folder links up by primary key; with no link nothing is shielded", async () => {
    const w = await world();
    await backedUp(w, { "d/a": 10, "d/b": 20, k: 5 });
    await removeSource(w, "d/a");
    const ctx = await runToMirror(w);
    const rec = sqlRecording();
    await planAll({ ...ctx, db: rec.db });
    const lookups = linkLookups(rec.sql);
    expect(lookups).toHaveLength(1);
    expect((await deleteItems(ctx.run.id)).map((i) => i.path)).toEqual(["d/a"]);
    // A primary-key lookup: no scan of the run's items.
    const q = lookups[0]!;
    const binds = Math.max(...[...q.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${q}`)
      .bind(ctx.run.id, SKIPPED_LINK, LEGACY_SKIPPED_LINK, ...Array.from({ length: binds - 3 }, () => "d"))
      .all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    expect(plan).toContain("run_items");
    expect(plan).not.toMatch(/\bSCAN\b/);
  });

  it("(fix 2) a nested folder that becomes a link (a/b): nothing under it is deleted, its sibling's removed file is", async () => {
    const w = await world();
    await backedUp(w, { "a/b/x": 10, "a/b/deep/y": 20, "a/keep": 5, "a/gone": 7, k: 3, m: 4 });
    await removeSource(w, "a/b/x", "a/b/deep/y", "a/gone");
    const ctx = await runToMirror(w, { src: withLinks(w, "a/b") });
    expect((await listItems(env.DB, ctx.run.id, { limit: 20 })).items.find((i) => i.path === "a/b")).toMatchObject({
      status: "skipped",
      error: SKIPPED_LINK,
    });
    await mirrorAll(ctx);
    expect(await files(w.dst)).toEqual(["out/a/b/deep/y", "out/a/b/x", "out/a/keep", "out/k", "out/m"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, mirrorState: "go" });
  });

  it("(fix 2) include glob **/*.jpg: a backed-up folder that becomes a link is shielded although its own name does not match", async () => {
    const w = await world({ job: { includeGlob: "**/*.jpg" } });
    await backedUp(w, { "photos/a.jpg": 10, "photos/deep/b.jpg": 20, "k.jpg": 5, "other.jpg": 7, "z.jpg": 8 });
    await removeSource(w, "photos/a.jpg", "photos/deep/b.jpg", "other.jpg");
    const ctx = await runToMirror(w, { src: withLinks(w, "photos") });
    await mirrorAll(ctx);
    expect(await files(w.dst)).toEqual(["out/k.jpg", "out/photos/a.jpg", "out/photos/deep/b.jpg", "out/z.jpg"]);
    expect(await getEntry(env.DB, w.job.id, "photos/a.jpg")).not.toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, warning: skippedLinksWarning(1) });
  });

  it("(fix 2) a backed-up folder with a temp upload's name that becomes a link is shielded too", async () => {
    const tempName = ".ecs-tmp-0123abcd-0123456789abcdef";
    const w = await world();
    await backedUp(w, { [`${tempName}/a`]: 10, [`${tempName}/b`]: 20, k: 5, other: 7, z: 8 });
    await removeSource(w, `${tempName}/a`, `${tempName}/b`, "other");
    const ctx = await runToMirror(w, { src: withLinks(w, tempName) });
    await mirrorAll(ctx);
    expect(await files(w.dst)).toEqual([`out/${tempName}/a`, `out/${tempName}/b`, "out/k", "out/z"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1 });
  });

  it("skipped links do not make the scan incomplete: another removed file is still deleted in the same run", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20, c: 30, d: 40 });
    await removeSource(w, "b", "c"); // b is now a link; c is gone
    const ctx = await runToMirror(w, { src: withLinks(w, "b") });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await mirrorAll(ctx);
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/d"]);
    expect(await getEntry(env.DB, w.job.id, "c")).toBeNull();
    expect(await reload(ctx.run)).toMatchObject({
      filesDeleted: 1,
      filesFailed: 0,
      mirrorState: "go",
      warning: skippedLinksWarning(1),
    });
  });

  it("a mirror warning is put in front: '<too_many text>; also skipped 1 links or special files'", async () => {
    const w = await world();
    await backedUp(w, { a: 10 });
    await removeSource(w, "a");
    await source(w, { b: 20 });
    const ctx = await runToMirror(w, { src: withLinks(w, "l") });
    expect((await reload(ctx.run)).warning).toBe("skipped 1 links or special files");
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect((await reload(ctx.run)).warning).toBe(`${TOO_MANY(1, 1)}; also skipped 1 links or special files`);
  });
});

describe("mirrorPlanStep: renames (C2)", () => {
  it("(C2) a removed file whose size equals a file that failed in this run is deferred, another size is deleted", async () => {
    const w = await world();
    await backedUp(w, { A: 700, C: 300, keep: 50 });
    const entryA = await entry(w, "A");
    const entryC = await entry(w, "C");
    await removeSource(w, "A", "C");
    await source(w, { B: 700 }); // A renamed
    const ctx = await runToMirror(w, { fail: ["B"] });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([
      { path: "A", dstPath: entryA.dstPath, size: entryA.dstSize, status: "skipped", error: NOT_DELETED_MAYBE_RENAMED },
      { path: "C", dstPath: entryC.dstPath, size: entryC.dstSize, status: "pending", error: null },
    ]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true }); // counts C only
    await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false });
    expect(await w.dst.provider.stat(entryA.dstPath)).not.toBeNull();
    expect(await w.dst.provider.stat(entryC.dstPath)).toBeNull();
    expect(await getEntry(env.DB, w.job.id, "A")).not.toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1 });
  });

  it("(C2) the next run, in which B copies, deletes A; and the deferral repeats for as many runs as B keeps failing", async () => {
    const w = await world();
    await backedUp(w, { A: 700, keep: 50 });
    const entryA = await entry(w, "A");
    await removeSource(w, "A");
    await source(w, { B: 700 });
    for (let failing = 0; failing < 2; failing++) {
      const ctx = await runToMirror(w, { fail: ["B"] });
      await mirrorAll(ctx);
      expect(await deleteItems(ctx.run.id)).toEqual([
        { path: "A", dstPath: entryA.dstPath, size: entryA.dstSize, status: "skipped", error: NOT_DELETED_MAYBE_RENAMED },
      ]);
      expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, mirrorState: null });
      expect(await w.dst.provider.stat(entryA.dstPath)).not.toBeNull();
      await endRun(ctx);
    }
    const ctx = await runToMirror(w); // B copies now
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "A", status: "done", error: null }]);
    expect(await w.dst.provider.stat(entryA.dstPath)).toBeNull();
    expect(await getEntry(env.DB, w.job.id, "A")).toBeNull();
    expect(await files(w.dst)).toEqual(["out/B", "out/keep"]);
  });

  it("(C2) a zero-byte removed file is never deferred; a failed delete item of the same size defers nothing", async () => {
    const w = await world();
    await backedUp(w, { Z: 0, D: 40, keep: 5 });
    await removeSource(w, "Z", "D");
    await source(w, { E: 0 }); // fails below: a zero-byte failure
    const ctx = await runToMirror(w, { fail: ["E"] });
    // A delete item that failed in this run (size 40) is not a file that failed to copy.
    await env.DB.batch(insertDeletionStmts(env.DB, ctx.run.id, [{ path: "ghost", dstPath: "out/ghost", size: 40 }]));
    expect(await updateItem(env.DB, ctx.run.id, "ghost", { status: "failed", error: NOT_DELETED_CHANGED })).toBe(true);
    await planAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([
      ["D", "pending", null],
      ["Z", "pending", null],
      ["ghost", "failed", NOT_DELETED_CHANGED],
    ]);
  });

  it("(C2) more than 99 distinct candidate sizes in one page are looked up in several queries", async () => {
    const w = await world();
    const earlier = await createRun(env.DB, w.job.id, ACTOR);
    await endRun(ctxOf(w, earlier));
    const name = (i: number) => `f${String(i).padStart(3, "0")}`;
    for (let i = 1; i <= 120; i++) {
      await upsertEntry(env.DB, {
        jobId: w.job.id,
        path: name(i),
        size: i,
        mtime: null,
        validator: null,
        dstPath: `out/${name(i)}`,
        dstSize: i,
        lastRunId: earlier.id,
        keyId: null,
      });
    }
    await source(w, { g005: 5, g100: 100, g120: 120 });
    const ctx = await runToMirror(w, { fail: ["g005", "g100", "g120"] });
    const rec = sqlRecording();
    expect(await planAll({ ...ctx, db: rec.db })).toBe(1);
    expect(rec.sql.filter((q) => q.includes("SELECT DISTINCT size"))).toHaveLength(2);
    const items = await deleteItems(ctx.run.id);
    expect(items).toHaveLength(120);
    expect(items.filter((i) => i.status === "skipped").map((i) => i.path)).toEqual(["f005", "f100", "f120"]);
    expect(items.filter((i) => i.status === "pending")).toHaveLength(117);
  });
});

describe("mirrorDecide: the size limit", () => {
  it("(C1, Review Focus 1) the limit counts only entries from before this run: a source replaced by a different folder of equal size is skipped", async () => {
    const w = await world();
    const old = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`old/${i + 1}`, 10 + i]));
    await backedUp(w, old);
    await removeSource(w, ...Object.keys(old));
    await source(w, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`new/${i + 1}`, 10 + i])));
    const ctx2 = await runToMirror(w); // copies all 12; their entries name run 2
    expect(await mirrorCheck(ctx2)).toEqual({ next: "plan" });
    const rec = sqlRecording();
    await planAll({ ...ctx2, db: rec.db });
    // Nested candidates, but no folder placeholder in the run: one check, no per-folder lookups.
    expect(rec.sql.filter((q) => q.includes("LIKE '%/'"))).toHaveLength(1);
    // (Task 4 fix 2) only the primary-key folder-link lookups run per page (no link in this run).
    expect(rec.sql.filter((q) => q.includes("SELECT path FROM run_items") && linkLookups([q]).length === 0)).toEqual([]);
    expect(await mirrorDecide(ctx2)).toEqual({ go: false });
    expect((await reload(ctx2.run)).warning).toBe(
      "mirror deletions skipped: 12 of 12 backed-up files would be deleted, more than half — check the source, then approve once to go ahead",
    );
    expect((await reload(ctx2.run)).mirrorState).toBe("skipped:too_many");
    expect((await files(w.dst)).length).toBe(24); // nothing deleted
  });

  it("11 of 12 entries missing → skipped:too_many with the numbers; the delete items are 'skipped' with NOT_DELETED_SKIPPED; nothing is deleted", async () => {
    const w = await world();
    await backedUp(w, TWELVE);
    await removeSource(w, ...Object.keys(TWELVE).slice(1));
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect((await reload(ctx.run)).warning).toBe(
      "mirror deletions skipped: 11 of 12 backed-up files would be deleted, more than half — check the source, then approve once to go ahead",
    );
    expect((await reload(ctx.run)).warning).toBe(TOO_MANY(11, 12));
    const items = await deleteItems(ctx.run.id);
    expect(items).toHaveLength(11);
    expect(items.every((i) => i.status === "skipped" && i.error === NOT_DELETED_SKIPPED)).toBe(true);
    expect(await mirrorDecide(ctx)).toEqual({ go: false }); // answered from the stored state
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "none" });
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect((await files(w.dst)).length).toBe(12);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: 0 });
  });

  it("(review I-3) the next run approving that count → go, and the state is sticky", async () => {
    const w = await world();
    await backedUp(w, TWELVE);
    await removeSource(w, ...Object.keys(TWELVE).slice(1));
    const skipped = await runToMirror(w);
    await planAll(skipped);
    expect(await mirrorDecide(skipped)).toEqual({ go: false });
    expect(await reload(skipped.run)).toMatchObject({ mirrorState: "skipped:too_many", mirrorPending: 11, allowDeleteMax: null });
    await endRun(skipped);

    const ctx = await runToMirror(w, { approvedCount: 11 });
    expect(ctx.run).toMatchObject({ allowLargeDelete: true, allowDeleteMax: 11 });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "go", warning: null });
    expect(await deleteAll(ctx)).toBe(2);
    expect(await files(w.dst)).toEqual(["out/f01"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 11 });
  });

  /** TWELVE backed up; `first` removed → a run skipped:too_many (ended); then `more` removed. */
  async function approvedAfter(first: number, more: number) {
    const w = await world();
    await backedUp(w, TWELVE);
    const names = Object.keys(TWELVE);
    await removeSource(w, ...names.slice(12 - first));
    const skipped = await runToMirror(w);
    expect(await mirrorCheck(skipped)).toEqual({ next: "plan" });
    await planAll(skipped);
    expect(await mirrorDecide(skipped)).toEqual({ go: false });
    expect(await reload(skipped.run)).toMatchObject({ mirrorState: "skipped:too_many", mirrorPending: first });
    await endRun(skipped);
    await removeSource(w, ...names.slice(12 - first - more, 12 - first));
    const ctx = await runToMirror(w, { approvedCount: first });
    expect(ctx.run).toMatchObject({ allowLargeDelete: true, allowDeleteMax: first });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    return { w, ctx };
  }

  it("(review I-3) approve 7, then the source loses 11 → skipped:too_many again with the new count, nothing deleted", async () => {
    const { w, ctx } = await approvedAfter(7, 4);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:too_many",
      mirrorPending: 11,
      allowDeleteMax: 7,
      warning: TOO_MANY(11, 12),
      filesDeleted: 0,
    });
    const items = await deleteItems(ctx.run.id);
    expect(items).toHaveLength(11);
    expect(items.every((i) => i.status === "skipped" && i.error === NOT_DELETED_SKIPPED)).toBe(true);
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toHaveLength(12);
  });

  it("(review I-3) approve 7, then 7 again → go: the 7 are deleted", async () => {
    const { w, ctx } = await approvedAfter(7, 0);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "go", mirrorPending: null, allowDeleteMax: 7, warning: null });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/f01", "out/f02", "out/f03", "out/f04", "out/f05"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 7 });
  });

  it("(review I-3) an approval is used once: after the approved run went ahead there is nothing to approve (409)", async () => {
    const { ctx } = await approvedAfter(7, 0);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    await endRun(ctx);
    // The latest finished run went ahead: there is nothing left to approve.
    const err = await createRun(env.DB, ctx.job.id, ACTOR, "manual", { allowLargeDelete: true, approvedCount: 7 }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ status: 409, code: "nothing_to_approve" });
  });

  it("(owner's ruling) a mirror warning beside the scan's .ecs-versions warning: both are shown, the mirror's first", async () => {
    const w = await world();
    await backedUp(w, { a: 10 });
    await removeSource(w, "a");
    await source(w, { b: 20, ".ecs-versions/a/20261111T093000123Z": 10 }); // a source folder named .ecs-versions
    const ctx = await runToMirror(w);
    expect((await reload(ctx.run)).warning).toBe(SKIPPED_VERSIONS_FOLDER);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect((await reload(ctx.run)).warning).toBe(`${TOO_MANY(1, 1)}; also ${SKIPPED_VERSIONS_FOLDER}`);
    expect(await mirrorDecide(await fresh(ctx))).toEqual({ go: false }); // nothing is added twice
    expect((await reload(ctx.run)).warning).toBe(`${TOO_MANY(1, 1)}; also ${SKIPPED_VERSIONS_FOLDER}`);
  });

  it("6 of 12 missing (exactly half) is within the limit → go", async () => {
    const w = await world();
    await backedUp(w, TWELVE);
    await removeSource(w, ...Object.keys(TWELVE).slice(6));
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/f01", "out/f02", "out/f03", "out/f04", "out/f05", "out/f06"]);
  });

  /** A job backed up with `keep`, whose source then loses `remove` and gains `add`; the run planned. */
  async function limitCase(keep: Record<string, number>, remove: string[], add: Record<string, number> = {}) {
    const w = await world();
    await backedUp(w, keep);
    await removeSource(w, ...remove);
    await source(w, add);
    const ctx = await runToMirror(w);
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    return { w, ctx };
  }

  it("(owner's decision) 1 of 1: a one-file backup whose file is gone needs approval (no minimum)", async () => {
    // Another file appears, so the scan is not empty; its entry is this run's and does not count.
    const { w, ctx } = await limitCase({ a: 10 }, ["a"], { b: 20 });
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:too_many", warning: TOO_MANY(1, 1) });
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "a", status: "skipped", error: NOT_DELETED_SKIPPED }]);
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("(owner's decision) 2 of 4 is not more than half → go", async () => {
    const { w, ctx } = await limitCase({ a: 10, b: 20, c: 30, d: 40 }, ["a", "b"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect(await files(w.dst)).toEqual(["out/c", "out/d"]);
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "go", warning: null, filesDeleted: 2 });
  });

  it("(owner's decision) 3 of 4 is more than half → skipped:too_many, nothing deleted", async () => {
    const { w, ctx } = await limitCase({ a: 10, b: 20, c: 30, d: 40 }, ["a", "b", "c"]);
    expect(await mirrorDecide(ctx)).toEqual({ go: false });
    expect(await reload(ctx.run)).toMatchObject({ mirrorState: "skipped:too_many", warning: TOO_MANY(3, 4), filesDeleted: 0 });
    expect(await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).toEqual({ done: true });
    expect(await files(w.dst)).toEqual(["out/a", "out/b", "out/c", "out/d"]);
  });
});

describe("mirrorDeleteStep", () => {
  /** a, b, k backed up; b gone from the source; the run decided `go`. */
  async function decided(
    opts: { dav?: boolean; job?: Record<string, unknown>; remove?: string[]; approve?: number } = {},
  ) {
    const w = await world(opts);
    await backedUp(w, { a: 10, b: 20, c: 30, k: 5 });
    const entries = { a: await entry(w, "a"), b: await entry(w, "b"), c: await entry(w, "c") };
    await removeSource(w, ...(opts.remove ?? ["b"]));
    const ctx = await runToMirror(w, opts.approve === undefined ? {} : { approve: opts.approve });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    return { w, ctx: await fresh(ctx), entries };
  }

  it("mirrorDeleteStep deletes the file, removes its index entry, marks the item done and counts files_deleted once", async () => {
    const { w, ctx, entries } = await decided();
    const before = await reload(ctx.run);
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: false });
    expect(await w.dst.provider.stat(entries.b.dstPath)).toBeNull();
    expect(await getEntry(env.DB, w.job.id, "b")).toBeNull();
    expect(await deleteItems(ctx.run.id)).toEqual([
      { path: "b", dstPath: entries.b.dstPath, size: entries.b.dstSize, status: "done", error: null },
    ]);
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: true });
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: true });
    const after = await reload(ctx.run);
    expect(after.filesDeleted).toBe(1);
    expect({ total: after.filesTotal, failed: after.filesFailed, done: after.filesDone }).toEqual({
      total: before.filesTotal,
      failed: before.filesFailed,
      done: before.filesDone,
    });
    expect(await files(w.dst)).toEqual(["out/a", "out/c", "out/k"]);
  });

  it("a failed deletion adds 1 to files_failed and to files_total; a successful one to files_deleted only", async () => {
    const { w, ctx, entries } = await decided({ remove: ["a", "b"] });
    await w.dst.put(entries.b.dstPath, 99); // another file now sits where b's copy was
    const before = await reload(ctx.run);
    await deleteAll(ctx);
    const after = await reload(ctx.run);
    expect({
      deleted: after.filesDeleted - before.filesDeleted,
      failed: after.filesFailed - before.filesFailed,
      total: after.filesTotal - before.filesTotal,
      done: after.filesDone - before.filesDone,
      skipped: after.filesSkipped - before.filesSkipped,
    }).toEqual({ deleted: 1, failed: 1, total: 1, done: 0, skipped: 0 });
  });

  it("a destination file already gone counts as deleted", async () => {
    const { w, ctx, entries } = await decided();
    await w.dst.remove(entries.b.dstPath);
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "done", error: null }]);
    expect(await getEntry(env.DB, w.job.id, "b")).toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0 });
  });

  it("(Review Focus 1) a destination file of another size is not deleted: item failed NOT_DELETED_CHANGED, entry kept, files_failed 1", async () => {
    const { w, ctx, entries } = await decided();
    await w.dst.put(entries.b.dstPath, 99);
    const before = await reload(ctx.run);
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "failed", error: NOT_DELETED_CHANGED }]);
    expect((await w.dst.provider.stat(entries.b.dstPath))?.size).toBe(99);
    expect(await getEntry(env.DB, w.job.id, "b")).toEqual(entries.b);
    expect((await reload(ctx.run)).filesFailed - before.filesFailed).toBe(1);
    expect((await reload(ctx.run)).filesDeleted).toBe(0);
  });

  it("an index entry that no longer names the item's destination path fails the item NOT_DELETED_CHANGED", async () => {
    const { w, ctx, entries } = await decided();
    await upsertEntry(env.DB, { ...entries.b, dstPath: "out/b-moved" });
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "failed", error: NOT_DELETED_CHANGED }]);
    expect(await w.dst.provider.stat(entries.b.dstPath)).not.toBeNull();
  });

  it("(Review Focus 1) a folder at the destination path is never deleted (WebDAV)", async () => {
    const { w, ctx, entries } = await decided({ dav: true, job: { transform: "encrypt", encryptNames: true } });
    await w.dst.remove(entries.b.dstPath);
    await w.dst.put(`${entries.b.dstPath}/inner`, 3); // a folder now stands at b's destination path
    await deleteAll(ctx);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "failed", error: NOT_DELETED_FOLDER }]);
    expect(await w.dst.provider.stat(`${entries.b.dstPath}/inner`)).not.toBeNull();
    expect(await getEntry(env.DB, w.job.id, "b")).not.toBeNull();
  });

  it("a 401 on DELETE fails that item and keeps its entry; the others in the page are deleted", async () => {
    // 3 of 4 is more than half: the run carries an approval of 3.
    const { w, ctx, entries } = await decided({ remove: ["a", "b", "c"], approve: 3 });
    await w.dst.fault({ method: "DELETE", rel: entries.b.dstPath, status: 401, count: 1 });
    await deleteAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status, i.error])).toEqual([
      ["a", "done", null],
      ["b", "failed", "not deleted: authentication failed on destination — reconnect the remote"],
      ["c", "done", null],
    ]);
    expect(await getEntry(env.DB, w.job.id, "b")).not.toBeNull();
    expect(await w.dst.provider.stat(entries.b.dstPath)).not.toBeNull();
    expect(await files(w.dst)).toEqual(["out/b", "out/k"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 2 });
  });

  it("a 503 on DELETE rethrows Transient with the item still pending; with lastAttempt it fails the item 'not deleted: transient error persisted (…)'", async () => {
    const { w, ctx, entries } = await decided({ remove: ["a", "b"] });
    await w.dst.fault({ method: "DELETE", rel: entries.b.dstPath, status: 503, count: 4 });
    await expect(mirrorDeleteStep(ctx, { lastAttempt: false })).rejects.toBeInstanceOf(Transient);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status])).toEqual([
      ["a", "done"], // the page's other item finished first
      ["b", "pending"],
    ]);
    await w.dst.fault({ method: "DELETE", rel: entries.b.dstPath, status: 503, count: 4 });
    expect(await mirrorDeleteStep(ctx, { lastAttempt: true })).toEqual({ done: false });
    const [, b] = await deleteItems(ctx.run.id);
    expect(b!.status).toBe("failed");
    expect(b!.error).toMatch(/^not deleted: transient error persisted \([A-Za-z][\w-]*\)$/);
    expect(await getEntry(env.DB, w.job.id, "b")).not.toBeNull();
    expect(await w.dst.provider.stat(entries.b.dstPath)).not.toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 1 });
  });

  it("never deletes without a stored 'go': pending delete items before the decision stay", async () => {
    const w = await world();
    await backedUp(w, { a: 10, b: 20 });
    await removeSource(w, "b");
    const ctx = await runToMirror(w);
    await planAll(ctx);
    expect(await mirrorDeleteStep(ctx, { lastAttempt: false })).toEqual({ done: true });
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "pending" }]);
    expect(await files(w.dst)).toEqual(["out/a", "out/b"]);
  });

  it("with keepVersions on, S3: the file is copied to .ecs-versions, then deleted; the version row has reason 'deleted'", async () => {
    const { w, ctx, entries } = await decided({ job: { keepVersions: 3 } });
    await deleteAll(ctx);
    const versionPath = versionPathFor(w.job, entries.b.dstPath, ctx.run.createdAt);
    expect(await w.dst.provider.stat(entries.b.dstPath)).toBeNull();
    expect((await w.dst.provider.stat(versionPath))?.size).toBe(20);
    expect(await listVersions(env.DB, w.job.id, "b")).toMatchObject([
      { path: "b", dstPath: entries.b.dstPath, versionPath, size: 20, reason: "deleted", runId: ctx.run.id },
    ]);
    expect(await getEntry(env.DB, w.job.id, "b")).toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1 });
  });

  it("(review I-1) with keepVersions on, S3: the version copy answers 404 while the file is still there → the item fails, nothing is deleted, the entry is kept", async () => {
    const { w, ctx, entries } = await decided({ job: { keepVersions: 3 } });
    const lying = wrap(w.dst.provider, {
      copy: async () => {
        throw new NotFound("s3 CopyObject failed (404)", { status: 404 });
      },
    });
    const rec = recording(lying);
    expect(await mirrorDeleteStep({ ...ctx, dst: rec.provider }, { lastAttempt: false })).toEqual({ done: false });
    expect(rec.calls.filter((c) => c.startsWith("delete ") || c.startsWith("write ") || c.startsWith("move "))).toEqual([]);
    expect(await deleteItems(ctx.run.id)).toMatchObject([
      { path: "b", status: "failed", error: `not deleted: ${VERSION_KEEP_FAILED}` },
    ]);
    expect((await w.dst.provider.stat(entries.b.dstPath))?.size).toBe(20);
    expect(await getEntry(env.DB, w.job.id, "b")).toEqual(entries.b);
    expect(await listVersions(env.DB, w.job.id, "b")).toEqual([]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: 1 });
  });

  it("with keepVersions on, WebDAV: the file is moved to .ecs-versions; a retry after a lost D1 write finishes the item without a second move", async () => {
    const { w, ctx, entries } = await decided({
      dav: true,
      job: { transform: "encrypt", encryptNames: true, keepVersions: 3 },
    });
    const versionPath = versionPathFor(w.job, entries.b.dstPath, ctx.run.createdAt);
    // keepVersion records the version (batch 1); the item's own batch (2) is lost.
    await expect(mirrorDeleteStep({ ...ctx, db: batchFails(2) }, { lastAttempt: false })).rejects.toBeInstanceOf(DbError);
    expect(await w.dst.provider.stat(entries.b.dstPath)).toBeNull();
    expect((await w.dst.provider.stat(versionPath))?.size).toBe(entries.b.dstSize);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "pending" }]);

    const rec = recording(w.dst.provider);
    expect(await mirrorDeleteStep({ ...ctx, dst: rec.provider }, { lastAttempt: false })).toEqual({ done: false });
    expect(rec.calls.filter((c) => c.startsWith("move ") || c.startsWith("delete ") || c.startsWith("copy "))).toEqual([]);
    expect(await deleteItems(ctx.run.id)).toMatchObject([{ path: "b", status: "done", error: null }]);
    expect(await listVersions(env.DB, w.job.id, "b")).toMatchObject([{ versionPath, reason: "deleted", runId: ctx.run.id }]);
    expect(await getEntry(env.DB, w.job.id, "b")).toBeNull();
    expect((await files(w.dst)).filter((p) => p.startsWith("out/.ecs-versions/"))).toEqual([versionPath]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0 });
  });
});

describe("mirror and a copy that two index entries name (plan 2026-12-04 Task 3b, Ruling 17)", () => {
  // A decrypt job with encrypted names to S3, which keeps names apart: the whole and the split
  // form of one 200-byte name (FORMAT.md 6.6) decrypt to one destination path P.
  const NAME = `${"N".repeat(100)}${"n".repeat(100)}`;
  const P = `out/${NAME}`;
  const P_BYTES = new Uint8Array([11, 22, 33, 44, 55]);
  /** The source size the entries of P record: another size than every file that fails here. */
  const SOURCE_SIZE = 7;

  interface Restore {
    w: World;
    /** The two stored forms of NAME; `split` sorts first ("0" before every base32 character). */
    whole: string;
    split: string;
    enc: (plain: string) => Promise<string>;
    /** The finished earlier run that the seeded entries name. */
    earlier: Run;
  }

  async function restoring(job: Record<string, unknown> = {}): Promise<Restore> {
    const w = await world({ job: { transform: "decrypt", encryptNames: true, ...job } });
    const enc = (plain: string) => encryptPath(w.keys.subkeys, plain);
    const whole = await enc(NAME);
    const split = await encryptPath(w.keys.subkeys, NAME, { splitOver: 255 });
    expect(whole.split("/")).toHaveLength(1);
    expect(split.split("/").length).toBeGreaterThan(1);
    expect(split < whole).toBe(true);
    const earlier = await createRun(env.DB, w.job.id, ACTOR);
    await endRun(ctxOf(w, earlier));
    await w.dst.putBytes(P, P_BYTES);
    return { w, whole, split, enc, earlier };
  }

  /** Index entries an earlier run left, in this row-id order: [path, key (null: none stored)], each naming P. */
  async function entries(r: Restore, rows: readonly (readonly [string, string | null])[]): Promise<void> {
    for (const [path, fold] of rows) {
      await upsertEntry(env.DB, {
        jobId: r.w.job.id,
        path,
        size: SOURCE_SIZE,
        mtime: null,
        validator: null,
        dstPath: P,
        dstSize: P_BYTES.length,
        lastRunId: r.earlier.id,
        keyId: null,
      });
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ? AND path = ?").bind(fold, r.w.job.id, path).run();
    }
  }

  /**
   * Three files at the source and unchanged (to be settled), with their entries and copies, so
   * that neither empty_scan nor too_many decides the outcome (review M4). Their source paths.
   */
  async function others(r: Restore, plains: readonly string[] = ["o1", "o2", "o3"]): Promise<string[]> {
    const paths: string[] = [];
    for (const plain of plains) {
      const path = await r.enc(plain);
      await r.w.dst.put(`out/${plain}`, 3);
      await upsertEntry(env.DB, {
        jobId: r.w.job.id,
        path,
        size: 3,
        mtime: null,
        validator: null,
        dstPath: `out/${plain}`,
        dstSize: 3,
        lastRunId: r.earlier.id,
        keyId: null,
      });
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ? AND path = ?").bind(plain, r.w.job.id, path).run();
      paths.push(path);
    }
    await source(r.w, Object.fromEntries(paths.map((p) => [p, 3])));
    return paths;
  }

  /** The bytes at `path` at the destination, or null when nothing is there. */
  async function bytesAt(w: World, path: string): Promise<number[] | null> {
    if ((await w.dst.provider.stat(path)) === null) return null;
    return [...new Uint8Array(await new Response(await w.dst.provider.read(path)).arrayBuffer())];
  }

  const shared = (path: string) => ({ path, dstPath: P, size: P_BYTES.length, status: "skipped", error: NOT_DELETED_SHARED });
  const touchingP = (calls: string[]) => calls.filter((c) => c.includes(NAME));

  it("entries A → P and B → P, B at the source, A gone: A's delete item is skipped NOT_DELETED_SHARED when it is made, P is not touched, no version is kept, A's entry is removed, no counter moves; the next run has no delete item", async () => {
    const r = await restoring({ keepVersions: 3 });
    const [a, b] = [r.split, r.whole];
    await entries(r, [
      [a, NAME],
      [b, NAME],
    ]);
    const unchanged = await others(r);
    await source(r.w, { [b]: SOURCE_SIZE });
    const ctx = await runToMirror(r.w, { settle: [b, ...unchanged] });
    const before = await reload(ctx.run);
    const rec = recording(r.w.dst.provider);
    const watched = { ...ctx, dst: rec.provider };
    expect(await mirrorCheck(watched)).toEqual({ next: "plan" });
    await planAll(watched);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a)]);
    expect(await mirrorDecide(watched)).toEqual({ go: false }); // nothing is pending
    await deleteAll(watched);
    expect(touchingP(rec.calls)).toEqual([]);
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
    expect(await listVersions(env.DB, r.w.job.id, a)).toEqual([]);
    expect((await files(r.w.dst)).filter((f) => f.startsWith("out/.ecs-versions/"))).toEqual([]);
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toMatchObject({ dstPath: P });
    const after = await reload(ctx.run);
    expect(after).toMatchObject({
      filesDeleted: 0,
      filesFailed: before.filesFailed,
      filesTotal: before.filesTotal,
      filesSkipped: before.filesSkipped,
    });
    await endRun(ctx);

    const next = await runToMirror(r.w, { settle: [b, ...unchanged] });
    await mirrorAll(next);
    expect(await deleteItems(next.run.id)).toEqual([]);
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
  });

  it("with only A → P, A is deleted as today", async () => {
    const r = await restoring();
    await entries(r, [[r.split, NAME]]);
    const unchanged = await others(r);
    const ctx = await runToMirror(r.w, { settle: unchanged });
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([{ path: r.split, dstPath: P, size: P_BYTES.length, status: "done", error: null }]);
    expect(await bytesAt(r.w, P)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, r.split)).toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0 });
  });

  it("(review I2) an old entry W → P with no key and S' → P with its key, S' with an item of this run, W gone: W's delete item is skipped NOT_DELETED_SHARED, P keeps its bytes (no DELETE, no move), W's entry is removed, S''s stays", async () => {
    const r = await restoring();
    const [w, s] = [r.whole, r.split];
    // W's entry was written before keys were stored for this job (fold NULL), at P's size.
    await entries(r, [
      [w, null],
      [s, NAME],
    ]);
    const unchanged = await others(r);
    // S' is at the source with a run item (planned and, here, failed: its bytes are not an ECS1
    // file of this test; another size than W's entry, so no rename deferral is involved).
    await source(r.w, { [s]: 50 });
    const ctx = await runToMirror(r.w, { settle: unchanged, fail: [s] });
    expect((await listItems(env.DB, ctx.run.id, { limit: 10 })).items.map((i) => [i.path, i.action, i.status])).toEqual([
      [s, "copy", "failed"],
    ]);
    const before = await reload(ctx.run);
    const rec = recording(r.w.dst.provider);
    const watched = { ...ctx, dst: rec.provider };
    await mirrorAll(watched);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(w)]);
    expect(touchingP(rec.calls)).toEqual([]);
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
    expect(await getEntry(env.DB, r.w.job.id, w)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, s)).toMatchObject({ dstPath: P });
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: before.filesFailed, filesTotal: before.filesTotal });
  });

  it("(review M4, i) A → P and B → P, both gone, made on one plan page: both skipped, A's entry removed, B's and P stay; the next run deletes P through B and no entry is left", async () => {
    const r = await restoring();
    const [a, b] = [r.split, r.whole];
    await entries(r, [
      [a, NAME],
      [b, NAME],
    ]);
    const unchanged = await others(r);
    const ctx = await runToMirror(r.w, { settle: unchanged });
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a), shared(b)]);
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toMatchObject({ dstPath: P });
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
    await endRun(ctx);

    const next = await runToMirror(r.w, { settle: unchanged });
    await mirrorAll(next);
    expect(await deleteItems(next.run.id)).toEqual([{ path: b, dstPath: P, size: P_BYTES.length, status: "done", error: null }]);
    expect(await reload(next.run)).toMatchObject({ filesDeleted: 1 });
    expect(await bytesAt(r.w, P)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toBeNull();
  });

  it("(review M4, ii) made on two plan pages (limit 1, A first): A skipped and its entry removed, B pending and deleted in this run", async () => {
    const r = await restoring();
    const [a, b] = [r.split, r.whole];
    await entries(r, [
      [a, NAME],
      [b, NAME],
    ]);
    const unchanged = await others(r);
    const ctx = await runToMirror(r.w, { settle: unchanged });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    expect(await mirrorPlanStep(ctx, 0, 1)).toMatchObject({ done: false });
    // After A's page: A skipped and its entry gone; B's entry still names P, which is there.
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a)]);
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toMatchObject({ dstPath: P });
    await planAll(ctx, 1);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a), { path: b, dstPath: P, size: P_BYTES.length, status: "pending", error: null }]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    await deleteAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status])).toEqual([
      [a, "skipped"],
      [b, "done"],
    ]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0 });
    expect(await bytesAt(r.w, P)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toBeNull();
  });

  it("(review M4) three entries of one copy, all gone: the same end (the last in path order keeps its entry, then deletes P)", async () => {
    const r = await restoring();
    // A third entry of P (no real run makes one; mirror reads no name): "~" sorts after both forms.
    const third = "~third";
    const [a, b] = [r.split, r.whole];
    expect(b < third).toBe(true);
    await entries(r, [
      [a, NAME],
      [b, NAME],
      [third, NAME],
    ]);
    const unchanged = await others(r);
    const ctx = await runToMirror(r.w, { settle: unchanged });
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a), shared(b), shared(third)]);
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, b)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, third)).toMatchObject({ dstPath: P });
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
    await endRun(ctx);

    const next = await runToMirror(r.w, { settle: unchanged });
    await mirrorAll(next);
    expect((await deleteItems(next.run.id)).map((i) => [i.path, i.status])).toEqual([[third, "done"]]);
    expect(await bytesAt(r.w, P)).toBeNull();
    expect(await getEntry(env.DB, r.w.job.id, third)).toBeNull();
  });

  it("(review M5) a job of two entries, W → P gone and S' → P at the source: no approval is needed (its one delete item is not pending); with 3 more entries really gone, mirror_pending is 3, not 4", async () => {
    const r = await restoring();
    const [w, s] = [r.whole, r.split];
    await entries(r, [
      [w, NAME],
      [s, NAME],
    ]);
    await source(r.w, { [s]: SOURCE_SIZE });
    const ctx = await runToMirror(r.w, { settle: [s] });
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(w)]);
    const run = await reload(ctx.run);
    expect(run.mirrorState ?? "").not.toMatch(/^skipped:/);
    expect(run.warning ?? "").not.toContain("would be deleted");
    expect(run.mirrorPending).toBeNull();
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);

    const more = await restoring();
    await entries(more, [
      [more.whole, NAME],
      [more.split, NAME],
    ]);
    const gone = ["g1", "g2", "g3"];
    for (const plain of gone) {
      const path = await more.enc(plain);
      await more.w.dst.put(`out/${plain}`, 4);
      await upsertEntry(env.DB, {
        jobId: more.w.job.id,
        path,
        size: 4,
        mtime: null,
        validator: null,
        dstPath: `out/${plain}`,
        dstSize: 4,
        lastRunId: more.earlier.id,
        keyId: null,
      });
    }
    await source(more.w, { [more.split]: SOURCE_SIZE });
    const moreCtx = await runToMirror(more.w, { settle: [more.split] });
    await mirrorAll(moreCtx);
    // 3 pending of the 4 entries left after W's was removed: more than half.
    expect(await reload(moreCtx.run)).toMatchObject({ mirrorState: "skipped:too_many", mirrorPending: 3, warning: tooManyWarning(3, 4) });
    expect(await bytesAt(more.w, P)).toEqual([...P_BYTES]);
  });

  it("the last guard: a pending delete item whose copy gets a second entry after the items were made is not stat'ed or deleted: it ends skipped NOT_DELETED_SHARED", async () => {
    const r = await restoring();
    const [a, later] = [r.split, r.whole];
    await entries(r, [[a, NAME]]);
    const unchanged = await others(r);
    const ctx = await runToMirror(r.w, { settle: unchanged });
    expect(await mirrorCheck(ctx)).toEqual({ next: "plan" });
    await planAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([{ path: a, dstPath: P, size: P_BYTES.length, status: "pending", error: null }]);
    expect(await mirrorDecide(ctx)).toEqual({ go: true });
    // Another entry of the copy, written between the plan and the deletion (it sorts after A).
    await entries(r, [[later, NAME]]);
    const before = await reload(ctx.run);
    const rec = recording(r.w.dst.provider);
    await deleteAll({ ...ctx, dst: rec.provider });
    expect(touchingP(rec.calls)).toEqual([]);
    expect(await deleteItems(ctx.run.id)).toEqual([shared(a)]);
    expect(await bytesAt(r.w, P)).toEqual([...P_BYTES]);
    expect(await getEntry(env.DB, r.w.job.id, a)).toBeNull(); // the other entry sorts after it
    expect(await getEntry(env.DB, r.w.job.id, later)).toMatchObject({ dstPath: P });
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: before.filesFailed, filesTotal: before.filesTotal });
  });

  it("not involved: an encrypt job, a plain job and a decrypt job with plain names run no shared lookup; a decrypt job with encrypted names does", async () => {
    const lookups = (sql: string[]) => sql.filter((q) => q.includes("index_entries_fold"));
    for (const job of [
      { transform: "encrypt", encryptNames: true },
      { transform: "encrypt", encryptNames: false },
      { transform: "plain", encryptNames: false },
      { transform: "decrypt", encryptNames: false },
      { transform: "decrypt", encryptNames: true },
    ] as const) {
      const w = await world({ job });
      const earlier = await createRun(env.DB, w.job.id, ACTOR);
      await endRun(ctxOf(w, earlier));
      const rows = ["a", "b", "c", "k"].map((plain) => [plain, `x-${plain}`] as const);
      for (const [plain, path] of rows) {
        await w.dst.put(`out/${plain}`, 3);
        await upsertEntry(env.DB, {
          jobId: w.job.id,
          path,
          size: 3,
          mtime: null,
          validator: null,
          dstPath: `out/${plain}`,
          dstSize: 3,
          lastRunId: earlier.id,
          keyId: null,
        });
      }
      const kept = rows.filter(([plain]) => plain !== "b").map(([, path]) => path);
      await source(w, Object.fromEntries(kept.map((p) => [p, 3])));
      const ctx = await runToMirror(w, { settle: kept });
      const rec = sqlRecording();
      await mirrorAll({ ...ctx, db: rec.db });
      const label = JSON.stringify(job);
      expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status]), label).toEqual([["x-b", "done"]]);
      // The plan page's lookup and the delete step's last check.
      expect(lookups(rec.sql), label).toHaveLength(job.transform === "decrypt" && job.encryptNames ? 2 : 0);
    }
  });
});
