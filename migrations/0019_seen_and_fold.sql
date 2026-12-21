-- 0019: unchanged files are no longer stored as run items (plan 2026-12-02 "fewer D1 writes").
-- seen_run_id: the run whose scan last found the file unchanged (the scan marks the entry
--   instead of inserting a run_items row; only the job's active run writes it, and only
--   `= this run` is ever tested, so it is never cleared). In no index, on purpose: an index on it
--   would cost two more rows written per file and run.
-- fold: the clash key (src/engine/paths.ts clashKey) of the entry's destination path, for jobs
--   whose names can clash; written when the entry is inserted, or back-filled by the scan.
-- runs.files_unchanged / bytes_unchanged: the files the scan settled and their bytes (they are
--   in files_skipped and bytes_total too; bytes_unchanged moves into bytes_done when the run
--   leaves scanning). runs.mirror_state may now hold 'settled' (no CHECK constraint): a run whose
--   scan settled a file; new code reads it as undecided, an older Worker deletes nothing for it.
-- Additive: no table is rebuilt, nothing is dropped. The Worker of `main` names its columns in
-- every write to these two tables, so its writes still work and leave the new columns NULL / 0.
-- The partial index holds no row until a fold is written: building it reads index_entries once.
ALTER TABLE index_entries ADD COLUMN seen_run_id TEXT;
ALTER TABLE index_entries ADD COLUMN fold TEXT;
CREATE INDEX index_entries_fold ON index_entries(job_id, fold) WHERE fold IS NOT NULL;
ALTER TABLE runs ADD COLUMN files_unchanged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN bytes_unchanged INTEGER NOT NULL DEFAULT 0;
