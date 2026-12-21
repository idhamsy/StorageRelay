-- Verify runs (Plan 3D). kind: what the run does. verify_mode: quick or full, NULL on a transfer run.
-- verify_state: the position of a verify run as JSON, advanced by compare-and-set, NULL on a transfer run.
ALTER TABLE runs ADD COLUMN kind TEXT NOT NULL DEFAULT 'transfer' CHECK (kind IN ('transfer','verify'));
ALTER TABLE runs ADD COLUMN verify_mode TEXT CHECK (verify_mode IN ('quick','full'));
ALTER TABLE runs ADD COLUMN verify_state TEXT;

-- The latest transfer run and the latest verify run of a job are looked up separately, and retention keeps 20 of each.
CREATE INDEX runs_job_kind ON runs(job_id, kind, created_at);

-- One row per problem a verify run found, at most 1000 per run (src/engine/verify.ts).
-- path: relative to the source folder, as index_entries.path. version_at: 0 for the live copy,
-- else the created_at of the previous version checked. code: a fixed code, never a message.
CREATE TABLE verify_findings (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  path TEXT NOT NULL, version_at INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL, code TEXT NOT NULL,
  PRIMARY KEY (run_id, path, version_at));

-- The versions of one job by row id, for the version pages of a verify run and the all-versions list.
CREATE INDEX file_versions_job ON file_versions(job_id, id);
