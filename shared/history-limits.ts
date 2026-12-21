/**
 * Run history limits (owner decision 2026-11-28), shared by the Worker, whose cleanup applies
 * them (src/db/retention.ts), and the web UI, which tells the user why a run is gone or why its
 * file list is shortened. One source, so the two cannot drift. Plain data: no imports, no
 * runtime APIs.
 */

/** Runs each job keeps, per kind (transfer, verify). Older finished runs are deleted. */
export const KEEP_RUNS = 5;
/**
 * Of those, the newest runs per kind that keep their whole file list. A finished transfer run
 * older than these keeps only the files it copied, failed on or deleted (src/db/retention.ts).
 */
export const KEEP_FULL_RUNS = 2;
