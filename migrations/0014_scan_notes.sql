-- Name encoding (2026-11-17). Things the scan saw but makes no item of, counted for the run's
-- warning (src/engine/scan.ts SCAN_WARNING_SQL): scan_empty_folders, folders below the job's
-- source folder whose listing was empty (the app copies files only, so they are not recreated);
-- scan_temp_files, files skipped because they carry the app's temporary upload name
-- (.ecs-tmp-<8 hex>-<16 hex>). Rows from before this migration count 0.
-- run_items.fold: the key under which a destination that may ignore case or Unicode form would
-- see this item's name (the clash check of the name-encoding plan, Task 8); NULL when not
-- computed. The partial index serves the twin lookup by (run_id, fold) and holds only the rows
-- that have one. Additive: no table is rebuilt.
ALTER TABLE runs ADD COLUMN scan_empty_folders INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN scan_temp_files INTEGER NOT NULL DEFAULT 0;
ALTER TABLE run_items ADD COLUMN fold TEXT;
CREATE INDEX run_items_fold ON run_items(run_id, fold) WHERE fold IS NOT NULL;
