-- Email notifications v1, Task 1 (2026-11-24): what the app knows about how long an OAuth
-- remote's access lasts, kept with its token row (src/db/oauth.ts putOAuthToken, markReconnect;
-- src/db/remotes.ts reconnectRemote, shareClientSecret).
-- refresh_expires_at: when the refresh token expires (ms), as the provider reported it in
-- `refresh_token_expires_in` (Google, for an app in Testing); NULL when it reported none. Never
-- inferred. A refresh that works after it, or that rotates the refresh token without reporting
-- one, clears it (plan R9).
-- connected_at: ms of the last connect or reconnect, the "token generation" the reminders are
-- keyed by; a refresh never changes it. NULL on rows older than this migration, and on a row a
-- refresh wrote first (the connect's own write failed).
-- reconnect_at: ms when `reconnect` was set; a second flagging keeps the first time; new code
-- clears it with the flag. NULL on flags set by code older than this migration.
-- Additive: no table is rebuilt (0009's warning about remotes and its cascades). Pinned older
-- Worker versions and running Workflow instances share this database: every insert into
-- oauth_tokens names its columns, so their writes still work. They leave these columns as they
-- were: NULL on a row they create, unchanged on an existing one. So:
-- - an old-code refresh clears `reconnect` but keeps a stale `reconnect_at` beside it: readers use
--   `reconnect_at` only where `reconnect IS NOT NULL` (new code's markReconnect stamps a new time
--   whenever `reconnect` is NULL, so it is not misled);
-- - an old-code reconnect (an older version serving the callback) keeps the previous
--   generation's `refresh_expires_at` and `connected_at` until the next write by new code (a
--   refresh, at the latest when the access token runs out, about an hour); a passed expiry kept
--   that way can refuse runs on the just-reconnected remote until then. Rare and self-healing.
ALTER TABLE oauth_tokens ADD COLUMN refresh_expires_at INTEGER;
ALTER TABLE oauth_tokens ADD COLUMN connected_at INTEGER;
ALTER TABLE oauth_tokens ADD COLUMN reconnect_at INTEGER;
