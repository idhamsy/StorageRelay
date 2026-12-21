-- Lets item listings filtered by status page by path without a sort.
CREATE INDEX run_items_status_path ON run_items(run_id, status, path);
