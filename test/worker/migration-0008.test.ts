// Migration 0008 (Plan 3B): remotes rebuilt so type accepts sftp, gdrive and onedrive, and
// (Review Focus 7) a database with jobs, runs and index entries migrated from 0007 keeps every
// row and every reference, with foreign keys still enforced afterwards.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const insertRemote = (db: D1Database, id: string, name: string, type: string) =>
  db
    .prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'sealed', 'seed', 1, 1)`,
    )
    .bind(id, name, type)
    .run();

const count = async (db: D1Database, table: string): Promise<number> =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

describe("migration 0008", () => {
  // On the fully migrated database. Its refusal of an unknown type is checked below, on the
  // database migrated through 0008 only: migration 0018 dropped the CHECK on type (the registry
  // validates a type, test/worker/migration-0018.test.ts).
  it("remotes accepts sftp, gdrive and onedrive", async () => {
    for (const type of ["s3", "webdav", "sftp", "gdrive", "onedrive"]) {
      await insertRemote(env.DB, `m8-type-${type}`, `m8 ${type}`, type);
    }
    const { results } = await env.DB.prepare("SELECT type FROM remotes WHERE id LIKE 'm8-type-%' ORDER BY type").all<{
      type: string;
    }>();
    expect(results.map((r) => r.type)).toEqual(["gdrive", "onedrive", "s3", "sftp", "webdav"]);
  });

  it("the rebuilt table keeps the primary key and the unique name", async () => {
    await insertRemote(env.DB, "m8-key", "m8 unique name", "sftp");
    await expect(insertRemote(env.DB, "m8-key", "m8 another name", "s3")).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insertRemote(env.DB, "m8-key-2", "m8 unique name", "s3")).rejects.toThrow(/UNIQUE constraint failed/);
    expect(
      (await env.DB.prepare("SELECT id, name, type FROM remotes WHERE id LIKE 'm8-key%'").all()).results,
    ).toEqual([{ id: "m8-key", name: "m8 unique name", type: "sftp" }]);
  });

  describe("a database with history migrated from 0007", () => {
    const db = env.MIGRATION_DB;
    /** Each table with the key it is ordered by, so a snapshot compares row for row. */
    const KEYS: Record<string, string> = {
      remotes: "id",
      jobs: "id",
      runs: "id",
      run_items: "run_id, path",
      index_entries: "job_id, path",
      file_versions: "id",
      scan_queue: "run_id, dir",
    };
    const TABLES = ["remotes", "jobs", "runs", "run_items", "index_entries", "file_versions", "scan_queue"];
    const SEEDED: Record<string, number> = {
      remotes: 3,
      jobs: 2,
      runs: 2,
      run_items: 3,
      index_entries: 2,
      file_versions: 1,
      scan_queue: 2,
    };
    const before0008 = env.TEST_MIGRATIONS.filter((m) => m.name < "0008");
    const applied = async () =>
      (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
    const names = async (type: string) =>
      (await db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").bind(type).all<{ name: string }>())
        .results.map((r) => r.name);
    const snapshot = async () => {
      const out: Record<string, unknown[]> = {};
      for (const t of TABLES) out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY ${KEYS[t]}`).all()).results;
      return out;
    };

    let appliedBefore: string[] = [];
    let sftpBefore0008 = "";
    let before: Record<string, unknown[]> = {};
    let after: Record<string, unknown[]> = {};

    // One seeded database for the tests below (the preservation test first, the foreign-key test,
    // which deletes rows, last). applyD1Migrations runs each migration's statements as one
    // db.batch, one transaction (@cloudflare/vitest-plugin, test-internal.mjs), so the deferred
    // foreign keys of 0008 are checked once, at its commit, as in a deploy.
    beforeAll(async () => {
      await applyD1Migrations(db, before0008);
      appliedBefore = await applied();

      const now = 1_800_000_000_000;
      await db.batch([
        db
          .prepare(
            `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
             VALUES ('m8-r1', 'source s3', 's3', 'v1.sealed-1/+=', 'alice@example.com', ?1, ?1 + 1),
                    ('m8-r2', 'dest dav', 'webdav', 'v1.sealed-2 ''quoted''', 'bob@example.com', ?1 + 2, ?1 + 3),
                    ('m8-r3', 'ünïcødé 日本語', 's3', 'v1.sealed-3', 'alice@example.com', ?1 + 4, ?1 + 5)`,
          )
          .bind(now),
        // m8-job-1: r1 → r2; m8-job-2: r3 → r1. Together they use all three remotes.
        db
          .prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
               encrypt_names, include_glob, exclude_glob, concurrency, part_size_mib, strict, created_by,
               created_at, updated_at, schedule_cron, schedule_tz, enabled, last_scheduled_key, mirror,
               keep_versions, keep_version_days)
             VALUES ('m8-job-1', 'backup', 'm8-r1', 'in', 'm8-r2', 'out', 'encrypt', 'backup',
               1, '*.txt', NULL, 3, 64, 1, 'alice@example.com', ?1, ?1, '0 3 * * *', 'Europe/Amsterdam', 1,
               '2027-01-15T03:00', 1, 5, 30),
                    ('m8-job-2', 'migrate', 'm8-r3', '', 'm8-r1', 'copy', 'plain', 'migrate',
               0, NULL, '*.tmp', 2, 256, 0, 'bob@example.com', ?1 + 1, ?1 + 2, NULL, NULL, 0,
               NULL, 0, 0, NULL)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO runs (id, job_id, workflow_instance_id, status, files_total, files_done, files_skipped,
               files_failed, bytes_total, bytes_done, error, triggered_by, created_by, created_at, started_at, ended_at,
               files_deleted, warning, allow_large_delete, mirror_state, mirror_pending, allow_delete_max)
             VALUES ('m8-run-1', 'm8-job-1', 'wf-1', 'succeeded_with_errors', 3, 1, 1, 1, 300, 100, NULL,
               'schedule', 'scheduler', ?1, ?1 + 10, ?1 + 20, 2, 'skipped 1 links or special files', 1,
               'skipped:too_many', 7, 7),
                    ('m8-run-2', 'm8-job-2', 'wf-2', 'transferring', 1, 0, 0, 0, 50, 10, NULL,
               'manual', 'bob@example.com', ?1 + 30, ?1 + 31, NULL, 0, NULL, 0, NULL, NULL, NULL)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, parts_total,
               parts_done, part_in_flight, session_sealed, error, attempts, version_state)
             VALUES ('m8-run-1', 'a/done.txt', 100, ?1, '"etag-1"', 'copy', 'done', 'out/AAAA', 0, 0, NULL, NULL, NULL, 1, 'absent'),
                    ('m8-run-1', 'a/gone.txt', 0, NULL, NULL, 'delete', 'done', 'out/BBBB', 0, 0, NULL, NULL, NULL, 1, NULL),
                    ('m8-run-2', 'b/big.bin', 50, ?1 - 1, 'v2', 'copy', 'active', 'copy/big.bin', 3, 1, 2,
                     'sealed-session', NULL, 2, NULL)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
             VALUES ('m8-job-1', 'a/done.txt', 100, ?1, '"etag-1"', 'out/AAAA', 164, 'm8-run-1', '0123456789abcdef'),
                    ('m8-job-2', 'b/old.txt', 9, NULL, NULL, 'copy/old.txt', 9, 'm8-run-2', NULL)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, validator, reason, created_at,
               run_id, expired)
             VALUES ('m8-job-1', 'a/gone.txt', 'out/BBBB', '.ecs-versions/BBBB', 12, 'v0', 'deleted', ?1, 'm8-run-1', 0)`,
          )
          .bind(now),
        db.prepare(
          `INSERT INTO scan_queue (run_id, dir, cursor)
           VALUES ('m8-run-2', '', char(0) || 'done'), ('m8-run-2', 'b', 'page-2')`,
        ),
      ]);
      // A remote of type sftp is refused before 0008: the database really is at 0007.
      sftpBefore0008 = await insertRemote(db, "m8-early", "early", "sftp").then(
        () => "accepted",
        (e: unknown) => String(e),
      );

      before = await snapshot();
      // Applies 0008 only (applied ones are skipped): this test pins its own window, so a later
      // migration (0009 added run_items.unsent_sealed) cannot change what it checks.
      await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0009"));
      after = await snapshot();
    });

    it("a database with remotes, jobs, runs and index entries migrated from 0007 keeps every row and every reference", async () => {
      // The scratch database started empty, or this test would compare 0008 against itself.
      expect(before0008.map((m) => m.name)).toEqual([
        "0001_init.sql",
        "0002_run_items_status_path.sql",
        "0003_scan_queue_pending.sql",
        "0004_schedules.sql",
        "0005_index_key_id.sql",
        "0006_retention.sql",
        "0007_mirror_versions.sql",
      ]);
      expect(appliedBefore).toEqual(before0008.map((m) => m.name));
      expect(sftpBefore0008).toMatch(/CHECK constraint failed/);
      expect((await applied()).at(-1)).toBe("0008_remote_types.sql");

      for (const t of TABLES) expect(after[t], t).toEqual(before[t]); // every column, config_sealed included
      // The cascades from jobs did not fire: the counts are the seeded ones, not zero.
      for (const t of TABLES) {
        expect(before[t]!.length, t).toBe(SEEDED[t]);
        expect(await count(db, t), t).toBe(SEEDED[t]);
      }
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
      expect(await names("table")).not.toContain("remotes_0008");

      // The rebuilt table takes the new types, and still refuses an unknown one.
      await insertRemote(db, "m8-late", "late", "sftp");
      await db.prepare("DELETE FROM remotes WHERE id = 'm8-late'").run();
      await expect(insertRemote(db, "m8-late-ftp", "late ftp", "ftp")).rejects.toThrow(/CHECK constraint failed/);
    });

    it("foreign keys still hold after the rebuild", async () => {
      await expect(db.prepare("DELETE FROM remotes WHERE id = 'm8-r1'").run()).rejects.toThrow(
        /FOREIGN KEY constraint failed/,
      );
      await expect(
        db
          .prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
               created_at, updated_at)
             VALUES ('m8-job-x', 'x', 'm8-nowhere', 'in', 'm8-r2', 'out', 'plain', 'backup', 'seed', 1, 1)`,
          )
          .run(),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);

      // m8-job-2 (r3 → r1) goes, then r3; r1 is still held by m8-job-1.
      await db.prepare("DELETE FROM jobs WHERE id = 'm8-job-2'").run();
      await db.prepare("DELETE FROM remotes WHERE id = 'm8-r3'").run();
      await expect(db.prepare("DELETE FROM remotes WHERE id = 'm8-r1'").run()).rejects.toThrow(
        /FOREIGN KEY constraint failed/,
      );
      // m8-job-1 (r1 → r2) goes, then both its remotes.
      await db.prepare("DELETE FROM jobs WHERE id = 'm8-job-1'").run();
      await db.prepare("DELETE FROM remotes WHERE id IN ('m8-r1', 'm8-r2')").run();
      expect(await count(db, "remotes")).toBe(0);
      expect(await count(db, "jobs")).toBe(0);
    });
  });
});
