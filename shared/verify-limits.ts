/**
 * Verify batch sizes (Plan 3D), shared by the Worker, which pages a verify run by them, and the
 * web UI, which tells the user why the count moves in jumps. One source, so the two cannot drift.
 * Plain data: no imports, no runtime APIs.
 */

/** Objects one step of a quick verify checks, then adds to the run's counters together. */
export const VERIFY_QUICK_PAGE = 200;
/** A full verify's step: up to this many files … */
export const VERIFY_FULL_FILES = 50;
/** … or this many stored bytes, whichever comes first (1 GiB). */
export const VERIFY_FULL_BYTES = 1024 ** 3;
