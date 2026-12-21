// Migration 0010 (Plan 3D): runs.kind / verify_mode / verify_state, verify_findings and two
// indexes, on a database with history migrated from 0009 (every row kept, the OAuth rows hanging
// on remotes untouched, the CHECKs enforced, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

const count = async (sql: string, ...binds: unknown[]): Promise<number> =>
  (await db.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

const insertRun = (id: string, jobId: string, status: string, createdAt: number) =>
  db
    .prepare(
      `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at)
       VALUES (?, ?, ?, 'manual', 'seed', ?)`,
    )
    .bind(id, jobId, status, createdAt)
    .run();

describe("migration 0010", () => {
  /** Each table with the key it is ordered by, so a snapshot compares row for row. */
  const KEYS: Record<string, string> = {
    remotes: "id",
    jobs: "id",
    runs: "id",
    run_items: "run_id, path",
    index_entries: "job_id, path",
    file_versions: "id",
    scan_queue: "run_id, dir",
    oauth_tokens: "remote_id",
    gdoc_export_sizes: "remote_id, file_id",
  };
  const TABLES = Object.keys(KEYS);
  const SEEDED: Record<string, number> = {
    remotes: 2,
    jobs: 1,
    runs: 2,
    run_items: 3,
    index_entries: 2,
    file_versions: 2,
    scan_queue: 1,
    oauth_tokens: 1,
    gdoc_export_sizes: 2,
  };
  const before0010 = env.TEST_MIGRATIONS.filter((m) => m.name < "0010");
  const through0010 = env.TEST_MIGRATIONS.filter((m) => m.name < "0011");
  const applied = async () =>
    (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);
  const names = async (type: string) =>
    (await db.prepare("SELECT name FROM sqlite_master WHERE type = ? ORDER BY name").bind(type).all<{ name: string }>())
      .results.map((r) => r.name);
  const tableSql = async (name: string) =>
    (await db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first<{ sql: string }>())
      ?.sql ?? null;
  const snapshot = async () => {
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const t of TABLES) out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY ${KEYS[t]}`).all()).results;
    return out;
  };

  let appliedBefore: string[] = [];
  let tablesBefore: string[] = [];
  let remotesSqlBefore: string | null = null;
  let tokensSqlBefore: string | null = null;
  let before: Record<string, Record<string, unknown>[]> = {};
  let after: Record<string, Record<string, unknown>[]> = {};

  // One seeded scratch database for every test below: migrated to 0009, seeded with an OAuth
  // remote (its token and export sizes), an S3 remote, a job, two runs with items, index entries
  // and versions, then 0010.
  beforeAll(async () => {
    await applyD1Migrations(db, before0010);
    appliedBefore = await applied();
    tablesBefore = await names("table");
    remotesSqlBefore = await tableSql("remotes");
    tokensSqlBefore = await tableSql("oauth_tokens");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m10-r1', 'drive', 'gdrive', 'v1.sealed-1/+=', 'alice@example.com', ?1, ?1 + 1),
                  ('m10-r2', 'dest s3', 's3', 'v1.sealed-2', 'bob@example.com', ?1 + 2, ?1 + 3)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
           VALUES ('m10-r1', 'sealed-token', ?1 + 3600000, NULL, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size)
           VALUES ('m10-r1', 'doc-1', '2026-11-12T00:00:00.000Z', 1234),
                  ('m10-r1', 'doc-2', '2026-11-12T00:00:01.000Z', 5678)`,
        ),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
             created_at, updated_at)
           VALUES ('m10-job', 'backup', 'm10-r1', 'in', 'm10-r2', 'out', 'encrypt', 'backup', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at, mirror_state)
           VALUES ('m10-run-a', 'm10-job', 'succeeded', 'schedule', 'scheduler', ?1, ?1 + 10, 'go'),
                  ('m10-run-b', 'm10-job', 'transferring', 'manual', 'seed', ?1 + 20, NULL, NULL)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, attempts)
           VALUES ('m10-run-a', 'a/done.txt', 100, ?1, '"etag-1"', 'copy', 'done', 'out/AAAA', 1),
                  ('m10-run-a', 'a/gone.txt', 0, NULL, NULL, 'delete', 'done', 'out/BBBB', 1),
                  ('m10-run-b', 'b/big.bin', 50, ?1 - 1, 'v2', 'copy', 'active', 'out/CCCC', 2)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
           VALUES ('m10-job', 'a/done.txt', 100, ?1, '"etag-1"', 'out/AAAA', 164, 'm10-run-a', '0123456789abcdef'),
                  ('m10-job', 'b/doc.docx', 1234, ?1, NULL, 'out/DDDD', 1298, 'm10-run-a', '0123456789abcdef')`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO file_versions (job_id, path, dst_path, version_path, size, validator, reason, created_at, run_id)
           VALUES ('m10-job', 'a/done.txt', 'out/AAAA', 'out/.ecs-versions/AAAA.1', 164, NULL, 'replaced', ?1, 'm10-run-a'),
                  ('m10-job', 'a/gone.txt', 'out/BBBB', 'out/.ecs-versions/BBBB.1', 70, '"e"', 'deleted', ?1, 'm10-run-a')`,
        )
        .bind(now),
      db.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES ('m10-run-b', 'b', 'page-2')"),
    ]);

    before = await snapshot();
    await applyD1Migrations(db, through0010); // applies 0010 only: applied ones are skipped
    after = await snapshot();
  });

  it("every existing run is kind 'transfer' with NULL verify_mode and verify_state, and no row is lost", async () => {
    // The scratch database started empty, or this test would compare 0010 against itself.
    expect(appliedBefore).toEqual(before0010.map((m) => m.name));
    expect(appliedBefore.at(-1)).toBe("0009_oauth.sql");
    expect((await applied()).at(-1)).toBe("0010_verify.sql");

    expect(tablesBefore).not.toContain("verify_findings");
    expect(await names("table")).toContain("verify_findings");
    expect(await names("index")).toEqual(expect.arrayContaining(["runs_job_kind", "file_versions_job"]));

    expect(before.runs!.every((r) => !Object.hasOwn(r, "kind"))).toBe(true);
    for (const t of TABLES) {
      const expected =
        t === "runs" ? before[t]!.map((r) => ({ ...r, kind: "transfer", verify_mode: null, verify_state: null })) : before[t];
      expect(after[t], t).toEqual(expected); // every column, the sealed ones included
      expect(before[t]!.length, t).toBe(SEEDED[t]);
      expect(await count(`SELECT COUNT(*) AS n FROM ${t}`), t).toBe(SEEDED[t]);
    }
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("kind 'audit' and verify_mode 'deep' are refused by the CHECKs", async () => {
    await expect(db.prepare("UPDATE runs SET kind = 'audit' WHERE id = 'm10-run-a'").run()).rejects.toThrow(
      /CHECK constraint failed/,
    );
    await expect(db.prepare("UPDATE runs SET verify_mode = 'deep' WHERE id = 'm10-run-a'").run()).rejects.toThrow(
      /CHECK constraint failed/,
    );
    await expect(
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, kind)
           VALUES ('m10-bad', 'm10-job', 'succeeded', 'manual', 'seed', 1, NULL)`,
        )
        .run(),
    ).rejects.toThrow(/NOT NULL constraint failed/);
    // The allowed values are taken.
    await db
      .prepare(
        `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, kind, verify_mode, verify_state)
         VALUES ('m10-verify', 'm10-job', 'succeeded', 'manual', 'seed', 2, 'verify', 'full', '{}')`,
      )
      .run();
    await db.prepare("UPDATE runs SET verify_mode = 'quick' WHERE id = 'm10-verify'").run();
    expect(await db.prepare("SELECT kind, verify_mode FROM runs WHERE id = 'm10-verify'").first()).toEqual({
      kind: "verify",
      verify_mode: "quick",
    });
    expect(await db.prepare("SELECT kind, verify_mode FROM runs WHERE id = 'm10-run-a'").first()).toEqual({
      kind: "transfer",
      verify_mode: null,
    });
  });

  it("deleting a run deletes its verify_findings", async () => {
    await insertRun("m10-del", "m10-job", "succeeded", 3);
    await insertRun("m10-keep", "m10-job", "succeeded", 4);
    const finding = (runId: string, path: string, versionAt: number) =>
      db
        .prepare("INSERT INTO verify_findings (run_id, path, version_at, size, code) VALUES (?, ?, ?, 10, 'missing')")
        .bind(runId, path, versionAt);
    await db.batch([
      finding("m10-del", "a", 0),
      finding("m10-del", "a", 1_000), // a version of the same path is another row
      finding("m10-keep", "a", 0),
    ]);
    // The same (run, path, version_at) twice is refused; a run that does not exist too.
    await expect(finding("m10-del", "a", 0).run()).rejects.toThrow(/UNIQUE constraint failed|PRIMARY KEY/);
    await expect(finding("m10-nowhere", "a", 0).run()).rejects.toThrow(/FOREIGN KEY constraint failed/);

    await db.prepare("DELETE FROM runs WHERE id = 'm10-del'").run();
    expect(await count("SELECT COUNT(*) AS n FROM verify_findings WHERE run_id = 'm10-del'")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM verify_findings WHERE run_id = 'm10-keep'")).toBe(1);
  });

  it("runs.status and run_items keep their CHECKs (a status 'verifying' is still refused)", async () => {
    await expect(db.prepare("UPDATE runs SET status = 'verifying' WHERE id = 'm10-run-b'").run()).rejects.toThrow(
      /CHECK constraint failed/,
    );
    await expect(
      db.prepare("UPDATE run_items SET action = 'verify' WHERE run_id = 'm10-run-a' AND path = 'a/done.txt'").run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await expect(
      db.prepare("UPDATE run_items SET status = 'verified' WHERE run_id = 'm10-run-a' AND path = 'a/done.txt'").run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    // One active run per job, whatever its kind.
    await expect(
      db
        .prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, kind)
           VALUES ('m10-second', 'm10-job', 'queued', 'manual', 'seed', 5, 'verify')`,
        )
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed: runs\.job_id/);
  });

  it("oauth_tokens and gdoc_export_sizes rows seeded before 0010 are all still there, and remotes was not rebuilt (its sqlite_master SQL is unchanged)", async () => {
    expect(after.oauth_tokens).toEqual(before.oauth_tokens);
    expect(after.gdoc_export_sizes).toEqual(before.gdoc_export_sizes);
    expect(after.oauth_tokens).toHaveLength(1);
    expect(after.gdoc_export_sizes).toHaveLength(2);
    expect(remotesSqlBefore).not.toBeNull();
    expect(await tableSql("remotes")).toBe(remotesSqlBefore);
    expect(await tableSql("oauth_tokens")).toBe(tokensSqlBefore);
    expect(await count("SELECT COUNT(*) AS n FROM oauth_tokens WHERE remote_id = 'm10-r1' AND token_sealed = 'sealed-token'")).toBe(1);
  });
});
