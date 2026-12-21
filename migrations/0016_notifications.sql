-- Email notifications v1, Task 3 (2026-11-26): everything Tasks 3 to 8b need, made in one
-- migration (Task 7's column is not needed: Gate A showed Google reports the expiry).
-- app_settings: the app's own settings, key/value, plain text (plan R4): the notification
-- addresses are not secrets and are shown on the Settings page; nothing here is sealed. Keys start
-- `notify.` (src/notify/config.ts KEYS).
-- notifications: the email queue (Tasks 4 to 8b), one row per email, made unique by its
-- dedupe_key. It holds ids and fixed codes only, never a name, a path, an address or a provider's
-- text; `kind` has no CHECK, so a later kind needs no table rebuild (the sender drops a kind it
-- does not know); the ids have no foreign key, so a deleted subject drops the row when it is sent.
-- jobs: notify_success (Task 5, plan R17) and the skip note of Tasks 8 and 8b (skip_reason is
-- 'active' or 'reconnect', NULL with skip_at). Unused by Task 3 itself.
-- Additive: no table is rebuilt (0009's warning about remotes and its cascades). Pinned older
-- Worker versions and running Workflow instances share this database: every insert into jobs
-- names its columns, so their writes still work and leave the new columns at their defaults.
CREATE TABLE app_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE notifications (
  id          INTEGER PRIMARY KEY,
  dedupe_key  TEXT NOT NULL UNIQUE,
  kind        TEXT NOT NULL,
  remote_id   TEXT, job_id TEXT, run_id TEXT,
  detail      TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','dropped')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  next_try_at INTEGER NOT NULL,
  sent_at     INTEGER,
  last_error  TEXT
);
CREATE INDEX notifications_due ON notifications(status, next_try_at);

ALTER TABLE jobs ADD COLUMN notify_success INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN skip_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN skip_at INTEGER;
ALTER TABLE jobs ADD COLUMN skip_run_id TEXT;
ALTER TABLE jobs ADD COLUMN skip_reason TEXT;
ALTER TABLE jobs ADD COLUMN skip_remote_id TEXT;
