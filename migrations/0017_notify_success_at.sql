-- Email notifications v1, owner ruling 2026-11-27 (Gate B2): "Email me when this job finishes"
-- mails only a run that ends after the switch was turned on. jobs.notify_success_at is when the
-- switch last went from off to on (ms); NULL while it is off, or when the time is unknown (a row
-- switched on by a Worker older than this migration). The server alone writes it
-- (src/db/jobs.ts); it is not in the API's job view nor in the settings file. The producer
-- (src/notify/produce.ts) mails a clean run only when it ended at or after it; NULL never matches.
-- Backfill: a job whose switch is already on keeps working, from its last save (`updated_at`, at
-- or after the save that turned the switch on), so a run that ended before that save is not
-- mailed late.
-- Additive: no table is rebuilt (0009's warning about remotes and its cascades). Pinned older
-- Worker versions and running Workflow instances share this database: every insert into jobs
-- names its columns, so their writes still work and leave the new column NULL.
ALTER TABLE jobs ADD COLUMN notify_success_at INTEGER;
UPDATE jobs SET notify_success_at = updated_at WHERE notify_success = 1;
