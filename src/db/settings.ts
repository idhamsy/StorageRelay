/**
 * The app's own settings (`app_settings`, migration 0016): plain-text values by key (plan R4).
 * Nothing here is a secret or sealed; keys are named by their users (src/notify/config.ts KEYS).
 */

/** Every setting whose key starts with `prefix`, by key. */
export async function getSettingsWithPrefix(db: D1Database, prefix: string): Promise<Map<string, string>> {
  // substr, not LIKE: a key may hold `_` or `%`, which LIKE reads as wildcards.
  const { results } = await db
    .prepare("SELECT key, value FROM app_settings WHERE substr(key, 1, length(?1)) = ?1")
    .bind(prefix)
    .all<{ key: string; value: string }>();
  return new Map(results.map((r) => [r.key, r.value]));
}

/**
 * One statement per entry: an upsert of the value (stamped `now`), or a delete for null. For a
 * `db.batch`, so the settings change together with the audit row that records it.
 */
export function putSettingsStmts(db: D1Database, entries: Record<string, string | null>, now: number): D1PreparedStatement[] {
  return Object.entries(entries).map(([key, value]) =>
    value === null
      ? db.prepare("DELETE FROM app_settings WHERE key = ?1").bind(key)
      : db
          .prepare(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) " +
              "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
          )
          .bind(key, value, now),
  );
}

/** Sets `key` only when it holds no value yet: a value already there is kept. */
export function putSettingIfMissingStmt(db: D1Database, key: string, value: string, now: number): D1PreparedStatement {
  return db
    .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT (key) DO NOTHING")
    .bind(key, value, now);
}

/**
 * Stamps `key` with `now` (ms, as text) unless the time it holds is less than `gapMs` ago. One
 * statement, so of two requests at once only one stamps; its `changes()` is 1 when it stamped
 * (for `auditStmt(…, { ifChanged: true })` and the caller's check). A value that is not a time
 * reads as 0, so it never blocks.
 */
export function stampIfOlderStmt(db: D1Database, key: string, now: number, gapMs: number): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) " +
        "ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at " +
        "WHERE CAST(app_settings.value AS INTEGER) <= ?4",
    )
    .bind(key, String(now), now, now - gapMs);
}
