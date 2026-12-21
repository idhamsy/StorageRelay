// Migration 0014 (name encoding, Task 7): runs.scan_empty_folders and runs.scan_temp_files, and
// run_items.fold with its partial index, on a database with runs and run items migrated from
// 0013 (every row kept, the counters 0, fold NULL, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0014", () => {
  it("0014 adds the two runs counters (0 for existing rows), run_items.fold (NULL) and its partial index, and rebuilds nothing", async () => {
    const through0013 = env.TEST_MIGRATIONS.filter((m) => m.name < "0014");
    const through0014 = env.TEST_MIGRATIONS.filter((m) => m.name < "0015");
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
    const runs = async () => (await db.prepare("SELECT * FROM runs ORDER BY id").all<Record<string, unknown>>()).results;
    const items = async () =>
      (await db.prepare("SELECT * FROM run_items ORDER BY run_id, path").all<Record<string, unknown>>()).results;

    await applyD1Migrations(db, through0013);
    // The scratch database started empty, or this test would compare 0014 against itself.
    expect((await applied()).at(-1)).toBe("0013_item_claim.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m14-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m14-r2', 'dst', 'webdav', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
             created_at, updated_at)
           VALUES ('m14-job', 'backup', 'm14-r1', 'in', 'm14-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      // A finished run with a scan warning, and an active one.
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, files_total, warning)
           VALUES ('m14-run-1', 'm14-job', 'succeeded', 'manual', 'seed', ?1, 2, 'skipped 1 links or special files'),
                  ('m14-run-2', 'm14-job', 'transferring', 'manual', 'seed', ?1, 1, NULL)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, error, attempts, claim)
           VALUES ('m14-run-1', 'a/done.txt', 5, ?1, NULL, 'copy', 'done', 'out/a/done.txt', NULL, 0, '0123abcd'),
                  ('m14-run-1', 'l', 0, NULL, NULL, 'skip', 'skipped', NULL, 'skipped: a link', 0, NULL),
                  ('m14-run-2', 'b/pending.txt', 7, NULL, NULL, 'copy', 'pending', 'out/b/pending.txt', NULL, 0, NULL)`,
        )
        .bind(now),
    ]);
    const runsBefore = await runs();
    const itemsBefore = await items();
    const schemaBefore = await schema();
    expect(runsBefore).toHaveLength(2);
    expect(itemsBefore).toHaveLength(3);
    expect(runsBefore.every((r) => !Object.hasOwn(r, "scan_empty_folders") && !Object.hasOwn(r, "scan_temp_files"))).toBe(true);
    expect(itemsBefore.every((r) => !Object.hasOwn(r, "fold"))).toBe(true);
    expect(schemaBefore["index run_items_fold"]).toBeUndefined();

    await applyD1Migrations(db, through0014); // applies 0014 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0014_scan_notes.sql");

    // Every row: every other column unchanged, the counters 0, fold NULL.
    expect(await runs()).toEqual(runsBefore.map((r) => ({ ...r, scan_empty_folders: 0, scan_temp_files: 0 })));
    expect(await items()).toEqual(itemsBefore.map((r) => ({ ...r, fold: null })));

    // runs' and run_items' SQL changed (the added columns) and one index was added; nothing else
    // was added, dropped or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).sort()).toEqual([...Object.keys(schemaBefore), "index run_items_fold"].sort());
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table runs") {
        expect(schemaAfter[name], name).toMatch(/scan_empty_folders INTEGER NOT NULL DEFAULT 0/);
        expect(schemaAfter[name], name).toMatch(/scan_temp_files INTEGER NOT NULL DEFAULT 0/);
      } else if (name === "table run_items") expect(schemaAfter[name], name).toMatch(/fold TEXT/);
      else expect(schemaAfter[name], name).toBe(sql);
    }
    expect(schemaAfter["index run_items_fold"]).toMatch(/ON run_items\(run_id, fold\) WHERE fold IS NOT NULL/);

    // Rows written without the columns (code older than 0014) get 0 and NULL.
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at)
           VALUES ('m14-run-3', 'm14-job', 'succeeded', 'manual', 'seed', ?1)`,
        )
        .bind(now),
      db.prepare(
        `INSERT INTO run_items (run_id, path, size, action, status, dst_path)
         VALUES ('m14-run-2', 'c/new.txt', 1, 'copy', 'pending', 'out/c/new.txt')`,
      ),
    ]);
    expect(await db.prepare("SELECT scan_empty_folders, scan_temp_files FROM runs WHERE id = 'm14-run-3'").first()).toEqual({
      scan_empty_folders: 0,
      scan_temp_files: 0,
    });
    expect(await db.prepare("SELECT fold FROM run_items WHERE path = 'c/new.txt'").first()).toEqual({ fold: null });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
