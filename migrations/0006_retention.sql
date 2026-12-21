-- Retention (src/db/retention.ts): the cron tick keeps a run row while an index entry names it,
-- and deletes audit rows past their age. Both lookups need an index, or every tick would read
-- the whole table (D1 bills rows read).
CREATE INDEX index_entries_last_run ON index_entries(last_run_id);
CREATE INDEX audit_at ON audit(at);
-- Cleanup after dead runs (src/workflows/transfer-run.ts, `cleanUpDeadRuns`): the few items that
-- still hold an upload session, without reading every item of the job's earlier runs.
CREATE INDEX run_items_session ON run_items(run_id) WHERE session_sealed IS NOT NULL;
