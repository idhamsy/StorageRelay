/**
 * The OAuth tables of migration 0009 (Plan 3C).
 *
 * - `oauth_states`: one row per connect flow in progress, keyed by the SHA-256 of the state (the
 *   state itself is never stored; 64 hex characters). Single use: `takeOAuthState` deletes the row
 *   it returns, and takes only a 64-character key.
 *   The same table holds the kept sign-ins (a failed callback's start request, sealed by the
 *   caller under AAD `oauth-retry:<token hash>`, kept `OAUTH_RETRY_TTL_MS` for one retry): their
 *   key is `retryKey(<hex SHA-256 of the retry token>)`, `retry:` plus 64 hex characters, which no
 *   state key can be, so a state lookup never returns one and a retry lookup never returns a
 *   state. One per actor (`putOAuthRetry` deletes the actor's others), single use and bound to the
 *   actor (`takeOAuthRetry`), deleted on request or after a successful callback
 *   (`dropOAuthRetries`). They expire like the states: `putOAuthState`, `putOAuthRetry` and the
 *   sweep delete every row with `expires_at <= now`, whatever its key. Kept rows are matched by
 *   `substr(state_hash, 1, 6) = 'retry:'`.
 * - `oauth_tokens`: the cached access token and the newest refresh token of an OAuth remote,
 *   sealed by the caller (AAD `oauth-token:<remoteId>`), plus the "reconnect" flag the remotes list
 *   shows. `remotes.config_sealed` never changes during a run (D5). Migration 0015 adds three plain
 *   columns (`putOAuthToken`, `markReconnect`, `listAccessStates`): `refresh_expires_at` (the
 *   refresh token's expiry the provider reported), `connected_at` (the token generation: the last
 *   connect or reconnect) and `reconnect_at` (when the flag was set). Every insert names its
 *   columns: pinned older Worker versions and running Workflow instances share the table.
 * - `gdoc_export_sizes`: the size of the last export of a Google-native file (Task 10), with
 *   `seen_at` (migration 0012): when the size was last written or read. A read refreshes it at
 *   most once in `EXPORT_SIZE_TOUCH_MS`, so a listing costs no write per document.
 *
 * `sweepOAuth` (run by the scheduler, src/scheduler.ts) deletes the expired connect flows and kept
 * sign-ins, and the export sizes not seen for `EXPORT_SIZE_KEEP_MS` (documents deleted or no
 * longer listed), at most
 * `OAUTH_SWEEP_LIMIT` rows of each table per call.
 *
 * Every secret column holds a value the caller sealed; this module never sees clear text.
 */

/** How long a connect flow may take, from start to callback. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
/** How long a failed sign-in can be tried again, from the failed callback. */
export const OAUTH_RETRY_TTL_MS = 15 * 60 * 1000;
/** The `oauth_states` key of a kept sign-in: never the 64 hex characters of a state hash. */
export const retryKey = (tokenHash: string): string => `retry:${tokenHash}`;
/** A `retryKey` of a hex SHA-256, the only key `putOAuthRetry` writes. */
const RETRY_KEY = /^retry:[0-9a-f]{64}$/;
/** An export size not read for this long is deleted by the scheduler. */
export const EXPORT_SIZE_KEEP_MS = 90 * 86_400_000;
/** A read refreshes seen_at only when it is older than this (one write a week per document at most). */
export const EXPORT_SIZE_TOUCH_MS = 7 * 86_400_000;
/** Most rows one sweep deletes, per table. */
export const OAUTH_SWEEP_LIMIT = 1_000;

/** The OAuth storage types (src/oauth/providers.ts OAuthProvider); the tables carry no CHECK on it since migration 0018. */
export type OAuthProviderType = "gdrive" | "onedrive" | "dropbox" | "pcloud";
export type ReconnectReason = "revoked" | "client_rejected";

export interface OAuthStateRow {
  /** Hex SHA-256 of the state; for a kept sign-in, `retryKey(<hex SHA-256 of the retry token>)`. */
  stateHash: string;
  provider: OAuthProviderType;
  /** The Access identity that started the flow. */
  actor: string;
  /** The sealed draft (credential key, AAD `oauth-state:<stateHash>`); for a kept sign-in, the sealed start request (AAD `oauth-retry:<token hash>`). */
  draftSealed: string;
  /** ms; the row is expired once `now >= expiresAt`. */
  expiresAt: number;
}

interface StateDbRow {
  state_hash: string;
  provider: OAuthProviderType;
  actor: string;
  draft_sealed: string;
  expires_at: number;
}

/** Deletes every expired row, then inserts. One batch. */
export async function putOAuthState(db: D1Database, row: OAuthStateRow, now: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(row.stateHash, row.provider, row.actor, row.draftSealed, now, row.expiresAt),
  ]);
}

/**
 * DELETE … RETURNING: the row when it existed and had not expired, else null. Never returns a row
 * twice. Only a 64-character key (a state hash) is ever matched, so a kept sign-in (`retry:` plus
 * 64 hex characters) is never taken or deleted as a state, whatever the caller passes.
 */
export async function takeOAuthState(db: D1Database, stateHash: string, now: number): Promise<OAuthStateRow | null> {
  const { results } = await db
    .prepare(
      `DELETE FROM oauth_states WHERE state_hash = ? AND length(state_hash) = 64
       RETURNING state_hash, provider, actor, draft_sealed, expires_at`,
    )
    .bind(stateHash)
    .all<StateDbRow>();
  return liveRow(results[0], now);
}

/** The returned row as an OAuthStateRow, or null when there was none or it had expired. */
function liveRow(r: StateDbRow | undefined, now: number): OAuthStateRow | null {
  if (r === undefined || r.expires_at <= now) return null;
  return {
    stateHash: r.state_hash,
    provider: r.provider,
    actor: r.actor,
    draftSealed: r.draft_sealed,
    expiresAt: r.expires_at,
  };
}

/**
 * One batch: deletes every expired row and every other kept sign-in of `row.actor` (one kept
 * sign-in per Access identity), then inserts. `row.stateHash` must be a `retryKey(...)` of a hex SHA-256;
 * anything else throws RangeError before any write. (The two deletions are one statement.)
 */
export async function putOAuthRetry(db: D1Database, row: OAuthStateRow, now: number): Promise<void> {
  if (!RETRY_KEY.test(row.stateHash)) throw new RangeError("putOAuthRetry: the key must be a retryKey");
  await db.batch([
    db
      .prepare("DELETE FROM oauth_states WHERE expires_at <= ?1 OR (substr(state_hash, 1, 6) = 'retry:' AND actor = ?2)")
      .bind(now, row.actor),
    db
      .prepare(
        `INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(row.stateHash, row.provider, row.actor, row.draftSealed, now, row.expiresAt),
  ]);
}

/**
 * DELETE … RETURNING where the key is `retryKey(tokenHash)` AND the actor is `actor`: the row
 * when it existed, was this actor's and had not expired, else null. Another actor's row is not
 * deleted. Never returns a row twice.
 */
export async function takeOAuthRetry(db: D1Database, tokenHash: string, actor: string, now: number): Promise<OAuthStateRow | null> {
  const { results } = await db
    .prepare(
      `DELETE FROM oauth_states WHERE state_hash = ?1 AND substr(state_hash, 1, 6) = 'retry:' AND actor = ?2
       RETURNING state_hash, provider, actor, draft_sealed, expires_at`,
    )
    .bind(retryKey(tokenHash), actor)
    .all<StateDbRow>();
  return liveRow(results[0], now);
}

/** Deletes `actor`'s kept sign-ins: all of them, or only `retryKey(tokenHash)`. Returns how many went. */
export async function dropOAuthRetries(db: D1Database, actor: string, tokenHash?: string): Promise<number> {
  const stmt =
    tokenHash === undefined
      ? db.prepare("DELETE FROM oauth_states WHERE substr(state_hash, 1, 6) = 'retry:' AND actor = ?1").bind(actor)
      : db
          .prepare("DELETE FROM oauth_states WHERE state_hash = ?2 AND substr(state_hash, 1, 6) = 'retry:' AND actor = ?1")
          .bind(actor, retryKey(tokenHash));
  return (await stmt.run()).meta.changes;
}

export interface OAuthTokenRow {
  /** null: a row that only carries the reconnect flag. */
  tokenSealed: string | null;
  /** Access token expiry, ms. 0 on a row without a token, so it reads as expired. */
  expiresAt: number;
  reconnect: ReconnectReason | null;
}

interface TokenDbRow {
  token_sealed: string | null;
  expires_at: number;
  reconnect: ReconnectReason | null;
}

export async function getOAuthToken(db: D1Database, remoteId: string): Promise<OAuthTokenRow | null> {
  const r = await db
    .prepare("SELECT token_sealed, expires_at, reconnect FROM oauth_tokens WHERE remote_id = ?")
    .bind(remoteId)
    .first<TokenDbRow>();
  return r === null ? null : { tokenSealed: r.token_sealed, expiresAt: r.expires_at, reconnect: r.reconnect };
}

/**
 * Upsert; an existing row is replaced only by one that expires later (`force` replaces always:
 * connect and reconnect). Clears `reconnect` and `reconnect_at`. A row without a token, or one
 * flagged `reconnect`, is always replaced: a save is a refresh that worked, so a stale flag never
 * outlives it (final review A M1).
 *
 * The refresh token's expiry and the token generation (migration 0015, plan R9), on a write that
 * wins (a write that loses changes nothing):
 * - `force`: `refresh_expires_at` = `opts.refreshExpiresAt` (NULL when absent or null),
 *   `connected_at = now`.
 * - not forced (a refresh that worked): `refresh_expires_at` = the given number, unless the stored
 *   one is later (then kept, see below); NULL when given null; when absent, NULL once the stored
 *   value is `<= now` (the refresh worked after it, so it was wrong or no longer holds), else kept.
 *   `connected_at` is kept (NULL on a first row).
 *
 * Why a reported expiry never moves the stored one earlier (email notifications v1, Task 6; Task 1
 * review M3): within one generation the provider reports the same expiry on every refresh (Google
 * counts it from the consent, Gate A), so an earlier one is another chain's. After a reconnect, a
 * Workflow instance started before it still holds the old config, refreshes the old chain (Google
 * keeps that refresh token until its own expiry) and saves its expiry, which counts from the older
 * consent; its access token expires later, so the write wins and would leave the old chain's
 * expiry beside the new `connected_at`. Nothing else in the row tells the two chains apart (the
 * chain is inside the sealed token), so a reminder, a warning or a refused run would follow it. The
 * guard needs the reconnect to have reported an expiry; one that reported none (NULL) takes the
 * first number a refresh reports.
 */
export async function putOAuthToken(
  db: D1Database,
  remoteId: string,
  tokenSealed: string,
  expiresAt: number,
  now: number,
  opts: { force?: boolean; refreshExpiresAt?: number | null } = {},
): Promise<void> {
  const force = opts.force === true;
  await db
    .prepare(
      `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
       VALUES (?1, ?2, ?3, NULL, ?4, ?7, CASE WHEN ?5 = 1 THEN ?4 END, NULL)
       ON CONFLICT (remote_id) DO UPDATE SET token_sealed = excluded.token_sealed,
         expires_at = excluded.expires_at, reconnect = NULL, reconnect_at = NULL, updated_at = excluded.updated_at,
         refresh_expires_at = CASE
           WHEN ?5 = 1 THEN excluded.refresh_expires_at
           WHEN ?6 = 1 AND excluded.refresh_expires_at < oauth_tokens.refresh_expires_at THEN oauth_tokens.refresh_expires_at
           WHEN ?6 = 1 THEN excluded.refresh_expires_at
           WHEN oauth_tokens.refresh_expires_at <= ?4 THEN NULL
           ELSE oauth_tokens.refresh_expires_at END,
         connected_at = CASE WHEN ?5 = 1 THEN excluded.connected_at ELSE oauth_tokens.connected_at END
       WHERE ?5 = 1 OR oauth_tokens.token_sealed IS NULL OR oauth_tokens.reconnect IS NOT NULL
         OR excluded.expires_at > oauth_tokens.expires_at`,
    )
    .bind(
      remoteId,
      tokenSealed,
      expiresAt,
      now,
      force ? 1 : 0,
      opts.refreshExpiresAt === undefined ? 0 : 1,
      opts.refreshExpiresAt ?? null,
    )
    .run();
}

/**
 * Sets the flag only while the row's `token_sealed` IS `ifTokenSealed` (null: no row yet, or a row
 * without a token). False when a newer token is stored. `reconnect_at` = `now` when the row was not
 * flagged; a row already flagged keeps its time (one flagging, one time, whatever flips it again).
 */
export async function markReconnect(
  db: D1Database,
  remoteId: string,
  why: ReconnectReason,
  ifTokenSealed: string | null,
  now: number,
): Promise<boolean> {
  const stmt =
    ifTokenSealed === null
      ? db
          .prepare(
            `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, reconnect_at)
             VALUES (?1, NULL, 0, ?2, ?3, ?3)
             ON CONFLICT (remote_id) DO UPDATE SET reconnect = excluded.reconnect, updated_at = excluded.updated_at,
               reconnect_at = CASE WHEN oauth_tokens.reconnect IS NULL THEN excluded.reconnect_at ELSE oauth_tokens.reconnect_at END
             WHERE oauth_tokens.token_sealed IS NULL`,
          )
          .bind(remoteId, why, now)
      : db
          .prepare(
            `UPDATE oauth_tokens SET reconnect = ?2, updated_at = ?3,
               reconnect_at = CASE WHEN reconnect IS NULL THEN ?3 ELSE reconnect_at END
             WHERE remote_id = ?1 AND token_sealed = ?4`,
          )
          .bind(remoteId, why, now, ifTokenSealed);
  return (await stmt.run()).meta.changes > 0;
}

/**
 * What the app knows of one OAuth remote's access, from its `oauth_tokens` row (nothing unsealed):
 * the flag and when it was set, the refresh token's reported expiry, and the token generation.
 */
export interface AccessState {
  remoteId: string;
  name: string;
  type: OAuthProviderType;
  reconnect: ReconnectReason | null;
  /** ms when `reconnect` was set; null while it is null (or set by code older than migration 0015). */
  reconnectAt: number | null;
  /** ms; null: the provider reported none. */
  refreshExpiresAt: number | null;
  /** ms of the last connect or reconnect; null on rows older than migration 0015 (generation 0). */
  connectedAt: number | null;
}

interface AccessDbRow {
  remote_id: string;
  name: string;
  type: OAuthProviderType;
  reconnect: ReconnectReason | null;
  reconnect_at: number | null;
  refresh_expires_at: number | null;
  connected_at: number | null;
}

/**
 * Every oauth_tokens row joined to its remote, ORDER BY name, id. One query, nothing unsealed.
 * No filter on the type: a token row exists only for an OAuth remote (its only writers are the
 * OAuth token store, the connect callback and the reconnect), so every OAuth type, a future one
 * included, is listed without a list to keep in step with `OAUTH_TYPES`.
 */
export async function listAccessStates(db: D1Database): Promise<AccessState[]> {
  const { results } = await db
    .prepare(
      `SELECT t.remote_id, r.name, r.type, t.reconnect, t.reconnect_at, t.refresh_expires_at, t.connected_at
       FROM oauth_tokens t JOIN remotes r ON r.id = t.remote_id
       ORDER BY r.name, r.id`,
    )
    .all<AccessDbRow>();
  return results.map((r) => ({
    remoteId: r.remote_id,
    name: r.name,
    type: r.type,
    reconnect: r.reconnect,
    reconnectAt: r.reconnect_at,
    refreshExpiresAt: r.refresh_expires_at,
    connectedAt: r.connected_at,
  }));
}

/** remote id → reconnect code, for the remotes list (one query). */
export async function reconnectStates(db: D1Database): Promise<Map<string, ReconnectReason>> {
  const { results } = await db
    .prepare("SELECT remote_id, reconnect FROM oauth_tokens WHERE reconnect IS NOT NULL")
    .all<{ remote_id: string; reconnect: ReconnectReason }>();
  return new Map(results.map((r) => [r.remote_id, r.reconnect]));
}

/**
 * The stored size, or null. When the row was last seen more than `EXPORT_SIZE_TOUCH_MS` before
 * `now`, its `seen_at` is set to `now`; a failure of that write is ignored (the size read stands,
 * and a later read tries again).
 */
export async function getExportSize(
  db: D1Database,
  remoteId: string,
  fileId: string,
  now: number,
): Promise<{ modifiedTime: string; size: number } | null> {
  const r = await db
    .prepare("SELECT modified_time, size, seen_at FROM gdoc_export_sizes WHERE remote_id = ? AND file_id = ?")
    .bind(remoteId, fileId)
    .first<{ modified_time: string; size: number; seen_at: number }>();
  if (r === null) return null;
  if (r.seen_at < now - EXPORT_SIZE_TOUCH_MS) {
    try {
      await db
        .prepare("UPDATE gdoc_export_sizes SET seen_at = ?1 WHERE remote_id = ?2 AND file_id = ?3 AND seen_at < ?1")
        .bind(now, remoteId, fileId)
        .run();
    } catch {
      // Only the refresh failed; the size is still valid.
    }
  }
  return { modifiedTime: r.modified_time, size: r.size };
}

/** Upsert; stamps `seen_at` with `now`. */
export async function putExportSize(
  db: D1Database,
  remoteId: string,
  fileId: string,
  modifiedTime: string,
  size: number,
  now: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size, seen_at) VALUES (?1, ?2, ?3, ?4, ?5)
       ON CONFLICT (remote_id, file_id) DO UPDATE SET modified_time = excluded.modified_time, size = excluded.size,
         seen_at = excluded.seen_at`,
    )
    .bind(remoteId, fileId, modifiedTime, size, now)
    .run();
}

/**
 * One batch: deletes up to `limit` expired connect flows (`expires_at <= now`; expired kept
 * sign-ins too, which share the table and are counted in `states`) and up to `limit`
 * export sizes not seen for `EXPORT_SIZE_KEEP_MS` (`seen_at < now - EXPORT_SIZE_KEEP_MS`).
 * Returns how many rows of each table went. Neither table has rows that reference it, so
 * `meta.changes` counts only these deletions.
 */
export async function sweepOAuth(
  db: D1Database,
  now: number,
  limit: number = OAUTH_SWEEP_LIMIT,
): Promise<{ states: number; exportSizes: number }> {
  const [states, exportSizes] = await db.batch([
    db
      .prepare(
        `DELETE FROM oauth_states WHERE state_hash IN
           (SELECT state_hash FROM oauth_states WHERE expires_at <= ?1 LIMIT ?2)`,
      )
      .bind(now, limit),
    db
      .prepare(
        `DELETE FROM gdoc_export_sizes WHERE (remote_id, file_id) IN
           (SELECT remote_id, file_id FROM gdoc_export_sizes WHERE seen_at < ?1 LIMIT ?2)`,
      )
      .bind(now - EXPORT_SIZE_KEEP_MS, limit),
  ]);
  return { states: states!.meta.changes, exportSizes: exportSizes!.meta.changes };
}
