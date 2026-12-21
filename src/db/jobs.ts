/**
 * The `jobs` table: what to copy from where to where, and how. Every write runs in one
 * `db.batch` with its audit row (`job.create` / `job.update` / `job.delete`, target the job id).
 *
 * A job with an active run is neither updated nor deleted (409 run_active): the run reads its
 * job while it works, and deleting would cascade the live run away. The check is part of the
 * write's own WHERE clause, so a run started concurrently cannot slip between check and write.
 * The one exception is an update that changes only the schedule (`schedule`, `enabled`) or
 * `notify_success`: the run never reads those, so disabling a schedule, or switching the email,
 * works while a run is active.
 *
 * `notify_success` (email notifications v1, plan R17; `notifyOnSuccess`, default off): the tick
 * also emails a run of the job that succeeded (src/notify/produce.ts). Failures are emailed
 * whatever it says. `notify_success_at` (migration 0017, owner ruling 2026-11-27) is when the
 * switch last went from off to on: only a run that ends at or after it is mailed. The server alone
 * writes it, in the same statement as the switch: an insert with the switch on stamps the job's
 * `createdAt`; `updateJob` stamps the update's time when the stored switch is off, keeps it while
 * the switch stays on (any other edit, the schedule-only save of a locked job too), and clears it
 * when the switch goes off. It is not in `Job`, so neither the API's view nor the settings file
 * carries it.
 *
 * Mirror and versions (Plan 3A): `mirror` lets a run delete destination files whose source is
 * gone; `keep_versions` (0 = off) and `keep_version_days` (null = no age limit) say how many
 * previous versions of a file the destination keeps, and for how long (src/db/versions.ts).
 *
 * Schedules (spec §8.3, Task 14): `last_scheduled_key` is the last occurrence the scheduler
 * claimed, as a minute key in the job's zone. Saving a new schedule (or switching it on or off)
 * sets it to the minute of the save, so an occurrence that passed before the save never runs.
 * `scheduledJobsUsingRemote` names the scheduled jobs on one remote, for the access emails.
 *
 * Skipped occurrences (email notifications v1, Task 8, R13): `recordSkip` notes on the job an
 * occurrence the scheduler skipped because the job's previous run was still active, and counts the
 * skips that met the same run (`skip_count`, `skip_at`, `skip_reason`, `skip_run_id`,
 * `skip_remote_id`, migration 0016); `recordReconnectSkip` (Task 8b, R19) notes one the scheduler
 * did not start because a remote of the job needs a reconnect, counting the skips caused by the
 * same remote. `jobSkips` reads them back for the job views. `Job` and `JobFields` do not carry
 * these columns: no write of a job touches them.
 */
import { minuteBefore, minuteKey } from "../engine/cron.js";
import { ApiError } from "../http/errors.js";
import { auditStmt } from "./audit.js";
import { ACTIVE_STATUS_SQL } from "./runs.js";

export type Transform = "encrypt" | "decrypt" | "plain";
export type JobKind = "migrate" | "backup";

/** A 5-field cron expression evaluated in an IANA time zone (see src/engine/cron.ts). */
export interface JobSchedule {
  cron: string;
  tz: string;
}

export interface Job {
  id: string;
  name: string;
  srcRemoteId: string;
  /** Relative to the remote's root: no leading or trailing "/", no "." or ".." segments; "" is the root. */
  srcPath: string;
  dstRemoteId: string;
  dstPath: string;
  transform: Transform;
  kind: JobKind;
  /** For `encrypt`, destination names are encrypted; for `decrypt`, source names are; ignored for `plain`. */
  encryptNames: boolean;
  includeGlob: string | null;
  excludeGlob: string | null;
  concurrency: 1 | 2 | 3;
  partSizeMib: number;
  strict: boolean;
  /** Only for `backup` jobs; null runs the job only when asked. */
  schedule: JobSchedule | null;
  /** When false the scheduler ignores the job ("Run now" still works). */
  enabled: boolean;
  /** Delete destination files whose source file is gone (guarded, see src/engine/mirror.ts). */
  mirror: boolean;
  /** Previous versions kept per file, 0 to 100; 0 is off. */
  keepVersions: number;
  /** Versions older than this many days are pruned, 1 to 3650; null is no age limit. */
  keepVersionDays: number | null;
  /** Email a run that succeeded too ("Email me when this job finishes"); failures are always emailed. */
  notifyOnSuccess: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** The fields a client sets; the rest are the id, the creator and timestamps. */
export type JobFields = Omit<Job, "id" | "createdBy" | "createdAt" | "updatedAt">;

interface DbRow {
  id: string;
  name: string;
  src_remote_id: string;
  src_path: string;
  dst_remote_id: string;
  dst_path: string;
  transform: Transform;
  kind: JobKind;
  encrypt_names: number;
  include_glob: string | null;
  exclude_glob: string | null;
  concurrency: 1 | 2 | 3;
  part_size_mib: number;
  strict: number;
  schedule_cron: string | null;
  schedule_tz: string | null;
  enabled: number;
  mirror: number;
  keep_versions: number;
  keep_version_days: number | null;
  notify_success: number;
  created_by: string;
  created_at: number;
  updated_at: number;
}

const COLUMNS = `id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, encrypt_names,
  include_glob, exclude_glob, concurrency, part_size_mib, strict, schedule_cron, schedule_tz, enabled,
  mirror, keep_versions, keep_version_days, notify_success, created_by, created_at, updated_at`;

const toJob = (r: DbRow): Job => ({
  id: r.id,
  name: r.name,
  srcRemoteId: r.src_remote_id,
  srcPath: r.src_path,
  dstRemoteId: r.dst_remote_id,
  dstPath: r.dst_path,
  transform: r.transform,
  kind: r.kind,
  encryptNames: r.encrypt_names !== 0,
  includeGlob: r.include_glob,
  excludeGlob: r.exclude_glob,
  concurrency: r.concurrency,
  partSizeMib: r.part_size_mib,
  strict: r.strict !== 0,
  schedule: r.schedule_cron !== null && r.schedule_tz !== null ? { cron: r.schedule_cron, tz: r.schedule_tz } : null,
  enabled: r.enabled !== 0,
  mirror: r.mirror !== 0,
  keepVersions: r.keep_versions,
  keepVersionDays: r.keep_version_days,
  notifyOnSuccess: r.notify_success !== 0,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const notFound = () => new ApiError(404, "not_found", "job not found");
export const runActive = () => new ApiError(409, "run_active", "job already has an active run");
const jobChanged = () => new ApiError(409, "job_changed", "the job was changed elsewhere — reload it");
const unknownRemote = () => new ApiError(400, "invalid_remote", "remote not found");

/** D1 reports constraint failures only through the message text. */
function isForeignKeyViolation(err: unknown): boolean {
  return err instanceof Error && /FOREIGN KEY constraint failed/.test(err.message);
}

/** No run of job `?<n>` is active; `n` is the parameter number holding the job id. */
const noActiveRun = (n: number) =>
  `NOT EXISTS (SELECT 1 FROM runs WHERE job_id = ?${n} AND status IN (${ACTIVE_STATUS_SQL}))`;

export async function listJobs(db: D1Database): Promise<Job[]> {
  const { results } = await db.prepare(`SELECT ${COLUMNS} FROM jobs ORDER BY name, id`).all<DbRow>();
  return results.map(toJob);
}

export async function getJob(db: D1Database, id: string): Promise<Job | null> {
  const row = await db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE id = ?`).bind(id).first<DbRow>();
  return row === null ? null : toJob(row);
}

/** The claim a schedule starts from when saved at `at`: occurrences up to that minute are past. */
const keyAt = (schedule: JobSchedule | null, at: number): string | null =>
  schedule === null ? null : minuteKey(new Date(at), schedule.tz);

/**
 * The columns an insert writes: COLUMNS, then two the reads leave out: the scheduler's claim and
 * when the email switch was turned on (migration 0017).
 */
const INSERT_COLUMNS = `${COLUMNS}, last_scheduled_key, notify_success_at`;

/** The values of one job row, in INSERT_COLUMNS order. */
function rowValues(job: Job): unknown[] {
  return [
    job.id,
    job.name,
    job.srcRemoteId,
    job.srcPath,
    job.dstRemoteId,
    job.dstPath,
    job.transform,
    job.kind,
    job.encryptNames ? 1 : 0,
    job.includeGlob,
    job.excludeGlob,
    job.concurrency,
    job.partSizeMib,
    job.strict ? 1 : 0,
    job.schedule?.cron ?? null,
    job.schedule?.tz ?? null,
    job.enabled ? 1 : 0,
    job.mirror ? 1 : 0,
    job.keepVersions,
    job.keepVersionDays,
    job.notifyOnSuccess ? 1 : 0,
    job.createdBy,
    job.createdAt,
    job.updatedAt,
    keyAt(job.schedule, job.createdAt),
    // A job created with the switch on mails runs that end from its creation on.
    job.notifyOnSuccess ? job.createdAt : null,
  ];
}

const ROW_PARAMS = "?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?";

/** Inserts a job, audited as `job.createdBy`. A remote that does not exist → 400 invalid_remote. */
export async function insertJob(db: D1Database, job: Job): Promise<void> {
  try {
    await db.batch([
      db.prepare(`INSERT INTO jobs (${INSERT_COLUMNS}) VALUES (${ROW_PARAMS})`).bind(...rowValues(job)),
      auditStmt(db, job.createdBy, "job.create", job.id),
    ]);
  } catch (err) {
    // A remote deleted after the request was validated.
    if (isForeignKeyViolation(err)) throw unknownRemote();
    throw err;
  }
}

/**
 * Inserts a job only while no job has its name (the settings import, Plan 3D Task 4): the check
 * and the insert are one statement, so two imports racing on the same name insert it once. The
 * `job.create` audit row is written in the same batch only when the row was inserted. Returns
 * whether it was. A remote that does not exist → 400 invalid_remote.
 */
export async function insertJobIfNameFree(db: D1Database, job: Job): Promise<boolean> {
  try {
    const [res] = await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (${INSERT_COLUMNS})
           SELECT ${ROW_PARAMS} WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE name = ?)`,
        )
        .bind(...rowValues(job), job.name),
      auditStmt(db, job.createdBy, "job.create", job.id, { ifChanged: true }),
    ]);
    // An INSERT into `jobs` fires no trigger and cascades nothing, so `changes` is this one row
    // (unlike a DELETE, where D1 counts the cascaded rows too).
    return res!.meta.changes > 0;
  } catch (err) {
    if (isForeignKeyViolation(err)) throw unknownRemote();
    throw err;
  }
}

/**
 * Replaces a job's fields, audited as `actor`. When the change moves where or how files are
 * written (source or destination remote or folder, transform, encrypt_names), the job's index
 * is cleared in the same batch: its entries describe copies the edited job no longer makes, so
 * the next run must copy (or adopt) everything again instead of skipping it. When the
 * destination remote or folder changes, the job's `file_versions` rows are cleared too: version
 * paths are absolute at the destination, so any other edit leaves them valid and prunable.
 *
 * With `ifUpdatedAt`, the write applies only while the stored `updated_at` still equals it
 * (optimistic concurrency): otherwise 409 job_changed, and nothing at all is changed — the
 * compare is part of every statement of the batch, the clearing DELETEs included.
 *
 * Unknown id → 404; an active run → 409 run_active, unless only `schedule` / `enabled` /
 * `notifyOnSuccess` change (the UPDATE's active-run test leaves `notify_success` out);
 * a remote that does not exist → 400 invalid_remote. A changed schedule or `enabled` restarts
 * the scheduler's claim at the minute of the update. `notify_success_at` (migration 0017) is
 * decided from the stored switch in the same UPDATE, so no race can move it: off to on stamps the
 * update's time; on to on keeps it (any other edit, the schedule-only save too), except that a
 * NULL one (switched on by a Worker older than 0017) is stamped then; on or off to off clears it.
 * Returns the stored job.
 */
export async function updateJob(
  db: D1Database,
  id: string,
  f: JobFields,
  actor: string,
  ifUpdatedAt?: number,
): Promise<Job> {
  let changes: number;
  const now = Date.now();
  const expected = ifUpdatedAt ?? null;
  try {
    const [, , res] = await db.batch([
      // Both DELETEs run before the UPDATE, while the old values are still there to compare.
      db
        .prepare(
          `DELETE FROM index_entries WHERE job_id = ?1 AND ${noActiveRun(1)} AND EXISTS (
             SELECT 1 FROM jobs WHERE id = ?1 AND (?8 IS NULL OR updated_at = ?8)
               AND (src_remote_id <> ?2 OR src_path <> ?3 OR dst_remote_id <> ?4
               OR dst_path <> ?5 OR transform <> ?6 OR encrypt_names <> ?7))`,
        )
        .bind(id, f.srcRemoteId, f.srcPath, f.dstRemoteId, f.dstPath, f.transform, f.encryptNames ? 1 : 0, expected),
      db
        .prepare(
          `DELETE FROM file_versions WHERE job_id = ?1 AND ${noActiveRun(1)} AND EXISTS (
             SELECT 1 FROM jobs WHERE id = ?1 AND (?4 IS NULL OR updated_at = ?4)
               AND (dst_remote_id <> ?2 OR dst_path <> ?3))`,
        )
        .bind(id, f.dstRemoteId, f.dstPath, expected),
      db
        .prepare(
          // SET expressions read the old row, so the CASEs compare the stored schedule and the
          // stored email switch (`notify_success = 0` is the switch before this update).
          `UPDATE jobs SET name = ?2, src_remote_id = ?3, src_path = ?4, dst_remote_id = ?5, dst_path = ?6,
             transform = ?7, kind = ?8, encrypt_names = ?9, include_glob = ?10, exclude_glob = ?11,
             concurrency = ?12, part_size_mib = ?13, strict = ?14, updated_at = ?15,
             schedule_cron = ?16, schedule_tz = ?17, enabled = ?18,
             last_scheduled_key = CASE WHEN schedule_cron IS ?16 AND schedule_tz IS ?17 AND enabled = ?18
               THEN last_scheduled_key ELSE ?19 END,
             mirror = ?20, keep_versions = ?21, keep_version_days = ?22, notify_success = ?24,
             notify_success_at = CASE WHEN ?24 = 0 THEN NULL WHEN notify_success = 0 THEN ?15
               ELSE COALESCE(notify_success_at, ?15) END
           WHERE id = ?1 AND (?23 IS NULL OR updated_at = ?23)
             AND (${noActiveRun(1)} OR (name = ?2 AND src_remote_id = ?3 AND src_path = ?4
             AND dst_remote_id = ?5 AND dst_path = ?6 AND transform = ?7 AND kind = ?8 AND encrypt_names = ?9
             AND include_glob IS ?10 AND exclude_glob IS ?11 AND concurrency = ?12 AND part_size_mib = ?13
             AND strict = ?14 AND mirror = ?20 AND keep_versions = ?21 AND keep_version_days IS ?22))`,
        )
        .bind(
          id,
          f.name,
          f.srcRemoteId,
          f.srcPath,
          f.dstRemoteId,
          f.dstPath,
          f.transform,
          f.kind,
          f.encryptNames ? 1 : 0,
          f.includeGlob,
          f.excludeGlob,
          f.concurrency,
          f.partSizeMib,
          f.strict ? 1 : 0,
          now,
          f.schedule?.cron ?? null,
          f.schedule?.tz ?? null,
          f.enabled ? 1 : 0,
          keyAt(f.schedule, now),
          f.mirror ? 1 : 0,
          f.keepVersions,
          f.keepVersionDays,
          expected,
          f.notifyOnSuccess ? 1 : 0,
        ),
      auditStmt(db, actor, "job.update", id, { ifChanged: true }),
    ]);
    changes = res!.meta.changes;
  } catch (err) {
    if (isForeignKeyViolation(err)) throw unknownRemote();
    throw err;
  }
  const job = await getJob(db, id);
  if (job === null) throw notFound();
  if (changes !== 1) {
    if (ifUpdatedAt !== undefined && job.updatedAt !== ifUpdatedAt) throw jobChanged();
    throw runActive();
  }
  return job;
}

/**
 * Deletes a job with its runs, items, index and version rows (ON DELETE CASCADE), audited as `actor`.
 * Unknown id → 404; an active run → 409 run_active.
 */
export async function deleteJob(db: D1Database, id: string, actor: string): Promise<void> {
  const [res] = await db.batch([
    db.prepare(`DELETE FROM jobs WHERE id = ?1 AND ${noActiveRun(1)}`).bind(id),
    auditStmt(db, actor, "job.delete", id, { ifChanged: true }),
  ]);
  // D1 counts the cascaded run, item and index rows too.
  if (res!.meta.changes > 0) return;
  if ((await getJob(db, id)) === null) throw notFound();
  throw runActive();
}

/** A job the scheduler looks at: enabled, `backup`, with a schedule. */
export interface ScheduledJob {
  id: string;
  cron: string;
  tz: string;
  /** The last occurrence claimed, a minute key in `tz`; null when none. */
  lastKey: string | null;
}

export async function listScheduledJobs(db: D1Database): Promise<ScheduledJob[]> {
  const { results } = await db
    .prepare(
      `SELECT id, schedule_cron AS cron, schedule_tz AS tz, last_scheduled_key AS lastKey FROM jobs
       WHERE enabled = 1 AND kind = 'backup' AND schedule_cron IS NOT NULL AND schedule_tz IS NOT NULL
       ORDER BY id`,
    )
    .all<ScheduledJob>();
  return results;
}

/**
 * Names of the enabled scheduled backup jobs (the scheduler's own test, `listScheduledJobs`) whose
 * source or destination is the remote, by name ignoring case (then by name and id, so the order is
 * stable): the job list of the expiry and "Reconnect needed" emails (email notifications v1,
 * Task 6). One query.
 */
export async function scheduledJobsUsingRemote(db: D1Database, remoteId: string): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT name FROM jobs
       WHERE enabled = 1 AND kind = 'backup' AND schedule_cron IS NOT NULL AND schedule_tz IS NOT NULL
         AND (src_remote_id = ?1 OR dst_remote_id = ?1)
       ORDER BY name COLLATE NOCASE, name, id`,
    )
    .bind(remoteId)
    .all<{ name: string }>();
  return results.map((r) => r.name);
}

/**
 * The skip of a streak from which it is emailed (email notifications v1, Task 8): the third. Later
 * skips of the same run only retry a failed insert; the key keeps it to one row.
 */
export const SKIP_STREAK = 3;

/**
 * Notes that a scheduled occurrence of job `jobId` was skipped at `now` (the scheduler passes the
 * tick's scheduled time, so a skip reads on a 5-minute grid) because its run `runId`
 * was still active (R13; `schedule.skipped_active`): `skip_at`, `skip_reason = 'active'`,
 * `skip_run_id`, no `skip_remote_id`, and `skip_count` one more than before when the job's last
 * skip met the same run (a streak), else 1. One statement, so two ticks cannot lose a count.
 * Returns the new count (0 when the job is gone).
 */
export async function recordSkip(db: D1Database, jobId: string, runId: string, now: number): Promise<number> {
  const row = await db
    .prepare(
      // SET expressions read the old row, so the CASE compares the previous skip.
      `UPDATE jobs SET
         skip_count = CASE WHEN skip_reason = 'active' AND skip_run_id = ?2 THEN skip_count + 1 ELSE 1 END,
         skip_at = ?3, skip_reason = 'active', skip_run_id = ?2, skip_remote_id = NULL
       WHERE id = ?1
       RETURNING skip_count AS count`,
    )
    .bind(jobId, runId, now)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Notes that a scheduled occurrence of job `jobId` was not started at `now` (the tick's scheduled
 * time) because its remote `remoteId` needs a reconnect (Task 8b, R19; `schedule.skipped_reconnect`):
 * `skip_at`, `skip_reason = 'reconnect'`, `skip_remote_id`, no `skip_run_id`, and `skip_count` one
 * more than before when the job's last skip had the same reason and remote and its note still
 * stands (no transfer run of the job created after it, as `jobSkips` reads it), else 1: a run of
 * the job between two skips (the remote was reconnected, then needed it again) starts a new count.
 * One statement. Returns the new count (0 when the job is gone). `reason` "unknown_type" notes the
 * same way a skip because the remote's type is one this build does not know (audit A L1).
 */
export async function recordReconnectSkip(
  db: D1Database,
  jobId: string,
  remoteId: string,
  now: number,
  reason: "reconnect" | "unknown_type" = "reconnect",
): Promise<number> {
  const row = await db
    .prepare(
      // SET expressions read the old row, so the CASE compares the previous skip.
      `UPDATE jobs SET
         skip_count = CASE WHEN skip_reason = ?4 AND skip_remote_id = ?2
           AND NOT EXISTS (
             SELECT 1 FROM runs WHERE runs.job_id = ?1 AND runs.kind = 'transfer' AND runs.created_at > jobs.skip_at)
           THEN skip_count + 1 ELSE 1 END,
         skip_at = ?3, skip_reason = ?4, skip_remote_id = ?2, skip_run_id = NULL
       WHERE id = ?1
       RETURNING skip_count AS count`,
    )
    .bind(jobId, remoteId, now, reason)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * A job's last skipped scheduled occurrence, as the job list and the editor show it (R13). `why`:
 * `active` (its previous run was still running, Task 8), `reconnect` (a remote needed a
 * reconnect, Task 8b) or `unknown_type` (a remote's type is one this build does not know, audit A
 * L1); `remoteName` is that remote's name (null for `active`, or once the remote is deleted).
 */
export interface JobSkip {
  at: number;
  count: number;
  why: "active" | "reconnect" | "unknown_type";
  remoteName: string | null;
}

/**
 * The jobs whose last skip still stands: `skip_at` set and no transfer run of the job created
 * after it (a manual one counts; a verify run does not, since it backs nothing up). The run that
 * blocked the skip is never that next run, even when its `created_at` is later than `skip_at`
 * (which is the tick's scheduled time; "Run now" pressed seconds before the tick reached the job;
 * review M3). The blocking run ending does not clear it, so the owner still sees the next morning
 * that last night's occurrence was skipped. One query; the skip columns are read only here (`Job`
 * does not carry them).
 */
export async function jobSkips(db: D1Database): Promise<Map<string, JobSkip>> {
  const { results } = await db
    .prepare(
      // `IS NOT`: Task 8b's skips have no skip_run_id, and every run then compares. remoteName is
      // the name of the remote that needed a reconnect (Task 8b), null once it is deleted.
      `SELECT j.id, j.skip_at AS at, j.skip_count AS count, j.skip_reason AS why, r.name AS remoteName
       FROM jobs j LEFT JOIN remotes r ON r.id = j.skip_remote_id
       WHERE j.skip_at IS NOT NULL AND j.skip_reason IN ('active', 'reconnect', 'unknown_type')
         AND NOT EXISTS (
           SELECT 1 FROM runs
           WHERE runs.job_id = j.id AND runs.kind = 'transfer' AND runs.created_at > j.skip_at
             AND runs.id IS NOT j.skip_run_id)`,
    )
    .all<{ id: string } & JobSkip>();
  return new Map(results.map((r) => [r.id, { at: r.at, count: r.count, why: r.why, remoteName: r.remoteName }]));
}

/**
 * Claims the occurrence `key` (a minute key in the job's zone) for job `id`: one compare-and-set
 * UPDATE that succeeds only while the job is still enabled with this exact schedule and `key`
 * is later than the last claimed one. However many ticks race, one claim of an occurrence wins,
 * and keys only move forward (a repeated fall-back wall time, or a late tick, claims nothing).
 * A won claim is audited (`schedule.claimed` on the job, as `actor`) in the same batch, so an
 * occurrence whose run never started (the isolate died right after the claim) is still visible.
 * Returns whether this call won.
 */
export async function claimScheduledKey(
  db: D1Database,
  id: string,
  cron: string,
  tz: string,
  key: string,
  actor = "scheduler",
): Promise<boolean> {
  const [res] = await db.batch([
    db
      .prepare(
        `UPDATE jobs SET last_scheduled_key = ?1
         WHERE id = ?2 AND enabled = 1 AND kind = 'backup' AND schedule_cron = ?3 AND schedule_tz = ?4
           AND (last_scheduled_key IS NULL OR last_scheduled_key < ?1)`,
      )
      .bind(key, id, cron, tz),
    auditStmt(db, actor, "schedule.claimed", id, { ifChanged: true }),
  ]);
  return res!.meta.changes === 1;
}

/**
 * Re-opens the occurrence `key` after its run could not be started: the claim moves back to the
 * wall-clock minute just before `key`, so a later tick can claim `key` again but nothing older
 * becomes eligible (whatever was claimed before `key` was older still). A compare-and-set: if
 * anything moved the key since (another claim, a saved schedule), it is left alone.
 */
export async function releaseScheduledKey(db: D1Database, id: string, key: string): Promise<void> {
  await db
    .prepare("UPDATE jobs SET last_scheduled_key = ?1 WHERE id = ?2 AND last_scheduled_key = ?3")
    .bind(minuteBefore(key), id, key)
    .run();
}
