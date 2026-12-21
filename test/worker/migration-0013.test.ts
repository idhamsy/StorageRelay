// Migration 0013 (audit fix wave, C2 M-1): run_items.claim, on a database with run items migrated
// from 0012 (every row kept, the new column NULL, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0013", () => {
  it("0013 adds run_items.claim, NULL for existing rows, and rebuilds nothing", async () => {
    const through0012 = env.TEST_MIGRATIONS.filter((m) => m.name < "0013");
    const through0013 = env.TEST_MIGRATIONS.filter((m) => m.name < "0014");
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
    const items = async () =>
      (await db.prepare("SELECT * FROM run_items ORDER BY run_id, path").all<Record<string, unknown>>()).results;

    await applyD1Migrations(db, through0012);
    // The scratch database started empty, or this test would compare 0013 against itself.
    expect((await applied()).at(-1)).toBe("0012_export_size_seen.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m13-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m13-r2', 'dst', 'webdav', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
             created_at, updated_at)
           VALUES ('m13-job', 'backup', 'm13-r1', 'in', 'm13-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at)
           VALUES ('m13-run', 'm13-job', 'transferring', 'manual', 'seed', ?1)`,
        )
        .bind(now),
      // An item a batch of the previous version claimed (its temp carries the run-id name), a
      // finished one, and a pending one.
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, error, attempts)
           VALUES ('m13-run', 'a/active.bin', 100, ?1, '"etag-1"', 'copy', 'active', 'out/a/active.bin', NULL, 0),
                  ('m13-run', 'b/done.txt', 5, ?1, NULL, 'copy', 'done', 'out/b/done.txt', NULL, 0),
                  ('m13-run', 'c/pending.txt', 7, NULL, NULL, 'copy', 'pending', 'out/c/pending.txt', NULL, 0)`,
        )
        .bind(now),
    ]);
    const before = await items();
    const schemaBefore = await schema();
    expect(before).toHaveLength(3);
    expect(before.every((r) => !Object.hasOwn(r, "claim"))).toBe(true);

    await applyD1Migrations(db, through0013); // applies 0013 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0013_item_claim.sql");

    // Every row: every other column unchanged, claim NULL.
    const after = await items();
    expect(after).toHaveLength(3);
    expect(after).toEqual(before.map((r) => ({ ...r, claim: null })));
    // Only run_items' SQL changed (the added column); no table or index was added or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter)).toEqual(Object.keys(schemaBefore));
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table run_items") expect(schemaAfter[name], name).toMatch(/claim TEXT/);
      else expect(schemaAfter[name], name).toBe(sql);
    }
    // A row written without the column (code older than 0013) gets NULL: never claimed.
    await db
      .prepare(
        `INSERT INTO run_items (run_id, path, size, action, status, dst_path)
         VALUES ('m13-run', 'd/new.txt', 1, 'copy', 'pending', 'out/d/new.txt')`,
      )
      .run();
    expect(await db.prepare("SELECT claim FROM run_items WHERE path = 'd/new.txt'").first()).toEqual({ claim: null });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
