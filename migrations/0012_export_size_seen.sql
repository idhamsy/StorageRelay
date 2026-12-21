-- Pre-release (2026-11-15). seen_at: when this export size was last read or written (ms). The
-- scheduler deletes rows not seen for 90 days (src/db/oauth.ts), so sizes of Google documents
-- that no longer exist do not pile up. Additive: no table is rebuilt. Existing rows count as
-- seen now.
ALTER TABLE gdoc_export_sizes ADD COLUMN seen_at INTEGER NOT NULL DEFAULT 0;
UPDATE gdoc_export_sizes SET seen_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
CREATE INDEX gdoc_export_sizes_seen ON gdoc_export_sizes(seen_at);
