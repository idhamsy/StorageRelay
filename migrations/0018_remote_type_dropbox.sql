-- Dropbox (2026-11-27): remotes.type and oauth_states.provider must accept `dropbox`. SQLite
-- cannot change a CHECK, so both tables are rebuilt, this time **without** a CHECK on the type
-- (Ruling R1): the app's registry (validateRemoteConfig, isOAuthType, staticCapabilitiesOf) is
-- what refuses an unknown type, as for notifications.kind, so a later storage type (pCloud)
-- needs no second rebuild. Every other CHECK is kept (oauth_tokens.reconnect is not touched).
--
-- The cascade (0009's warning): oauth_tokens and gdoc_export_sizes reference remotes(id) with ON
-- DELETE CASCADE, and with foreign keys on, DROP TABLE remotes first deletes every row, which runs
-- that cascade. So every table involved is first copied to a side table without foreign keys, the
-- two child tables are emptied by hand (the refill must not depend on whether the drop cascades),
-- remotes is dropped and created again under the same name, and everything is put back. The two
-- child tables are not rebuilt: their foreign key names "remotes" and holds again once the new
-- table has that name (no RENAME, which would rewrite their references); gdoc_export_sizes keeps
-- its WITHOUT ROWID and its index gdoc_export_sizes_seen. jobs references remotes(id) with no
-- action: foreign keys are deferred to the commit, as in 0008, and the rows back in a table named
-- remotes settle them. notifications.remote_id (0016) has no foreign key; no trigger or view
-- names remotes.
--
-- The guard: before the side tables go, the row count of each rebuilt or refilled table is
-- compared with its copy; a difference fails a CHECK, and the whole migration (one transaction:
-- every statement of the file and its d1_migrations row) rolls back.
--
-- No leftover side table is dropped first (unlike 0008). A side table can exist at the start
-- only if an earlier attempt did not run as one transaction, and then it may hold the only copy
-- of the sign-ins (the two child tables are emptied by hand below): dropping it and copying
-- again from the emptied tables would lose every token while the guard still passed (0 = 0).
-- So such a leftover makes this migration fail at its CREATE TABLE, with the copies intact.
-- check_0018 holds no data, so a leftover of it is dropped.
--
-- **Run it with no active run**: it rebuilds remotes while the previous Worker is still
-- deployed. Pinned older Worker versions and running Workflow instances keep working: every
-- insert into these tables names its columns, and an older Worker never inserts the new type
-- (the tables accept more than before, never less).
PRAGMA defer_foreign_keys = true;
DROP TABLE IF EXISTS check_0018;

-- Side copies, without foreign keys, UNIQUE or CHECK (every value comes from a column that
-- already enforces them).
CREATE TABLE remotes_0018 (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
  config_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO remotes_0018 (id, name, type, config_sealed, created_by, created_at, updated_at)
  SELECT id, name, type, config_sealed, created_by, created_at, updated_at FROM remotes;

-- The five columns of 0009 and the three of 0015.
CREATE TABLE oauth_tokens_0018 (remote_id TEXT PRIMARY KEY, token_sealed TEXT, expires_at INTEGER NOT NULL,
  reconnect TEXT, updated_at INTEGER NOT NULL, refresh_expires_at INTEGER, connected_at INTEGER, reconnect_at INTEGER);
INSERT INTO oauth_tokens_0018 (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
  SELECT remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at FROM oauth_tokens;

-- The four columns of 0009 and seen_at of 0012.
CREATE TABLE gdoc_export_sizes_0018 (remote_id TEXT NOT NULL, file_id TEXT NOT NULL, modified_time TEXT NOT NULL,
  size INTEGER NOT NULL, seen_at INTEGER, PRIMARY KEY (remote_id, file_id));
INSERT INTO gdoc_export_sizes_0018 (remote_id, file_id, modified_time, size, seen_at)
  SELECT remote_id, file_id, modified_time, size, seen_at FROM gdoc_export_sizes;

CREATE TABLE oauth_states_0018 (state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, actor TEXT NOT NULL,
  draft_sealed TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
INSERT INTO oauth_states_0018 (state_hash, provider, actor, draft_sealed, created_at, expires_at)
  SELECT state_hash, provider, actor, draft_sealed, created_at, expires_at FROM oauth_states;

-- The two tables that reference remotes with ON DELETE CASCADE are emptied by hand, so the
-- refill below does not depend on DROP TABLE running the cascade.
DELETE FROM oauth_tokens;
DELETE FROM gdoc_export_sizes;

DROP TABLE remotes;
-- As 0008 made it, without the CHECK on type (Ruling R1).
CREATE TABLE remotes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
  config_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
  SELECT id, name, type, config_sealed, created_by, created_at, updated_at FROM remotes_0018;
INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
  SELECT remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at FROM oauth_tokens_0018;
INSERT INTO gdoc_export_sizes (remote_id, file_id, modified_time, size, seen_at)
  SELECT remote_id, file_id, modified_time, size, seen_at FROM gdoc_export_sizes_0018;

-- oauth_states: as 0009 made it, without the CHECK on provider. A sign-in in progress and a kept
-- retry (a `retry:` row) survive.
DROP TABLE oauth_states;
CREATE TABLE oauth_states (
  state_hash   TEXT PRIMARY KEY,                       -- hex SHA-256 of the state, or retry: and a hash
  provider     TEXT NOT NULL,                          -- the registry validates it (Ruling R1)
  actor        TEXT NOT NULL,                          -- the Access identity that started the flow
  draft_sealed TEXT NOT NULL,                          -- credential key, AAD oauth-state:<state_hash>
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX oauth_states_expires ON oauth_states(expires_at);
INSERT INTO oauth_states (state_hash, provider, actor, draft_sealed, created_at, expires_at)
  SELECT state_hash, provider, actor, draft_sealed, created_at, expires_at FROM oauth_states_0018;

-- The guard: a lost (or an extra) row fails the CHECK, and the whole migration rolls back.
CREATE TABLE check_0018 (lost INTEGER NOT NULL CHECK (lost = 0));
INSERT INTO check_0018 (lost)
  SELECT (SELECT COUNT(*) FROM remotes_0018) - (SELECT COUNT(*) FROM remotes)
  UNION ALL SELECT (SELECT COUNT(*) FROM oauth_tokens_0018) - (SELECT COUNT(*) FROM oauth_tokens)
  UNION ALL SELECT (SELECT COUNT(*) FROM gdoc_export_sizes_0018) - (SELECT COUNT(*) FROM gdoc_export_sizes)
  UNION ALL SELECT (SELECT COUNT(*) FROM oauth_states_0018) - (SELECT COUNT(*) FROM oauth_states);
DROP TABLE check_0018;

DROP TABLE remotes_0018;
DROP TABLE oauth_tokens_0018;
DROP TABLE gdoc_export_sizes_0018;
DROP TABLE oauth_states_0018;
