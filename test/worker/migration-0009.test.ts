// Migration 0009 (Plan 3C): oauth_states, oauth_tokens, gdoc_export_sizes and
// run_items.unsent_sealed, on a database with history migrated from 0008 (every row kept, the
// cascades from remotes in place, the CHECKs enforced).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

const count = async (sql: string, ...binds: unknown[]): Promise<number> =>
  (await db.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

const insertRemote = (id: string, type: string) =>
  db
    .prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?1, ?1, ?2, 'sealed', 'seed', 1, 1)`,
    )
    .bind(id, type)
    .run();

describe("migration 0009", () => {
  /** Each table with the key it is ordered by, so a snapshot compares row for row. */
  const KEYS: Record<string, string> = {
    remotes: "id",
    jobs: "id",
    runs: "id",
    run_items: "run_id, path",
    index_entries: "job_id, path",
    scan_queue: "run_id, dir",
  };
  const TABLES = Object.keys(KEYS);
  const SEEDED: Record<string, number> = { remotes: 2, jobs: 1, runs: 1, run_items: 3, index_entries: 1, scan_queue: 1 };
  const before0009 = env.TEST_MIGRATIONS.filter((m) => m.name < "0009");
  const through0009 = env.TEST_MIGRATIONS.filter((m) => m.name < "0010");
  const applied = async () =>
    (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
  const names = async (type: string) =>
    (await db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").bind(type).all<{ name: string }>())
      .results.map((r) => r.name);
  const snapshot = async () => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of TABLES) out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY ${KEYS[t]}`).all()).results;
    return out;
  };

  let appliedBefore: string[] = [];
  let tablesBefore: string[] = [];
  let before: Record<string, Record<string, unknown>[]> = {};
  let after: Record<string, Record<string, unknown>[]> = {};

  // One seeded scratch database for every test below: migrated to 0008, seeded with a remote, a
  // job, a run and its items, then 0009.
  beforeAll(async () => {
    await applyD1Migrations(db, before0009);
    appliedBefore = await applied();
    tablesBefore = await names("table");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m9-r1', 'drive', 'gdrive', 'v1.sealed-1/+=', 'alice@example.com', ?1, ?1 + 1),
                  ('m9-r2', 'dest s3', 's3', 'v1.sealed-2', 'bob@example.com', ?1 + 2, ?1 + 3)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
             created_at, updated_at)
           VALUES ('m9-job', 'backup', 'm9-r1', 'in', 'm9-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at)
           VALUES ('m9-run', 'm9-job', 'transferring', 'manual', 'seed', ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, parts_total,
             parts_done, part_in_flight, session_sealed, error, attempts, version_state)
           VALUES ('m9-run', 'a/done.txt', 100, ?1, '"etag-1"', 'copy', 'done', 'out/AAAA', 0, 0, NULL, NULL, NULL, 1, 'absent'),
                  ('m9-run', 'a/gone.txt', 0, NULL, NULL, 'delete', 'done', 'out/BBBB', 0, 0, NULL, NULL, NULL, 1, NULL),
                  ('m9-run', 'b/big.bin', 50, ?1 - 1, 'v2', 'copy', 'active', 'out/CCCC', 3, 1, 2,
                   'sealed-session', NULL, 2, NULL)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
           VALUES ('m9-job', 'a/done.txt', 100, ?1, '"etag-1"', 'out/AAAA', 164, 'm9-run', '0123456789abcdef')`,
        )
        .bind(now),
      db.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES ('m9-run', 'b', 'page-2')"),
    ]);

    before = await snapshot();
    await applyD1Migrations(db, through0009); // applies 0009 only: applied ones are skipped
    after = await snapshot();
  });

  it("0009 creates the three tables and keeps every existing row", async () => {
    // The scratch database started empty, or this test would compare 0009 against itself.
    expect(appliedBefore).toEqual(before0009.map((m) => m.name));
    expect(appliedBefore.at(-1)).toBe("0008_remote_types.sql");
    expect((await applied()).at(-1)).toBe("0009_oauth.sql");

    for (const t of ["oauth_states", "oauth_tokens", "gdoc_export_sizes"]) {
      expect(tablesBefore, t).not.toContain(t);
      expect(await names("table"), t).toContain(t);
    }
    expect(await names("index")).toContain("oauth_states_expires");

    for (const t of TABLES) {
      const expected = t === "run_items" ? before[t]!.map((r) => ({ ...r, unsent_sealed: null })) : before[t];
      expect(after[t], t).toEqual(expected); // every column, the sealed ones included
      expect(before[t]!.length, t).toBe(SEEDED[t]);
      expect(await count(`SELECT COUNT(*) AS n FROM ${t}`), t).toBe(SEEDED[t]);
    }
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("0009 adds run_items.unsent_sealed (NULL for every existing row)", async () => {
    expect(before.run_items!.every((r) => !Object.hasOwn(r, "unsent_sealed"))).toBe(true);
    expect(after.run_items!.map((r) => r.unsent_sealed)).toEqual([null, null, null]);
    expect(await count("SELECT COUNT(*) AS n FROM run_items WHERE unsent_sealed IS NOT NULL")).toBe(0);

    // The column takes a value and the old ones are untouched by the write.
    await db
      .prepare("UPDATE run_items SET unsent_sealed = 'sealed-carry' WHERE run_id = 'm9-run' AND path = 'b/big.bin'")
      .run();
    expect(
      await db
        .prepare("SELECT session_sealed, unsent_sealed FROM run_items WHERE run_id = 'm9-run' AND path = 'b/big.bin'")
        .first(),
    ).toEqual({ session_sealed: "sealed-session", unsent_sealed: "sealed-carry" });
  });

  it("oauth_states.provider and oauth_tokens.reconnect refuse other values", async () => {
    const insertState = (hash: string, provider: string) =>
      db
        .prepare(
          `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
           VALUES (?, ?, 'alice@example.com', 'sealed-draft', 1, 2)`,
        )
        .bind(hash, provider)
        .run();
    await insertState("m9-state-g", "gdrive");
    await insertState("m9-state-o", "onedrive");
    await expect(insertState("m9-state-x", "s3")).rejects.toThrow(/CHECK constraint failed/);
    await expect(insertState("m9-state-g", "gdrive")).rejects.toThrow(/UNIQUE constraint failed|PRIMARY KEY/);

    const insertToken = (remoteId: string, reconnect: string | null) =>
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
           VALUES (?, NULL, 0, ?, 1)`,
        )
        .bind(remoteId, reconnect)
        .run();
    await insertToken("m9-r1", null);
    for (const value of ["revoked", "client_rejected"]) {
      await db.prepare("UPDATE oauth_tokens SET reconnect = ? WHERE remote_id = 'm9-r1'").bind(value).run();
    }
    await expect(
      db.prepare("UPDATE oauth_tokens SET reconnect = 'expired' WHERE remote_id = 'm9-r1'").run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(insertToken("m9-r2", "later")).rejects.toThrow(/CHECK constraint failed/);
    // A token or an export size for a remote that does not exist is refused.
    await expect(insertToken("m9-nowhere", null)).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await expect(
      db
        .prepare(
          `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size)
           VALUES ('m9-nowhere', 'f', '2026-11-12T00:00:00.000Z', 1)`,
        )
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    await db.prepare("DELETE FROM oauth_tokens WHERE remote_id = 'm9-r1'").run();
  });

  it("deleting a remote deletes its oauth_tokens and gdoc_export_sizes rows", async () => {
    await insertRemote("m9-del", "gdrive");
    await insertRemote("m9-keep", "onedrive");
    const seed = (remoteId: string) => [
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
           VALUES (?, 'sealed-token', 5, NULL, 1)`,
        )
        .bind(remoteId),
      db
        .prepare(
          `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size)
           VALUES (?1, 'file-1', '2026-11-12T00:00:00.000Z', 10), (?1, 'file-2', '2026-11-12T00:00:01.000Z', 20)`,
        )
        .bind(remoteId),
    ];
    await db.batch([...seed("m9-del"), ...seed("m9-keep")]);

    await db.prepare("DELETE FROM remotes WHERE id = 'm9-del'").run();
    expect(await count("SELECT COUNT(*) AS n FROM oauth_tokens WHERE remote_id = 'm9-del'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM gdoc_export_sizes WHERE remote_id = 'm9-del'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_tokens WHERE remote_id = 'm9-keep'")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM gdoc_export_sizes WHERE remote_id = 'm9-keep'")).toBe(2);

    // A remote a job still uses is still protected (the jobs reference is unchanged).
    await expect(db.prepare("DELETE FROM remotes WHERE id = 'm9-r1'").run()).rejects.toThrow(
      /FOREIGN KEY constraint failed/,
    );
  });
});
