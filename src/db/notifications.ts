/**
 * The email queue (`notifications`, migration 0016; email notifications v1, plan Task 4): one row
 * per email, made unique by its `dedupe_key`, so a producer may insert the same event on every
 * tick and only the first insert counts. A row holds ids and fixed codes only, never a name, a
 * path, an address or a provider's text; the email is rendered from the rows it names when it is
 * sent (plan R8).
 *
 * A row is `pending` until it is `sent`, `failed` (MAX_ATTEMPTS refusals, plan R6) or `dropped`
 * (notifications off, older than STALE_AFTER_MS, a subject that is gone, or a kind this build does
 * not render). Before each send the row is claimed (`claimNotification`: the attempt counted and
 * the next try set, a compare-and-set), so two ticks at once send it once; a crash between the send
 * and its record can repeat that one email after the wait, which is preferred to a lost alert.
 * Due rows are handed out with the per-job skip emails (Tasks 8 and 8b) after every other kind
 * but success, and the success emails (Task 5) last (`dueNotifications`).
 * `enqueueSkipStreakStmt` (Task 8) inserts a skipped-streak row only when the job has no other
 * one pending or sent from the last 24 hours. `enqueueReconnectSkipStmt` (Task 8b) is the one
 * insert that does not leave an existing row alone: it re-arms a `dropped` or `failed` row of its
 * key (never a `sent` one).
 *
 * The queue's timing constants live here, beside the statements that use them, and
 * src/notify/queue.ts re-exports them with its send limits.
 */

/** A row's kinds; `kind` has no CHECK, so the sender drops a kind it does not know. */
export type NotificationKind = "run" | "expiry" | "reconnect" | "skipped";

export interface NewNotification {
  dedupeKey: string;
  kind: NotificationKind;
  remoteId?: string;
  jobId?: string;
  runId?: string;
  detail?: string;
}

export interface NotificationRow extends Required<Pick<NewNotification, "dedupeKey" | "kind">> {
  id: number;
  remoteId: string | null;
  jobId: string | null;
  runId: string | null;
  detail: string | null;
  attempts: number;
  createdAt: number;
}

/** Sends of one row at most; the last refusal marks it `failed` (plan R6). */
export const MAX_ATTEMPTS = 5;
/** The wait after attempt n + 1 (5 min, 15 min, 1 h, 4 h; the fifth is never waited for). */
export const BACKOFF_MS = [5, 15, 60, 240, 240].map((m) => m * 60_000);
/** A row still pending this long after it was made is dropped: old news (plan R5). */
export const STALE_AFTER_MS = 86_400_000;
/** Rows are deleted this long after they were made (src/db/retention.ts). */
export const KEEP_MS = 30 * 86_400_000;

interface DbRow {
  id: number;
  dedupe_key: string;
  kind: string;
  remote_id: string | null;
  job_id: string | null;
  run_id: string | null;
  detail: string | null;
  attempts: number;
  created_at: number;
}

const toRow = (r: DbRow): NotificationRow => ({
  id: r.id,
  dedupeKey: r.dedupe_key,
  // As stored: a later build's kind reads as one this build does not render (the sender drops it).
  kind: r.kind as NotificationKind,
  remoteId: r.remote_id,
  jobId: r.job_id,
  runId: r.run_id,
  detail: r.detail,
  attempts: r.attempts,
  createdAt: r.created_at,
});

/** INSERT … ON CONFLICT (dedupe_key) DO NOTHING: a row made at `now`, due at once. */
export function enqueueStmt(db: D1Database, n: NewNotification, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO notifications (dedupe_key, kind, remote_id, job_id, run_id, detail, created_at, next_try_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT (dedupe_key) DO NOTHING`,
    )
    .bind(n.dedupeKey, n.kind, n.remoteId ?? null, n.jobId ?? null, n.runId ?? null, n.detail ?? null, now);
}

/** A job's skipped-streak emails (Task 8) are made at most once in this long (review I1, like R20). */
export const SKIP_STREAK_REPEAT_MS = 86_400_000;

/**
 * Task 8: the row that emails a streak of skipped occurrences of job `jobId` against its active
 * run `runId` (key `skipped-streak:<job>:<run>`, kind `skipped`, detail `streak`), made at `now`,
 * due at once. One statement: it inserts nothing while another streak row of the same job made in
 * the last SKIP_STREAK_REPEAT_MS is pending or sent (a job scheduled every 15 minutes whose runs
 * take an hour gives one email a day, not one per run; a dropped or failed row holds nothing back),
 * and nothing when the key is taken (`ON CONFLICT DO NOTHING`), so repeating it is safe.
 */
export function enqueueSkipStreakStmt(db: D1Database, jobId: string, runId: string, now: number): D1PreparedStatement {
  return db
    .prepare(
      // The WHERE also keeps SQLite from reading ON CONFLICT as a join constraint.
      `INSERT INTO notifications (dedupe_key, kind, remote_id, job_id, run_id, detail, created_at, next_try_at)
       SELECT ?1, 'skipped', NULL, ?2, ?3, 'streak', ?4, ?4
       WHERE NOT EXISTS (
         SELECT 1 FROM notifications
         WHERE kind = 'skipped' AND detail = 'streak' AND job_id = ?2
           AND status NOT IN ('dropped', 'failed') AND created_at > ?5)
       ON CONFLICT (dedupe_key) DO NOTHING`,
    )
    .bind(`skipped-streak:${jobId}:${runId}`, jobId, runId, now, now - SKIP_STREAK_REPEAT_MS);
}

/**
 * Task 8b (R19): the row that emails "a scheduled run of job `jobId` was not started because
 * remote `remoteId` needs a reconnect" (key `skipped-reconnect:<job>:<remote>:<generation>`, the
 * generation being the remote's `connected_at` or 0; kind `skipped`, detail `reconnect`), made at
 * `now`, due at once. The scheduler runs it at every occurrence it skips for that remote.
 *
 * Unlike every other kind (which is inserted with ON CONFLICT DO NOTHING, as the plan's Global
 * Constraints say), a row with this key that ended without an email (`dropped`: notifications
 * off, stale, or dropped at send time; `failed`: refused MAX_ATTEMPTS times) is re-armed: pending
 * again, attempts 0, made and due at `now`, its last error cleared (review I1). Otherwise the
 * key would stay spent for the whole generation and a job skipped every night would never be
 * mailed. A `sent` or `pending` row is left alone, so a job is still mailed at most once per remote
 * and generation; a re-arm happens only when the scheduler has just skipped for that same remote
 * and generation, so it cannot loop.
 */
export function enqueueReconnectSkipStmt(db: D1Database, jobId: string, remoteId: string, generation: number, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO notifications (dedupe_key, kind, remote_id, job_id, run_id, detail, created_at, next_try_at)
       VALUES (?1, 'skipped', ?2, ?3, NULL, 'reconnect', ?4, ?4)
       ON CONFLICT (dedupe_key) DO UPDATE SET status = 'pending', attempts = 0, created_at = excluded.created_at,
         next_try_at = excluded.next_try_at, sent_at = NULL, last_error = NULL
       WHERE notifications.status IN ('dropped', 'failed')`,
    )
    .bind(`skipped-reconnect:${jobId}:${remoteId}:${generation}`, remoteId, jobId, now);
}

/**
 * Pending rows whose next try is due at `now`, at most `limit`, in three groups:
 *  0. every row that is neither a per-job skip nor a success: run failures, a remote's expiry
 *     steps and "Reconnect needed" (and any other kind, a later build's included);
 *  1. the per-job `skipped` rows (Task 8's streak, Task 8b's "not started: needs a reconnect");
 *  2. the success emails of "Email me when this job finishes" (a `run` row whose `detail` is
 *     `<run kind>:succeeded`);
 * oldest first within each group. A remote's own email thus goes before the skip emails of its
 * jobs made in the same tick (the jobs loop makes those first, so they have lower ids; branch
 * review M2). The send limits (src/notify/queue.ts) are shared, so a flood of success emails can
 * only delay or drop other success emails, and a flood of skip emails only other skip and success
 * emails, never a failure or a reminder.
 */
export async function dueNotifications(db: D1Database, now: number, limit: number): Promise<NotificationRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, dedupe_key, kind, remote_id, job_id, run_id, detail, attempts, created_at
       FROM notifications WHERE status = 'pending' AND next_try_at <= ?1
       ORDER BY CASE WHEN kind = 'run' AND detail LIKE '%:succeeded' THEN 2 WHEN kind = 'skipped' THEN 1 ELSE 0 END, created_at, id
       LIMIT ?2`,
    )
    .bind(now, limit)
    .all<DbRow>();
  return results.map(toRow);
}

/**
 * Counts the attempt and sets the next try; false when another tick took it or it is no longer
 * pending or due. A compare-and-set on the attempts read with the row, so of two ticks that read
 * it only one claims it.
 */
export async function claimNotification(db: D1Database, row: NotificationRow, now: number): Promise<boolean> {
  const wait = BACKOFF_MS[Math.min(row.attempts, BACKOFF_MS.length - 1)]!;
  const res = await db
    .prepare(
      `UPDATE notifications SET attempts = attempts + 1, next_try_at = ?1
       WHERE id = ?2 AND status = 'pending' AND next_try_at <= ?3 AND attempts = ?4`,
    )
    .bind(now + wait, row.id, now, row.attempts)
    .run();
  return res.meta.changes === 1;
}

export async function markSent(db: D1Database, id: number, now: number): Promise<void> {
  await db.prepare("UPDATE notifications SET status = 'sent', sent_at = ?2 WHERE id = ?1").bind(id, now).run();
}

/**
 * Records the code (Cloudflare's `E_…` code or `binding_missing`, never a message); status
 * `failed` once attempts reached MAX_ATTEMPTS, else it stays pending for its next try.
 */
export async function markFailed(db: D1Database, id: number, code: string): Promise<void> {
  await db
    .prepare(
      `UPDATE notifications SET last_error = ?2, status = CASE WHEN attempts >= ?3 THEN 'failed' ELSE status END
       WHERE id = ?1 AND status = 'pending'`,
    )
    .bind(id, code, MAX_ATTEMPTS)
    .run();
}

export async function markDropped(db: D1Database, id: number): Promise<void> {
  await db.prepare("UPDATE notifications SET status = 'dropped' WHERE id = ?1 AND status = 'pending'").bind(id).run();
}

/**
 * `all`: every pending row → dropped (notifications are off: nothing is kept for later). Else
 * pending rows made before `now - STALE_AFTER_MS` → dropped.
 */
export async function dropPending(db: D1Database, now: number, all: boolean): Promise<void> {
  await (all
    ? db.prepare("UPDATE notifications SET status = 'dropped' WHERE status = 'pending'")
    : db.prepare("UPDATE notifications SET status = 'dropped' WHERE status = 'pending' AND created_at < ?1").bind(now - STALE_AFTER_MS)
  ).run();
}

/** Emails sent after `since` (ms), for the daily limit. */
export async function sentSince(db: D1Database, since: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM notifications WHERE status = 'sent' AND sent_at > ?1")
    .bind(since)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
