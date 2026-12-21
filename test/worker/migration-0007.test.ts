// Migration 0007 (Plan 3A): run_items rebuilt so action accepts 'delete', file_versions, the
// dropped index_entries_last_run, and (Review Focus 5) a database with history migrated from 0006
// keeps every run_items row.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { listItems } from "../../src/db/items.js";
import { createRun, type Run } from "../../src/db/runs.js";
import { insertVersionStmt } from "../../src/db/versions.js";
import { ACTOR, createJob } from "./api/jobs-helpers.js";

/** A queued run of a fresh job (one per test: a job has at most one active run). */
async function freshRun(): Promise<Run> {
  return createRun(env.DB, await createJob(), ACTOR);
}

const count = async (db: D1Database, sql: string, ...binds: unknown[]): Promise<number> =>
  (await db.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

describe("migration 0007", () => {
  it("run_items accepts action 'delete' and still refuses an unknown action", async () => {
    const run = await freshRun();
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'gone.txt', 5, 'delete')").bind(run.id).run();
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'kept.txt', 5, 'copy')").bind(run.id).run();
    // listItems filters by action.
    expect((await listItems(env.DB, run.id, { action: "delete", limit: 10 })).items.map((i) => [i.path, i.action])).toEqual([
      ["gone.txt", "delete"],
    ]);
    expect((await listItems(env.DB, run.id, { limit: 10 })).items).toHaveLength(2);
    await expect(
      env.DB.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'x', 1, 'purge')").bind(run.id).run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      env.DB.prepare("INSERT INTO run_items (run_id, path, size, status) VALUES (?, 'y', 1, 'lost')").bind(run.id).run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("run_items.version_state is NULL by default, takes 'absent' and 'kept', and refuses anything else", async () => {
    const run = await freshRun();
    await env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'v.txt', 1)").bind(run.id).run();
    const state = async () =>
      (await env.DB.prepare("SELECT version_state FROM run_items WHERE run_id = ? AND path = 'v.txt'").bind(run.id).first<{
        version_state: string | null;
      }>())!.version_state;
    expect(await state()).toBeNull();
    for (const v of ["absent", "kept"]) {
      await env.DB.prepare("UPDATE run_items SET version_state = ? WHERE run_id = ? AND path = 'v.txt'").bind(v, run.id).run();
      expect(await state()).toBe(v);
    }
    await expect(
      env.DB.prepare("UPDATE run_items SET version_state = 'gone' WHERE run_id = ? AND path = 'v.txt'").bind(run.id).run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("the rebuilt table has its three indexes, its primary key and the cascade", async () => {
    const names = (
      await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE tbl_name = 'run_items' AND type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all<{ name: string }>()
    ).results.map((r) => r.name);
    // env.DB has every migration applied: indexes later migrations add to run_items are left out
    // by name, so this stays a check of what 0007 built (any other index still fails it).
    const later = new Set(["run_items_fold"]); // migration 0014
    expect(names.filter((n) => !later.has(n))).toEqual(["run_items_session", "run_items_status", "run_items_status_path"]);

    const run = await freshRun();
    const insert = () =>
      env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'same.txt', 1)").bind(run.id).run();
    await insert();
    await expect(insert()).rejects.toThrow(/UNIQUE constraint failed|PRIMARY KEY/);

    await env.DB.prepare("DELETE FROM runs WHERE id = ?").bind(run.id).run();
    expect(await count(env.DB, "SELECT COUNT(*) AS n FROM run_items WHERE run_id = ?", run.id)).toBe(0);
  });

  it("index_entries_last_run is gone, index_entries_job is there, and no table is left named run_items_v2", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE name IN ('index_entries_last_run', 'run_items_v2')",
    ).all<{ name: string }>();
    expect(results).toEqual([]);
    const { results: entryIndexes } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'index_entries' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all<{ name: string }>();
    // On the fully migrated test database: 0007's index_entries_job, and 0019's partial
    // index_entries_fold (plan 2026-12-02 "fewer D1 writes"); nothing else.
    expect(entryIndexes.map((r) => r.name)).toEqual(["index_entries_fold", "index_entries_job"]);
    const versionsIndex = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'file_versions' AND name = 'file_versions_expired'",
    ).first<{ name: string }>();
    expect(versionsIndex?.name).toBe("file_versions_expired");
  });

  it("(I4, Review Focus 5) the rebuild keeps every row: a database with history migrated from 0006 to 0007", async () => {
    const db = env.MIGRATION_DB;
    const before0007 = env.TEST_MIGRATIONS.filter((m) => m.name < "0007");
    expect(before0007.map((m) => m.name)).toEqual([
      "0001_init.sql",
      "0002_run_items_status_path.sql",
      "0003_scan_queue_pending.sql",
      "0004_schedules.sql",
      "0005_index_key_id.sql",
      "0006_retention.sql",
    ]);
    await applyD1Migrations(db, before0007);
    const applied = async () =>
      (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
    // The scratch database must start empty, or this test would compare 0007 against itself.
    expect(await applied()).toEqual(before0007.map((m) => m.name));

    const now = 1_800_000_000_000;
    const [runA, runB, runC] = ["mig-run-a", "mig-run-b", "mig-run-c"];
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('mig-r1', 'source', 's3', 'sealed-1', 'seed', ?1, ?1), ('mig-r2', 'dest', 'webdav', 'sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by, created_at, updated_at)
           VALUES ('mig-job', 'job', 'mig-r1', 'in', 'mig-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at)
           VALUES (?1, 'mig-job', 'succeeded', 'manual', 'seed', ?4), (?2, 'mig-job', 'failed', 'schedule', 'seed', ?4 + 1),
                  (?3, 'mig-job', 'transferring', 'manual', 'seed', ?4 + 2)`,
        )
        .bind(runA, runB, runC, now),
    ]);
    // An action 'delete' is refused before 0007: the database really is at 0006.
    await expect(
      db.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'early', 1, 'delete')").bind(runA).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    type Seed = [
      runId: string,
      path: string,
      size: number,
      mtime: number | null,
      validator: string | null,
      action: string,
      status: string,
      dstPath: string | null,
      partsTotal: number,
      partsDone: number,
      partInFlight: number | null,
      sessionSealed: string | null,
      error: string | null,
      attempts: number,
    ];
    const MiB = 1024 * 1024;
    const items: Seed[] = [
      [runA, "a/pending.txt", 0, null, null, "pending", "pending", null, 0, 0, null, null, null, 0],
      [runA, "a/copied.bin", 100, now - 5, '"etag-1"', "copy", "done", "out/AAAA", 0, 0, null, null, null, 1],
      [runA, "a/unchanged.txt", 5, now - 4, 'W/"v2"', "skip", "skipped", "out/BBBB", 0, 0, null, null, null, 0],
      [runA, "a/failed.txt", 7, null, null, "copy", "failed", null, 0, 0, null, null, "NOT_FOUND: gone", 2],
      [runB, "b/big.bin", 48 * MiB, now - 3, "v3", "copy", "active", "out/CCCC", 3, 2, 2, "sealed-session-blob", null, 2],
      [runB, "b/queued.txt", 9, now - 2, null, "copy", "pending", "out/DDDD", 0, 0, null, null, null, 0],
      [runB, "b/unplanned-failed.txt", 3, null, null, "pending", "failed", null, 0, 0, null, null, "UNSUPPORTED_NAME", 0],
      [runB, "b/skip-pending.txt", 4, now - 1, "v4", "skip", "pending", "out/EEEE", 0, 0, null, null, null, 0],
      [runC, "c/it's \"quoted\"\nnew line/ünïcødé 日本語 🗂.txt", 11, now, "v5", "copy", "done", "out/FFFF", 0, 0, null, null, null, 1],
      [runC, "c/active.txt", 12, now, null, "copy", "active", "out/GGGG", 1, 0, null, null, null, 1],
      [runC, "c/skip-failed.txt", 13, now, null, "skip", "failed", null, 0, 0, null, null, "DST_STAT_FAILED", 3],
      [runC, "c/pending-skipped.txt", 14, null, "v6", "pending", "skipped", null, 0, 0, null, null, null, 0],
    ];
    const insertItem = db.prepare(
      `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, parts_total, parts_done,
         part_in_flight, session_sealed, error, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    await db.batch(items.map((row) => insertItem.bind(...row)));
    // The seed covers every status and every pre-0007 action.
    expect(new Set(items.map((r) => r[6]))).toEqual(new Set(["pending", "active", "done", "skipped", "failed"]));
    expect(new Set(items.map((r) => r[5]))).toEqual(new Set(["pending", "copy", "skip"]));

    const before = (await db.prepare("SELECT * FROM run_items ORDER BY run_id, path").all()).results;
    expect(await applied()).not.toContain("0007_mirror_versions.sql");
    // Applies 0007 only (applied ones are skipped): this test pins its own window, so a later
    // migration (0008 rebuilt remotes, 0009 added run_items.unsent_sealed) cannot change what it checks.
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0008"));
    expect((await applied()).at(-1)).toBe("0007_mirror_versions.sql");
    const after = (await db.prepare("SELECT * FROM run_items ORDER BY run_id, path").all()).results;
    // Every old column is unchanged; the new version_state column is NULL on every old row.
    expect(after).toEqual(before.map((r) => ({ ...r, version_state: null })));
    expect(before.length).toBe(12);
    expect(before.every((r) => !Object.hasOwn(r, "version_state"))).toBe(true);

    // The new columns arrive with their defaults on existing rows.
    expect(
      await db.prepare("SELECT mirror, keep_versions, keep_version_days FROM jobs WHERE id = 'mig-job'").first(),
    ).toEqual({ mirror: 0, keep_versions: 0, keep_version_days: null });
    expect(
      await db
        .prepare(
          "SELECT files_deleted, warning, allow_large_delete, mirror_state, mirror_pending, allow_delete_max FROM runs WHERE id = ?",
        )
        .bind(runC)
        .first(),
    ).toEqual({
      files_deleted: 0,
      warning: null,
      allow_large_delete: 0,
      mirror_state: null,
      mirror_pending: null,
      allow_delete_max: null,
    });

    // The rebuilt table now takes a delete item and still refuses an unknown action.
    await db.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'gone', 1, 'delete')").bind(runC).run();
    await expect(
      db.prepare("INSERT INTO run_items (run_id, path, size, action) VALUES (?, 'x', 1, 'purge')").bind(runC).run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    await db.prepare("DELETE FROM runs WHERE id = ?").bind(runA).run(); // the cascade survived the rebuild
    expect(await count(db, "SELECT COUNT(*) AS n FROM run_items WHERE run_id = ?", runA)).toBe(0);
    expect(await count(db, "SELECT COUNT(*) AS n FROM run_items WHERE run_id = ?", runB)).toBe(4);
  });

  it("file_versions refuses an unknown reason and a second row for one (job, path, run)", async () => {
    const jobId = await createJob();
    const v = {
      jobId,
      path: "docs/a.txt",
      dstPath: "out/a.txt",
      versionPath: ".ecs-versions/a.txt",
      size: 3,
      validator: null,
      reason: "replaced" as const,
      createdAt: 1_000,
      runId: "run-1",
    };
    await expect(
      env.DB.prepare(
        `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, reason, created_at, run_id)
         VALUES (?, 'p', 'd', 'v', 1, 'moved', 1, 'r')`,
      )
        .bind(jobId)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    const first = await insertVersionStmt(env.DB, v).run();
    expect(first.meta.changes).toBe(1);
    const second = await insertVersionStmt(env.DB, { ...v, versionPath: ".ecs-versions/other", size: 99 }).run();
    expect(second.meta.changes).toBe(0);
    const rows = await env.DB.prepare("SELECT version_path, size FROM file_versions WHERE job_id = ?").bind(jobId).all();
    expect(rows.results).toEqual([{ version_path: ".ecs-versions/a.txt", size: 3 }]);
    // Another run, or another path, is a new row.
    await insertVersionStmt(env.DB, { ...v, runId: "run-2" }).run();
    await insertVersionStmt(env.DB, { ...v, path: "docs/b.txt" }).run();
    expect(await count(env.DB, "SELECT COUNT(*) AS n FROM file_versions WHERE job_id = ?", jobId)).toBe(3);
  });
});
