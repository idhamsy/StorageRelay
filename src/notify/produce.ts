/**
 * The producers of the email queue (email notifications v1): each turns what the tables say now
 * into `notifications` rows (src/db/notifications.ts), is safe to repeat on every tick (a row's
 * dedupe key is inserted ON CONFLICT DO NOTHING) and never makes a row for an event older than
 * STALE_AFTER_MS or than `cfg.since` (turning notifications on never mails a backlog).
 *
 * `produceRunOutcomes` (Task 4): run emails come from the tick reading `runs`, not from the
 * Workflow (plan R7: a run ends in five places, two outside the Workflow), at most one tick late.
 * One row per run that ended `failed` or `succeeded_with_errors` (never `cancelled`), key
 * `run:<id>:<status>`, `detail` `<run kind>:<status>`. Plan R20, in the same statement: a failure
 * is inserted only when
 *  1. it is the job's latest-ended failure of its run kind among the candidates (two that ended
 *     between two ticks give one row), and
 *  2. it is not held back by an earlier failure email of that job and kind. An earlier row holds
 *     it back when the row is neither `dropped` nor `failed` (an email never delivered holds
 *     nothing back) and the row's anchor, the `ended_at` of the run it mailed (the row's
 *     `created_at` if that run has been pruned), is less than 24 hours before this failure ended;
 *     unless a run of that job and kind succeeded after the anchor and before this failure ended.
 * Rule 2 is a fact about the two runs, not about the tick's time, so it gives every tick the same
 * answer for a run: a failure held back stays held back (it is not mailed a day late, when the
 * earlier row grows old, nor after a later success), and a quick success between a failure and
 * the tick that made its row still lifts the hold for the next failure. A failure that is not
 * mailed leaves no row. A run that could not be started is an ordinary failed run here, so the
 * scheduler's retries of one occurrence (up to 12 ticks) give one email.
 *
 * Task 5 (plan R17): a run that ended `succeeded` gets a row too (same window, same key shape
 * `run:<id>:succeeded`, `detail` `<run kind>:succeeded`) when its job has `notify_success` on, as
 * the job is at the tick, and the run ended at or after `notify_success_at`, when the switch was
 * last turned on (migration 0017, owner ruling 2026-11-27; NULL never matches). So turning the
 * switch on mails no run that ended before it, however recent; a run that was active at the save
 * is mailed when it ends. It must also be the job's latest-ended clean run of its run kind among
 * the candidates (the shape of R20's rule 1), which now only bounds a burst: two clean runs that
 * end between two ticks give one email, for the later; in normal operation (one clean run between
 * two ticks) every run is mailed. R20's rule 2 does not limit it, and its row never holds a failure
 * back; the succeeded run itself lifts a hold as any success does. The sender sends success rows
 * after every other due row (src/db/notifications.ts `dueNotifications`), so they never delay a
 * failure email under the send limits.
 *
 * `produceAccess` (Task 6, plan R10, R11): the expiry reminders and "Reconnect needed", from the
 * OAuth token rows (`listAccessStates`, nothing unsealed), in one pass and one batch. For each
 * remote, with `gen` its token generation (`connected_at`, 0 on a row older than migration 0015)
 * and E its reported expiry:
 *  1. Reconnect, decided first: flagged now, E null or still ahead, and no `reconnect` row of the
 *     remote made in the last 24 hours → key `reconnect:<id>:<reconnect_at or 0>`, `detail` the
 *     reason code. The flag's age does not matter (the stated exception to "nothing older than 24
 *     hours"): a flag still set is still to act on. `reconnect_at` is read only while the flag is
 *     set (a refresh by code older than Task 1 clears the flag and leaves its time).
 *  2. Expiry: the latest due step (src/notify/expiry-steps.ts) → key `expiry:<id>:<gen>:<step>`,
 *     `detail` the step; unless the remote is flagged now and rule 1 inserts a row for it now, or a
 *     `reconnect` row of it was made in this generation (`created_at >= gen`). Only while the flag
 *     is set: once it clears without a reconnect, the generation's remaining steps go on. A remote
 *     flagged at or after its expiry (`reconnect_at >= E`) gets rule 2 only and is never
 *     suppressed, even when an earlier flagging of the generation was mailed (rule 1 needs E
 *     ahead; R11: a flagged remote whose expiry has passed gets the expiry series only).
 * Rows are pruned after 30 days, so the 24-hour check and the keys forget then: a remote left
 * flagged that long is mailed once more (accepted, plan Global Constraints). Any row of the key
 * counts, `failed` and `dropped` too: a "Reconnect needed" that was never delivered is not made
 * again while the flag stays set (accepted, review M2, recorded). An expiry written by
 * a stale Workflow instance's refresh of the chain before a reconnect never reaches the row: the
 * store keeps the later expiry (src/db/oauth.ts putOAuthToken), so it spends no step of the new
 * generation.
 *
 * A token row of a type this build does not know (`isOAuthType` false: the database was written
 * by a newer build) gets no row: this build has no text for its provider, and the Remotes page
 * offers only Delete for such a remote.
 */
import { enqueueStmt, STALE_AFTER_MS } from "../db/notifications.js";
import { listAccessStates } from "../db/oauth.js";
import { accessExpiresAt } from "../oauth/expiry.js";
import { isOAuthType } from "../providers/registry.js";
import type { NotifyConfig } from "./config.js";
import { expiryStep } from "./expiry-steps.js";

/** R20: one failure email per job and run kind in this window. */
const REPEAT_WINDOW_MS = 86_400_000;

/** The run statuses mailed as failures (R20 limits them). */
const FAILURES = "('failed', 'succeeded_with_errors')";

/** The run status mailed as a success (Task 5). */
const SUCCESSES = "('succeeded')";

/**
 * `r` is the job's latest-ended run of its kind among the candidates whose status is in
 * `statuses` (ties broken by id): two that ended between two ticks give one row, for the later.
 */
const latestOf = (statuses: string) => `NOT EXISTS (
             SELECT 1 FROM runs l
             WHERE l.job_id = r.job_id AND l.kind = r.kind AND l.status IN ${statuses} AND l.ended_at >= ?2
               AND (l.ended_at > r.ended_at OR (l.ended_at = r.ended_at AND l.id > r.id)))`;

/** When the earlier email's failure ended: the end of the run row `n` mailed, else when `n` was made. */
const ANCHOR = "COALESCE((SELECT f.ended_at FROM runs f WHERE f.id = n.run_id), n.created_at)";

/** One INSERT … SELECT. Returns nothing; safe to repeat. */
export async function produceRunOutcomes(db: D1Database, cfg: NotifyConfig, now: number): Promise<void> {
  // ?1 now, ?2 the oldest end mailed, ?3 R20's window. The first branch is a success of a job
  // with the switch on (Task 5) that ended once the switch was on (`notify_success_at`; a NULL
  // compares false): the latest of its kind, never limited by R20's rule 2; the second
  // a failure, under R20's rules 1 and 2. Only failure rows hold a failure back: the hold's
  // `detail` list leaves out `<kind>:succeeded`, so a success's own row never does (its run, as
  // `s`, can lift a hold).
  await db
    .prepare(
      `INSERT INTO notifications (dedupe_key, kind, job_id, run_id, detail, created_at, next_try_at)
       SELECT 'run:' || r.id || ':' || r.status, 'run', r.job_id, r.id, r.kind || ':' || r.status, ?1, ?1
       FROM runs r
       WHERE r.ended_at >= ?2 AND (
         (r.status IN ${SUCCESSES}
           AND EXISTS (
             SELECT 1 FROM jobs j
             WHERE j.id = r.job_id AND j.notify_success = 1 AND r.ended_at >= j.notify_success_at)
           AND ${latestOf(SUCCESSES)})
         OR (r.status IN ${FAILURES}
           AND ${latestOf(FAILURES)}
           AND NOT EXISTS (
             SELECT 1 FROM notifications n
             WHERE n.kind = 'run' AND n.job_id = r.job_id
               AND n.detail IN (r.kind || ':failed', r.kind || ':succeeded_with_errors')
               AND n.status NOT IN ('dropped', 'failed')
               AND ${ANCHOR} > r.ended_at - ?3
               AND NOT EXISTS (
                 SELECT 1 FROM runs s
                 WHERE s.job_id = r.job_id AND s.kind = r.kind AND s.status = 'succeeded'
                   AND s.ended_at > ${ANCHOR} AND s.ended_at < r.ended_at))))
       ON CONFLICT (dedupe_key) DO NOTHING`,
    )
    .bind(now, Math.max(cfg.since, now - STALE_AFTER_MS), REPEAT_WINDOW_MS)
    .run();
}

/** R11: at most one "Reconnect needed" per remote in this window, whatever flips the flag. */
const RECONNECT_WINDOW_MS = 86_400_000;

/** The `reconnect` rows already made (any status), by remote: their keys and when each was made. */
async function reconnectRows(db: D1Database): Promise<Map<string, { key: string; createdAt: number }[]>> {
  const { results } = await db
    .prepare("SELECT remote_id, dedupe_key, created_at FROM notifications WHERE kind = 'reconnect' AND remote_id IS NOT NULL")
    .all<{ remote_id: string; dedupe_key: string; created_at: number }>();
  const byRemote = new Map<string, { key: string; createdAt: number }[]>();
  for (const r of results) {
    const list = byRemote.get(r.remote_id) ?? [];
    list.push({ key: r.dedupe_key, createdAt: r.created_at });
    byRemote.set(r.remote_id, list);
  }
  return byRemote;
}

/** The expiry reminders and "Reconnect needed" (see the header). One read pass, one batch; safe to repeat. */
export async function produceAccess(db: D1Database, now: number): Promise<void> {
  const states = (await listAccessStates(db)).filter((s) => isOAuthType(s.type));
  if (states.length === 0) return;
  const made = await reconnectRows(db);
  const inserts: D1PreparedStatement[] = [];
  for (const s of states) {
    const gen = s.connectedAt ?? 0;
    const expiresAt = accessExpiresAt(s);
    const flagged = s.reconnect !== null;
    const earlier = made.get(s.remoteId) ?? [];
    // Rule 1. "Inserts" means a row this call really adds: a key already made (however long ago,
    // e.g. `reconnect:<id>:0` of an older generation) is not a new email and suppresses nothing.
    let reconnectInserted = false;
    if (s.reconnect !== null && (expiresAt === null || expiresAt > now)) {
      const key = `reconnect:${s.remoteId}:${s.reconnectAt ?? 0}`;
      const recent = earlier.some((r) => r.createdAt > now - RECONNECT_WINDOW_MS);
      if (!recent && !earlier.some((r) => r.key === key)) {
        inserts.push(enqueueStmt(db, { dedupeKey: key, kind: "reconnect", remoteId: s.remoteId, detail: s.reconnect }, now));
        reconnectInserted = true;
      }
    }
    // Rule 2. A flag set at or after the expiry never suppresses (R11: a flagged remote whose
    // expiry has passed gets the expiry series only), even when an earlier flagging of this
    // generation was mailed and cleared (Task 6 review I1). A flag whose time is unknown
    // (`reconnect_at` NULL, code older than Task 1) is taken as set before the expiry.
    if (expiresAt === null) continue;
    const step = expiryStep(expiresAt, now);
    if (step === null) continue;
    const flaggedAfterExpiry = s.reconnectAt !== null && s.reconnectAt >= expiresAt;
    if (flagged && !flaggedAfterExpiry && (reconnectInserted || earlier.some((r) => r.createdAt >= gen))) continue;
    inserts.push(enqueueStmt(db, { dedupeKey: `expiry:${s.remoteId}:${gen}:${step}`, kind: "expiry", remoteId: s.remoteId, detail: step }, now));
  }
  if (inserts.length > 0) await db.batch(inserts);
}
