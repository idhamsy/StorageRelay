-- StorageRelay initial schema. Later tasks rely on these table and column names.

CREATE TABLE remotes (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, type TEXT NOT NULL CHECK (type IN ('s3','webdav')),
  config_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL,
  src_remote_id TEXT NOT NULL REFERENCES remotes(id), src_path TEXT NOT NULL,
  dst_remote_id TEXT NOT NULL REFERENCES remotes(id), dst_path TEXT NOT NULL,
  transform TEXT NOT NULL CHECK (transform IN ('encrypt','decrypt','plain')),
  kind TEXT NOT NULL CHECK (kind IN ('migrate','backup')), encrypt_names INTEGER NOT NULL DEFAULT 1,
  include_glob TEXT, exclude_glob TEXT,
  concurrency INTEGER NOT NULL DEFAULT 2 CHECK (concurrency BETWEEN 1 AND 3),
  part_size_mib INTEGER NOT NULL DEFAULT 256 CHECK (part_size_mib BETWEEN 16 AND 1024),
  strict INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE runs (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  workflow_instance_id TEXT, status TEXT NOT NULL CHECK (status IN ('queued','scanning','planning','transferring',
    'finalizing','succeeded','succeeded_with_errors','failed','cancelling','cancelled')),
  files_total INTEGER NOT NULL DEFAULT 0, files_done INTEGER NOT NULL DEFAULT 0, files_skipped INTEGER NOT NULL DEFAULT 0,
  files_failed INTEGER NOT NULL DEFAULT 0, bytes_total INTEGER NOT NULL DEFAULT 0, bytes_done INTEGER NOT NULL DEFAULT 0,
  error TEXT, triggered_by TEXT NOT NULL, created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL, started_at INTEGER, ended_at INTEGER);

CREATE UNIQUE INDEX runs_one_active_per_job ON runs(job_id)
  WHERE status IN ('queued','scanning','planning','transferring','finalizing','cancelling');

CREATE TABLE scan_queue (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, dir TEXT NOT NULL,
  cursor TEXT, PRIMARY KEY (run_id, dir));

CREATE TABLE run_items (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, path TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER, validator TEXT,
  action TEXT NOT NULL DEFAULT 'pending' CHECK (action IN ('pending','copy','skip')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','done','skipped','failed')),
  dst_path TEXT, parts_total INTEGER NOT NULL DEFAULT 0, parts_done INTEGER NOT NULL DEFAULT 0,
  part_in_flight INTEGER, session_sealed TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, path));

CREATE INDEX run_items_status ON run_items(run_id, status, action);

CREATE TABLE index_entries (job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE, path TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER, validator TEXT, dst_path TEXT NOT NULL, dst_size INTEGER NOT NULL,
  last_run_id TEXT NOT NULL, PRIMARY KEY (job_id, path));

CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
  action TEXT NOT NULL, target TEXT);
