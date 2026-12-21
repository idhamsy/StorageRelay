/**
 * When an OAuth remote's access ends, and what follows from it (email notifications v1, plan
 * R9, R12, R19). Pure: the state comes from `listAccessStates` (src/db/oauth.ts).
 *
 * - `accessExpiresAt`: the refresh token's expiry the provider reported (`refresh_expires_at`),
 *   or null. The app never estimates one (Gate A: Google reports it, on refreshes too).
 * - `needsReconnect`: for warnings and the banner. "expired" once that time has come, else
 *   "reconnect" while the remote is flagged, else null.
 * - `blocksRuns`: whether a run on the remote is refused ("Run now", "Verify", and from Task 8b
 *   the scheduler): flagged, or past an expiry the provider REPORTED (a reported expiry heals at
 *   the next refresh that works, R9).
 * - `firstBlocking`: which of a job's remotes blocks, the first in the order given (the source
 *   before the destination); shared by those three callers.
 */
import type { AccessState } from "../db/oauth.js";

export { WARN_WITHIN_MS } from "../../shared/expiry-text.js";

/** The refresh token's expiry the app knows of (ms), or null. */
export function accessExpiresAt(s: Pick<AccessState, "refreshExpiresAt">): number | null {
  return s.refreshExpiresAt;
}

/** "expired" once the access has expired, else "reconnect" while flagged, else null. */
export function needsReconnect(s: AccessState, now: number): "expired" | "reconnect" | null {
  const expiresAt = accessExpiresAt(s);
  if (expiresAt !== null && expiresAt <= now) return "expired";
  return s.reconnect !== null ? "reconnect" : null;
}

/** Whether a run on this remote is refused (R12, R19): flagged, or past an expiry the provider REPORTED. */
export function blocksRuns(s: Pick<AccessState, "reconnect" | "refreshExpiresAt">, now: number): boolean {
  return s.reconnect !== null || (s.refreshExpiresAt !== null && s.refreshExpiresAt <= now);
}

/**
 * The state of the first of `remoteIds`, in the order given, that `blocksRuns` at `now`, or null.
 * A remote with no state in `states` (not OAuth, no token row written yet, or unknown) never
 * blocks. Run now and Verify (src/api/jobs.ts refuseIfReconnectNeeded) and the scheduler (Task 8b,
 * src/scheduler.ts) share it, so they cannot disagree on which remote blocks.
 */
export function firstBlocking<S extends Pick<AccessState, "reconnect" | "refreshExpiresAt">>(
  states: ReadonlyMap<string, S>,
  remoteIds: readonly string[],
  now: number,
): S | null {
  for (const id of remoteIds) {
    const state = states.get(id);
    if (state !== undefined && blocksRuns(state, now)) return state;
  }
  return null;
}
