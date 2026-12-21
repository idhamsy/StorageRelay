// The email queue (plan Task 4): src/notify/produce.ts makes a row for a run that failed or ended
// with failed files (at most one failure email per job and run kind a day, R20), and, from Task 5,
// for the latest clean run of each kind of a job with "Email me when this job finishes" that ended
// once the switch was on (R17, owner ruling 2026-11-27; sent after every other due row),
// src/notify/queue.ts
// sends due rows within R5's limits and R6's retries, and src/db/retention.ts prunes old rows.
// The tick is driven directly (`runNotifications`) with a fake binding spread into the env; the
// settings are written directly.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimNotification,
  dueNotifications,
  enqueueStmt,
  markDropped,
  type NewNotification,
  type NotificationKind,
} from "../../../src/db/notifications.js";
import { KEEP_RUNS, NOTIFICATIONS_PRUNE_LIMIT, pruneHistory } from "../../../src/db/retention.js";
import type { RunKind, RunStatus } from "../../../src/db/runs.js";
import { putSettingsStmts } from "../../../src/db/settings.js";
import type { Env, TransferRunParams } from "../../../src/env.js";
import { KEYS, type NotifyConfig, notifyConfig } from "../../../src/notify/config.js";
import { produceRunOutcomes } from "../../../src/notify/produce.js";
import { BACKOFF_MS, KEEP_MS, MAX_ATTEMPTS, MAX_SENDS_PER_DAY, MAX_SENDS_PER_TICK, runNotifications, sendDue } from "../../../src/notify/queue.js";
import { footer } from "../../../src/notify/texts.js";
import { runScheduler } from "../../../src/scheduler.js";
import { FAKE_EMAIL_SECRET_MESSAGE, type FakeEmail, fakeEmail } from "../../fakes/fake-email.js";
import { api, createJob, createRemote, jobBody } from "../api/jobs-helpers.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** The tick times are fixed (the rows carry them); only the scheduler test uses the clock. */
const T = Date.UTC(2026, 10, 24, 2, 0);
const TO = "you@example.com";
const FROM = "storagerelay@example.com";
const ORIGIN = "https://app.example.com";

let email: FakeEmail;
let withEmail: Env;

beforeEach(async () => {
  email = fakeEmail();
  withEmail = { ...env, EMAIL: email };
  // Runs too: every run of this file's jobs would otherwise be a candidate for the next test.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM notifications"),
    env.DB.prepare("DELETE FROM app_settings"),
    env.DB.prepare("DELETE FROM runs"),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Notifications on since `since`, as PUT /api/settings/notifications leaves them. */
async function turnOn(since = T - DAY): Promise<NotifyConfig> {
  await env.DB.batch(
    putSettingsStmts(env.DB, { [KEYS.to]: TO, [KEYS.from]: FROM, [KEYS.origin]: ORIGIN, [KEYS.since]: String(since) }, since),
  );
  return (await notifyConfig(env.DB))!;
}

interface RunSeed {
  kind?: RunKind;
  started?: number | null;
  done?: number;
  skipped?: number;
  failed?: number;
  error?: string;
  warning?: string;
}

/** A finished run of `jobId` that ended at `ended`. */
async function seedRun(jobId: string, status: RunStatus, ended: number, o: RunSeed = {}): Promise<string> {
  const id = `q-${crypto.randomUUID()}`;
  const kind = o.kind ?? "transfer";
  await env.DB.prepare(
    `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, started_at, ended_at, kind, verify_mode,
       verify_state, files_done, files_skipped, files_failed, error, warning)
     VALUES (?1, ?2, ?3, 'schedule', 'scheduler', ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)`,
  )
    .bind(
      id,
      jobId,
      status,
      ended - 10 * MIN,
      o.started === undefined ? ended - 9 * MIN : o.started,
      ended,
      kind,
      kind === "verify" ? "quick" : null,
      kind === "verify" ? "{}" : null,
      o.done ?? 10,
      o.skipped ?? 0,
      o.failed ?? 0,
      o.error ?? null,
      o.warning ?? null,
    )
    .run();
  return id;
}

/**
 * A job with "Email me when this job finishes" turned on at `at` (default a day before T). The API
 * stamps the switch's time (jobs.notify_success_at, migration 0017) with the real clock, which is
 * later than this file's fixed T, so the time is moved back here, as if the owner had ticked it then.
 */
async function switchedJob(at = T - DAY): Promise<string> {
  const job = await createJob({ notifyOnSuccess: true });
  await env.DB.prepare("UPDATE jobs SET notify_success_at = ?1 WHERE id = ?2").bind(at, job).run();
  return job;
}

const switchedAt = async (id: string) =>
  (await env.DB.prepare("SELECT notify_success_at AS v FROM jobs WHERE id = ?").bind(id).first<{ v: number | null }>())!.v;

const jobName = async (id: string) => (await env.DB.prepare("SELECT name FROM jobs WHERE id = ?").bind(id).first<{ name: string }>())!.name;

interface Row {
  id: number;
  dedupe_key: string;
  kind: string;
  job_id: string | null;
  run_id: string | null;
  detail: string | null;
  status: string;
  attempts: number;
  created_at: number;
  next_try_at: number;
  sent_at: number | null;
  last_error: string | null;
}

async function rows(): Promise<Row[]> {
  const { results } = await env.DB.prepare("SELECT * FROM notifications ORDER BY id").all<Row>();
  return results;
}

const setting = async (key: string) =>
  (await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?").bind(key).first<{ value: string }>())?.value ?? null;

const tick = (now: number, e: Env = withEmail) => runNotifications(e, now);

describe("run emails: what is mailed", () => {
  it("a failed run that ended after `since` is mailed once: a second tick sends nothing", async () => {
    await turnOn(T - HOUR);
    const job = await createJob();
    const run = await seedRun(job, "failed", T - 10 * MIN);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent).toEqual([
      { to: TO, from: FROM, subject: `StorageRelay: "${await jobName(job)}" failed`, text: expect.stringContaining(`Open the run: ${ORIGIN}/runs/${run}`) },
    ]);
    expect(await rows()).toEqual([
      expect.objectContaining({
        dedupe_key: `run:${run}:failed`,
        kind: "run",
        job_id: job,
        run_id: run,
        detail: "transfer:failed",
        status: "sent",
        attempts: 1,
        sent_at: T,
      }),
    ]);
    expect(await setting(KEYS.lastSentAt)).toBe(String(T));
    expect(await setting(KEYS.lastError)).toBeNull();

    expect(await tick(T + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
  });

  it("a run that ended before `since` is not mailed", async () => {
    await turnOn(T - 5 * MIN);
    const job = await createJob();
    await seedRun(job, "failed", T - 10 * MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("a run that ended 25 h ago is not mailed (one that ended 23 h ago is)", async () => {
    await turnOn(T - 2 * DAY);
    const old = await createJob();
    await seedRun(old, "failed", T - 25 * HOUR);
    const recent = await createJob();
    const run = await seedRun(recent, "failed", T - 23 * HOUR);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([run]);
  });

  it("a cancelled run and a succeeded run are not mailed", async () => {
    await turnOn();
    await seedRun(await createJob(), "cancelled", T - MIN);
    await seedRun(await createJob(), "succeeded", T - MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("succeeded_with_errors is mailed with its counts", async () => {
    await turnOn();
    const job = await createJob();
    const run = await seedRun(job, "succeeded_with_errors", T - MIN, { done: 1204, skipped: 88, failed: 3 });
    await tick(T);
    expect(email.sent).toHaveLength(1);
    const [sent] = email.sent;
    expect(sent!.subject).toBe(`StorageRelay: "${await jobName(job)}" finished with 3 failed files`);
    expect(sent!.text).toContain("\nResult: finished with failed files\nCopied: 1204   Skipped: 88   Failed: 3\n");
    expect(sent!.text).toContain("More failures of this job are emailed at most once in 24 hours, until a run succeeds.");
    expect((await rows())[0]).toMatchObject({ dedupe_key: `run:${run}:succeeded_with_errors`, detail: "transfer:succeeded_with_errors" });
  });

  it("the body does not contain the run's error text", async () => {
    await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T - MIN, { error: "MARKER-ERROR at /secret/photos/IMG_0001.jpg", warning: "MARKER-WARNING" });
    await tick(T);
    expect(email.sent).toHaveLength(1);
    const all = `${email.sent[0]!.subject}\n${email.sent[0]!.text}\n${JSON.stringify(await rows())}`;
    expect(all).not.toMatch(/MARKER|secret|IMG_0001/);
    // An error that is not one of the app's fixed texts gives the run page as the reason.
    expect(email.sent[0]!.text).toContain("\nResult: failed\nReason: See the run page (link below)\nCopied: ");
  });

  // Dropbox plan Task 10 round 2 (Gate A finding 6): the failure email says why.
  describe("the Reason line", () => {
    const DST_REFUSED = "destination refused access — reconnect the remote";
    const remoteOf = async (job: string, side: "src" | "dst") =>
      (await env.DB.prepare(`SELECT r.id, r.name FROM jobs j JOIN remotes r ON r.id = j.${side}_remote_id WHERE j.id = ?`)
        .bind(job)
        .first<{ id: string; name: string }>())!;
    /** The job as it was before T (the API stamps the real clock, later than this file's fixed T). */
    const notEditedSince = (job: string) => env.DB.prepare("UPDATE jobs SET updated_at = ? WHERE id = ?").bind(T - DAY, job).run();

    it("a destination that refused access: the Dropbox remote is named with where to reconnect", async () => {
      await turnOn();
      const job = await createJob();
      await notEditedSince(job);
      const dst = await remoteOf(job, "dst");
      // Only the remote's name and type are read for the email: the S3 row is made a Dropbox one.
      await env.DB.prepare("UPDATE remotes SET type = 'dropbox' WHERE id = ?").bind(dst.id).run();
      await seedRun(job, "failed", T - MIN, { error: DST_REFUSED, done: 0 });
      try {
        await tick(T);
      } finally {
        await env.DB.prepare("UPDATE remotes SET type = 's3' WHERE id = ?").bind(dst.id).run();
      }
      expect(email.sent).toHaveLength(1);
      expect(email.sent[0]!.text).toContain(
        `\nResult: failed\nReason: Dropbox refused access — reconnect the Dropbox remote "${dst.name}" (Remotes → Reconnect)\nCopied: 0   Skipped: 0   Failed: 0\n`,
      );
    });

    it("an S3 source that refused access: check its sign-in details", async () => {
      await turnOn();
      const job = await createJob();
      await notEditedSince(job);
      const src = await remoteOf(job, "src");
      await seedRun(job, "failed", T - MIN, { error: "source refused access — reconnect the remote" });
      await tick(T);
      expect(email.sent[0]!.text).toContain(
        `\nReason: The source remote "${src.name}" refused access — check its sign-in details (Remotes → Edit)\n`,
      );
    });

    it("a job edited after the run began: the remote is not named (the edit may have moved the job)", async () => {
      await turnOn();
      const job = await createJob();
      const dst = await remoteOf(job, "dst");
      await seedRun(job, "failed", T - MIN, { error: DST_REFUSED });
      await tick(T);
      const text = email.sent[0]!.text;
      expect(text).toContain("\nReason: The destination refused access — reconnect the destination remote (Remotes)\n");
      expect(text).not.toContain(dst.name);
    });

    it("a fixed error is shown as it is; a run that finished with failed files has no Reason line", async () => {
      await turnOn();
      const failedJob = await createJob();
      await seedRun(failedJob, "failed", T - MIN, { error: "the run stopped: the scan step kept failing (Transient)" });
      const partialJob = await createJob();
      await seedRun(partialJob, "succeeded_with_errors", T - MIN, { failed: 2, error: "the run stopped: the scan step kept failing (Transient)" });
      await tick(T);
      expect(email.sent).toHaveLength(2);
      const failedName = await jobName(failedJob);
      const partialName = await jobName(partialJob);
      const failed = email.sent.find((e) => e.subject === `StorageRelay: "${failedName}" failed`)!;
      const partial = email.sent.find((e) => e.subject.startsWith(`StorageRelay: "${partialName}" finished with`))!;
      expect(failed.text).toContain("\nReason: The run stopped: the scan step kept failing (Transient)\n");
      expect(partial.text).not.toContain("Reason:");
    });
  });

  it("a verify run reads as a verify", async () => {
    await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T - MIN, { kind: "verify", done: 5, skipped: 1, failed: 2 });
    await tick(T);
    expect(email.sent[0]!.subject).toBe(`StorageRelay: verify of "${await jobName(job)}" failed`);
    expect(email.sent[0]!.text).toContain("Checked: 5   Not verified: 1   Damaged: 2");
    expect((await rows())[0]!.detail).toBe("verify:failed");
  });
});

describe("run emails: one failure email per job and kind a day (R20)", () => {
  it("a job's second failed run 2 h after the first is not mailed and leaves no row", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    await seedRun(job, "failed", T + 2 * HOUR);
    expect(await tick(T + 2 * HOUR + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
    expect((await rows()).map((r) => r.run_id)).toEqual([first]);
  });

  it("a third, 25 h after the first, is mailed", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    await seedRun(job, "failed", T + 2 * HOUR);
    await tick(T + 2 * HOUR + 5 * MIN);
    // The ticks production has in between, where the first row is 24 h old: the second stays held.
    expect(await tick(T + DAY + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(await tick(T + DAY + 10 * MIN)).toEqual({ sent: 0, failed: 0 });
    const third = await seedRun(job, "failed", T + 25 * HOUR);
    expect(await tick(T + 25 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent).toHaveLength(2);
    expect((await rows()).map((r) => r.run_id)).toEqual([first, third]);
  });

  it("a held-back failure is not mailed when the first row turns 24 h old (ticks at +24 h 5 min and +24 h 10 min)", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    await seedRun(job, "failed", T + 2 * HOUR);
    await tick(T + 2 * HOUR + 5 * MIN);
    expect(await tick(T + DAY + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(await tick(T + DAY + 10 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
    expect((await rows()).map((r) => r.run_id)).toEqual([first]);
  });

  it("a held-back failure is not mailed at the 24-hour mark either when a run succeeded after it", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    await seedRun(job, "failed", T + 2 * HOUR);
    await tick(T + 2 * HOUR + 5 * MIN);
    await seedRun(job, "succeeded", T + 3 * HOUR);
    await tick(T + 3 * HOUR + 5 * MIN);
    expect(await tick(T + DAY + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(await tick(T + DAY + 10 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([first]);
  });

  it("a job every 6 h that recovered: the failure after the 24-hour mark is mailed at its own tick, the held-back one never", async () => {
    await turnOn();
    const job = await createJob();
    // Each run ends one minute after its 6-hourly start; a tick every 5 minutes after each end.
    const first = await seedRun(job, "failed", T + MIN);
    await tick(T + 5 * MIN);
    const heldBack = await seedRun(job, "failed", T + 6 * HOUR + MIN);
    await tick(T + 6 * HOUR + 5 * MIN);
    for (const h of [12, 18, 24]) {
      await seedRun(job, "succeeded", T + h * HOUR + MIN);
      expect(await tick(T + h * HOUR + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    }
    const third = await seedRun(job, "failed", T + 30 * HOUR + MIN);
    expect(await tick(T + 30 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const runIds = (await rows()).map((r) => r.run_id);
    expect(runIds).toEqual([first, third]);
    expect(runIds).not.toContain(heldBack);
  });

  it("a failure and a quick success between two ticks, then a new failure: it is mailed", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T - 4 * MIN);
    await seedRun(job, "succeeded", T - 2 * MIN);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    // The success ended before the first row was made, but after the run it mailed.
    const second = await seedRun(job, "failed", T + HOUR);
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([first, second]);
  });

  it("a row that ended failed (never delivered) does not hold back a later failure", async () => {
    const cfg = await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T);
    await produceRunOutcomes(env.DB, cfg, T + 5 * MIN);
    // As five refusals leave it (src/db/notifications.ts markFailed).
    await env.DB.prepare("UPDATE notifications SET status = 'failed', attempts = ?1, last_error = 'E_INTERNAL_SERVER_ERROR'")
      .bind(MAX_ATTEMPTS)
      .run();
    const second = await seedRun(job, "failed", T + 7 * HOUR);
    expect(await tick(T + 7 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.status, r.run_id === second])).toEqual([
      ["failed", false],
      ["sent", true],
    ]);
  });

  it("a failure, then a succeeded run, then a failure 1 h later: both failures are mailed", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    await seedRun(job, "succeeded", T + 30 * MIN);
    await tick(T + 35 * MIN);
    const second = await seedRun(job, "failed", T + 90 * MIN);
    expect(await tick(T + 95 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([first, second]);
  });

  it("a failure held back is not mailed later because a run succeeded after it; the next failure is", async () => {
    await turnOn();
    const job = await createJob();
    const first = await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    const heldBack = await seedRun(job, "failed", T + HOUR);
    await tick(T + HOUR + 5 * MIN);
    await seedRun(job, "succeeded", T + 2 * HOUR);
    // The held-back failure ended before the success: it is still the job's latest failure, but
    // the success does not make it news.
    expect(await tick(T + 2 * HOUR + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    const next = await seedRun(job, "failed", T + 3 * HOUR);
    expect(await tick(T + 3 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const runIds = (await rows()).map((r) => r.run_id);
    expect(runIds).toEqual([first, next]);
    expect(runIds).not.toContain(heldBack);
  });

  it("a succeeded_with_errors run after a failed one within 24 h is not mailed", async () => {
    await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    await seedRun(job, "succeeded_with_errors", T + 3 * HOUR, { failed: 4 });
    expect(await tick(T + 3 * HOUR + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toHaveLength(1);
  });

  it("a failed verify within 24 h of a failed transfer of the same job is mailed (another kind)", async () => {
    await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T);
    await tick(T + 5 * MIN);
    const verify = await seedRun(job, "failed", T + HOUR, { kind: "verify" });
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.detail)).toEqual(["transfer:failed", "verify:failed"]);
    expect((await rows())[1]!.run_id).toBe(verify);
  });

  it("two jobs failing in the same tick are both mailed", async () => {
    await turnOn();
    const a = await createJob();
    const b = await createJob();
    await seedRun(a, "failed", T - 2 * MIN);
    await seedRun(b, "failed", T - MIN);
    expect(await tick(T)).toEqual({ sent: 2, failed: 0 });
    expect(new Set((await rows()).map((r) => r.job_id))).toEqual(new Set([a, b]));
  });

  it("two failed runs of one job that ended between two ticks give one row, for the later one", async () => {
    await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T - 4 * MIN);
    const later = await seedRun(job, "succeeded_with_errors", T - 2 * MIN, { failed: 1 });
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([later]);
  });

  it("a failure whose earlier row was dropped is mailed", async () => {
    const cfg = await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T);
    await produceRunOutcomes(env.DB, cfg, T + 5 * MIN);
    const [dropped] = await rows();
    await markDropped(env.DB, dropped!.id);
    const second = await seedRun(job, "failed", T + HOUR);
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.run_id, r.status])).toEqual([
      [dropped!.run_id, "dropped"],
      [second, "sent"],
    ]);
  });

  it("three runs that could not be started on three ticks give one email", async () => {
    // The scheduler's own clock: startRun stamps the failed run's ended_at with Date.now().
    const t0 = Date.now();
    await turnOn(t0 - MIN);
    const job = await createJob({ schedule: { cron: "*/5 * * * *", tz: "UTC" } });
    await env.DB.prepare("UPDATE jobs SET last_scheduled_key = NULL WHERE id = ?").bind(job).run();
    // As scheduler.test.ts "a failed run start releases the claim": the binding's create rejects.
    const failing = {
      get: (i: string) => env.TRANSFER_RUN.get(i),
      create: async () => {
        throw new Error("workflow backend refused");
      },
    } as unknown as Workflow<TransferRunParams>;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const e = { ...withEmail, TRANSFER_RUN: failing } as unknown as Env;
    for (const step of [0, 5, 10]) await runScheduler(e, new Date(t0 + step * MIN));
    const { results } = await env.DB.prepare("SELECT status FROM runs WHERE job_id = ?").bind(job).all<{ status: string }>();
    expect(results.map((r) => r.status)).toEqual(["failed", "failed", "failed"]);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]!.subject).toBe(`StorageRelay: "${await jobName(job)}" failed`);
    expect(await rows()).toHaveLength(1);
    // The tick 24 h 5 min later, when the first row is a day old: still one email.
    expect(await tick(t0 + DAY + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
    expect(await rows()).toHaveLength(1);
    // No later tick of this file starts it.
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(job).run();
  });

  it("(accepted limit) a success that left the history no longer lifts the 24-hour hold", async () => {
    // Ruling 9 of the history-trim plan (2026-11-28): retention keeps KEEP_RUNS runs per job and
    // kind, and the tick prunes before it produces emails. Job `trimmed`: a mailed failure, a
    // success, then KEEP_RUNS - 1 cancelled runs (they leave no row that holds anything), then a
    // failure, all within 24 hours. The success is then at rank KEEP_RUNS + 1 and is deleted, so
    // the last failure is held back by the first one's row although a success lies between. Job
    // `kept` has one cancelled run fewer: its success is at rank KEEP_RUNS, stays, and lifts the
    // hold. Keeping more runs per kind moves the limit (with 20 kept it took 19 such runs); this
    // test's expectations change only if KEEP_RUNS or the hold rule (produce.ts R20) does.
    await turnOn();
    const trimmed = await createJob();
    const kept = await createJob();
    for (const job of [trimmed, kept]) await seedRun(job, "failed", T);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 2, failed: 0 });
    const last = new Map<string, string>();
    for (const [job, cancelled] of [
      [trimmed, KEEP_RUNS - 1],
      [kept, KEEP_RUNS - 2],
    ] as const) {
      await seedRun(job, "succeeded", T + HOUR);
      for (let i = 0; i < cancelled; i++) await seedRun(job, "cancelled", T + 2 * HOUR + i * MIN);
      last.set(job, await seedRun(job, "failed", T + 6 * HOUR));
    }

    // One tick in the scheduler's order: the history cleanup, then the emails.
    const now = T + 6 * HOUR + 5 * MIN;
    await pruneHistory(env.DB, now);
    const successes = (job: string) =>
      env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE job_id = ? AND status = 'succeeded'").bind(job).first<{ n: number }>();
    expect((await successes(trimmed))!.n).toBe(0);
    expect((await successes(kept))!.n).toBe(1);
    expect(await tick(now)).toEqual({ sent: 1, failed: 0 });
    const runRows = (job: string) => rows().then((all) => all.filter((r) => r.job_id === job && r.kind === "run"));
    expect(await runRows(trimmed)).toHaveLength(1);
    expect((await runRows(kept)).map((r) => r.run_id)).toContain(last.get(kept));
  });
});

describe("run emails: the switch Email me when this job finishes (Task 5, R17)", () => {
  it("a clean run of a job with the switch is mailed `finished`, once", async () => {
    await turnOn();
    const job = await switchedJob();
    const run = await seedRun(job, "succeeded", T - MIN, { done: 1204, skipped: 88 });
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent).toHaveLength(1);
    const [sent] = email.sent;
    expect(sent!.subject).toBe(`StorageRelay: "${await jobName(job)}" finished`);
    expect(sent!.text).toContain("\nResult: finished\nCopied: 1204   Skipped: 88   Failed: 0\n");
    expect(sent!.text).toContain(`Open the run: ${ORIGIN}/runs/${run}`);
    // R20's line belongs to failure emails only.
    expect(sent!.text).not.toContain("More failures");
    expect(await rows()).toEqual([
      expect.objectContaining({ dedupe_key: `run:${run}:succeeded`, kind: "run", job_id: job, run_id: run, detail: "transfer:succeeded", status: "sent" }),
    ]);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
  });

  it("without the switch it is not", async () => {
    await turnOn();
    await seedRun(await createJob(), "succeeded", T - MIN);
    await seedRun(await createJob({ notifyOnSuccess: false }), "succeeded", T - MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("a clean verify follows the same switch", async () => {
    await turnOn();
    const on = await switchedJob();
    const verify = await seedRun(on, "succeeded", T - MIN, { kind: "verify", done: 7 });
    await seedRun(await createJob(), "succeeded", T - MIN, { kind: "verify" });
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent[0]!.subject).toBe(`StorageRelay: verify of "${await jobName(on)}" found no problems`);
    expect(email.sent[0]!.text).toContain("\nResult: no problems\nChecked: 7   Not verified: 0   Damaged: 0\n");
    expect(email.sent[0]!.text).not.toContain("More failures");
    expect(await rows()).toEqual([expect.objectContaining({ dedupe_key: `run:${verify}:succeeded`, detail: "verify:succeeded" })]);
  });

  it("the same window as failures: a clean run that ended before `since` is not mailed", async () => {
    await turnOn(T - 5 * MIN);
    await seedRun(await switchedJob(), "succeeded", T - 10 * MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("the same window as failures: a clean run that ended 25 h ago is not mailed (one that ended 23 h ago is)", async () => {
    await turnOn(T - 2 * DAY);
    // The switch on since before both runs: only the window decides.
    await seedRun(await switchedJob(T - 2 * DAY), "succeeded", T - 25 * HOUR);
    const recent = await seedRun(await switchedJob(T - 2 * DAY), "succeeded", T - 23 * HOUR);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([recent]);
  });

  it("R20 does not limit it: two clean runs an hour apart are both mailed", async () => {
    await turnOn();
    const job = await switchedJob();
    const first = await seedRun(job, "succeeded", T);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const second = await seedRun(job, "succeeded", T + HOUR);
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([first, second]);
  });

  it("a failure, then a clean run with the switch on, then a failure within 24 h: the clean run is mailed `finished` and lifts the hold", async () => {
    await turnOn();
    const job = await switchedJob();
    const failed = await seedRun(job, "failed", T);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const clean = await seedRun(job, "succeeded", T + HOUR);
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const again = await seedRun(job, "failed", T + 2 * HOUR);
    expect(await tick(T + 2 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const name = await jobName(job);
    expect(email.sent.map((s) => s.subject)).toEqual([
      `StorageRelay: "${name}" failed`,
      `StorageRelay: "${name}" finished`,
      `StorageRelay: "${name}" failed`,
    ]);
    expect((await rows()).map((r) => [r.run_id, r.detail])).toEqual([
      [failed, "transfer:failed"],
      [clean, "transfer:succeeded"],
      [again, "transfer:failed"],
    ]);
  });

  it("a mailed success holds nothing back: a failure after it is mailed, and so is the next success", async () => {
    await turnOn();
    const job = await switchedJob();
    const clean = await seedRun(job, "succeeded", T);
    await tick(T + 5 * MIN);
    const failed = await seedRun(job, "failed", T + HOUR);
    expect(await tick(T + HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    const cleanAgain = await seedRun(job, "succeeded", T + 2 * HOUR);
    expect(await tick(T + 2 * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([clean, failed, cleanAgain]);
  });

  it("in normal operation (one clean run between two ticks) every run is mailed", async () => {
    await turnOn();
    const job = await switchedJob();
    const mailed: string[] = [];
    for (const h of [0, 1, 2, 3]) {
      mailed.push(await seedRun(job, "succeeded", T + h * HOUR));
      expect(await tick(T + h * HOUR + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    }
    expect((await rows()).map((r) => r.run_id)).toEqual(mailed);
  });

  // Owner ruling 2026-11-27 (Gate B2), replacing Task 5's "the latest past run per kind": only a
  // run that ends after the switch was turned on is mailed. The PUTs below stamp the switch with
  // the real clock, so these tests take their times from it (t0), not from the fixed T.
  it("turning the switch on mails no clean run that ended before it, however recent; the next clean runs are mailed", async () => {
    const t0 = Date.now();
    await turnOn(t0 - 2 * DAY);
    const job = await createJob();
    await seedRun(job, "succeeded", t0 - 20 * HOUR);
    await seedRun(job, "succeeded", t0 - 2 * MIN);
    await seedRun(job, "succeeded", t0 - MIN, { kind: "verify" });
    const put = await api("PUT", `/api/jobs/${job}`, { notifyOnSuccess: true });
    expect(put.status, put.text).toBe(200);
    expect(await tick(t0 + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
    const next = await seedRun(job, "succeeded", t0 + 30 * MIN);
    const nextVerify = await seedRun(job, "succeeded", t0 + 31 * MIN, { kind: "verify" });
    expect(await tick(t0 + 35 * MIN)).toEqual({ sent: 2, failed: 0 });
    // The runs from before the switch stay unmailed on later ticks.
    expect(await tick(t0 + 40 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect(new Set((await rows()).map((r) => r.run_id))).toEqual(new Set([next, nextVerify]));
  });

  it("a run active when the switch was turned on (started before, ended after) is mailed", async () => {
    const t0 = Date.now();
    await turnOn(t0 - DAY);
    const job = await createJob();
    const put = await api("PUT", `/api/jobs/${job}`, { notifyOnSuccess: true });
    expect(put.status, put.text).toBe(200);
    const run = await seedRun(job, "succeeded", t0 + 3 * MIN, { started: t0 - 5 * MIN });
    expect(await tick(t0 + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ run_id: run, detail: "transfer:succeeded", status: "sent" })]);
  });

  it("a job created with the switch on is mailed from its creation: a run row seeded with an earlier end is not", async () => {
    const t0 = Date.now();
    await turnOn(t0 - DAY);
    const job = await createJob({ notifyOnSuccess: true });
    await seedRun(job, "succeeded", t0 - MIN);
    const after = await seedRun(job, "succeeded", t0 + 10 * MIN);
    expect(await tick(t0 + 15 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([after]);
  });

  it("the boundary is at or after: a clean run that ended exactly when the switch was turned on is mailed, one 1 ms earlier is not", async () => {
    await turnOn();
    const atStamp = await switchedJob(T - HOUR);
    const justBefore = await switchedJob(T - HOUR);
    const mailed = await seedRun(atStamp, "succeeded", T - HOUR);
    await seedRun(justBefore, "succeeded", T - HOUR - 1);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ job_id: atStamp, run_id: mailed, status: "sent" })]);
  });

  it("a save that keeps the switch on does not move its time: a clean run that ended between the switch and the save is still mailed", async () => {
    await turnOn();
    const job = await switchedJob(T - HOUR);
    const run = await seedRun(job, "succeeded", T - 10 * MIN);
    // Two saves after the run ended (by the real clock, later than T): another field, then the
    // locked editor's schedule-only save with the switch still on.
    const other = await api("PUT", `/api/jobs/${job}`, { concurrency: 3 });
    expect(other.status, other.text).toBe(200);
    const scheduleOnly = await api("PUT", `/api/jobs/${job}`, {
      schedule: { cron: "0 4 * * *", tz: "UTC" },
      enabled: true,
      notifyOnSuccess: true,
    });
    expect(scheduleOnly.status, scheduleOnly.text).toBe(200);
    expect(await switchedAt(job)).toBe(T - HOUR);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ run_id: run, status: "sent" })]);
  });

  it("off, then on again: a clean run that ended before the second switch-on is not mailed", async () => {
    await turnOn();
    const job = await switchedJob(T - HOUR);
    await seedRun(job, "succeeded", T - 10 * MIN);
    const off = await api("PUT", `/api/jobs/${job}`, { notifyOnSuccess: false });
    expect(off.status, off.text).toBe(200);
    expect(await switchedAt(job)).toBeNull();
    const on = await api<{ updatedAt: number }>("PUT", `/api/jobs/${job}`, { notifyOnSuccess: true });
    expect(on.status, on.text).toBe(200);
    // Moved to the second switch-on (the real clock, later than the run's end).
    expect(await switchedAt(job)).toBe(on.json.updatedAt);
    expect(on.json.updatedAt).toBeGreaterThan(T);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("a job whose switch is on with no time (set by a Worker older than migration 0017) is not mailed", async () => {
    await turnOn();
    const job = await switchedJob();
    await env.DB.prepare("UPDATE jobs SET notify_success_at = NULL WHERE id = ?").bind(job).run();
    await seedRun(job, "succeeded", T - MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("two clean runs of one job that ended between two ticks give one row, for the later one", async () => {
    await turnOn();
    const job = await switchedJob();
    await seedRun(job, "succeeded", T - 4 * MIN);
    const later = await seedRun(job, "succeeded", T - 2 * MIN);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => r.run_id)).toEqual([later]);
  });

  it("a clean transfer and a clean verify of one job in one tick: two emails, two keys", async () => {
    await turnOn();
    const job = await switchedJob();
    const transfer = await seedRun(job, "succeeded", T - 3 * MIN);
    const verify = await seedRun(job, "succeeded", T - 2 * MIN, { kind: "verify" });
    expect(await tick(T)).toEqual({ sent: 2, failed: 0 });
    const name = await jobName(job);
    expect(new Set(email.sent.map((s) => s.subject))).toEqual(
      new Set([`StorageRelay: "${name}" finished`, `StorageRelay: verify of "${name}" found no problems`]),
    );
    expect(new Set((await rows()).map((r) => r.dedupe_key))).toEqual(new Set([`run:${transfer}:succeeded`, `run:${verify}:succeeded`]));
  });

  it("a cancelled run of a job with the switch is not mailed", async () => {
    await turnOn();
    await seedRun(await switchedJob(), "cancelled", T - MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([]);
  });

  it("the switch turned off after the row was made: the row is still sent", async () => {
    // Current behaviour, pinned: the switch is read when the row is made (produceRunOutcomes);
    // the sender renders from the run and the job's name only and does not read it again.
    const cfg = await turnOn();
    const job = await switchedJob();
    const run = await seedRun(job, "succeeded", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    const put = await api("PUT", `/api/jobs/${job}`, { notifyOnSuccess: false });
    expect(put.status, put.text).toBe(200);
    expect(await tick(T + MIN)).toEqual({ sent: 1, failed: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ run_id: run, status: "sent" })]);
  });

  it("due success rows do not delay a failure row under the per-tick budget: the failure is sent first", async () => {
    const cfg = await turnOn();
    // Six success rows, made before the failure's row.
    for (let i = 0; i < 6; i++) await seedRun(await switchedJob(), "succeeded", T - 10 * MIN);
    await produceRunOutcomes(env.DB, cfg, T - 5 * MIN);
    expect(await rows()).toHaveLength(6);
    const failing = await createJob();
    const failed = await seedRun(failing, "failed", T - MIN);
    expect(await tick(T)).toEqual({ sent: MAX_SENDS_PER_TICK, failed: 0 });
    expect(email.sent[0]!.subject).toBe(`StorageRelay: "${await jobName(failing)}" failed`);
    const after = await rows();
    expect(after.find((r) => r.run_id === failed)).toMatchObject({ status: "sent", sent_at: T });
    // The budget's rest went to the oldest success rows; the others wait for the next tick.
    expect(after.filter((r) => r.status === "pending")).toHaveLength(6 - (MAX_SENDS_PER_TICK - 1));
    expect(after.filter((r) => r.status === "pending").every((r) => r.detail === "transfer:succeeded")).toBe(true);
  });
});

describe("sending: limits, retries, refusals (R5, R6)", () => {
  it(`at most ${MAX_SENDS_PER_TICK} emails a tick (six jobs fail), the sixth on the next`, async () => {
    await turnOn();
    for (let i = 0; i < 6; i++) await seedRun(await createJob(), "failed", T - MIN);
    expect(await tick(T)).toEqual({ sent: 5, failed: 0 });
    expect(email.sent).toHaveLength(5);
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent).toHaveLength(6);
    expect((await rows()).every((r) => r.status === "sent")).toBe(true);
  });

  it(`${MAX_SENDS_PER_DAY} sent in the last 24 h → nothing is sent, rows stay pending`, async () => {
    await turnOn();
    await env.DB.batch(
      Array.from({ length: MAX_SENDS_PER_DAY }, (_, i) =>
        env.DB.prepare(
          "INSERT INTO notifications (dedupe_key, kind, status, attempts, created_at, next_try_at, sent_at) VALUES (?1, 'run', 'sent', 1, ?2, ?2, ?2)",
        ).bind(`earlier:${i}`, T - HOUR),
      ),
    );
    const job = await createJob();
    const run = await seedRun(job, "failed", T - MIN);
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toEqual([]);
    const mine = (await rows()).find((r) => r.run_id === run);
    expect(mine).toMatchObject({ status: "pending", attempts: 0 });
    // One sent email leaves the 24-hour window: one goes out.
    await env.DB.prepare("UPDATE notifications SET sent_at = ?2 WHERE dedupe_key = ?1").bind("earlier:0", T - DAY).run();
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 1, failed: 0 });
  });

  it("a refused send counts one attempt, records the code under notify.last_error, and ends the tick's sending (a second due row keeps attempts 0)", async () => {
    await turnOn();
    await seedRun(await createJob(), "failed", T - 2 * MIN);
    await seedRun(await createJob(), "failed", T - MIN);
    email.failWith("E_RATE_LIMIT_EXCEEDED");
    const now = T + 5 * MIN;
    expect(await tick(now)).toEqual({ sent: 0, failed: 1 });
    const [first, second] = await rows();
    expect(first).toMatchObject({ status: "pending", attempts: 1, last_error: "E_RATE_LIMIT_EXCEEDED", next_try_at: now + BACKOFF_MS[0]! });
    expect(second).toMatchObject({ status: "pending", attempts: 0, last_error: null, next_try_at: now });
    expect(JSON.parse((await setting(KEYS.lastError))!)).toEqual({ code: "E_RATE_LIMIT_EXCEEDED", at: now });
    expect(await setting(KEYS.lastSentAt)).toBeNull();
    const stored = JSON.stringify(await rows()) + JSON.stringify((await env.DB.prepare("SELECT * FROM app_settings").all()).results);
    expect(stored).not.toContain(FAKE_EMAIL_SECRET_MESSAGE);
    expect(stored).not.toContain("secret");

    // Cloudflare takes them again: the second row goes, the first waits for its 5 minutes.
    email.failWith(null);
    expect(await tick(now + MIN)).toEqual({ sent: 1, failed: 0 });
    expect(await setting(KEYS.lastError)).toBeNull();
    expect(await setting(KEYS.lastSentAt)).toBe(String(now + MIN));
    expect(await tick(now + BACKOFF_MS[0]!)).toEqual({ sent: 1, failed: 0 });
  });

  it(`the row is retried only after 5 minutes, and is failed after the ${MAX_ATTEMPTS}th refusal`, async () => {
    await turnOn();
    await seedRun(await createJob(), "failed", T);
    email.failWith("E_INTERNAL_SERVER_ERROR");
    const only = async () => (await rows())[0]!;
    let t = T + 5 * MIN;
    expect(await tick(t)).toEqual({ sent: 0, failed: 1 });
    expect(await only()).toMatchObject({ status: "pending", attempts: 1, next_try_at: t + 5 * MIN });
    expect(await tick(t + 5 * MIN - 1)).toEqual({ sent: 0, failed: 0 });
    expect((await only()).attempts).toBe(1);
    // Waits of 5 min, 15 min, 1 h and 4 h between the five attempts.
    for (const [i, wait] of BACKOFF_MS.slice(0, MAX_ATTEMPTS - 1).entries()) {
      t += wait;
      expect(await tick(t)).toEqual({ sent: 0, failed: 1 });
      expect((await only()).attempts).toBe(i + 2);
    }
    expect(await only()).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, last_error: "E_INTERNAL_SERVER_ERROR" });
    email.failWith(null);
    expect(await tick(t + 10 * HOUR)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toEqual([]);
    expect(await rows()).toHaveLength(1);
  });

  it("a send that finds no binding counts the attempt and ends the sending, and leaves notify.last_error as it was", async () => {
    const cfg = await turnOn();
    await seedRun(await createJob(), "failed", T - 2 * MIN);
    await seedRun(await createJob(), "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    const earlier = JSON.stringify({ code: "E_RECIPIENT_NOT_ALLOWED", at: T - DAY });
    await env.DB.batch(putSettingsStmts(env.DB, { [KEYS.lastError]: earlier }, T - DAY));
    expect(await sendDue(env, cfg, T)).toEqual({ sent: 0, failed: 1 });
    const [first, second] = await rows();
    expect(first).toMatchObject({ status: "pending", attempts: 1, last_error: "binding_missing" });
    expect(second).toMatchObject({ status: "pending", attempts: 0 });
    expect(await setting(KEYS.lastError)).toBe(earlier);
  });

  it("two `sendDue` calls in parallel send each row once", async () => {
    const cfg = await turnOn();
    for (let i = 0; i < 3; i++) await seedRun(await createJob(), "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    const [a, b] = await Promise.all([sendDue(withEmail, cfg, T), sendDue(withEmail, cfg, T)]);
    expect(a.sent + b.sent).toBe(3);
    expect(email.sent).toHaveLength(3);
    expect(new Set(email.sent.map((m) => m.subject)).size).toBe(3);
    expect((await rows()).map((r) => [r.status, r.attempts])).toEqual([
      ["sent", 1],
      ["sent", 1],
      ["sent", 1],
    ]);
  });

  it("a row whose job is gone is dropped and the next row is still sent", async () => {
    const cfg = await turnOn();
    const gone = await createJob();
    await seedRun(gone, "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    const kept = await createJob();
    await seedRun(kept, "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T + MIN);
    // Deleting the job deletes its runs (ON DELETE CASCADE).
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(gone).run();
    expect(await tick(T + 2 * MIN)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.job_id, r.status])).toEqual([
      [gone, "dropped"],
      [kept, "sent"],
    ]);
    expect(email.sent[0]!.subject).toBe(`StorageRelay: "${await jobName(kept)}" failed`);
  });

  it("a row claimed by a tick that died before recording the send is sent again after its wait (R6)", async () => {
    const cfg = await turnOn();
    await seedRun(await createJob(), "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    // A tick claimed it (attempt counted, next try set), then died before markSent or markFailed.
    const [due] = await dueNotifications(env.DB, T, MAX_SENDS_PER_TICK);
    expect(await claimNotification(env.DB, due!, T)).toBe(true);
    expect(await tick(T + BACKOFF_MS[0]! - 1)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toEqual([]);
    expect(await tick(T + BACKOFF_MS[0]!)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.status, r.attempts])).toEqual([["sent", 2]]);
    expect(await tick(T + 2 * BACKOFF_MS[0]!)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
  });

  it("a row of a kind this build does not know is dropped", async () => {
    await turnOn();
    await enqueueStmt(env.DB, { dedupeKey: "later-kind:1", kind: "later-kind" as NotificationKind }, T).run();
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect(await rows()).toEqual([expect.objectContaining({ dedupe_key: "later-kind:1", status: "dropped" })]);
  });

  it("due rows come in three groups: failures and a remote's own emails, then per-job skips, then successes; oldest first in each (review M2)", async () => {
    // An older success row, then one tick's rows in the order a tick makes them: the jobs loop's
    // skip rows first, then the run outcomes, then the remotes' rows.
    await enqueueStmt(env.DB, { dedupeKey: "run:s:succeeded", kind: "run", runId: "s", detail: "transfer:succeeded" }, T - HOUR).run();
    const made: NewNotification[] = [
      { dedupeKey: "skipped-streak:j1:r1", kind: "skipped", detail: "streak", jobId: "j1", runId: "r1" },
      { dedupeKey: "skipped-reconnect:j2:rem:0", kind: "skipped", detail: "reconnect", jobId: "j2", remoteId: "rem" },
      { dedupeKey: "run:f:failed", kind: "run", runId: "f", detail: "transfer:failed" },
      { dedupeKey: "reconnect:rem:0", kind: "reconnect", remoteId: "rem", detail: "revoked" },
      { dedupeKey: "expiry:rem2:0:24h", kind: "expiry", remoteId: "rem2", detail: "24h" },
    ];
    await env.DB.batch(made.map((n) => enqueueStmt(env.DB, n, T)));
    // An older skip row goes first among the skips, still after every group-0 row.
    await enqueueStmt(env.DB, { dedupeKey: "skipped-streak:j3:r3", kind: "skipped", detail: "streak", jobId: "j3", runId: "r3" }, T - MIN).run();
    expect((await dueNotifications(env.DB, T, 10)).map((r) => r.dedupeKey)).toEqual([
      "run:f:failed",
      "reconnect:rem:0",
      "expiry:rem2:0:24h",
      "skipped-streak:j3:r3",
      "skipped-streak:j1:r1",
      "skipped-reconnect:j2:rem:0",
      "run:s:succeeded",
    ]);
  });
});

describe("skipped scheduled runs (Task 8): the send-time check", () => {
  /** A transfer run of `jobId` still running, started at `started`. */
  async function activeRun(jobId: string, started: number): Promise<string> {
    const id = `q-active-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, started_at)
       VALUES (?1, ?2, 'transferring', 'manual', 'alice@example.com', ?3, ?3)`,
    )
      .bind(id, jobId, started)
      .run();
    return id;
  }

  const streakRow = (jobId: string, runId: string) =>
    enqueueStmt(env.DB, { dedupeKey: `skipped-streak:${jobId}:${runId}`, kind: "skipped", detail: "streak", jobId, runId }, T);

  it("a skipped-streak row whose run is still running is sent: the job, the count, the run's start, both links", async () => {
    await turnOn();
    const job = await createJob();
    const run = await activeRun(job, Date.UTC(2026, 10, 22, 2, 0));
    await streakRow(job, run).run();
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    const name = await jobName(job);
    expect(email.sent).toEqual([
      {
        to: TO,
        from: FROM,
        subject: `StorageRelay: "${name}" was skipped 3 times in a row`,
        text: [
          `The scheduled job "${name}" was skipped 3 times in a row because its previous run is still running.`,
          "That run started 2026-11-22 02:00 UTC.",
          "",
          `Open the run: ${ORIGIN}/runs/${run}`,
          `Open the job: ${ORIGIN}/jobs/${job}`,
          "",
          footer(ORIGIN),
        ].join("\n"),
      },
    ]);
    expect((await rows()).map((r) => r.status)).toEqual(["sent"]);
    await env.DB.prepare("UPDATE runs SET status = 'succeeded', ended_at = ?2 WHERE id = ?1").bind(run, T).run();
  });

  it("a skipped-streak row whose run has ended is dropped (stale news); the next row is still sent", async () => {
    await turnOn();
    const job = await createJob();
    const run = await activeRun(job, T - HOUR);
    await streakRow(job, run).run();
    await env.DB.prepare("UPDATE runs SET status = 'succeeded', ended_at = ?2 WHERE id = ?1").bind(run, T - MIN).run();
    const other = await createJob();
    const otherRun = await activeRun(other, T - HOUR);
    await streakRow(other, otherRun).run();
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.job_id, r.status])).toEqual([
      [job, "dropped"],
      [other, "sent"],
    ]);
    await env.DB.prepare("UPDATE runs SET status = 'succeeded', ended_at = ?2 WHERE id = ?1").bind(otherRun, T).run();
  });

  it("a skipped row whose run belongs to another job, or with another detail, is dropped", async () => {
    await turnOn();
    const job = await createJob();
    const other = await createJob();
    const otherRun = await activeRun(other, T - HOUR);
    // The row names `job` but a run of `other`.
    await enqueueStmt(env.DB, { dedupeKey: `skipped-streak:${job}:${otherRun}`, kind: "skipped", detail: "streak", jobId: job, runId: otherRun }, T).run();
    // A detail this build does not render (a later build's), on an otherwise valid row.
    const run = await activeRun(job, T - HOUR);
    await enqueueStmt(env.DB, { dedupeKey: `skipped-later:${job}:${run}`, kind: "skipped", detail: "later", jobId: job, runId: run }, T).run();
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => [r.dedupe_key, r.status])).toEqual([
      [`skipped-streak:${job}:${otherRun}`, "dropped"],
      [`skipped-later:${job}:${run}`, "dropped"],
    ]);
    expect(email.sent).toEqual([]);
    for (const r of [otherRun, run]) {
      await env.DB.prepare("UPDATE runs SET status = 'succeeded', ended_at = ?2 WHERE id = ?1").bind(r, T).run();
    }
  });

  it("a skipped-streak row whose job (and so its run) is gone is dropped", async () => {
    await turnOn();
    const job = await createJob();
    await streakRow(job, await activeRun(job, T - HOUR)).run();
    // Deleting the job deletes its runs (ON DELETE CASCADE).
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(job).run();
    expect(await tick(T)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["dropped"]);
    expect(email.sent).toEqual([]);
  });
});

describe("a scheduled run not started on a remote that needs a reconnect (Task 8b): the send-time check", () => {
  // `sendDue` directly: a full tick would also make the remote's own "Reconnect needed" row (Task 6).
  // The token rows are removed after each test, so no later tick of this file mails these remotes.
  afterEach(async () => {
    await env.DB.prepare("DELETE FROM oauth_tokens").run();
  });

  /** The generation of most tests. */
  const C = T - 3 * DAY;

  /** A Google Drive remote row (its id is its name; nothing reads its config) and its token row. */
  async function oauthRemote(s: { connectedAt: number | null; flagged?: boolean; refreshExpiresAt?: number | null }): Promise<string> {
    const id = `q-remote-${crypto.randomUUID()}`;
    const flagged = s.flagged ?? true;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
         VALUES (?1, ?1, 'gdrive', 'sealed-config', 'seed', 1, 1)`,
      ).bind(id),
      env.DB.prepare(
        `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
         VALUES (?1, 'tok-seed', 1, ?2, 1, ?3, ?4, ?5)`,
      ).bind(id, flagged ? "revoked" : null, s.refreshExpiresAt ?? null, s.connectedAt, flagged ? T - HOUR : null),
    ]);
    return id;
  }

  /** A backup job from `src` to a fresh S3 remote; its id. */
  async function jobOn(src: string): Promise<string> {
    const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, await createRemote()));
    expect(res.status, res.text).toBe(201);
    return res.json.id;
  }

  const reconnectRow = (jobId: string, remoteId: string, generation: number) =>
    enqueueStmt(
      env.DB,
      { dedupeKey: `skipped-reconnect:${jobId}:${remoteId}:${generation}`, kind: "skipped", detail: "reconnect", jobId, remoteId },
      T,
    );

  it("the skip email is sent once, names the job and the remote, and links to both", async () => {
    const cfg = await turnOn();
    const remote = await oauthRemote({ connectedAt: C });
    const job = await jobOn(remote);
    await reconnectRow(job, remote, C).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 1, failed: 0 });
    const name = await jobName(job);
    expect(email.sent).toEqual([
      {
        to: TO,
        from: FROM,
        subject: `StorageRelay: "${name}" was not started: "${remote}" needs a reconnect`,
        text: [
          `The scheduled run of "${name}" was not started: Google Drive access for "${remote}" has ended or was refused.`,
          "Scheduled runs of this job are skipped until you reconnect it. This is the only email about it for this job.",
          "",
          `Reconnect it: ${ORIGIN}/remotes`,
          `Open the job: ${ORIGIN}/jobs/${job}`,
          "",
          footer(ORIGIN),
        ].join("\n"),
      },
    ]);
    expect((await rows()).map((r) => r.status)).toEqual(["sent"]);
    // Sent once: a later send finds nothing due.
    expect(await sendDue(withEmail, cfg, T + HOUR)).toEqual({ sent: 0, failed: 0 });
    expect(email.sent).toHaveLength(1);
  });

  it("(review M2) the remote's Reconnect needed row, made in the same tick after its jobs' skip rows, is sent first", async () => {
    const cfg = await turnOn();
    const remote = await oauthRemote({ connectedAt: C });
    // One more job than a tick sends: the jobs loop makes the skip rows first (lower ids).
    const jobs: string[] = [];
    for (let i = 0; i <= MAX_SENDS_PER_TICK; i++) jobs.push(await jobOn(remote));
    await env.DB.batch(jobs.map((job) => reconnectRow(job, remote, C)));
    // Then the remote's own row (Task 6's key: `reconnect:<id>:<reconnect_at>`), same `created_at`.
    await enqueueStmt(env.DB, { dedupeKey: `reconnect:${remote}:${T - HOUR}`, kind: "reconnect", remoteId: remote, detail: "revoked" }, T).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: MAX_SENDS_PER_TICK, failed: 0 });
    expect(email.sent[0]!.subject).toBe(`StorageRelay: "${remote}" needs a reconnect`);
    const after = await rows();
    expect(after.find((r) => r.kind === "reconnect")).toMatchObject({ status: "sent", sent_at: T });
    const skips = after.filter((r) => r.kind === "skipped");
    expect(skips.filter((r) => r.status === "sent")).toHaveLength(MAX_SENDS_PER_TICK - 1);
    // The oldest skip rows went first; the rest wait for the next tick.
    expect(skips.map((r) => r.status)).toEqual([...Array<string>(MAX_SENDS_PER_TICK - 1).fill("sent"), "pending", "pending"]);
  });

  it("a remote past its reported expiry (not flagged) is still mailed; a remote with no generation uses 0", async () => {
    const cfg = await turnOn();
    const remote = await oauthRemote({ connectedAt: null, flagged: false, refreshExpiresAt: T - MIN });
    const job = await jobOn(remote);
    await reconnectRow(job, remote, 0).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 1, failed: 0 });
    expect(email.sent[0]!.subject).toBe(`StorageRelay: "${await jobName(job)}" was not started: "${remote}" needs a reconnect`);
  });

  it("a pending skip row is dropped when the remote was reconnected before the send; the next row is still sent", async () => {
    const cfg = await turnOn();
    const remote = await oauthRemote({ connectedAt: C });
    const job = await jobOn(remote);
    await reconnectRow(job, remote, C).run();
    // A reconnect: a new generation, the flag cleared.
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL, connected_at = ?2 WHERE remote_id = ?1")
      .bind(remote, T - MIN)
      .run();
    const other = await oauthRemote({ connectedAt: C });
    const otherJob = await jobOn(other);
    await reconnectRow(otherJob, other, C).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.job_id, r.status])).toEqual([
      [job, "dropped"],
      [otherJob, "sent"],
    ]);
  });

  it("(M1) same generation, no longer blocked: a cleared flag, or a refresh that reported a later expiry, drops the row", async () => {
    const cfg = await turnOn();
    // The flag cleared without a reconnect (a refresh that worked): connected_at unchanged.
    const flagged = await oauthRemote({ connectedAt: C });
    const a = await jobOn(flagged);
    await reconnectRow(a, flagged, C).run();
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL WHERE remote_id = ?1").bind(flagged).run();
    // A reported expiry that had passed, healed by a refresh reporting a later one (R9).
    const expired = await oauthRemote({ connectedAt: C, flagged: false, refreshExpiresAt: T - MIN });
    const b = await jobOn(expired);
    await reconnectRow(b, expired, C).run();
    await env.DB.prepare("UPDATE oauth_tokens SET refresh_expires_at = ?2 WHERE remote_id = ?1").bind(expired, T + DAY).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => [r.job_id, r.status])).toEqual([
      [a, "dropped"],
      [b, "dropped"],
    ]);
    expect(email.sent).toEqual([]);
  });

  it("a row of an earlier generation is dropped though the remote is blocked again (its own generation has its own row)", async () => {
    const cfg = await turnOn();
    const remote = await oauthRemote({ connectedAt: C });
    const job = await jobOn(remote);
    await reconnectRow(job, remote, C).run();
    // Reconnected, then flagged again before the send.
    await env.DB.prepare("UPDATE oauth_tokens SET connected_at = ?2 WHERE remote_id = ?1").bind(remote, T - MIN).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["dropped"]);
    await reconnectRow(job, remote, T - MIN).run();
    expect(await sendDue(withEmail, cfg, T + MIN)).toEqual({ sent: 1, failed: 0 });
  });

  it("a row whose job or remote is gone, or whose job no longer uses the remote, is dropped", async () => {
    const cfg = await turnOn();
    // The job is gone.
    const r1 = await oauthRemote({ connectedAt: C });
    const gone = await jobOn(r1);
    await reconnectRow(gone, r1, C).run();
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(gone).run();
    // The remote is gone (the job was moved to another remote first: a job's remote cannot be deleted).
    const r2 = await oauthRemote({ connectedAt: C });
    const moved = await jobOn(r2);
    await reconnectRow(moved, r2, C).run();
    const elsewhere = await createRemote();
    expect((await api("PUT", `/api/jobs/${moved}`, { srcRemoteId: elsewhere })).status).toBe(200);
    // The same job, another (still blocked) remote it no longer uses.
    const r3 = await oauthRemote({ connectedAt: C });
    await reconnectRow(moved, r3, C).run();
    await env.DB.prepare("DELETE FROM remotes WHERE id = ?").bind(r2).run();
    expect(await sendDue(withEmail, cfg, T)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["dropped", "dropped", "dropped"]);
    expect(email.sent).toEqual([]);
  });
});

describe("dropping and pruning", () => {
  it("notifications off: pending rows become dropped and nothing is sent", async () => {
    const cfg = await turnOn();
    await seedRun(await createJob(), "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    await env.DB.batch(putSettingsStmts(env.DB, { [KEYS.to]: null, [KEYS.from]: null, [KEYS.since]: null }, T));
    expect(await tick(T + 5 * MIN)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["dropped"]);
    expect(email.sent).toEqual([]);
  });

  it("no binding: pending rows become dropped and nothing is made", async () => {
    const cfg = await turnOn();
    const job = await createJob();
    await seedRun(job, "failed", T - MIN);
    await produceRunOutcomes(env.DB, cfg, T);
    await seedRun(await createJob(), "failed", T);
    expect(await tick(T + 5 * MIN, env)).toEqual({ sent: 0, failed: 0 });
    expect((await rows()).map((r) => [r.job_id, r.status])).toEqual([[job, "dropped"]]);
  });

  it("a pending row made 25 h ago is dropped (one made 23 h ago is sent)", async () => {
    await turnOn(T - 2 * DAY);
    const old = await seedRun(await createJob(), "failed", T - 25 * HOUR - MIN);
    const recent = await seedRun(await createJob(), "failed", T - 23 * HOUR - MIN);
    // Made at the time, with the keys produceRunOutcomes uses, as an earlier tick would have.
    await env.DB.batch([
      enqueueStmt(env.DB, { dedupeKey: `run:${old}:failed`, kind: "run", runId: old, detail: "transfer:failed" }, T - 25 * HOUR),
      enqueueStmt(env.DB, { dedupeKey: `run:${recent}:failed`, kind: "run", runId: recent, detail: "transfer:failed" }, T - 23 * HOUR),
    ]);
    expect(await tick(T)).toEqual({ sent: 1, failed: 0 });
    expect((await rows()).map((r) => [r.run_id, r.status])).toEqual([
      [old, "dropped"],
      [recent, "sent"],
    ]);
  });

  it("rows older than 30 days are pruned", async () => {
    await env.DB.batch([
      enqueueStmt(env.DB, { dedupeKey: "prune:old", kind: "run" }, T - KEEP_MS - 1),
      enqueueStmt(env.DB, { dedupeKey: "prune:edge", kind: "run" }, T - KEEP_MS),
      enqueueStmt(env.DB, { dedupeKey: "prune:new", kind: "run" }, T - HOUR),
    ]);
    await env.DB.prepare("UPDATE notifications SET status = 'sent', sent_at = created_at").run();
    const res = await pruneHistory(env.DB, T);
    expect(res.notifications).toBe(1);
    expect((await rows()).map((r) => r.dedupe_key)).toEqual(["prune:edge", "prune:new"]);
  });

  it(`the prune deletes at most ${NOTIFICATIONS_PRUNE_LIMIT} rows a tick, oldest first`, async () => {
    const old = T - KEEP_MS - DAY;
    // LIMIT + 1 old rows, made one ms apart, in one statement.
    await env.DB.prepare(
      `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ?2)
       INSERT INTO notifications (dedupe_key, kind, status, created_at, next_try_at, sent_at)
       SELECT 'bulk:' || i, 'run', 'sent', ?1 + i, ?1 + i, ?1 + i FROM c`,
    )
      .bind(old, NOTIFICATIONS_PRUNE_LIMIT + 1)
      .run();
    expect(await rows()).toHaveLength(NOTIFICATIONS_PRUNE_LIMIT + 1);
    expect((await pruneHistory(env.DB, T)).notifications).toBe(NOTIFICATIONS_PRUNE_LIMIT);
    expect((await rows()).map((r) => r.dedupe_key)).toEqual([`bulk:${NOTIFICATIONS_PRUNE_LIMIT + 1}`]);
    expect((await pruneHistory(env.DB, T)).notifications).toBe(1);
    expect(await rows()).toEqual([]);
  });
});
