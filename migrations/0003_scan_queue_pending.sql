-- The scan's unfinished folders only: finished ones keep their row (cursor = char(0) || 'done')
-- so they are never queued twice, but picking the next folder must not read them.
-- The WHERE clause is repeated verbatim by the queries in src/engine/scan.ts.
CREATE INDEX scan_queue_pending ON scan_queue(run_id, dir) WHERE cursor IS NULL OR cursor <> char(0) || 'done';
