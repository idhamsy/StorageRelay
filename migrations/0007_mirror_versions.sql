-- Mirror deletions and previous versions (Plan 3A).
-- keep_versions: 0 is off, the API allows 0 to 100. keep_version_days: NULL is no age limit, the API allows 1 to 3650.
ALTER TABLE jobs ADD COLUMN mirror INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN keep_versions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN keep_version_days INTEGER;

-- warning: a fixed text, never a path. allow_large_delete: the one-shot approval given with Run now.
-- mirror_state: NULL, go, or skipped:<code>.
-- mirror_pending: the deletions a run skipped as too many (set with skipped:too_many), else NULL.
-- allow_delete_max: on an approved run, the mirror_pending it approved (the job's latest finished
-- run's): the run deletes only while its own count is at most this, else NULL.
ALTER TABLE runs ADD COLUMN files_deleted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN warning TEXT;
ALTER TABLE runs ADD COLUMN allow_large_delete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN mirror_state TEXT;
ALTER TABLE runs ADD COLUMN mirror_pending INTEGER;
ALTER TABLE runs ADD COLUMN allow_delete_max INTEGER;

-- run_items.action gains the value delete. SQLite cannot change a CHECK, so the table is rebuilt.
-- version_state: NULL, or absent when keepVersion found nothing to keep for the item in its run
-- (a retried attempt then keeps nothing, src/engine/versions.ts). kept is reserved.
CREATE TABLE run_items_v2 (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, path TEXT NOT NULL,
  size INTEGER NOT NULL, mtime INTEGER, validator TEXT,
  action TEXT NOT NULL DEFAULT 'pending' CHECK (action IN ('pending','copy','skip','delete')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','done','skipped','failed')),
  dst_path TEXT, parts_total INTEGER NOT NULL DEFAULT 0, parts_done INTEGER NOT NULL DEFAULT 0,
  part_in_flight INTEGER, session_sealed TEXT, error TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  version_state TEXT CHECK (version_state IN ('absent','kept')),
  PRIMARY KEY (run_id, path));
INSERT INTO run_items_v2 (run_id, path, size, mtime, validator, action, status, dst_path, parts_total, parts_done,
    part_in_flight, session_sealed, error, attempts)
  SELECT run_id, path, size, mtime, validator, action, status, dst_path, parts_total, parts_done,
    part_in_flight, session_sealed, error, attempts FROM run_items;
DROP TABLE run_items;
ALTER TABLE run_items_v2 RENAME TO run_items;
CREATE INDEX run_items_status ON run_items(run_id, status, action);
CREATE INDEX run_items_status_path ON run_items(run_id, status, path);
CREATE INDEX run_items_session ON run_items(run_id) WHERE session_sealed IS NOT NULL;

-- One row per previous version kept at the destination (src/engine/versions.ts).
-- path: relative to the source folder, as index_entries.path. dst_path: where the live copy was.
-- version_path: where the version is. created_at: the created_at of the run (ms), also the time in version_path.
CREATE TABLE file_versions (id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, dst_path TEXT NOT NULL, version_path TEXT NOT NULL,
  size INTEGER NOT NULL, validator TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('replaced','deleted')),
  created_at INTEGER NOT NULL, run_id TEXT NOT NULL, expired INTEGER NOT NULL DEFAULT 0,
  UNIQUE (job_id, path, run_id));
CREATE INDEX file_versions_expired ON file_versions(job_id, id) WHERE expired = 1;

-- Retention no longer keeps a run row because an index entry names it (review N2).
DROP INDEX index_entries_last_run;

-- The mirror plan pages a job's entries by row id (src/engine/mirror.ts): an index on job_id
-- alone is ordered by (job_id, rowid), so each page is a range seek, not a scan of the job.
CREATE INDEX index_entries_job ON index_entries(job_id);
