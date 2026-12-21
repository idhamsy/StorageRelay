// Migration 0019 (plan 2026-12-02 "fewer D1 writes", Task 2): index_entries.seen_run_id and
// fold, the partial index index_entries_fold, runs.files_unchanged and runs.bytes_unchanged. On a
// database seeded at 0018: every existing row and value is kept, the new columns are NULL / 0,
// only the two tables' SQL changes and one index is added (nothing rebuilt, nothing dropped); the
// statements the Worker of `main` writes index_entries and runs with today (copied here as they
// are) still succeed and leave the new columns NULL / 0; the fold index is empty and usable.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;
const ACTIVE = "'queued', 'scanning', 'planning', 'transferring', 'finalizing', 'cancelling'";
const TERMINAL = "'succeeded', 'succeeded_with_errors', 'failed', 'cancelled'";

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

const rowsOf = async (table: string, order: string) =>
  (await db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all<Record<string, unknown>>()).results;

describe("migration 0019", () => {
  it("0019 adds index_entries.seen_run_id and fold, index_entries_fold, runs.files_unchanged and bytes_unchanged; keeps every row; rebuilds nothing; today's writes still succeed", async () => {
    const through0018 = env.TEST_MIGRATIONS.filter((m) => m.name < "0019");
    const through0019 = env.TEST_MIGRATIONS.filter((m) => m.name < "0020");
    await applyD1Migrations(db, through0018);
    // The scratch database started empty, or this test would compare 0019 against itself.
    expect((await applied()).at(-1)).toBe("0018_remote_type_dropbox.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m19-r1', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m19-r2', 'dst', 'webdav', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
             created_by, created_at, updated_at)
           VALUES ('m19-job', 'job', 'm19-r1', 'in', 'm19-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, files_total, files_done, files_skipped, files_failed, bytes_total,
             bytes_done, error, triggered_by, created_by, created_at, started_at, ended_at, files_deleted, warning,
             mirror_state, mirror_pending, kind)
           VALUES ('m19-run-1', 'm19-job', 'succeeded', 3, 1, 2, 0, 300, 300, NULL, 'schedule', 'scheduler', ?1, ?1, ?1 + 9,
                   1, 'a note', 'go', NULL, 'transfer'),
                  ('m19-run-2', 'm19-job', 'transferring', 5, 2, 1, 1, 500, 120, NULL, 'manual', 'alice@example.com',
                   ?1 + 10, ?1 + 11, NULL, 0, NULL, NULL, NULL, 'transfer')`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, repair)
           VALUES ('m19-job', 'a.txt', 10, ?1, 'etag-a', 'out/a.txt', 74, 'm19-run-1', 'abcdef0123456789', 0),
                  ('m19-job', 'b/c.txt', 20, NULL, NULL, 'out/b/c.txt', 84, 'm19-run-1', NULL, 1)`,
        )
        .bind(now),
    ]);
    const entriesBefore = await rowsOf("index_entries", "path");
    const runsBefore = await rowsOf("runs", "id");
    const schemaBefore = await schema();
    expect(entriesBefore).toHaveLength(2);
    expect(runsBefore).toHaveLength(2);

    await applyD1Migrations(db, through0019); // applies 0019 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0019_seen_and_fold.sql");

    // Every row: every other column unchanged; the new ones NULL or 0.
    expect(await rowsOf("index_entries", "path")).toEqual(entriesBefore.map((r) => ({ ...r, seen_run_id: null, fold: null })));
    expect(await rowsOf("runs", "id")).toEqual(runsBefore.map((r) => ({ ...r, files_unchanged: 0, bytes_unchanged: 0 })));

    // Only the two tables' SQL changed, and index_entries_fold was added; nothing dropped or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).sort()).toEqual([...Object.keys(schemaBefore), "index index_entries_fold"].sort());
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table index_entries") expect(schemaAfter[name], name).toMatch(/seen_run_id TEXT.*fold TEXT/s);
      else if (name === "table runs") expect(schemaAfter[name], name).toMatch(/files_unchanged INTEGER NOT NULL DEFAULT 0.*bytes_unchanged INTEGER NOT NULL DEFAULT 0/s);
      else expect(schemaAfter[name], name).toBe(sql);
    }
    expect(schemaAfter["index index_entries_fold"]).toMatch(/ON index_entries\s*\(\s*job_id\s*,\s*fold\s*\)\s*WHERE fold IS NOT NULL/);

    // The writes of the Worker of `main` (copied as they are): a run inserted, moved and counted;
    // an index entry inserted and replaced (upsertEntryStmt), and one inserted under a claim
    // (claimedEntryStmt); a repair flag set; an entry deleted.
    // The job's active run ends (setStatusStmt's shape is below), then a new one is inserted (createRun).
    await db.prepare(`UPDATE runs SET status = 'succeeded', ended_at = ? WHERE id = 'm19-run-2'`).bind(now + 19).run();
    await db
      .prepare(
        `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, kind, verify_mode, verify_state)
         VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)`,
      )
      .bind("m19-run-3", "m19-job", "manual", "alice@example.com", now + 20, "transfer", null, null)
      .run();
    const moved = await db
      .prepare(
        `UPDATE runs SET status = ?2,
           started_at = CASE WHEN started_at IS NULL AND ?6 THEN ?3 ELSE started_at END,
           ended_at = CASE WHEN ?4 THEN COALESCE(ended_at, ?3) ELSE ended_at END,
           error = COALESCE(?5, error)
         WHERE id = ?1 AND status NOT IN (${TERMINAL})
           AND (status <> 'cancelling' OR (?4 AND NOT ?8))
           AND (?7 IS NULL OR CASE status WHEN 'queued' THEN 0 WHEN 'scanning' THEN 1 WHEN 'planning' THEN 2
             WHEN 'transferring' THEN 3 WHEN 'finalizing' THEN 4 ELSE 99 END <= ?7)`,
      )
      .bind("m19-run-3", "scanning", now + 21, 0, null, 1, 1, 0)
      .run();
    expect(moved.meta.changes).toBe(1);
    const counted = await db
      .prepare(`UPDATE runs SET files_total = files_total + ?2, bytes_total = bytes_total + ?3 WHERE id = ?1 AND status IN (${ACTIVE})`)
      .bind("m19-run-3", 2, 30)
      .run();
    expect(counted.meta.changes).toBe(1);
    const upsert = db.prepare(
      `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (job_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
         validator = excluded.validator, dst_path = excluded.dst_path, dst_size = excluded.dst_size,
         last_run_id = excluded.last_run_id, key_id = excluded.key_id, repair = 0`,
    );
    await upsert.bind("m19-job", "new.txt", 5, now, null, "out/new.txt", 69, "m19-run-3", null).run();
    await upsert.bind("m19-job", "a.txt", 11, now + 1, "etag-a2", "out/a.txt", 75, "m19-run-3", "abcdef0123456789").run();
    await db.prepare("INSERT INTO run_items (run_id, path, size, action, status, claim) VALUES ('m19-run-3', 'claimed.txt', 7, 'copy', 'active', 'c1')").run();
    const claimed = await db
      .prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
         WHERE EXISTS (SELECT 1 FROM run_items WHERE run_id = ?10 AND path = ?2 AND status = 'active' AND claim = ?11)
         ON CONFLICT (job_id, path) DO UPDATE SET size = excluded.size, mtime = excluded.mtime,
           validator = excluded.validator, dst_path = excluded.dst_path, dst_size = excluded.dst_size,
           last_run_id = excluded.last_run_id, key_id = excluded.key_id, repair = 0`,
      )
      .bind("m19-job", "claimed.txt", 7, now, null, "out/claimed.txt", 71, "m19-run-3", null, "m19-run-3", "c1")
      .run();
    expect(claimed.meta.changes).toBe(1);
    await db.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path IN (SELECT value FROM json_each(?)) AND repair = 0").bind("m19-job", '["new.txt"]').run();
    await db.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ?").bind("m19-job", "b/c.txt").run();

    expect(
      (await db.prepare("SELECT path, size, repair, seen_run_id, fold FROM index_entries ORDER BY path").all()).results,
    ).toEqual([
      { path: "a.txt", size: 11, repair: 0, seen_run_id: null, fold: null },
      { path: "claimed.txt", size: 7, repair: 0, seen_run_id: null, fold: null },
      { path: "new.txt", size: 5, repair: 1, seen_run_id: null, fold: null },
    ]);
    expect(
      await db.prepare("SELECT status, files_total, bytes_total, files_unchanged, bytes_unchanged FROM runs WHERE id = 'm19-run-3'").first(),
    ).toEqual({ status: "scanning", files_total: 2, bytes_total: 30, files_unchanged: 0, bytes_unchanged: 0 });

    // The partial fold index holds nothing yet and serves a lookup by (job_id, fold).
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM index_entries INDEXED BY index_entries_fold WHERE job_id = ? AND fold IS NOT NULL AND fold = ?")
        .bind("m19-job", "a.txt")
        .first<number>("n"),
    ).toBe(0);
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
