// Migration 0011 (preview fixes): index_entries.repair, on a database with index entries migrated
// from 0010 (every row kept, the new column 0, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0011", () => {
  it("migration 0011 adds index_entries.repair as 0 on every existing row and rebuilds nothing", async () => {
    const through0010 = env.TEST_MIGRATIONS.filter((m) => m.name < "0011");
    const through0011 = env.TEST_MIGRATIONS.filter((m) => m.name < "0012");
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
    const entries = async () =>
      (await db.prepare("SELECT * FROM index_entries ORDER BY job_id, path").all<Record<string, unknown>>()).results;

    await applyD1Migrations(db, through0010);
    // The scratch database started empty, or this test would compare 0011 against itself.
    expect((await applied()).at(-1)).toBe("0010_verify.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m11-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m11-r2', 'dst', 's3', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
             created_at, updated_at)
           VALUES ('m11-job', 'backup', 'm11-r1', 'in', 'm11-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at)
           VALUES ('m11-run', 'm11-job', 'succeeded', 'manual', 'seed', ?1, ?1 + 10)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
           VALUES ('m11-job', 'a/done.txt', 100, ?1, '"etag-1"', 'out/AAAA', 164, 'm11-run', '0123456789abcdef'),
                  ('m11-job', 'b/doc.docx', 1234, NULL, NULL, 'out/BBBB', 1298, 'm11-run', NULL)`,
        )
        .bind(now),
    ]);
    const before = await entries();
    const schemaBefore = await schema();
    expect(before).toHaveLength(2);
    expect(before.every((r) => !Object.hasOwn(r, "repair"))).toBe(true);

    await applyD1Migrations(db, through0011); // applies 0011 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0011_index_repair.sql");

    // Both rows: every other column unchanged, repair 0.
    expect(await entries()).toEqual(before.map((r) => ({ ...r, repair: 0 })));
    // Only index_entries' SQL changed (the added column); no other table or index was rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter)).toEqual(Object.keys(schemaBefore));
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table index_entries") expect(schemaAfter[name], name).toMatch(/repair INTEGER NOT NULL DEFAULT 0/);
      else expect(schemaAfter[name], name).toBe(sql);
    }
    // A row written without the column gets the default.
    await db
      .prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
         VALUES ('m11-job', 'c.txt', 1, NULL, NULL, 'out/CCCC', 65, 'm11-run', NULL)`,
      )
      .run();
    expect(await db.prepare("SELECT repair FROM index_entries WHERE path = 'c.txt'").first()).toEqual({ repair: 0 });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
