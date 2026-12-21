/**
 * Verify findings (Plan 3D), shared by the Worker (which stores a finding's code and shows its
 * sentence as the run item's `error`) and the web UI (which shows only these sentences, and
 * tells damage from "not verified"). One source, so the two cannot drift. Plain data: no
 * imports, no runtime APIs.
 *
 * Every code is in exactly one of three lists: REPAIR_CODES (src/db/verify.ts flags the index
 * entry of such a live copy, so the next backup copies the file again), OWNER_CODES (damage a
 * copy cannot repair) and NOT_VERIFIED_CODES (nothing was learned about the copy).
 */

export type FindingCode =
  | "missing"
  | "is_folder"
  | "size_mismatch"
  | "bad_header"
  | "wrong_key"
  | "corrupt"
  | "plain_size_mismatch"
  | "changed"
  | "unreadable"
  | "too_large"
  /** The provider finds two items of this name and picks none (its error code `duplicate_name`). */
  | "duplicate"
  /** The object at the path is not a stored copy: an exported document (`sizeMayDiffer`) or an item with no file. */
  | "not_a_copy";

/** The fixed sentence shown for each code; never a path. */
export const FINDING_TEXT: Readonly<Record<FindingCode, string>> = Object.freeze({
  missing: "missing at the destination",
  is_folder: "a folder is where the stored file should be",
  size_mismatch: "the stored size is not the size recorded for this copy",
  bad_header: "not an encrypted file of this app, or its header is damaged",
  wrong_key: "encrypted under another master key",
  corrupt: "damaged: its content failed the check",
  plain_size_mismatch: "its header states another size than the source file had",
  changed: "not verified: the file changed while it was being checked",
  unreadable: "not verified: the file could not be read",
  too_large: "not verified: too large for this storage",
  duplicate: "not verified: the storage holds two items of this name",
  not_a_copy: "not the stored copy: an exported document or an item with no file",
});

/**
 * Finding codes that mean "not verified" (counted in `files_skipped`), not "damaged" (counted in
 * `files_failed`). The run-items view files them as `skipped`; the UI never presents them as damage.
 */
const notVerified: FindingCode[] = ["unreadable", "too_large", "changed", "duplicate"];
export const NOT_VERIFIED_CODES: readonly FindingCode[] = Object.freeze(notVerified);

/** Findings after which the next backup copies the file again: the remote answered, and the object is not the recorded copy. */
const repair: FindingCode[] = ["missing", "size_mismatch", "bad_header", "wrong_key", "corrupt", "plain_size_mismatch"];
export const REPAIR_CODES: readonly FindingCode[] = Object.freeze(repair);

/**
 * Damage a copy cannot repair: the owner clears it at the storage. A copy cannot replace a folder
 * (and must never delete one); what an upload onto an exported document or an item with no file
 * does differs by provider.
 */
const owner: FindingCode[] = ["is_folder", "not_a_copy"];
export const OWNER_CODES: readonly FindingCode[] = Object.freeze(owner);
