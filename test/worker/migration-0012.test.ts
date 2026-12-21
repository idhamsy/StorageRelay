// Migration 0012 (pre-release): gdoc_export_sizes.seen_at, on a database with export sizes
// migrated from 0011 (every row kept and stamped with the migration time, one index added,
// nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0012", () => {
  it("migration 0012 adds gdoc_export_sizes.seen_at, stamps existing rows with the migration time, adds one index and rebuilds nothing", async () => {
    const through0011 = env.TEST_MIGRATIONS.filter((m) => m.name < "0012");
    const through0012 = env.TEST_MIGRATIONS.filter((m) => m.name < "0013");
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
    const sizes = async () =>
      (await db.prepare("SELECT * FROM gdoc_export_sizes ORDER BY remote_id, file_id").all<Record<string, unknown>>())
        .results;

    await applyD1Migrations(db, through0011);
    // The scratch database started empty, or this test would compare 0012 against itself.
    expect((await applied()).at(-1)).toBe("0011_index_repair.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m12-r1', 'drive', 'gdrive', 'v1.sealed-1', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db.prepare(
        `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size)
         VALUES ('m12-r1', 'doc-1', '2026-11-12T00:00:00.000Z', 1234),
                ('m12-r1', 'doc-2', '2026-11-12T00:00:01.000Z', 5678)`,
      ),
    ]);
    const before = await sizes();
    const schemaBefore = await schema();
    expect(before).toHaveLength(2);
    expect(before.every((r) => !Object.hasOwn(r, "seen_at"))).toBe(true);

    await applyD1Migrations(db, through0012); // applies 0012 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0012_export_size_seen.sql");

    // Both rows: every other column unchanged, seen_at the migration time (whole seconds, in ms).
    const after = await sizes();
    expect(after).toEqual(before.map((r) => ({ ...r, seen_at: expect.any(Number) })));
    for (const r of after) {
      const seenAt = r.seen_at as number;
      expect(seenAt % 1000).toBe(0);
      expect(Math.abs(seenAt - Date.now())).toBeLessThan(60_000);
    }

    // Only gdoc_export_sizes' SQL changed (the added column) and one index is new; no other table
    // or index was rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).filter((k) => !Object.hasOwn(schemaBefore, k))).toEqual(["index gdoc_export_sizes_seen"]);
    expect(Object.keys(schemaAfter)).toHaveLength(Object.keys(schemaBefore).length + 1);
    expect(schemaAfter["index gdoc_export_sizes_seen"]).toMatch(/ON gdoc_export_sizes\s*\(\s*seen_at\s*\)/);
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table gdoc_export_sizes") {
        expect(schemaAfter[name], name).toMatch(/seen_at INTEGER NOT NULL DEFAULT 0/);
        expect(schemaAfter[name], name).toMatch(/WITHOUT ROWID/);
      } else expect(schemaAfter[name], name).toBe(sql);
    }
    // A row written without the column (code older than 0012) gets 0: the next sweep deletes it,
    // and the document is exported once more.
    await db
      .prepare(
        `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size)
         VALUES ('m12-r1', 'doc-3', '2026-11-12T00:00:02.000Z', 1)`,
      )
      .run();
    expect(await db.prepare("SELECT seen_at FROM gdoc_export_sizes WHERE file_id = 'doc-3'").first()).toEqual({ seen_at: 0 });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
