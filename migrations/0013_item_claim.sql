-- Audit fix wave (2026-11-15), C2 M-1. claim: the token of the batch-step attempt that holds this
-- whole-file item (8 hex). NULL: never claimed by a fenced attempt (planned only, a multipart
-- item, a row from before this migration), or put back to pending by a cancel or the janitor. A
-- finished item keeps the claim it finished under. The temp name of the item's upload carries it
-- (engine/streams.ts tempPathFor), and every write that records the item's outcome requires it,
-- so an attempt that timed out and kept running cannot record an item its retry took over.
-- Additive: no table is rebuilt.
ALTER TABLE run_items ADD COLUMN claim TEXT;
