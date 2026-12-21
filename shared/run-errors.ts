/**
 * Fixed run errors, shared by the Worker (which stores the text as the run's `error`), the web UI
 * (which recognises some to add guidance) and the failure email (src/notify/texts.ts `runReason`,
 * which shows only texts it recognises). One source, so they cannot drift. Plain data: no
 * imports, no runtime APIs.
 */

/** The run's error for an SFTP host key that is not the pinned one (a fixed text: no host, no fingerprint). */
export const HOST_KEY_CHANGED =
  "the SFTP server's host key changed — nothing was sent; check the server, then edit the remote and confirm the new key";

/** The run's error for credentials the source or the destination refused (src/workflows/transfer-run.ts `fatalMessage`). */
export const refusedAccess = (side: "source" | "destination"): string => `${side} refused access — reconnect the remote`;

/** The run's error when the scan finds no source folder. */
export const SOURCE_FOLDER_NOT_FOUND = "source folder not found";

/**
 * A verify run's error when every object of a page was refused with an HTTP 403 that is about the
 * objects (an ACL, a policy on a prefix), not the account: reconnecting would not help (decision
 * 15; only `isRunLevel` errors say "reconnect").
 */
export const VERIFY_ACCESS_REFUSED = "the destination refused access to the objects being checked (HTTP 403)";

/**
 * A verify run's error when it read nothing at all (controller ruling, Task 7 fix round 1): a page
 * ran out of attempts without reading any object, and no object was ever verified or found
 * damaged. Its "not verified" findings stay listed.
 */
export const VERIFY_NOTHING_READ = "the destination could not be read: nothing was verified";

/** A verify run's error when its pages kept failing (src/engine/verify.ts). */
export const VERIFY_KEPT_FAILING = "the verify step kept failing";

/** Stored on an active run the scheduler finds with its Workflow gone (src/scheduler.ts). */
export const STOPPED_UNEXPECTEDLY = "the run stopped unexpectedly";

/** Stored on a run whose Workflow could not be created; the cause goes to the log only (src/api/runs.ts). */
export const START_FAILED = "the run could not be started";
