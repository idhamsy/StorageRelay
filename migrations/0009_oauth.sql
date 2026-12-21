-- Google Drive and OneDrive with OAuth (Plan 3C): the connect flow, the token store, the export
-- size cache, and the carry of a resumable upload session.
--
-- oauth_tokens and gdoc_export_sizes reference remotes(id) with ON DELETE CASCADE. Any later
-- migration that rebuilds remotes (as 0008 did) must rebuild or re-point these two tables in the
-- same migration, or dropping remotes cascades and every OAuth remote loses its tokens.

-- One row per OAuth flow in progress (spec §8.1). The state value itself is never stored.
CREATE TABLE oauth_states (
  state_hash   TEXT PRIMARY KEY,                       -- hex SHA-256 of the state
  provider     TEXT NOT NULL CHECK (provider IN ('gdrive','onedrive')),
  actor        TEXT NOT NULL,                          -- the Access identity that started the flow
  draft_sealed TEXT NOT NULL,                          -- credential key, AAD oauth-state:<state_hash>
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX oauth_states_expires ON oauth_states(expires_at);

-- Cached access token and the newest refresh token of an OAuth remote, never in remotes.config_sealed.
CREATE TABLE oauth_tokens (
  remote_id    TEXT PRIMARY KEY REFERENCES remotes(id) ON DELETE CASCADE,
  token_sealed TEXT,                                   -- credential key, AAD oauth-token:<remote_id>, NULL: no token yet, only a reconnect flag
  expires_at   INTEGER NOT NULL,                       -- access token expiry, ms
  reconnect    TEXT CHECK (reconnect IS NULL OR reconnect IN ('revoked','client_rejected')),
  updated_at   INTEGER NOT NULL
);

-- Size of the last export of a Google-native file (Task 10), so an unchanged document is not exported again.
CREATE TABLE gdoc_export_sizes (
  remote_id     TEXT NOT NULL REFERENCES remotes(id) ON DELETE CASCADE,
  file_id       TEXT NOT NULL,
  modified_time TEXT NOT NULL,
  size          INTEGER NOT NULL,
  PRIMARY KEY (remote_id, file_id)
) WITHOUT ROWID;

-- The bytes a resumable-session adapter has not sent yet (Task 2, D18): sealed like the session, in its own column.
ALTER TABLE run_items ADD COLUMN unsent_sealed TEXT;
