-- Repair after verify (preview fixes, 2026-11-14). repair = 1: a verify run found the live copy of
-- this entry missing or damaged (shared/verify-findings.ts REPAIR_CODES). The plan step copies
-- such a file again instead of skipping it (src/engine/plan.ts); the index upsert of a successful
-- copy sets it back to 0 (src/db/index-entries.ts). Additive: no table is rebuilt.
ALTER TABLE index_entries ADD COLUMN repair INTEGER NOT NULL DEFAULT 0;
