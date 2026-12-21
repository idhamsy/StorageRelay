// Previous versions (src/engine/versions.ts): version paths, keepVersion on S3 (server-side copy,
// the old object stays in place) and WebDAV (moved aside), and pruning. Each test uses private
// fake instances in this isolate (helpers.ts), so nothing is shared with other files.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { getEntry, upsertEntry } from "../../../src/db/index-entries.js";
import type { Job } from "../../../src/db/jobs.js";
import { setStatus, type Run } from "../../../src/db/runs.js";
import { insertVersionStmt, listVersions, markExpiredVersions } from "../../../src/db/versions.js";
import { DbError, ItemFailure } from "../../../src/engine/errors.js";
import { pathMapper } from "../../../src/engine/paths.js";
import type { TransferCtx } from "../../../src/engine/transfer-whole.js";
import {
  MAX_VERSION_COPY_BYTES,
  VERSION_KEEP_FAILED,
  VERSION_PATH_TAKEN,
  VERSION_PATH_TOO_LONG,
  VERSION_TOO_LARGE,
  isReservedVersionsName,
  keepReplaced,
  keepVersion,
  markVersions,
  pruneVersions,
  versionLimitError,
  versionPathFor,
  versionStamp,
} from "../../../src/engine/versions.js";
import { AuthExpired, NotFound, Transient, type Entry, type Provider } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { newRun, privateS3, privateWebdav, storedJob } from "./helpers.js";

type Fake = ReturnType<typeof privateS3>;
type Kind = "s3" | "dav";

/** The stamps of two runs a day apart (fixed, so the version paths are known). */
const T1 = Date.UTC(2026, 10, 11, 9, 30, 0, 123);
const T2 = T1 + 86_400_000;
const VP1 = "out/.ecs-versions/a.txt/20261111T093000123Z";
const VP2 = "out/.ecs-versions/a.txt/20261112T093000123Z";
const VDIR = "out/.ecs-versions/a.txt";

/** Deterministic pseudo-random bytes (xorshift32). */
function bytesOf(n: number, seed: number): Uint8Array {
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

const OLD = bytesOf(1000, 1);
const NEW = bytesOf(1200, 2);
const STRANGER = bytesOf(777, 3);

async function readAll(p: Provider, path: string): Promise<Uint8Array> {
  return new Uint8Array(await new Response(await p.read(path)).arrayBuffer());
}

async function digest(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${bytes.length}:${[...d].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The files directly in `dir` (full paths); [] when it does not exist. */
async function filesIn(p: Provider, dir: string): Promise<string[]> {
  try {
    return (await p.list(dir)).entries.filter((e) => !e.isDir).map((e) => e.path);
  } catch (e) {
    if (e instanceof NotFound) return [];
    throw e;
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

/** env.DB whose next `batch` fails without committing anything. */
function batchFailsOnce(): { db: D1Database; armed: () => boolean } {
  let armed = true;
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch" && armed) {
        return async () => {
          armed = false;
          throw new Error("D1_ERROR: Network connection lost");
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, armed: () => armed };
}

async function setup(kind: Kind, label: string, fields: Record<string, unknown> = {}) {
  const dst: Fake = kind === "s3" ? privateS3(label) : privateWebdav(label);
  const job = await storedJob({
    transform: "plain",
    srcPath: "in",
    dstPath: "out",
    encryptNames: false,
    keepVersions: 3,
    ...fields,
  });
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  const ctxOf = (run: Run, stamp: number): TransferCtx => ({
    db: env.DB,
    run: { ...run, createdAt: stamp },
    job,
    src: dst.provider,
    dst: dst.provider,
    subkeys: keys.subkeys,
    sessionKey: keys.sessionKey,
    mapper,
    dstType: kind === "s3" ? "s3" : "webdav",
  });
  /** A run of the job with its items "a.txt" and "b.txt" (keepVersion needs the run's item). */
  const runWithItems = async (): Promise<Run> => {
    const run = await newRun(job.id);
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?1, 'a.txt', 1), (?1, 'b.txt', 1)").bind(run.id).run();
    return run;
  };
  const ctx = ctxOf(await runWithItems(), T1);
  /** Ends `prev`'s run (it failed) and starts the job's next one, stamped `stamp`. */
  const nextRun = async (prev: TransferCtx, stamp: number): Promise<TransferCtx> => {
    expect(await setStatus(env.DB, prev.run.id, "failed")).toBe(true);
    return ctxOf(await runWithItems(), stamp);
  };
  /** An index entry for "a.txt", as a finished copy would have left it. */
  const indexed = () =>
    upsertEntry(env.DB, {
      jobId: job.id,
      path: "a.txt",
      size: OLD.length,
      mtime: null,
      validator: null,
      dstPath: "out/a.txt",
      dstSize: OLD.length,
      lastRunId: ctx.run.id,
      keyId: null,
    });
  return { dst, job, ctx, nextRun, indexed };
}

/** A version row of "a.txt" (another run's), for the pruning tests. */
async function seedVersion(job: Job, versionPath: string, createdAt: number): Promise<void> {
  await insertVersionStmt(env.DB, {
    jobId: job.id,
    path: "a.txt",
    dstPath: "out/a.txt",
    versionPath,
    size: 1,
    validator: null,
    reason: "replaced",
    createdAt,
    runId: crypto.randomUUID(),
  }).run();
}

/** The item's durable "nothing to keep" marker. */
async function versionState(ctx: TransferCtx, path: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT version_state FROM run_items WHERE run_id = ? AND path = ?")
    .bind(ctx.run.id, path)
    .first<{ version_state: string | null }>();
  expect(row).not.toBeNull();
  return row!.version_state;
}

const expireAll = (job: Job) => env.DB.prepare("UPDATE file_versions SET expired = 1 WHERE job_id = ?").bind(job.id).run();

describe("version paths", () => {
  it("versionStamp formats UTC with milliseconds", () => {
    expect(versionStamp(Date.UTC(2026, 10, 11, 9, 30, 0, 123))).toBe("20261111T093000123Z");
    expect(versionStamp(0)).toHaveLength(19);
  });

  it("versionPathFor puts the version under the job's destination folder", () => {
    expect(versionPathFor({ dstPath: "bk/laptop" }, "bk/laptop/docs/a.txt", Date.UTC(2026, 10, 11, 9, 30, 0, 123))).toBe(
      "bk/laptop/.ecs-versions/docs/a.txt/20261111T093000123Z",
    );
    expect(versionPathFor({ dstPath: "" }, "a.txt", 0)).toBe(".ecs-versions/a.txt/19700101T000000000Z");
    expect(() => versionPathFor({ dstPath: "bk" }, "bkx/a.txt", 0)).toThrow(RangeError);
  });

  it("(I-2) isReservedVersionsName folds case, NFKC and trailing dots and spaces; nothing else", () => {
    for (const name of [".ecs-versions", ".ECS-Versions", ".ecs-versions.", ".ecs-versions . ", "\uFF0Eecs-versions", ".ｅｃｓ-versions"]) {
      expect(isReservedVersionsName(name), name).toBe(true);
    }
    for (const name of ["ecs-versions", ".ecs-versionsX", ".ecs-version", "x.ecs-versions", " .ecs-versions", ".ecs_versions"]) {
      expect(isReservedVersionsName(name), name).toBe(false);
    }
  });

  it("versionLimitError measures the version path against the destination's limits", () => {
    const caps = privateWebdav("v-limits").provider.capabilities; // 4096-byte paths
    expect(versionLimitError({ dstPath: "out" }, "out/a.txt", caps)).toBeNull();
    const nearly = `out/${"x".repeat(200)}/${"y".repeat(4096 - 4 - 201 - 10)}`; // fits; its version path does not
    expect(nearly.length).toBeLessThanOrEqual(4096);
    expect(versionLimitError({ dstPath: "out" }, nearly, { ...caps, maxNameBytes: 4096 })).toBe(VERSION_PATH_TOO_LONG);
  });
});

describe("keepVersion on S3 (copy)", () => {
  it("S3: keepVersion copies the old object byte for byte, leaves it in place, and records the row with its ETag", async () => {
    const { dst, job, ctx, indexed } = await setup("s3", "v-s3-copy");
    await dst.putBytes("out/a.txt", OLD);
    await indexed();
    const etag = (await dst.provider.stat("out/a.txt"))!.validator;
    expect(etag).not.toBeNull();

    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
    expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(OLD));
    expect(await listVersions(env.DB, job.id, "a.txt")).toMatchObject([
      {
        path: "a.txt",
        dstPath: "out/a.txt",
        versionPath: VP1,
        size: OLD.length,
        validator: etag,
        reason: "replaced",
        createdAt: T1,
        runId: ctx.run.id,
        expired: false,
      },
    ]);
    expect(await getEntry(env.DB, job.id, "a.txt")).not.toBeNull(); // S3 keeps the index entry
  });

  it("S3 (Review Focus 2): a second call in the same run never copies again, even after the destination was replaced", async () => {
    const { dst, job, ctx } = await setup("s3", "v-s3-twice");
    await dst.putBytes("out/a.txt", OLD);
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    await dst.putBytes("out/a.txt", NEW); // the replacement landed, D1 not yet updated
    const rec = recording(dst.provider);
    expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("already");
    expect(rec.calls).toEqual([]);
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
    expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(1);
  });

  it("S3: a later run finds the same object already kept and makes no second version", async () => {
    const { dst, job, ctx, nextRun } = await setup("s3", "v-s3-same");
    await dst.putBytes("out/a.txt", OLD);
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    // Run 1 failed to replace the file; run 2 finds the very object it kept.
    const ctx2 = await nextRun(ctx, T2);
    const rec = recording(dst.provider);
    expect(await keepVersion({ ...ctx2, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("already");
    expect(rec.calls).toEqual(["stat out/a.txt"]); // no copy
    expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(1);
    expect(await filesIn(dst.provider, VDIR)).toEqual([VP1]);
  });

  it("(I2, Review Focus 2) S3: the run that found it already kept claims the row, so a retry after its PUT landed makes no version of the new object", async () => {
    const { dst, job, ctx, nextRun } = await setup("s3", "v-s3-claim");
    await dst.putBytes("out/a.txt", OLD);
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept"); // run 1, then it failed
    const ctx2 = await nextRun(ctx, T2);
    expect(await keepVersion(ctx2, "a.txt", "out/a.txt", "replaced")).toBe("already");
    expect((await listVersions(env.DB, job.id, "a.txt"))[0]!.runId).toBe(ctx2.run.id);

    await dst.putBytes("out/a.txt", NEW); // run 2's PUT landed, its D1 write was lost
    expect(await keepVersion(ctx2, "a.txt", "out/a.txt", "replaced")).toBe("already");
    expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(1);
    expect(await filesIn(dst.provider, VDIR)).toEqual([VP1]);
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
  });

  it("S3: a later run whose destination object differs makes a second version", async () => {
    const { dst, job, ctx, nextRun } = await setup("s3", "v-s3-second");
    await dst.putBytes("out/a.txt", OLD);
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    await dst.putBytes("out/a.txt", NEW); // run 1 replaced it
    const ctx2 = await nextRun(ctx, T2);
    expect(await keepVersion(ctx2, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => [v.versionPath, v.runId])).toEqual([
      [VP2, ctx2.run.id],
      [VP1, ctx.run.id],
    ]);
    expect((await filesIn(dst.provider, VDIR)).sort()).toEqual([VP1, VP2]);
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
    expect(await digest(await readAll(dst.provider, VP2))).toBe(await digest(NEW));
  });

  it("(I5) S3: an old object over MAX_VERSION_COPY_BYTES fails ItemFailure(VERSION_TOO_LARGE) before any copy request", async () => {
    const { dst, job, ctx } = await setup("s3", "v-s3-huge");
    await dst.putBytes("out/a.txt", OLD);
    const rec = recording(
      wrap(dst.provider, {
        stat: async (p: string): Promise<Entry | null> => {
          const e = await dst.provider.stat(p);
          return e === null ? null : { ...e, size: MAX_VERSION_COPY_BYTES + 1 };
        },
      }),
    );
    for (const call of [
      () => keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced"),
      () => keepReplaced({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt"),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ItemFailure);
      expect((err as ItemFailure).itemError).toBe(VERSION_TOO_LARGE);
    }
    expect(rec.calls.filter((c) => !c.startsWith("stat "))).toEqual([]);
    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
    expect(await filesIn(dst.provider, VDIR)).toEqual([]);
  });

  it("a copy that fails 503 rethrows Transient and records nothing; a 403 through keepReplaced passes as AuthExpired; a 400 becomes ItemFailure('could not keep the previous version (Fatal)')", async () => {
    const { dst, job, ctx } = await setup("s3", "v-s3-errors");
    await dst.putBytes("out/a.txt", OLD);

    await dst.fault({ method: "PUT", rel: "out/.ecs-versions/", status: 503, count: 4 }); // every retry
    await expect(keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).rejects.toBeInstanceOf(Transient);
    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);

    await dst.fault({ method: "PUT", rel: "out/.ecs-versions/", status: 403, count: 1 });
    await expect(keepReplaced(ctx, "a.txt", "out/a.txt")).rejects.toBeInstanceOf(AuthExpired);

    await dst.fault({ method: "PUT", rel: "out/.ecs-versions/", status: 400, count: 1 });
    const err = await keepReplaced(ctx, "a.txt", "out/a.txt").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ItemFailure);
    expect((err as ItemFailure).itemError).toBe("could not keep the previous version (Fatal)");

    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
    expect(await filesIn(dst.provider, VDIR)).toEqual([]);
    expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(OLD));
  });

  it("S3: an old object that vanished before the copy is 'absent' (NotFound means the source is gone)", async () => {
    const { dst, job, ctx } = await setup("s3", "v-s3-vanished");
    await dst.putBytes("out/a.txt", OLD);
    const stale = await dst.provider.stat("out/a.txt");
    await dst.remove("out/a.txt");
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced", stale)).toBe("absent");
    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
  });

  it("(review I-1) S3: the copy answers 404 while the old object is still there → ItemFailure(VERSION_KEEP_FAILED), no version_state, nothing recorded", async () => {
    const { dst, job, ctx } = await setup("s3", "v-s3-copy-404");
    await dst.putBytes("out/a.txt", OLD);
    const lying = wrap(dst.provider, {
      copy: async () => {
        throw new NotFound("s3 CopyObject failed (404)", { status: 404 });
      },
    });
    const err = await keepVersion({ ...ctx, dst: lying }, "a.txt", "out/a.txt", "replaced").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ItemFailure);
    expect((err as ItemFailure).itemError).toBe(VERSION_KEEP_FAILED);
    expect(VERSION_KEEP_FAILED).toBe("could not keep the previous version");
    // keepReplaced passes the ItemFailure on as it is.
    const viaReplaced = await keepReplaced({ ...ctx, dst: lying }, "a.txt", "out/a.txt").catch((e: unknown) => e);
    expect((viaReplaced as ItemFailure).itemError).toBe(VERSION_KEEP_FAILED);
    expect(await versionState(ctx, "a.txt")).toBeNull(); // a retry looks again
    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
    expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(OLD));
  });
});

describe("keepVersion on WebDAV (move)", () => {
  it("WebDAV: keepVersion moves the old copy aside, records the row and deletes the index entry in one go", async () => {
    const { dst, job, ctx, indexed } = await setup("dav", "v-dav-move");
    await dst.putBytes("out/a.txt", OLD);
    await indexed();
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    expect(await dst.provider.stat("out/a.txt")).toBeNull();
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
    expect(await listVersions(env.DB, job.id, "a.txt")).toMatchObject([
      { versionPath: VP1, size: OLD.length, validator: null, reason: "replaced", runId: ctx.run.id, createdAt: T1 },
    ]);
    expect(await getEntry(env.DB, job.id, "a.txt")).toBeNull();
  });

  it("WebDAV: an attempt that moved the copy but died before D1 is recovered: the row is recorded, nothing is moved twice", async () => {
    const { dst, job, ctx } = await setup("dav", "v-dav-recover");
    await dst.putBytes(VP1, OLD); // moved by hand, no row
    const rec = recording(dst.provider);
    expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("kept");
    expect(rec.calls).toEqual(["stat out/a.txt", `stat ${VP1}`]);
    expect(await listVersions(env.DB, job.id, "a.txt")).toMatchObject([{ versionPath: VP1, size: OLD.length, validator: null }]);
    expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
  });

  it("reason 'deleted' on WebDAV keeps the index entry (the mirror step removes it with the item)", async () => {
    const { dst, job, ctx, indexed } = await setup("dav", "v-dav-deleted");
    await dst.putBytes("out/a.txt", OLD);
    await indexed();
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "deleted")).toBe("kept");
    expect(await dst.provider.stat("out/a.txt")).toBeNull();
    expect(await listVersions(env.DB, job.id, "a.txt")).toMatchObject([{ reason: "deleted", versionPath: VP1 }]);
    expect(await getEntry(env.DB, job.id, "a.txt")).not.toBeNull();
  });

  it("(minor ruling) WebDAV: a file already at this run's version path is never clobbered or recorded; the item fails, and a retry fails the same way", async () => {
    const { dst, job, ctx, indexed } = await setup("dav", "v-dav-taken");
    await dst.putBytes(VP1, STRANGER); // this run's version name, but no row of this run
    await dst.putBytes("out/a.txt", NEW); // and a file at the destination too
    await indexed();
    for (let attempt = 1; attempt <= 2; attempt++) {
      const rec = recording(dst.provider);
      const err = await keepReplaced({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt").catch((e: unknown) => e);
      expect(err, `attempt ${attempt}`).toBeInstanceOf(ItemFailure);
      expect((err as ItemFailure).itemError).toBe(VERSION_PATH_TAKEN);
      expect(rec.calls).toEqual(["stat out/a.txt", `stat ${VP1}`]); // no mkdirs, no move
      expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
      expect(await getEntry(env.DB, job.id, "a.txt")).not.toBeNull(); // nothing was moved
      expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(STRANGER));
      expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(NEW));
      expect(await versionState(ctx, "a.txt")).toBeNull();
    }
  });

  it("(minor ruling) WebDAV: a folder at this run's version path is left alone and the item fails, recording nothing", async () => {
    const { dst, job, ctx, indexed } = await setup("dav", "v-dav-taken-dir");
    await dst.putBytes(`${VP1}/inside.txt`, STRANGER);
    await dst.putBytes("out/a.txt", OLD);
    await indexed();
    for (let attempt = 1; attempt <= 2; attempt++) {
      const err = await keepVersion(ctx, "a.txt", "out/a.txt", "replaced").catch((e: unknown) => e);
      expect(err, `attempt ${attempt}`).toBeInstanceOf(ItemFailure);
      expect((err as ItemFailure).itemError).toBe(VERSION_PATH_TAKEN);
      expect((await dst.provider.stat(VP1))?.isDir).toBe(true);
      expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(OLD));
      expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
      expect(await getEntry(env.DB, job.id, "a.txt")).not.toBeNull();
    }
  });

  it("a folder at the destination path is 'absent': nothing is moved or recorded", async () => {
    const { dst, job, ctx } = await setup("dav", "v-dav-folder");
    await dst.putBytes("out/a.txt/inside.txt", OLD);
    expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("absent");
    expect((await dst.provider.stat("out/a.txt"))?.isDir).toBe(true);
    expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
  });
});

describe("keepVersion on either destination", () => {
  it("(I1) a D1 failure in keepVersion is a DbError, on S3 (after the copy) and on WebDAV (after the move aside); the next call records the row and moves nothing twice", async () => {
    for (const kind of ["s3", "dav"] as const) {
      const { dst, job, ctx, indexed } = await setup(kind, `v-${kind}-d1`);
      await dst.putBytes("out/a.txt", OLD);
      await indexed();
      const down = batchFailsOnce();
      await expect(keepVersion({ ...ctx, db: down.db }, "a.txt", "out/a.txt", "replaced")).rejects.toBeInstanceOf(DbError);
      expect(down.armed()).toBe(false);
      // (I-4) WebDAV deleted the index entry before the move, so even though the batch after it
      // failed, no entry describes a copy the destination no longer holds. S3 keeps it.
      expect(await getEntry(env.DB, job.id, "a.txt")).toEqual(kind === "s3" ? expect.objectContaining({ path: "a.txt" }) : null);
      expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
      expect(await filesIn(dst.provider, VDIR)).toEqual([VP1]); // the copy or move was made
      expect(await dst.provider.stat("out/a.txt")).toEqual(kind === "s3" ? expect.objectContaining({ size: OLD.length }) : null);

      const rec = recording(dst.provider);
      expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("kept");
      expect(rec.calls.filter((c) => c.startsWith("move "))).toEqual([]);
      expect(await listVersions(env.DB, job.id, "a.txt")).toMatchObject([{ versionPath: VP1, size: OLD.length, runId: ctx.run.id }]);
      expect(await filesIn(dst.provider, VDIR)).toEqual([VP1]);
      expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(OLD));
    }
  });

  it("old === null skips the destination stat but still recovers a moved copy on WebDAV; old === undefined stats", async () => {
    const dav = await setup("dav", "v-dav-null");
    await dav.dst.putBytes(VP1, OLD); // an earlier attempt moved it
    const d = recording(dav.dst.provider);
    expect(await keepVersion({ ...dav.ctx, dst: d.provider }, "a.txt", "out/a.txt", "replaced", null)).toBe("kept");
    expect(d.calls).toEqual([`stat ${VP1}`]);
    expect(await listVersions(env.DB, dav.job.id, "a.txt")).toHaveLength(1);

    const s3 = await setup("s3", "v-s3-null");
    await s3.dst.putBytes("out/other.txt", OLD); // the bucket exists, the files do not
    const s = recording(s3.dst.provider);
    expect(await keepVersion({ ...s3.ctx, dst: s.provider }, "b.txt", "out/b.txt", "replaced", null)).toBe("absent");
    expect(s.calls).toEqual([]);
    expect(await keepVersion({ ...s3.ctx, dst: s.provider }, "a.txt", "out/a.txt", "replaced")).toBe("absent");
    expect(s.calls).toEqual(["stat out/a.txt"]);
    expect(await listVersions(env.DB, s3.job.id, "a.txt")).toEqual([]);
  });

  it("nothing at the destination → 'absent', no row, no request beyond the stats", async () => {
    for (const kind of ["s3", "dav"] as const) {
      const { dst, job, ctx } = await setup(kind, `v-${kind}-absent`);
      await dst.putBytes("out/other.txt", OLD); // the folder exists, the file does not
      const rec = recording(dst.provider);
      expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("absent");
      expect(rec.calls).toEqual(kind === "s3" ? ["stat out/a.txt"] : ["stat out/a.txt", `stat ${VP1}`]);
      expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
    }
  });

  it("(I-3) 'absent' is recorded on the run's item first: a retry after the PUT landed answers 'absent' again and keeps nothing", async () => {
    for (const kind of ["s3", "dav"] as const) {
      const { dst, job, ctx } = await setup(kind, `v-${kind}-absent-retry`);
      await dst.putBytes("out/other.txt", OLD);
      expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("absent"); // attempt 1
      expect(await versionState(ctx, "a.txt")).toBe("absent");
      await dst.putBytes("out/a.txt", NEW); // its PUT landed, the step died before D1 recorded it
      const rec = recording(dst.provider);
      expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("absent"); // the retry
      expect(rec.calls).toEqual([]);
      expect(await listVersions(env.DB, job.id, "a.txt")).toEqual([]);
      expect(await filesIn(dst.provider, VDIR)).toEqual([]);
      expect(await digest(await readAll(dst.provider, "out/a.txt"))).toBe(await digest(NEW));
      expect(await versionState(ctx, "b.txt")).toBeNull(); // per item
    }
  });

  it("(I-3) a D1 failure writing the 'absent' marker is a DbError, and the retry looks again", async () => {
    const { dst, ctx } = await setup("s3", "v-s3-absent-d1");
    await dst.putBytes("out/other.txt", OLD);
    let armed = true;
    const flaky = new Proxy(env.DB, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (key !== "prepare") return typeof v === "function" ? v.bind(target) : v;
        return (sql: string) => {
          if (!(armed && sql.startsWith("UPDATE run_items SET version_state"))) return target.prepare(sql);
          armed = false;
          return {
            bind: () => ({
              run: async () => {
                throw new Error("D1_ERROR: Network connection lost");
              },
            }),
          };
        };
      },
    });
    await expect(keepVersion({ ...ctx, db: flaky }, "a.txt", "out/a.txt", "replaced")).rejects.toBeInstanceOf(DbError);
    expect(armed).toBe(false);
    expect(await versionState(ctx, "a.txt")).toBeNull();
    const rec = recording(dst.provider);
    expect(await keepVersion({ ...ctx, dst: rec.provider }, "a.txt", "out/a.txt", "replaced")).toBe("absent");
    expect(rec.calls).toEqual(["stat out/a.txt"]);
    expect(await versionState(ctx, "a.txt")).toBe("absent");
  });

  it("a path that is not an item of this run is a RangeError, before any request", async () => {
    const { dst, ctx } = await setup("s3", "v-s3-noitem");
    await dst.putBytes("out/c.txt", OLD);
    const rec = recording(dst.provider);
    await expect(keepVersion({ ...ctx, dst: rec.provider }, "c.txt", "out/c.txt", "replaced")).rejects.toBeInstanceOf(RangeError);
    expect(rec.calls).toEqual([]);
  });

  it("(owner's ruling) a destination file the job has no index entry for is kept all the same, on S3 and on WebDAV", async () => {
    for (const kind of ["s3", "dav"] as const) {
      const { dst, job, ctx } = await setup(kind, `v-${kind}-stranger`);
      await dst.putBytes("out/a.txt", STRANGER); // never indexed: an index reset, or a file from elsewhere
      expect(await getEntry(env.DB, job.id, "a.txt")).toBeNull();
      expect(await keepVersion(ctx, "a.txt", "out/a.txt", "replaced")).toBe("kept");
      expect(await digest(await readAll(dst.provider, VP1))).toBe(await digest(STRANGER));
      expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(1);
    }
  });
});

describe("markVersions and pruneVersions", () => {
  it("(I-1) with keepVersions 0 even rows an earlier run already marked expired stay: nothing pending, nothing deleted", async () => {
    const { dst, job, ctx } = await setup("s3", "v-mark-off", { keepVersions: 0 });
    const paths = [1_000, 2_000, 3_000].map((t) => versionPathFor(job, "out/a.txt", t));
    for (const [i, p] of paths.entries()) {
      await dst.putBytes(p, OLD);
      await seedVersion(job, p, (i + 1) * 1_000);
    }
    // Condemned while versions were on; then the feature was switched off.
    await env.DB.prepare("UPDATE file_versions SET expired = 1 WHERE job_id = ? AND created_at = 1000").bind(job.id).run();
    const off = { ...ctx, job: { ...job, keepVersionDays: 1 } }; // even an age limit marks nothing
    expect(await markVersions(off, Date.now())).toEqual({ pending: false });
    expect(await pruneVersions(off, 0)).toEqual({ more: false, after: 0, deleted: 0 });
    expect(await pruneVersions(off, 7, 2)).toEqual({ more: false, after: 7, deleted: 0 });
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => v.expired)).toEqual([false, false, true]);
    expect((await filesIn(dst.provider, VDIR)).sort()).toEqual([...paths].sort());
  });

  it("(Deviation 8) keep_versions 0 with versions present: marking and pruning touch nothing, and keep 0 is refused below", async () => {
    const { dst, job, ctx } = await setup("s3", "v-prune-off", { keepVersions: 0 });
    const paths = [1_000, 2_000, 3_000].map((t) => versionPathFor(job, "out/a.txt", t));
    for (const [i, p] of paths.entries()) {
      await dst.putBytes(p, OLD);
      await seedVersion(job, p, (i + 1) * 1_000);
    }
    const off = { ...ctx, job: { ...job, keepVersionDays: 1 } };
    expect(await markVersions(off, Date.now())).toEqual({ pending: false });
    expect(await pruneVersions(off, 0)).toEqual({ more: false, after: 0, deleted: 0 });
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => v.expired)).toEqual([false, false, false]);
    expect((await filesIn(dst.provider, VDIR)).sort()).toEqual([...paths].sort());
    await expect(markExpiredVersions(env.DB, job.id, 0, null)).rejects.toThrow(RangeError);
  });

  it("pruneVersions deletes the expired objects and their rows, pages by id, and keeps a row whose delete answered 503", async () => {
    const { dst, job, ctx } = await setup("s3", "v-prune", { keepVersions: 1 });
    const stamps = [0, 1, 2, 3, 4].map((i) => T1 + i * 1_000);
    const paths = stamps.map((t) => versionPathFor(job, "out/a.txt", t));
    for (const [i, p] of paths.entries()) {
      await dst.putBytes(p, OLD);
      await seedVersion(job, p, stamps[i]!);
    }
    const ids = (await listVersions(env.DB, job.id, "a.txt")).map((v) => v.id).reverse(); // oldest first
    expect(await markVersions(ctx, T2)).toEqual({ pending: true });
    expect((await listVersions(env.DB, job.id, "a.txt")).filter((v) => v.expired)).toHaveLength(4);

    await dst.fault({ method: "DELETE", rel: paths[1]!, status: 503, count: 4 }); // every retry
    const p1 = await pruneVersions(ctx, 0, 2);
    expect(p1).toEqual({ more: true, after: ids[1], deleted: 1 });
    const p2 = await pruneVersions(ctx, p1.after, 2);
    expect(p2).toEqual({ more: true, after: ids[3], deleted: 2 });
    expect(await pruneVersions(ctx, p2.after, 2)).toEqual({ more: false, after: ids[3], deleted: 0 });

    expect((await filesIn(dst.provider, VDIR)).sort()).toEqual([paths[1], paths[4]]);
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => [v.id, v.expired])).toEqual([
      [ids[4], false],
      [ids[1], true],
    ]);

    // A later run takes the row whose delete failed.
    expect(await markVersions(ctx, T2)).toEqual({ pending: true });
    expect(await pruneVersions(ctx, 0)).toEqual({ more: false, after: ids[1], deleted: 1 });
    expect(await markVersions(ctx, T2)).toEqual({ pending: false });
    expect(await filesIn(dst.provider, VDIR)).toEqual([paths[4]]);
  });

  it("pruneVersions on WebDAV never deletes a folder at a version path: the row and the folder stay", async () => {
    const { dst, job, ctx } = await setup("dav", "v-prune-dav", { keepVersions: 1 });
    const [folder, missing, file] = [1_000, 2_000, 3_000].map((t) => versionPathFor(job, "out/a.txt", t));
    await dst.putBytes(`${folder}/inside.txt`, OLD); // a folder where a version should be
    await dst.putBytes(file!, OLD);
    for (const [i, p] of [folder, missing, file].entries()) await seedVersion(job, p!, (i + 1) * 1_000);
    await expireAll(job);

    const rec = recording(dst.provider);
    expect(await pruneVersions({ ...ctx, dst: rec.provider }, 0)).toMatchObject({ more: false, deleted: 2 });
    expect(rec.calls.filter((c) => c.startsWith("delete "))).toEqual([`delete ${file}`]); // the missing one needs none
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => v.versionPath)).toEqual([folder]);
    expect((await dst.provider.stat(folder!))?.isDir).toBe(true);
    expect(await dst.provider.stat(`${folder}/inside.txt`)).not.toBeNull();
    expect(await dst.provider.stat(file!)).toBeNull();
  });

  it("(Review Focus 4) pruneVersions never deletes a path outside <dstPath>/.ecs-versions/, whatever the row says", async () => {
    const { dst, job, ctx } = await setup("s3", "v-prune-outside", { keepVersions: 1 });
    const live = ["out/a.txt", "out/.ecs-versions-not/a.txt", "elsewhere/.ecs-versions/a.txt/x"];
    for (const p of live) await dst.putBytes(p, OLD);
    const rows = [...live, "out/.ecs-versions", "out/.ecs-versions/", "out/.ecs-versions/../a.txt", "out/.ecs-versions//a.txt"];
    for (const [i, p] of rows.entries()) await seedVersion(job, p, (i + 1) * 1_000);
    await expireAll(job);

    const rec = recording(dst.provider);
    expect(await pruneVersions({ ...ctx, dst: rec.provider }, 0)).toMatchObject({ more: false, deleted: 0 });
    expect(rec.calls).toEqual([]);
    expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(rows.length);
    for (const p of live) expect(await dst.provider.stat(p)).not.toBeNull();
  });
});
