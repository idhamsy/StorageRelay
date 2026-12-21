/**
 * The limits of an SFTP remote set to "whole files only" (plan 2026-12-04), shared by the Worker,
 * whose adapter and engine refuse a file over the limit, and the web UI, whose form states it.
 * One source, so the two cannot drift. Plain data: no imports, no runtime APIs.
 */

/**
 * Largest stored size sent in one write to an SFTP remote set to "whole files only". The bound is
 * CPU (Gate A, plan Ruling 10 bound 2): a 5 GiB write from an SFTP source to an SFTP destination
 * with encryption used 281,650 ms of CPU in one invocation, about 55 ms per MiB, so 2 GiB keeps
 * one write under half of Cloudflare's 300,000 ms per invocation.
 */
export const SFTP_WHOLE_MAX_GIB = 2;
export const SFTP_WHOLE_MAX_BYTES = SFTP_WHOLE_MAX_GIB * 1024 ** 3;
/** Minutes a batch attempt gives a file that is alone in it (Task 6); the step itself may run 60. */
export const WHOLE_STEP_BUDGET_MIN = 50;
/**
 * Minutes of its step a part's body may take, counted from the step's start (plan
 * 2026-11-29-pcloud-api, 10.7, R26): the part watch's deadline is never later. The step itself
 * may run 60; what follows the body (the destination's answer, the record in D1) needs the rest.
 */
export const PART_STEP_BUDGET_MIN = 58;
/**
 * The same on the try that fails the item when the watch stops its part (`slowFails`): that stop
 * is followed by the abort of the upload, one more request to the destination, which needs time
 * of its own (10.7, revision 7.4.2 m3).
 */
export const PART_STEP_BUDGET_FAIL_MIN = 50;
/** "2 GiB", "3 MiB" or "1234 bytes": the largest whole unit that divides `bytes`. */
export function sizeLimitText(bytes: number): string {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  if (bytes % GiB === 0) return `${bytes / GiB} GiB`;
  if (bytes % MiB === 0) return `${bytes / MiB} MiB`;
  return `${bytes} bytes`;
}
