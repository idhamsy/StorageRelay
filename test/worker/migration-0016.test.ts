// Migration 0016 (email notifications v1, Task 3): the app_settings and notifications tables, their
// index, and six jobs columns for Tasks 5, 8 and 8b, on a database with two jobs migrated from 0015
// (every row and value kept, the new columns at their defaults, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0016", () => {
  it("0016 adds app_settings, notifications and its index, and six jobs columns at their defaults; keeps every row and value; rebuilds nothing", async () => {
    const through0015 = env.TEST_MIGRATIONS.filter((m) => m.name < "0016");
    const through0016 = env.TEST_MIGRATIONS.filter((m) => m.name < "0017");
    const applied = async () =>
      (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
    /** Every object's SQL by type and name (tables, indexes), as sqlite_master holds it. */
    const schema = async () =>
      Object.fromEntries(
        (
          await db
            .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
            .all<{ type: string; name: string; sql: string | null }>()
        ).results.map((r) => [`${r.type} ${r.name}`, r.sql]),
      );
    const jobs = async () => (await db.prepare("SELECT * FROM jobs ORDER BY id").all<Record<string, unknown>>()).results;

    await applyD1Migrations(db, through0015);
    // The scratch database started empty, or this test would compare 0016 against itself.
    expect((await applied()).at(-1)).toBe("0015_token_expiry.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m16-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m16-r2', 'dst', 's3', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
             encrypt_names, include_glob, exclude_glob, concurrency, part_size_mib, strict, created_by,
             created_at, updated_at, schedule_cron, schedule_tz, enabled, last_scheduled_key, mirror,
             keep_versions, keep_version_days)
           VALUES ('m16-job-1', 'backup', 'm16-r1', 'in', 'm16-r2', 'out', 'encrypt', 'backup',
             1, '*.txt', NULL, 3, 64, 1, 'seed', ?1, ?1, '0 3 * * *', 'UTC', 1, '2027-01-15T03:00', 1, 5, 30),
                  ('m16-job-2', 'migrate', 'm16-r2', '', 'm16-r1', 'copy', 'plain', 'migrate',
             0, NULL, '*.tmp', 2, 256, 0, 'seed', ?1 + 1, ?1 + 2, NULL, NULL, 0, NULL, 0, 0, NULL)`,
        )
        .bind(now),
    ]);
    const jobsBefore = await jobs();
    const schemaBefore = await schema();
    expect(jobsBefore).toHaveLength(2);
    expect(jobsBefore.every((r) => !Object.hasOwn(r, "notify_success") && !Object.hasOwn(r, "skip_count"))).toBe(true);
    expect(Object.keys(schemaBefore)).not.toContain("table app_settings");
    expect(Object.keys(schemaBefore)).not.toContain("table notifications");

    await applyD1Migrations(db, through0016); // applies 0016 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0016_notifications.sql");

    // Every job: every other column unchanged, the six new ones at their defaults.
    expect(await jobs()).toEqual(
      jobsBefore.map((r) => ({
        ...r,
        notify_success: 0,
        skip_count: 0,
        skip_at: null,
        skip_run_id: null,
        skip_reason: null,
        skip_remote_id: null,
      })),
    );

    // Only jobs' SQL changed (the added columns); the two tables and the index are new; nothing
    // else was added, dropped or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).sort()).toEqual(
      [...Object.keys(schemaBefore), "table app_settings", "table notifications", "index notifications_due"].sort(),
    );
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table jobs") {
        for (const col of ["notify_success", "skip_count", "skip_at", "skip_run_id", "skip_reason", "skip_remote_id"]) {
          expect(schemaAfter[name], col).toContain(col);
        }
      } else expect(schemaAfter[name], name).toBe(sql);
    }
    expect(schemaAfter["index notifications_due"]).toMatch(/ON notifications\s*\(\s*status\s*,\s*next_try_at\s*\)/);

    // app_settings: one row per key.
    await db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('notify.to', 'you@example.com', ?1)").bind(now).run();
    await expect(
      db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('notify.to', 'other@example.com', ?1)").bind(now).run(),
    ).rejects.toThrow(/UNIQUE|PRIMARY KEY/);

    // notifications: defaults, one row per dedupe_key, a status from its list only, any kind.
    const insert = (key: string, kind: string, status?: string) =>
      status === undefined
        ? db
            .prepare("INSERT INTO notifications (dedupe_key, kind, job_id, detail, created_at, next_try_at) VALUES (?1, ?2, 'm16-job-1', 'failed', ?3, ?3)")
            .bind(key, kind, now)
            .run()
        : db
            .prepare("INSERT INTO notifications (dedupe_key, kind, status, created_at, next_try_at) VALUES (?1, ?2, ?3, ?4, ?4)")
            .bind(key, kind, status, now)
            .run();
    await insert("run:r1:failed", "run");
    expect(await db.prepare("SELECT * FROM notifications WHERE dedupe_key = 'run:r1:failed'").first()).toEqual({
      id: expect.any(Number),
      dedupe_key: "run:r1:failed",
      kind: "run",
      remote_id: null,
      job_id: "m16-job-1",
      run_id: null,
      detail: "failed",
      status: "pending",
      attempts: 0,
      created_at: now,
      next_try_at: now,
      sent_at: null,
      last_error: null,
    });
    await expect(insert("run:r1:failed", "run")).rejects.toThrow(/UNIQUE/);
    await expect(insert("run:r2:failed", "run", "queued")).rejects.toThrow(/CHECK/);
    for (const status of ["pending", "sent", "failed", "dropped"]) await insert(`status:${status}`, "run", status);
    // A kind this build does not know: accepted, since kind has no CHECK (the sender drops it).
    await insert("paused:j1", "paused");
    expect(await db.prepare("SELECT kind FROM notifications WHERE dedupe_key = 'paused:j1'").first()).toEqual({ kind: "paused" });
    // No foreign key: a row may name a job that does not exist.
    await db
      .prepare("INSERT INTO notifications (dedupe_key, kind, job_id, created_at, next_try_at) VALUES ('gone', 'run', 'no-such-job', ?1, ?1)")
      .bind(now)
      .run();
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
