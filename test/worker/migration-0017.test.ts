// Migration 0017 (email notifications v1, owner ruling 2026-11-27): jobs.notify_success_at, on a
// database with two jobs migrated from 0016, one with the switch on and one with it off: the one
// with the switch on gets its updated_at, the other NULL; every other row and value kept, nothing
// rebuilt; a row written without the column (an older Worker) gets NULL.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0017", () => {
  it("0017 adds jobs.notify_success_at, backfills it with updated_at where the switch is on (NULL elsewhere), keeps every row and value, and rebuilds nothing", async () => {
    const through0016 = env.TEST_MIGRATIONS.filter((m) => m.name < "0017");
    const through0017 = env.TEST_MIGRATIONS.filter((m) => m.name < "0018");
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

    await applyD1Migrations(db, through0016);
    // The scratch database started empty, or this test would compare 0017 against itself.
    expect((await applied()).at(-1)).toBe("0016_notifications.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m17-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m17-r2', 'dst', 's3', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      // The switch on (saved at now + 5 min), and off; a skip note on the first, to see it kept.
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
             encrypt_names, include_glob, exclude_glob, concurrency, part_size_mib, strict, created_by,
             created_at, updated_at, schedule_cron, schedule_tz, enabled, last_scheduled_key, mirror,
             keep_versions, keep_version_days, notify_success, skip_count, skip_at, skip_reason, skip_run_id)
           VALUES ('m17-job-1', 'on', 'm17-r1', 'in', 'm17-r2', 'out', 'encrypt', 'backup',
             1, NULL, NULL, 3, 64, 1, 'seed', ?1, ?1 + 300000, '0 3 * * *', 'UTC', 1, '2027-01-15T03:00', 0, 5, 30,
             1, 2, ?1 + 60000, 'active', 'm17-run'),
                  ('m17-job-2', 'off', 'm17-r2', '', 'm17-r1', 'copy', 'plain', 'migrate',
             0, NULL, '*.tmp', 2, 256, 0, 'seed', ?1 + 1, ?1 + 2, NULL, NULL, 0, NULL, 0, 0, NULL,
             0, 0, NULL, NULL, NULL)`,
        )
        .bind(now),
    ]);
    const jobsBefore = await jobs();
    const schemaBefore = await schema();
    expect(jobsBefore).toHaveLength(2);
    expect(jobsBefore.every((r) => !Object.hasOwn(r, "notify_success_at"))).toBe(true);

    await applyD1Migrations(db, through0017); // applies 0017 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0017_notify_success_at.sql");

    // Every job: every other column unchanged; the switch's time is the last save where it is on.
    expect(await jobs()).toEqual(
      jobsBefore.map((r) => ({ ...r, notify_success_at: r["notify_success"] === 1 ? now + 300_000 : null })),
    );

    // Only jobs' SQL changed (the added column); nothing was added, dropped or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).sort()).toEqual(Object.keys(schemaBefore).sort());
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table jobs") expect(schemaAfter[name], name).toMatch(/notify_success_at INTEGER/);
      else expect(schemaAfter[name], name).toBe(sql);
    }

    // A row written without the column (a Worker older than 0017), the switch on or not: NULL.
    await db
      .prepare(
        `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
           created_by, created_at, updated_at, notify_success)
         VALUES ('m17-job-3', 'older worker', 'm17-r1', 'a', 'm17-r2', 'b', 'plain', 'backup', 'seed', ?1, ?1, 1)`,
      )
      .bind(now)
      .run();
    expect(await db.prepare("SELECT notify_success, notify_success_at FROM jobs WHERE id = 'm17-job-3'").first()).toEqual({
      notify_success: 1,
      notify_success_at: null,
    });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
