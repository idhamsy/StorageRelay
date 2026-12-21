-- The key id of the MASTER_KEY an encrypt job's copy was made under: FORMAT.md §2.2, lowercase
-- hex of SHA-256(MASTER_KEY)[0..8] (the fingerprint Settings shows and every ECS1 header holds;
-- never key material). NULL for plain and decrypt copies, and for rows written before this
-- migration. The plan skips an encrypt job's unchanged file only when it equals the key id in
-- use; otherwise it re-proves the destination's header under that key (src/engine/plan.ts).
ALTER TABLE index_entries ADD COLUMN key_id TEXT;
