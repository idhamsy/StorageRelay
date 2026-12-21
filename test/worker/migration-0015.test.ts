// Migration 0015 (email notifications v1, Task 1): oauth_tokens.refresh_expires_at, connected_at
// and reconnect_at, on a database with a flagged and an unflagged token row migrated from 0014
// (every row and value kept, the three columns NULL, nothing rebuilt).
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const db = env.MIGRATION_DB;

describe("migration 0015", () => {
  it("0015 adds the three oauth_tokens columns (NULL for existing rows), keeps every row and value, and rebuilds nothing", async () => {
    const through0014 = env.TEST_MIGRATIONS.filter((m) => m.name < "0015");
    const through0015 = env.TEST_MIGRATIONS.filter((m) => m.name < "0016");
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
    const tokens = async () =>
      (await db.prepare("SELECT * FROM oauth_tokens ORDER BY remote_id").all<Record<string, unknown>>()).results;

    await applyD1Migrations(db, through0014);
    // The scratch database started empty, or this test would compare 0015 against itself.
    expect((await applied()).at(-1)).toBe("0014_scan_notes.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m15-r1', 'drive', 'gdrive', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m15-r2', 'onedrive', 'onedrive', 'v1.sealed-2', 'seed', ?1, ?1)`,
        )
        .bind(now),
      // An unflagged row with a token, and a flagged one.
      db
        .prepare(
          `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
           VALUES ('m15-r1', 'v1.sealed-token-1', ?1, NULL, ?2),
                  ('m15-r2', 'v1.sealed-token-2', ?3, 'revoked', ?2)`,
        )
        .bind(now + 3_600_000, now, now - 60_000),
    ]);
    const tokensBefore = await tokens();
    const schemaBefore = await schema();
    expect(tokensBefore).toHaveLength(2);
    expect(tokensBefore.every((r) => !Object.hasOwn(r, "refresh_expires_at") && !Object.hasOwn(r, "connected_at"))).toBe(true);
    expect(tokensBefore.every((r) => !Object.hasOwn(r, "reconnect_at"))).toBe(true);

    await applyD1Migrations(db, through0015); // applies 0015 only: applied ones are skipped
    expect((await applied()).at(-1)).toBe("0015_token_expiry.sql");

    // Every row: every other column unchanged (the flag too), the three new ones NULL.
    expect(await tokens()).toEqual(
      tokensBefore.map((r) => ({ ...r, refresh_expires_at: null, connected_at: null, reconnect_at: null })),
    );
    expect(await db.prepare("SELECT reconnect FROM oauth_tokens WHERE remote_id = 'm15-r2'").first()).toEqual({ reconnect: "revoked" });

    // Only oauth_tokens' SQL changed (the added columns); nothing was added, dropped or rebuilt.
    const schemaAfter = await schema();
    expect(Object.keys(schemaAfter).sort()).toEqual(Object.keys(schemaBefore).sort());
    for (const [name, sql] of Object.entries(schemaBefore)) {
      if (name === "table oauth_tokens") {
        expect(schemaAfter[name], name).toMatch(/refresh_expires_at INTEGER/);
        expect(schemaAfter[name], name).toMatch(/connected_at INTEGER/);
        expect(schemaAfter[name], name).toMatch(/reconnect_at INTEGER/);
      } else expect(schemaAfter[name], name).toBe(sql);
    }

    // A row written without the columns (a Worker or Workflow instance older than 0015) gets NULLs.
    await db
      .prepare(
        `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
         VALUES ('m15-r3', 'drive 2', 'gdrive', 'v1.sealed-3', 'seed', ?1, ?1)`,
      )
      .bind(now)
      .run();
    await db
      .prepare(
        `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at)
         VALUES ('m15-r3', NULL, 0, 'client_rejected', ?1)`,
      )
      .bind(now)
      .run();
    expect(
      await db.prepare("SELECT refresh_expires_at, connected_at, reconnect_at FROM oauth_tokens WHERE remote_id = 'm15-r3'").first(),
    ).toEqual({ refresh_expires_at: null, connected_at: null, reconnect_at: null });
    expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });
});
