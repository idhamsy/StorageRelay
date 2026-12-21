-- Remote types for Plans 3B and 3C: sftp, gdrive, onedrive. SQLite cannot change a CHECK, so the
-- table is rebuilt. jobs references remotes(id): foreign keys are deferred to the commit, and the
-- rows go back into a table named remotes, which is what settles them.
PRAGMA defer_foreign_keys = true;
-- A leftover from an attempt that did not commit (it cannot exist after a commit, costs nothing).
DROP TABLE IF EXISTS remotes_0008;
CREATE TABLE remotes_0008 (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
  config_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO remotes_0008 (id, name, type, config_sealed, created_by, created_at, updated_at)
  SELECT id, name, type, config_sealed, created_by, created_at, updated_at FROM remotes;
DROP TABLE remotes;
CREATE TABLE remotes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('s3','webdav','sftp','gdrive','onedrive')),
  config_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
  SELECT id, name, type, config_sealed, created_by, created_at, updated_at FROM remotes_0008;
DROP TABLE remotes_0008;
