// Migration 0018 (Dropbox plan, Task 1): remotes and oauth_states rebuilt without a CHECK on the
// type, so `dropbox` (and any later type the registry knows) is accepted. Review Focus 7: on a
// database seeded at 0017 every row of remotes, oauth_tokens (all eight columns),
// gdoc_export_sizes (all five) and oauth_states survives, jobs still references remotes, foreign
// keys are enforced afterwards and the cascades still work; the row-count guard rolls the whole
// migration back when a refill is missing; a fresh database migrates through 0018.
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

const MIGRATION = "0018_remote_type_dropbox.sql";

const insertRemote = (db: D1Database, id: string, name: string, type: string) =>
  db
    .prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'sealed', 'seed', 1, 1)`,
    )
    .bind(id, name, type)
    .run();

const insertState = (db: D1Database, hash: string, provider: string) =>
  db
    .prepare(
      `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
       VALUES (?, ?, 'alice@example.com', 'sealed-draft', 1, 2)`,
    )
    .bind(hash, provider)
    .run();

const count = async (db: D1Database, table: string): Promise<number> =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

const applied = async (db: D1Database) =>
  (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);

/** Every object's SQL by type and name (tables, indexes), as sqlite_master holds it. */
const schema = async (db: D1Database) =>
  Object.fromEntries(
    (
      await db
        .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all<{ type: string; name: string; sql: string | null }>()
    ).results.map((r) => [`${r.type} ${r.name}`, r.sql]),
  );

const sideTables = async (db: D1Database) =>
  (await db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%\\_0018' ESCAPE '\\'").all<{ name: string }>())
    .results.map((r) => r.name);

describe("migration 0018", () => {
  it("on the migrated test database (a fresh deployment through 0018): dropbox is accepted, the keys and the other CHECKs still hold", async () => {
    const db = env.DB;
    // setup.ts applied every migration to this empty database.
    expect(await applied(db)).toContain(MIGRATION);
    expect(await sideTables(db)).toEqual([]);
    const objects = await schema(db);
    expect(objects["table remotes"]).not.toMatch(/CHECK/);
    expect(objects["table oauth_states"]).not.toMatch(/CHECK/);
    expect(objects["index oauth_states_expires"]).toBeDefined();
    expect(objects["index gdoc_export_sizes_seen"]).toBeDefined();

    await insertRemote(db, "m18-dbx", "m18 dropbox", "dropbox");
    await insertState(db, "m18-state-dbx", "dropbox");
    expect(await db.prepare("SELECT type FROM remotes WHERE id = 'm18-dbx'").first()).toEqual({ type: "dropbox" });
    expect(await db.prepare("SELECT provider FROM oauth_states WHERE state_hash = 'm18-state-dbx'").first()).toEqual({
      provider: "dropbox",
    });

    // The primary key and the unique name of remotes; the primary key of oauth_states.
    await expect(insertRemote(db, "m18-dbx", "m18 another name", "s3")).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insertRemote(db, "m18-dbx-2", "m18 dropbox", "s3")).rejects.toThrow(/UNIQUE constraint failed/);
    await expect(insertState(db, "m18-state-dbx", "gdrive")).rejects.toThrow(/UNIQUE constraint failed|PRIMARY KEY/);

    // oauth_tokens.reconnect keeps its CHECK (the table was not rebuilt).
    const insertToken = (reconnect: string | null) =>
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
           VALUES ('m18-dbx', NULL, 0, ?, 1)`,
        )
        .bind(reconnect)
        .run();
    await expect(insertToken("expired")).rejects.toThrow(/CHECK constraint failed/);
    await insertToken("client_rejected");

    // A remote's token row still goes with it (the cascade holds on a fresh database too).
    await db.prepare("DELETE FROM remotes WHERE id = 'm18-dbx'").run();
    expect(await db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE remote_id = 'm18-dbx'").first()).toEqual({ n: 0 });
    await db.prepare("DELETE FROM oauth_states WHERE state_hash = 'm18-state-dbx'").run();
  });

  describe("a database seeded at 0017", () => {
    const db = env.MIGRATION_DB;
    /** Each table with the key it is ordered by, so a snapshot compares row for row. */
    const KEYS: Record<string, string> = {
      remotes: "id",
      oauth_tokens: "remote_id",
      gdoc_export_sizes: "remote_id, file_id",
      oauth_states: "state_hash",
      jobs: "id",
      runs: "id",
      run_items: "run_id, path",
      notifications: "id",
    };
    const TABLES = Object.keys(KEYS);
    const SEEDED: Record<string, number> = {
      remotes: 4,
      oauth_tokens: 3,
      gdoc_export_sizes: 2,
      oauth_states: 2,
      jobs: 2,
      runs: 1,
      run_items: 2,
      notifications: 1,
    };
    const through0017 = env.TEST_MIGRATIONS.filter((m) => m.name < "0018");
    const through0018 = env.TEST_MIGRATIONS.filter((m) => m.name < "0019");
    const snapshot = async () => {
      const out: Record<string, Record<string, unknown>[]> = {};
      for (const t of TABLES) {
        out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY ${KEYS[t]}`).all<Record<string, unknown>>()).results;
      }
      return out;
    };

    let appliedBefore: string[] = [];
    let before: Record<string, Record<string, unknown>[]> = {};
    let schemaBefore: Record<string, string | null> = {};
    /** The four tables the migration refills, one guard arm each. */
    const REFILLS = ["remotes", "oauth_tokens", "gdoc_export_sizes", "oauth_states"];
    /** What a variant of 0018 without one table's refill did, and the database after it. */
    type VariantResult = {
      removed: number;
      outcome: string;
      rows: Record<string, Record<string, unknown>[]>;
      schema: Record<string, string | null>;
      applied: string[];
      sideTables: string[];
    };
    const variants: Record<string, VariantResult> = {};
    let dropboxAfterVariants = "";
    // The real migration.
    let after: Record<string, Record<string, unknown>[]> = {};
    let schemaAfter: Record<string, string | null> = {};

    // One seeded database for the tests below. applyD1Migrations runs each migration's statements
    // and its d1_migrations row as one db.batch, one transaction (@cloudflare/vitest-plugin,
    // test-internal.mjs), as `wrangler d1 migrations apply` sends one file and its row as one
    // query. So the guard is exercised first, with four variants that each leave one refill out:
    // each must fail and leave the database exactly as seeded; then the real 0018 runs on that
    // same database. The foreign-key test, which deletes rows, is last.
    beforeAll(async () => {
      await applyD1Migrations(db, through0017);
      appliedBefore = await applied(db);

      const now = 1_800_000_000_000;
      const hash = (c: string) => c.repeat(64);
      await db.batch([
        db
          .prepare(
            `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
             VALUES ('m18-r1', 'source s3', 's3', 'v1.sealed-1/+=', 'alice@example.com', ?1, ?1 + 1),
                    ('m18-r2', 'drive', 'gdrive', 'v1.sealed-2 ''quoted''', 'alice@example.com', ?1 + 2, ?1 + 3),
                    ('m18-r3', 'onedrive ünïcødé 日本語', 'onedrive', 'v1.sealed-3', 'alice@example.com', ?1 + 4, ?1 + 5),
                    ('m18-r4', 'drive flagged', 'gdrive', 'v1.sealed-4', 'alice@example.com', ?1 + 6, ?1 + 7)`,
          )
          .bind(now),
        // Two rows with every one of the eight columns non-NULL and distinct, and a flagged row
        // (no token, `reconnect` set).
        db
          .prepare(
            `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at,
               connected_at, reconnect_at)
             VALUES ('m18-r2', 'v1.sealed-token-2', ?1 + 3600000, 'revoked', ?1 + 11, ?1 + 604800000, ?1 - 12, ?1 + 13),
                    ('m18-r3', 'v1.sealed-token-3', ?1 + 3600001, 'client_rejected', ?1 + 21, ?1 + 691200000, ?1 - 22, ?1 + 23),
                    ('m18-r4', NULL, 0, 'revoked', ?1 + 31, NULL, ?1 - 32, ?1 + 33)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size, seen_at)
             VALUES ('m18-r2', 'file-a', '2026-11-01T00:00:00.000Z', 1234, ?1 + 41),
                    ('m18-r4', 'file-b', '2026-11-02T00:00:00.000Z', 5678, ?1 + 42)`,
          )
          .bind(now),
        // A sign-in in progress (its key is a state hash) and a kept retry (`retry:` and a hash).
        db
          .prepare(
            `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
             VALUES (?, 'gdrive', 'alice@example.com', 'v1.sealed-draft', ?, ?)`,
          )
          .bind(hash("a"), now, now + 600_000),
        db
          .prepare(
            `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
             VALUES (?, 'onedrive', 'alice@example.com', 'v1.sealed-retry', ?, ?)`,
          )
          .bind(`retry:${hash("b")}`, now + 1, now + 600_001),
        // m18-job-1: r1 → r2; m18-job-2: r3 → r1. r4 is held by no job.
        db
          .prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind,
               encrypt_names, include_glob, exclude_glob, concurrency, part_size_mib, strict, created_by,
               created_at, updated_at, schedule_cron, schedule_tz, enabled, last_scheduled_key, mirror,
               keep_versions, keep_version_days, notify_success, skip_count, skip_at, skip_reason, skip_run_id,
               skip_remote_id, notify_success_at)
             VALUES ('m18-job-1', 'backup', 'm18-r1', 'in', 'm18-r2', 'out', 'encrypt', 'backup',
               1, '*.txt', NULL, 3, 64, 1, 'alice@example.com', ?1, ?1 + 300000, '0 3 * * *', 'UTC', 1,
               '2027-01-15T03:00', 1, 5, 30, 1, 2, ?1 + 60000, 'reconnect', 'm18-run-1', 'm18-r2', ?1 + 300000),
                    ('m18-job-2', 'migrate', 'm18-r3', '', 'm18-r1', 'copy', 'plain', 'migrate',
               0, NULL, '*.tmp', 2, 256, 0, 'alice@example.com', ?1 + 1, ?1 + 2, NULL, NULL, 0,
               NULL, 0, 0, NULL, 0, 0, NULL, NULL, NULL, NULL, NULL)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO runs (id, job_id, workflow_instance_id, status, files_total, files_done, bytes_total,
               bytes_done, triggered_by, created_by, created_at, started_at)
             VALUES ('m18-run-1', 'm18-job-1', 'wf-1', 'transferring', 2, 1, 300, 100, 'manual',
               'alice@example.com', ?1, ?1 + 10)`,
          )
          .bind(now),
        db
          .prepare(
            `INSERT INTO run_items (run_id, path, size, mtime, validator, action, status, dst_path, parts_total,
               parts_done, part_in_flight, session_sealed, unsent_sealed, attempts)
             VALUES ('m18-run-1', 'a/done.txt', 100, ?1, '"etag-1"', 'copy', 'done', 'out/AAAA', 0, 0, NULL, NULL, NULL, 1),
                    ('m18-run-1', 'b/big.bin', 200, ?1 - 1, 'v2', 'copy', 'active', 'out/BBBB', 3, 1, 2,
                     'sealed-session', 'sealed-carry', 2)`,
          )
          .bind(now),
        // notifications.remote_id has no foreign key: the row is kept as it is.
        db
          .prepare(
            `INSERT INTO notifications (dedupe_key, kind, remote_id, job_id, run_id, detail, created_at, next_try_at)
             VALUES ('m18-expiry-r3', 'expiry_24h', 'm18-r3', NULL, NULL, NULL, ?1, ?1)`,
          )
          .bind(now),
      ]);

      before = await snapshot();
      schemaBefore = await schema(db);

      // One variant per refill, each on this same database (each must roll back). `INSERT INTO
      // remotes (` does not match `INSERT INTO remotes_0018 (`; the count of removed statements
      // (exactly 1) keeps that honest. Without its remotes refill, the children's refills are
      // deferred foreign-key violations (defer_foreign_keys), so only the guard stops the
      // statement: a missing remotes arm would show as a FOREIGN KEY failure at the commit.
      const real = env.TEST_MIGRATIONS.find((m) => m.name === MIGRATION)!;
      for (const t of REFILLS) {
        const isRefill = (q: string) => q.includes(`INSERT INTO ${t} (`);
        const variant: D1Migration = { name: real.name, queries: real.queries.filter((q) => !isRefill(q)) };
        const outcome = await applyD1Migrations(db, [variant]).then(
          () => "applied",
          (e: unknown) => String(e),
        );
        variants[t] = {
          removed: real.queries.filter(isRefill).length,
          outcome,
          rows: await snapshot(),
          schema: await schema(db),
          applied: await applied(db),
          sideTables: await sideTables(db),
        };
      }
      dropboxAfterVariants = await insertRemote(db, "m18-early", "early", "dropbox").then(
        () => "accepted",
        (e: unknown) => String(e),
      );

      // Applies 0018 only (applied ones are skipped): this test pins its own window, so a later
      // migration cannot change what it checks.
      await applyD1Migrations(db, through0018);
      after = await snapshot();
      schemaAfter = await schema(db);
    });

    it("the guard: 0018 without any one of its four refills fails and leaves every table as it was", () => {
      // The scratch database started empty, or this test would compare 0018 against itself.
      expect(appliedBefore.at(-1)).toBe("0017_notify_success_at.sql");
      for (const t of TABLES) expect(before[t]!.length, t).toBe(SEEDED[t]);
      expect(schemaBefore["table remotes"]).toMatch(/CHECK \(type IN/);
      expect(schemaBefore["table oauth_states"]).toMatch(/CHECK \(provider IN/);

      expect(Object.keys(variants)).toEqual(REFILLS);
      for (const t of REFILLS) {
        const v = variants[t]!;
        expect(v.removed, t).toBe(1); // exactly the refill, not the side copy into <t>_0018
        expect(v.outcome, t).toMatch(/CHECK constraint failed/);
        for (const table of TABLES) expect(v.rows[table], `${t}: ${table}`).toEqual(before[table]);
        // The old schema (the CHECKs on remotes.type and oauth_states.provider included), no
        // d1_migrations row for 0018, no side table.
        expect(v.schema, t).toEqual(schemaBefore);
        expect(v.applied, t).toEqual(appliedBefore);
        expect(v.sideTables, t).toEqual([]);
      }
      expect(dropboxAfterVariants).toMatch(/CHECK constraint failed/);
    });

    it("0018 keeps every row of every table, rebuilds only remotes and oauth_states, and leaves no side table", async () => {
      expect((await applied(db)).at(-1)).toBe(MIGRATION);

      // Row for row, every column (all eight of oauth_tokens, all five of gdoc_export_sizes).
      for (const t of TABLES) expect(after[t], t).toEqual(before[t]);
      // The cascades did not empty anything: the counts are the seeded ones.
      for (const t of TABLES) expect(await count(db, t), t).toBe(SEEDED[t]);
      const tokens = after["oauth_tokens"]!;
      expect(Object.keys(tokens[0]!).sort()).toEqual([
        "connected_at",
        "expires_at",
        "reconnect",
        "reconnect_at",
        "refresh_expires_at",
        "remote_id",
        "token_sealed",
        "updated_at",
      ]);
      // The two full rows really are full and distinct (a swapped column would show).
      for (const row of tokens.slice(0, 2)) {
        expect(Object.values(row).every((v) => v !== null), String(row["remote_id"])).toBe(true);
        expect(new Set(Object.values(row)).size, String(row["remote_id"])).toBe(8);
      }
      expect(tokens[2]).toMatchObject({ remote_id: "m18-r4", token_sealed: null, reconnect: "revoked" });
      expect(Object.keys(after["gdoc_export_sizes"]![0]!)).toHaveLength(5);
      expect(after["oauth_states"]!.map((r) => r["state_hash"])).toEqual(["a".repeat(64), `retry:${"b".repeat(64)}`]);

      expect(await sideTables(db)).toEqual([]);
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);

      // Same objects; only the two rebuilt tables' SQL changed (their type CHECK is gone);
      // oauth_tokens, gdoc_export_sizes (WITHOUT ROWID), jobs and every index are as they were.
      expect(Object.keys(schemaAfter).sort()).toEqual(Object.keys(schemaBefore).sort());
      for (const [name, sql] of Object.entries(schemaBefore)) {
        if (name === "table remotes" || name === "table oauth_states") {
          expect(schemaAfter[name], name).not.toMatch(/CHECK/);
          expect(schemaAfter[name], name).not.toBe(sql);
        } else expect(schemaAfter[name], name).toBe(sql);
      }
      // Each rebuilt table is its old definition minus the CHECK on the type, nothing else
      // (comments and whitespace aside): every column, type, NOT NULL, key and UNIQUE kept.
      const norm = (s: string | null | undefined) =>
        (s ?? "")
          .replace(/--[^\n]*/g, "")
          .replace(/\s+/g, " ")
          .replace(/\( /g, "(")
          .replace(/ \)/g, ")")
          .replace(/ ,/g, ",")
          .trim();
      expect(norm(schemaBefore["table remotes"])).toContain(" CHECK (type IN ('s3','webdav','sftp','gdrive','onedrive'))");
      expect(norm(schemaAfter["table remotes"])).toBe(
        norm(schemaBefore["table remotes"]).replace(" CHECK (type IN ('s3','webdav','sftp','gdrive','onedrive'))", ""),
      );
      expect(norm(schemaBefore["table oauth_states"])).toContain(" CHECK (provider IN ('gdrive','onedrive'))");
      expect(norm(schemaAfter["table oauth_states"])).toBe(
        norm(schemaBefore["table oauth_states"]).replace(" CHECK (provider IN ('gdrive','onedrive'))", ""),
      );
      expect(schemaAfter["table remotes"]).toMatch(/name TEXT NOT NULL UNIQUE/);
      expect(schemaAfter["table gdoc_export_sizes"]).toMatch(/WITHOUT ROWID/);
      expect(schemaAfter["index gdoc_export_sizes_seen"]).toBeDefined();
      expect(schemaAfter["index oauth_states_expires"]).toBeDefined();

      // The rebuilt tables take the new type.
      await insertRemote(db, "m18-late", "late", "dropbox");
      await insertState(db, "m18-state-late", "dropbox");
      await db.prepare("DELETE FROM remotes WHERE id = 'm18-late'").run();
      await db.prepare("DELETE FROM oauth_states WHERE state_hash = 'm18-state-late'").run();
    });

    it("foreign keys are enforced afterwards and the cascades still work", async () => {
      // jobs still references remotes.
      await expect(
        db
          .prepare(
            `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by,
               created_at, updated_at)
             VALUES ('m18-job-x', 'x', 'm18-nowhere', 'in', 'm18-r2', 'out', 'plain', 'backup', 'seed', 1, 1)`,
          )
          .run(),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);
      await expect(db.prepare("DELETE FROM remotes WHERE id = 'm18-r2'").run()).rejects.toThrow(
        /FOREIGN KEY constraint failed/,
      );
      // oauth_tokens and gdoc_export_sizes still reference remotes.
      await expect(
        db
          .prepare("INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at) VALUES ('m18-nowhere', NULL, 0, NULL, 1)")
          .run(),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);
      await expect(
        db
          .prepare(
            "INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size, seen_at) VALUES ('m18-nowhere', 'f', 't', 1, 1)",
          )
          .run(),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/);

      // r4 (no job): its token row and its export size go with it; nothing else does.
      await db.prepare("DELETE FROM remotes WHERE id = 'm18-r4'").run();
      expect(
        (await db.prepare("SELECT remote_id FROM oauth_tokens ORDER BY remote_id").all<{ remote_id: string }>()).results.map(
          (r) => r.remote_id,
        ),
      ).toEqual(["m18-r2", "m18-r3"]);
      expect(
        (await db.prepare("SELECT remote_id, file_id FROM gdoc_export_sizes ORDER BY remote_id").all()).results,
      ).toEqual([{ remote_id: "m18-r2", file_id: "file-a" }]);

      // m18-job-2 (r3 → r1) goes, then r3: its token row goes; the notification (no foreign key) stays.
      await db.prepare("DELETE FROM jobs WHERE id = 'm18-job-2'").run();
      await db.prepare("DELETE FROM remotes WHERE id = 'm18-r3'").run();
      expect(await db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE remote_id = 'm18-r3'").first()).toEqual({ n: 0 });
      expect(await count(db, "notifications")).toBe(1);
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    });
  });
});
