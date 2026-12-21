// The 5-minute cron tick: which scheduled jobs are due (6-minute lookback, evaluated in the
// job's zone), the atomic per-occurrence claim, one run per job per tick, active runs skipped,
// disabled jobs ignored, daylight-saving gaps and overlaps, and a tick that never throws; after
// the jobs and the cleanups, the email notifications run in their own `try` (Task 4); skipped
// occurrences noted on the job (Task 8), and occurrences not started because a remote needs a
// reconnect (Task 8b).
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimScheduledKey } from "../../src/db/jobs.js";
import { enqueueStmt } from "../../src/db/notifications.js";
import { EXPORT_SIZE_KEEP_MS, OAUTH_STATE_TTL_MS, putExportSize, putOAuthState, type OAuthStateRow } from "../../src/db/oauth.js";
import { KEEP_RUNS } from "../../src/db/retention.js";
import { createRun, getRun, setStatus, setWorkflowInstance } from "../../src/db/runs.js";
import { putSettingsStmts } from "../../src/db/settings.js";
import { minuteKey } from "../../src/engine/cron.js";
import type { Env, TransferRunParams } from "../../src/env.js";
import worker from "../../src/index.js";
import { KEYS } from "../../src/notify/config.js";
import { runNotifications } from "../../src/notify/queue.js";
import { runScheduler, tickJob, type SchedulerResult } from "../../src/scheduler.js";
import { fakeEmail } from "../fakes/fake-email.js";
import { hookedDb } from "./d1-hooks.js";
import {
  api,
  auditRows,
  createJob,
  createRemote,
  envWithWorkflowGet,
  holdWorkflows,
  instanceIn,
  instanceMissing,
  jobBody,
  type ApiError,
} from "./api/jobs-helpers.js";

holdWorkflows();

afterEach(() => {
  vi.restoreAllMocks();
});

interface RunRow {
  id: string;
  status: string;
  triggered_by: string;
  created_by: string;
  workflow_instance_id: string | null;
}

async function runsOf(jobId: string): Promise<RunRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT id, status, triggered_by, created_by, workflow_instance_id FROM runs WHERE job_id = ? ORDER BY created_at, rowid",
  )
    .bind(jobId)
    .all<RunRow>();
  return results;
}

async function lastKey(jobId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT last_scheduled_key AS k FROM jobs WHERE id = ?").bind(jobId).first<{ k: string | null }>();
  return row!.k;
}

/** Forgets the job's last claimed occurrence, so a tick at a fixed (past) instant can be due. */
async function resetKey(jobId: string): Promise<void> {
  await env.DB.prepare("UPDATE jobs SET last_scheduled_key = NULL WHERE id = ?").bind(jobId).run();
}

/** A scheduled backup job whose claim is reset; returns its id. */
async function scheduledJob(cron: string, tz: string, extra: Record<string, unknown> = {}): Promise<string> {
  const id = await createJob({ schedule: { cron, tz }, ...extra });
  await resetKey(id);
  return id;
}

/** Ends every active run of the job, so only the claim (not the active-run guard) can stop a run. */
async function finishRuns(jobId: string): Promise<void> {
  for (const r of await runsOf(jobId)) await setStatus(env.DB, r.id, "succeeded");
}

const at = (s: string) => new Date(s);

/** A connect flow in progress that expires at `expiresAt`. */
const oauthFlow = (expiresAt: number): OAuthStateRow => ({
  stateHash: `sched-oauth-${crypto.randomUUID()}`,
  provider: "gdrive",
  actor: "alice@example.com",
  draftSealed: "v1.sealed-draft",
  expiresAt,
});

/** Which of these flows are still stored. */
async function storedFlows(flows: OAuthStateRow[]): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT state_hash FROM oauth_states WHERE state_hash IN (${flows.map(() => "?").join(", ")}) ORDER BY state_hash`,
  )
    .bind(...flows.map((f) => f.stateHash))
    .all<{ state_hash: string }>();
  return results.map((r) => r.state_hash);
}

/** The file ids of the remote's stored export sizes. */
async function exportSizeFiles(remoteId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT file_id FROM gdoc_export_sizes WHERE remote_id = ? ORDER BY file_id")
    .bind(remoteId)
    .all<{ file_id: string }>();
  return results.map((r) => r.file_id);
}

describe("runScheduler", () => {
  it("starts a due backup job once, as the scheduler, with a Workflow instance", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "Asia/Jakarta" } });
    const view = await api<{ nextRun: string | null }>("GET", `/api/jobs/${id}`);
    expect(view.json.nextRun).not.toBeNull();
    const tick = new Date(view.json.nextRun!);

    const res = await runScheduler(env, tick);
    expect(res.started).toContain(id);
    expect(res.skippedActive).not.toContain(id);
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "queued", triggered_by: "schedule", created_by: "scheduler" });
    expect(runs[0]!.workflow_instance_id).toBe(runs[0]!.id);
    const instance = await env.TRANSFER_RUN.get(runs[0]!.id);
    expect(instance.id).toBe(runs[0]!.id);
    expect(await auditRows(runs[0]!.id)).toEqual([{ action: "run.start", actor: "scheduler" }]);
    expect(await lastKey(id)).toBe(minuteKey(tick, "Asia/Jakarta"));
    expect(await lastKey(id)).toMatch(/T02:00$/);

    // A second tick in the same minute (the run has ended, so only the claim can stop it).
    await finishRuns(id);
    const again = await runScheduler(env, new Date(tick.getTime() + 30_000));
    expect(again.started).not.toContain(id);
    expect(again.skippedActive).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("looks back 60 minutes: (now − 60 min, now]", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta"); // 02:00 WIB = 19:00Z
    expect((await runScheduler(env, at("2026-11-05T18:59:59Z"))).started).not.toContain(id);
    expect((await runScheduler(env, at("2026-11-05T20:00:00Z"))).started).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(0);
    expect((await runScheduler(env, at("2026-11-05T19:59:59Z"))).started).toContain(id);
    expect(await lastKey(id)).toBe("2026-11-06T02:00");
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("a dropped tick is caught up by the next one, once", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    // The 19:00Z tick never arrives; the following ones do.
    expect((await runScheduler(env, at("2026-11-05T19:05:00Z"))).started).toContain(id);
    await finishRuns(id);
    for (const t of ["2026-11-05T19:10:00Z", "2026-11-05T19:30:00Z", "2026-11-05T19:55:00Z"]) {
      expect((await runScheduler(env, at(t))).started, t).not.toContain(id);
    }
    expect(await runsOf(id)).toHaveLength(1);
    // Several dropped ticks within the hour: still caught up.
    const late = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    expect((await runScheduler(env, at("2026-11-05T19:45:00Z"))).started).toContain(late);
  });

  it("collapses several occurrences in the window into one run (the latest)", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    // 12 occurrences (19:05 … 20:00) are in the window.
    const res = await runScheduler(env, at("2026-11-05T20:00:00Z"));
    expect(res.started.filter((j) => j === id)).toHaveLength(1);
    expect(await runsOf(id)).toHaveLength(1);
    expect(await lastKey(id)).toBe("2026-11-05T20:00");
  });

  it("an occurrence at or before the job was created never runs (the claim starts at creation)", async () => {
    const id = await createJob({ schedule: { cron: "*/5 * * * *", tz: "UTC" } });
    const { createdAt } = (await api<{ createdAt: number }>("GET", `/api/jobs/${id}`)).json;
    expect(await lastKey(id)).toBe(minuteKey(new Date(createdAt), "UTC"));
    // A tick at the creation instant sees only occurrences up to the creation minute.
    expect((await runScheduler(env, new Date(createdAt))).started).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(0);
    const next = Math.floor(createdAt / 300_000) * 300_000 + 300_000;
    expect((await runScheduler(env, new Date(next))).started).toContain(id);
  });

  it("never goes back to an older occurrence (a late, overlapping tick)", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    expect((await runScheduler(env, at("2026-11-05T19:10:00Z"))).started).toContain(id);
    await finishRuns(id);
    expect((await runScheduler(env, at("2026-11-05T19:05:00Z"))).started).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(1);
    expect((await runScheduler(env, at("2026-11-05T19:15:00Z"))).started).toContain(id);
    expect(await runsOf(id)).toHaveLength(2);
  });

  it("skips a job with an active run, audits it once, and starts nothing", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(manual.status, manual.text).toBe(202);
    const live = envWithWorkflowGet(instanceIn("running")); // the held instance would look ended

    const res = await runScheduler(live, at("2026-11-05T19:00:00Z"));
    expect(res.skippedActive).toContain(id);
    expect(res.started).not.toContain(id);
    expect(await runsOf(id)).toEqual([expect.objectContaining({ id: manual.json.runId, triggered_by: "manual" })]);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: "alice@example.com" },
      { action: "schedule.claimed", actor: "scheduler" },
      { action: "schedule.skipped_active", actor: "scheduler" },
    ]);

    // The occurrence was claimed: the next tick neither retries nor audits it again.
    const again = await runScheduler(live, at("2026-11-05T19:05:00Z"));
    expect(again.skippedActive).not.toContain(id);
    expect((await auditRows(id)).filter((r) => r.action === "schedule.skipped_active")).toHaveLength(1);
  });

  describe("a due job blocked by a verify run (Plan 3D decision 21)", () => {
    /** A verify run of `jobId` whose Workflow is running (`live` answers every instance as running). */
    async function activeVerify(jobId: string): Promise<string> {
      const run = await createRun(env.DB, jobId, "alice@example.com", "manual", { verify: { mode: "quick", versions: true } });
      await setWorkflowInstance(env.DB, run.id, run.id);
      expect(await setStatus(env.DB, run.id, "transferring")).toBe(true);
      return run.id;
    }
    const scheduleAudits = async (jobId: string) =>
      (await auditRows(jobId)).map((r) => r.action).filter((a) => a.startsWith("schedule."));

    it("a due job blocked by a verify run: the claim is released, the tick audits schedule.deferred_verify, and the first tick after the verify ended (inside 60 minutes) starts the backup", async () => {
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta"); // 02:00 WIB = 19:00Z
      const verify = await activeVerify(id);
      const live = envWithWorkflowGet(instanceIn("running"));

      const first = await runScheduler(live, at("2026-11-05T19:00:00Z"));
      expect(first.skippedActive).toContain(id);
      expect(first.started).not.toContain(id);
      // Released to the minute before the occurrence: the next tick claims it again.
      expect(await lastKey(id)).toBe("2026-11-06T01:59");
      expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.deferred_verify"]);
      expect(await auditRows(id)).not.toContainEqual(expect.objectContaining({ action: "schedule.skipped_active" }));

      // Still verifying 20 minutes later: deferred again, nothing started.
      const second = await runScheduler(live, at("2026-11-05T19:20:00Z"));
      expect(second.skippedActive).toContain(id);
      expect(await lastKey(id)).toBe("2026-11-06T01:59");

      // The verify ends; the first tick after it, still inside the window, starts the backup once.
      expect(await setStatus(env.DB, verify, "succeeded")).toBe(true);
      const third = await runScheduler(live, at("2026-11-05T19:25:00Z"));
      expect(third.started).toContain(id);
      expect(third.skippedActive).not.toContain(id);
      expect(await lastKey(id)).toBe("2026-11-06T02:00");
      expect((await runsOf(id)).map((r) => [r.id === verify ? "verify" : "backup", r.status, r.triggered_by])).toEqual([
        ["verify", "succeeded", "manual"],
        ["backup", "queued", "schedule"],
      ]);
      expect(await scheduleAudits(id)).toEqual([
        "schedule.claimed",
        "schedule.deferred_verify",
        "schedule.claimed",
        "schedule.deferred_verify",
        "schedule.claimed",
      ]);
      // Once started, the occurrence is not started again.
      await finishRuns(id);
      expect((await runScheduler(live, at("2026-11-05T19:30:00Z"))).started).not.toContain(id);
    });

    it("a due job blocked by a verify run that is still active 60 minutes later is not started for that occurrence", async () => {
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const verify = await activeVerify(id);
      const live = envWithWorkflowGet(instanceIn("running"));
      for (const t of ["2026-11-05T19:00:00Z", "2026-11-05T19:30:00Z", "2026-11-05T19:55:00Z"]) {
        const res = await runScheduler(live, at(t));
        expect(res.skippedActive, t).toContain(id);
        expect(res.started, t).not.toContain(id);
      }
      // 20:00Z: the 19:00Z occurrence has left the window (now − 60 min, now].
      const closed = await runScheduler(live, at("2026-11-05T20:00:00Z"));
      expect(closed.skippedActive).not.toContain(id);
      await setStatus(env.DB, verify, "succeeded");
      const after = await runScheduler(live, at("2026-11-05T20:05:00Z"));
      expect(after.started).not.toContain(id);
      expect((await runsOf(id)).map((r) => r.id)).toEqual([verify]);
    });

    it("(fix round 1) a due job whose blocking run has ended by the time it is looked up: the claim is released (schedule.deferred_ended) and the next tick starts the backup", async () => {
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
      expect(manual.status, manual.text).toBe(202);
      // The start is refused (run_active), but the active-run lookup finds none, as when the
      // transfer ended in between: every single-row read of one of this job's runs answers no
      // row (matched by the row it returns, not by SQL text). The refusal itself comes from the
      // insert's constraint, which no read takes part in.
      const blind = hookedDb(env.DB, { first: (row) => (row !== null && row.job_id === id ? null : row) });
      const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
      await tickJob({ ...env, DB: blind } as unknown as Env, { id, cron: "0 2 * * *", tz: "Asia/Jakarta", lastKey: null }, at("2026-11-05T19:00:00Z"), res);
      expect(res.started).not.toContain(id);
      expect(res.skippedActive).toContain(id);
      expect(await lastKey(id)).toBe("2026-11-06T01:59");
      expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.deferred_ended"]);

      // The transfer has ended now: the next tick inside the window starts the backup.
      await finishRuns(id);
      const next = await runScheduler(env, at("2026-11-05T19:05:00Z"));
      expect(next.started).toContain(id);
      expect((await runsOf(id)).map((r) => [r.status, r.triggered_by])).toEqual([
        ["succeeded", "manual"],
        ["queued", "schedule"],
      ]);
    });

    it("a due job blocked by a transfer run keeps its claim and is skipped as before", async () => {
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
      expect(manual.status, manual.text).toBe(202);
      const live = envWithWorkflowGet(instanceIn("running"));
      const res = await runScheduler(live, at("2026-11-05T19:00:00Z"));
      expect(res.skippedActive).toContain(id);
      expect(await lastKey(id)).toBe("2026-11-06T02:00"); // still claimed
      expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_active"]);
      // The run ends; the occurrence stays skipped.
      await finishRuns(id);
      const next = await runScheduler(live, at("2026-11-05T19:05:00Z"));
      expect(next.started).not.toContain(id);
      expect(await runsOf(id)).toHaveLength(1);
    });
  });

  describe("a run whose Workflow ended without finishing it (stuck run)", () => {
    for (const [label, get] of [
      ["errored", instanceIn("errored")],
      ["terminated", instanceIn("terminated")],
      ["complete", instanceIn("complete")],
      ["not found", instanceMissing],
    ] as const) {
      it(`${label}: is failed, audited, and the occurrence starts a new run`, async () => {
        const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
        const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
        expect(manual.status, manual.text).toBe(202);
        const stuck = manual.json.runId;
        expect(await setStatus(env.DB, stuck, "transferring")).toBe(true);

        const res = await runScheduler(envWithWorkflowGet(get), at("2026-11-05T19:00:00Z"));
        expect(res.started).toContain(id);
        expect(res.skippedActive).not.toContain(id);
        expect(await getRun(env.DB, stuck)).toMatchObject({ status: "failed", error: "the run stopped unexpectedly" });
        expect((await getRun(env.DB, stuck))!.endedAt).toBeTypeOf("number");
        expect(await auditRows(stuck)).toEqual([
          { action: "run.start", actor: "alice@example.com" },
          { action: "run.stopped", actor: "scheduler" },
        ]);
        const runs = await runsOf(id);
        expect(runs.map((r) => [r.status, r.triggered_by])).toEqual([
          ["failed", "manual"],
          ["queued", "schedule"],
        ]);
        expect(await auditRows(id)).toEqual([
          { action: "job.create", actor: "alice@example.com" },
          { action: "schedule.claimed", actor: "scheduler" },
        ]);
      });
    }

    it("a cancelling run whose Workflow ended is finished cancelled (the cancel wins), then the new run starts", async () => {
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
      await setStatus(env.DB, manual.json.runId, "cancelling");
      const res = await runScheduler(envWithWorkflowGet(instanceIn("errored")), at("2026-11-05T19:00:00Z"));
      expect(res.started).toContain(id);
      expect((await getRun(env.DB, manual.json.runId))?.status).toBe("cancelled");
    });

    it("a live Workflow is never finished: the occurrence is skipped", async () => {
      for (const wf of ["queued", "running", "paused", "waiting"]) {
        const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
        const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
        await setStatus(env.DB, manual.json.runId, "transferring");
        const res = await runScheduler(envWithWorkflowGet(instanceIn(wf)), at("2026-11-05T19:00:00Z"));
        expect(res.skippedActive, wf).toContain(id);
        expect(res.started).not.toContain(id);
        expect((await getRun(env.DB, manual.json.runId))?.status).toBe("transferring");
        expect(await runsOf(id)).toHaveLength(1);
      }
    });

    it("a failed probe is not taken as an ended Workflow: the occurrence is skipped", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
      const down = envWithWorkflowGet(async () => {
        throw new Error("workflows backend unavailable");
      });
      const res = await runScheduler(down, at("2026-11-05T19:00:00Z"));
      expect(res.skippedActive).toContain(id);
      expect((await getRun(env.DB, manual.json.runId))?.status).toBe("queued");
    });
  });

  it("ignores a disabled job", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta", { enabled: false });
    const res = await runScheduler(env, at("2026-11-05T19:00:00Z"));
    expect(res.started).not.toContain(id);
    expect(res.skippedActive).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(0);
    expect(await lastKey(id)).toBeNull();
  });

  it("disabling takes effect at the next tick, even while a run is active", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    expect((await runScheduler(env, at("2026-11-05T19:00:00Z"))).started).toContain(id);
    const put = await api<{ enabled: boolean; nextRun: string | null }>("PUT", `/api/jobs/${id}`, { enabled: false });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toMatchObject({ enabled: false, nextRun: null });
    await finishRuns(id);
    await resetKey(id);
    expect((await runScheduler(env, at("2026-11-05T19:05:00Z"))).started).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("a job's other fields still cannot change while its run is active", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    expect((await api("POST", `/api/jobs/${id}/run`)).status).toBe(202);
    // nextRun moves with the clock; everything else must stay as it was.
    const stored = async () => {
      const { nextRun: _n, ...rest } = (await api<Record<string, unknown>>("GET", `/api/jobs/${id}`)).json;
      return rest;
    };
    const before = await stored();
    const edits: Record<string, unknown>[] = [
      { dstPath: "elsewhere" },
      { name: `renamed ${Date.now()}` },
      { srcPath: "other" },
      { srcRemoteId: await createRemote() },
      { dstRemoteId: await createRemote() },
      { transform: "plain" },
      { encryptNames: false },
      { kind: "migrate", schedule: null },
      { includeGlob: "*.txt" },
      { excludeGlob: "*.tmp" },
      { concurrency: 3 },
      { partSizeMib: 64 },
      { strict: true },
    ];
    for (const edit of edits) {
      const refused = await api<ApiError>("PUT", `/api/jobs/${id}`, { enabled: false, ...edit });
      expect(refused.status, JSON.stringify(edit)).toBe(409);
      expect(refused.json.error.code).toBe("run_active");
    }
    expect(await stored()).toEqual(before);
  });

  it("overlapping ticks start an occurrence once (atomic claim)", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const ticks = await Promise.all(
      Array.from({ length: 6 }, (_, i) => runScheduler(env, at(`2026-11-05T19:0${i}:00Z`))),
    );
    expect(ticks.flatMap((t) => t.started).filter((j) => j === id)).toHaveLength(1);
    expect(ticks.flatMap((t) => t.skippedActive).filter((j) => j === id)).toHaveLength(0);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("claimScheduledKey is a compare-and-set: one of many concurrent claims wins", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const wins = await Promise.all(
      Array.from({ length: 10 }, () => claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-06T02:00")),
    );
    expect(wins.filter(Boolean)).toHaveLength(1);
    expect(await claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-06T02:00")).toBe(false);
    expect(await claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-05T02:00")).toBe(false);
    // A schedule edited since the job was read is not claimed.
    expect(await claimScheduledKey(env.DB, id, "0 3 * * *", "Asia/Jakarta", "2026-11-07T03:00")).toBe(false);
    expect(await claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-07T02:00")).toBe(true);
  });

  it("(M4) a claim is audited with it, so an occurrence whose run never started is still visible", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    // The isolate dies between the claim and startRun: only the claim happens.
    expect(await claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-06T02:00")).toBe(true);
    expect(await claimScheduledKey(env.DB, id, "0 2 * * *", "Asia/Jakarta", "2026-11-06T02:00")).toBe(false);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: "alice@example.com" },
      { action: "schedule.claimed", actor: "scheduler" }, // once: a lost claim writes nothing
    ]);
    expect(await runsOf(id)).toEqual([]);
  });

  it("claimScheduledKey refuses a disabled job and a migrate job", async () => {
    const disabled = await scheduledJob("0 2 * * *", "UTC", { enabled: false });
    expect(await claimScheduledKey(env.DB, disabled, "0 2 * * *", "UTC", "2026-11-06T02:00")).toBe(false);
    expect(await lastKey(disabled)).toBeNull();
    // No API saves a migrate job with a schedule; a row edited behind its back is still refused.
    const migrate = await createJob({ kind: "migrate" });
    await env.DB.prepare("UPDATE jobs SET schedule_cron = '0 2 * * *', schedule_tz = 'UTC' WHERE id = ?").bind(migrate).run();
    expect(await claimScheduledKey(env.DB, migrate, "0 2 * * *", "UTC", "2026-11-06T02:00")).toBe(false);
    expect(await lastKey(migrate)).toBeNull();
    expect((await runScheduler(env, at("2026-11-06T02:00:00Z"))).started).not.toContain(migrate);
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(migrate).run();
  });

  it("a tick working from a stale read never claims an older occurrence (late-overlap race)", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    // A newer tick has already claimed 19:10 …
    expect(await claimScheduledKey(env.DB, id, "*/5 * * * *", "UTC", "2026-11-05T19:10")).toBe(true);
    // … while a late tick for 19:05 still holds the row as it was before (no claim yet), so the
    // JS fast-skip cannot help: only the SQL compare-and-set stands between it and a second run.
    const stale = { id, cron: "*/5 * * * *", tz: "UTC", lastKey: null };
    const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
    await tickJob(env, stale, at("2026-11-05T19:05:00Z"), res);
    expect(res.started).toEqual([]);
    expect(await runsOf(id)).toHaveLength(0);
    expect(await lastKey(id)).toBe("2026-11-05T19:10");
  });

  it("fall back, through the SQL claim: a stale tick at 01:30 EST cannot rerun 01:30 EDT", async () => {
    const id = await scheduledJob("30 1 * * *", "America/New_York");
    expect((await runScheduler(env, at("2026-11-01T05:30:00Z"))).started).toContain(id); // 01:30 EDT
    await finishRuns(id);
    const stale = { id, cron: "30 1 * * *", tz: "America/New_York", lastKey: null };
    const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
    await tickJob(env, stale, at("2026-11-01T06:30:00Z"), res); // 01:30 EST, same minute key
    expect(res.started).toEqual([]);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("a failed run start releases the claim, so the next tick retries", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    await env.DB.prepare("UPDATE jobs SET last_scheduled_key = '2026-11-05T02:00' WHERE id = ?").bind(id).run();
    const real = env.TRANSFER_RUN;
    const failing = {
      get: (i: string) => real.get(i),
      create: async (_o?: WorkflowInstanceCreateOptions<TransferRunParams>) => {
        throw new Error("internal: workflow backend at 10.0.0.7 refused");
      },
    } as unknown as Workflow<TransferRunParams>;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const failed = await runScheduler({ ...env, TRANSFER_RUN: failing } as unknown as Env, at("2026-11-05T19:00:00Z"));
    expect(failed.started).not.toContain(id);
    expect(await runsOf(id)).toEqual([expect.objectContaining({ status: "failed", triggered_by: "schedule" })]);
    // Released to the minute before the claimed occurrence: only that occurrence is open again.
    expect(await lastKey(id)).toBe("2026-11-06T01:59");
    expect(logged.mock.calls.map((c) => c.join(" ")).join("\n")).not.toContain("10.0.0.7");

    const retried = await runScheduler(env, at("2026-11-05T19:05:00Z"));
    expect(retried.started).toContain(id);
    expect(await lastKey(id)).toBe("2026-11-06T02:00");
    expect((await runsOf(id)).map((r) => r.status)).toEqual(["failed", "queued"]);
  });

  it("a released claim never re-opens an older occurrence, even from a stale read", async () => {
    const id = await scheduledJob("*/5 * * * *", "UTC");
    expect((await runScheduler(env, at("2026-11-05T19:00:00Z"))).started).toContain(id);
    await finishRuns(id);
    // A tick that read the row before 19:00 was claimed (lastKey null) fails to start 19:05.
    const failing = {
      get: (i: string) => env.TRANSFER_RUN.get(i),
      create: async () => {
        throw new Error("workflow backend refused");
      },
    } as unknown as Workflow<TransferRunParams>;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
    await expect(
      tickJob({ ...env, TRANSFER_RUN: failing } as unknown as Env, { id, cron: "*/5 * * * *", tz: "UTC", lastKey: null }, at("2026-11-05T19:05:00Z"), res),
    ).rejects.toThrow();
    expect(await lastKey(id)).toBe("2026-11-05T19:04");
    // A delayed tick for 19:00 must not run 19:00 a second time.
    expect((await runScheduler(env, at("2026-11-05T19:00:00Z"))).started).not.toContain(id);
    expect((await runsOf(id)).filter((r) => r.status !== "failed")).toHaveLength(1);
    // 19:05 itself is retried.
    expect((await runScheduler(env, at("2026-11-05T19:05:30Z"))).started).toContain(id);
  });

  it("a failure after the Workflow instance exists keeps the claim (no second run)", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const real = env.DB;
    // Recording the instance id fails after TRANSFER_RUN.create succeeded.
    const flaky = {
      prepare: (sql: string) => {
        if (sql.includes("SET workflow_instance_id")) throw new Error("D1 hiccup");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...env, DB: flaky } as unknown as Env, at("2026-11-05T19:00:00Z"));
    expect(res.started).not.toContain(id);
    expect(logged.mock.calls.some((c) => c.join(" ").includes(id))).toBe(true);
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: "queued", triggered_by: "schedule" });
    expect((await env.TRANSFER_RUN.get(run!.id)).id).toBe(run!.id); // the instance exists
    expect(await lastKey(id)).toBe("2026-11-06T02:00"); // still claimed
    // Even once that run has ended, the next tick does not start the occurrence again.
    await finishRuns(id);
    const next = await runScheduler(env, at("2026-11-05T19:05:00Z"));
    expect(next.started).not.toContain(id);
    expect(next.skippedActive).not.toContain(id);
    expect(await runsOf(id)).toHaveLength(1);
  });

  it("spring forward: 02:30 New York never runs on 2026-03-08", async () => {
    const id = await scheduledJob("30 2 * * *", "America/New_York");
    for (let t = Date.parse("2026-03-08T05:00:00Z"); t < Date.parse("2026-03-09T04:00:00Z"); t += 5 * 60_000) {
      expect((await runScheduler(env, new Date(t))).started).not.toContain(id);
    }
    expect(await runsOf(id)).toHaveLength(0);
    expect((await runScheduler(env, at("2026-03-09T06:30:00Z"))).started).toContain(id);
  });

  it("fall back: 01:30 New York runs once on 2026-11-01 although it happens twice", async () => {
    const id = await scheduledJob("30 1 * * *", "America/New_York");
    expect((await runScheduler(env, at("2026-11-01T05:30:00Z"))).started).toContain(id); // 01:30 EDT
    await finishRuns(id);
    expect((await runScheduler(env, at("2026-11-01T06:30:00Z"))).started).not.toContain(id); // 01:30 EST
    expect(await runsOf(id)).toHaveLength(1);
    expect((await runScheduler(env, at("2026-11-02T06:30:00Z"))).started).toContain(id);
  });

  it("fall back: a twice-hourly job does not rerun the repeated hour", async () => {
    const id = await scheduledJob("0,30 * * * *", "America/New_York");
    const startedAt: string[] = [];
    for (let t = Date.parse("2026-11-01T04:30:00Z"); t <= Date.parse("2026-11-01T07:30:00Z"); t += 5 * 60_000) {
      if ((await runScheduler(env, new Date(t))).started.includes(id)) startedAt.push(new Date(t).toISOString());
      await finishRuns(id);
    }
    expect(startedAt).toEqual([
      "2026-11-01T04:30:00.000Z", // 00:30 EDT
      "2026-11-01T05:00:00.000Z", // 01:00 EDT
      "2026-11-01T05:30:00.000Z", // 01:30 EDT (01:00 and 01:30 EST are not run again)
      "2026-11-01T07:00:00.000Z", // 02:00 EST
      "2026-11-01T07:30:00.000Z", // 02:30 EST
    ]);
  });

  it("works in 30- and 45-minute offset zones", async () => {
    const kolkata = await scheduledJob("0 2 * * *", "Asia/Kolkata");
    const kathmandu = await scheduledJob("0 2 * * *", "Asia/Kathmandu");
    const first = await runScheduler(env, at("2026-11-05T20:15:00Z"));
    expect(first.started).toContain(kathmandu);
    expect(first.started).not.toContain(kolkata);
    const second = await runScheduler(env, at("2026-11-05T20:30:00Z"));
    expect(second.started).toContain(kolkata);
    expect(second.started).not.toContain(kathmandu);
  });

  it("one bad job does not stop the others, and logs no details", async () => {
    const bad = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const good = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    // A row no API would accept (an invalid stored expression).
    await env.DB.prepare("UPDATE jobs SET schedule_cron = 'not a cron /secret/path' WHERE id = ?").bind(bad).run();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler(env, at("2026-11-05T19:00:00Z"));
    expect(res.started).toContain(good);
    expect(res.started).not.toContain(bad);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(bad) && l.includes("ApiError"))).toBe(true);
    expect(lines.join("\n")).not.toMatch(/secret|not a cron/);
    // Later ticks in this file need not step over it.
    await env.DB.prepare("DELETE FROM jobs WHERE id = ?").bind(bad).run();
  });

  it("(I2) a tick also prunes old history; a cleanup failure is logged by class only and starts the due jobs anyway", async () => {
    // A job with one finished run more than the job keeps: the oldest goes, with its items.
    const old = await createJob();
    const ids: string[] = [];
    for (let i = 0; i < KEEP_RUNS + 1; i++) {
      const runId = `sched-ret-${i}-${crypto.randomUUID()}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at)
           VALUES (?, ?, 'succeeded', 'schedule', 'scheduler', ?, ?)`,
        ).bind(runId, old, 1_750_000_000_000 + i, 1_750_000_000_001 + i),
        env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'f', 1)").bind(runId),
      ]);
      ids.push(runId);
    }
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (sql.includes("DELETE FROM run_items")) throw new Error("D1_ERROR: cleanup at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...env, DB: failing } as unknown as Env, at("2026-11-05T19:00:00Z"));
    expect(res.started).toContain(id);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes("history cleanup failed") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
    expect(await runsOf(old)).toHaveLength(KEEP_RUNS + 1);

    await finishRuns(id);
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    await runScheduler(env, at("2026-11-05T19:05:00Z"));
    expect((await runsOf(old)).map((r) => r.id)).toEqual(ids.slice(1));
    // A tick that pruned logs one line of numbers only (Gate B reads the size from it): no path,
    // no id. The items were seeded `pending`, so the runs at ranks 3 to 5 were trimmed too.
    const cleanup = info.mock.calls.map((c) => c.join(" ")).filter((l) => l.startsWith("scheduler: history cleanup {"));
    expect(cleanup).toHaveLength(1);
    const line = cleanup[0]!;
    expect(line).not.toContain("/");
    for (const runId of [...ids, old, id]) expect(line).not.toContain(runId);
    const counts = JSON.parse(line.slice("scheduler: history cleanup ".length)) as Record<string, unknown>;
    expect(Object.keys(counts)).toEqual(["chunks", "items", "trimmed", "queue", "findings", "runs", "audit", "notifications", "written", "ms", "size"]);
    expect(counts.items).toBeGreaterThanOrEqual(1);
    expect(counts.trimmed).toBeGreaterThanOrEqual(3);
    expect(counts.runs).toBeGreaterThanOrEqual(1);
    // Rows written as D1 reports them (plan 2026-12-02 "fewer D1 writes", Task 1): every deleted
    // row counts at least once (locally exactly once: retention.test.ts, "rows written").
    expect(typeof counts.written).toBe("number");
    expect(counts.written as number).toBeGreaterThanOrEqual((counts.items as number) + (counts.trimmed as number) + (counts.runs as number));
    expect(typeof counts.ms).toBe("number");
    expect(counts.size === null || typeof counts.size === "number").toBe(true);
  });

  it("a tick also sweeps expired OAuth states and stale export sizes", async () => {
    const tick = at("2026-11-05T19:00:00Z");
    const t = tick.getTime();
    const expired = oauthFlow(t);
    const live = oauthFlow(t + 1);
    // Stored while neither had expired (a put deletes the expired rows first).
    for (const f of [expired, live]) await putOAuthState(env.DB, f, t - OAUTH_STATE_TTL_MS);
    const remote = await createRemote();
    await putExportSize(env.DB, remote, "stale", "2026-08-01T00:00:00.000Z", 1, t - EXPORT_SIZE_KEEP_MS - 1);
    await putExportSize(env.DB, remote, "seen", "2026-08-01T00:00:00.000Z", 1, t - EXPORT_SIZE_KEEP_MS);

    await runScheduler(env, tick);
    expect(await storedFlows([expired, live])).toEqual([live.stateHash]);
    expect(await exportSizeFiles(remote)).toEqual(["seen"]);
  });

  it("an OAuth cleanup failure is logged by class only; due jobs still start and history is still pruned", async () => {
    // A job with one finished run more than the job keeps: the tick's history cleanup deletes the oldest.
    const old = await createJob();
    const ids: string[] = [];
    for (let i = 0; i < KEEP_RUNS + 1; i++) {
      const runId = `sched-oauth-ret-${i}-${crypto.randomUUID()}`;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at)
           VALUES (?, ?, 'succeeded', 'schedule', 'scheduler', ?, ?)`,
        ).bind(runId, old, 1_750_000_000_000 + i, 1_750_000_000_001 + i),
        env.DB.prepare("INSERT INTO run_items (run_id, path, size) VALUES (?, 'f', 1)").bind(runId),
      ]);
      ids.push(runId);
    }
    const tick = at("2026-11-05T19:00:00Z");
    const expired = oauthFlow(tick.getTime() - 1);
    await putOAuthState(env.DB, expired, tick.getTime() - OAUTH_STATE_TTL_MS);
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (sql.includes("DELETE FROM oauth_states")) throw new Error("D1_ERROR: oauth cleanup at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...env, DB: failing } as unknown as Env, tick);
    expect(res.started).toContain(id);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes("oauth cleanup failed") && l.includes("Error"))).toBe(true);
    expect(lines.some((l) => l.includes("history cleanup failed"))).toBe(false);
    expect(lines.join("\n")).not.toContain("secret");
    expect((await runsOf(old)).map((r) => r.id)).toEqual(ids.slice(1));
    // The sweep's batch never ran: nothing of it was deleted.
    expect(await storedFlows([expired])).toEqual([expired.stateHash]);
  });

  describe("notifications (email notifications v1, Task 4): last, in their own try", () => {
    const tick = at("2026-11-05T19:00:00Z");

    /** Notifications on (addresses and `since` written directly) and a job whose run just failed. */
    async function failedRunToMail(): Promise<string> {
      await env.DB.batch(
        putSettingsStmts(
          env.DB,
          { [KEYS.to]: "you@example.com", [KEYS.from]: "storagerelay@example.com", [KEYS.since]: String(tick.getTime() - 86_400_000) },
          tick.getTime(),
        ),
      );
      const job = await createJob();
      await env.DB.prepare(
        `INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at, ended_at)
         VALUES (?, ?, 'failed', 'schedule', 'scheduler', ?, ?)`,
      )
        .bind(`sched-notify-${crypto.randomUUID()}`, job, tick.getTime() - 120_000, tick.getTime() - 60_000)
        .run();
      return job;
    }

    afterEach(async () => {
      await env.DB.batch([env.DB.prepare("DELETE FROM app_settings"), env.DB.prepare("DELETE FROM notifications")]);
    });

    it("a tick without the binding starts the due job and sends nothing", async () => {
      await failedRunToMail();
      // A row left pending from when the binding was there.
      const key = `sched-notify-${crypto.randomUUID()}`;
      await enqueueStmt(env.DB, { dedupeKey: key, kind: "run" }, tick.getTime()).run();
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      expect(env.EMAIL).toBeUndefined();
      const res = await runScheduler(env, tick);
      expect(res.started).toContain(id);
      // The tick also ticks jobs left by earlier tests in this file; one may reach its third skip
      // and queue a skipped-streak row (Task 8), which the same tick drops too. Those rows are
      // left out; every other row is exactly the one this test queued, dropped.
      const { results } = await env.DB.prepare("SELECT dedupe_key, status FROM notifications ORDER BY id").all<{ dedupe_key: string; status: string }>();
      const others = results.filter((r) => !r.dedupe_key.startsWith("skipped-streak:"));
      expect(others.map((r) => r.status)).toEqual(["dropped"]);
      expect(others[0]!.dedupe_key).toBe(key);
    });

    it("a notification failure is logged by class only and the due job still starts", async () => {
      await failedRunToMail();
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const email = fakeEmail();
      const real = env.DB;
      // Every statement on the notifications table fails; the jobs, settings and runs work.
      const failing = {
        prepare: (sql: string) => {
          if (/\bnotifications\b/.test(sql)) throw new Error("D1_ERROR: notifications at /secret/path failed");
          return real.prepare(sql);
        },
        batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
      } as unknown as D1Database;
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await runScheduler({ ...env, DB: failing, EMAIL: email } as unknown as Env, tick);
      expect(res.started).toContain(id);
      const lines = logged.mock.calls.map((c) => c.join(" "));
      expect(lines.some((l) => l.includes("notifications") && l.includes("failed") && l.includes("Error"))).toBe(true);
      expect(lines.join("\n")).not.toContain("secret");
      expect(email.sent).toEqual([]);
    });

    it("runScheduler's own try catches a notifications stage that rejects", async () => {
      await failedRunToMail();
      const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
      const real = env.DB;
      const failing = {
        prepare: (sql: string) => {
          if (/\bnotifications\b/.test(sql)) throw new Error("D1_ERROR: notifications at /secret/path failed");
          return real.prepare(sql);
        },
        batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
      } as unknown as D1Database;
      // runNotifications catches everything, and this file mocks no module, so the seam is its own
      // log: a console.error that throws on its "notifications:" lines makes it reject.
      const logged = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
        if (String(args[0]).startsWith("notifications:")) throw new TypeError("console refused at /secret/path");
      });
      const res = await runScheduler({ ...env, DB: failing, EMAIL: fakeEmail() } as unknown as Env, tick);
      expect(res.started).toContain(id);
      const lines = logged.mock.calls.map((c) => c.join(" "));
      expect(lines).toContain("scheduler: notifications failed: TypeError");
      expect(lines.join("\n")).not.toContain("secret");
    });
  });

  it("a migrate job cannot be saved with a schedule", async () => {
    const body = jobBody(await createRemote(), await createRemote(), {
      kind: "migrate",
      schedule: { cron: "0 2 * * *", tz: "UTC" },
    });
    const res = await api<ApiError>("POST", "/api/jobs", body);
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("invalid_job");
    expect(res.json.error.message).toContain("schedule");
  });
});

describe("skipped scheduled runs (email notifications v1, Task 8, R13)", () => {
  const NO_SKIP = { skip_count: 0, skip_at: null, skip_reason: null, skip_run_id: null, skip_remote_id: null };

  async function skipState(jobId: string): Promise<Record<string, unknown>> {
    return (await env.DB.prepare("SELECT skip_count, skip_at, skip_reason, skip_run_id, skip_remote_id FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<Record<string, unknown>>())!;
  }

  /** The job's notification rows, whatever their status (a tick without settings drops them). */
  async function notificationRows(jobId: string): Promise<Record<string, unknown>[]> {
    const { results } = await env.DB.prepare("SELECT dedupe_key, kind, detail, job_id, run_id FROM notifications WHERE job_id = ? ORDER BY id")
      .bind(jobId)
      .all<Record<string, unknown>>();
    return results;
  }

  /** An hourly backup job with a manual run in the way (its Workflow answered as running). */
  async function blockedJob(): Promise<{ id: string; runId: string; live: Env }> {
    const id = await scheduledJob("0 * * * *", "UTC");
    const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(manual.status, manual.text).toBe(202);
    return { id, runId: manual.json.runId, live: envWithWorkflowGet(instanceIn("running")) };
  }

  /** Ends the job's runs and switches its schedule off, so later ticks in this file leave it alone. */
  async function retire(jobId: string): Promise<void> {
    await finishRuns(jobId);
    await env.DB.prepare("UPDATE jobs SET enabled = 0 WHERE id = ?").bind(jobId).run();
  }

  /** The job's rows as [kind of key, status]: "skipped-streak" for a streak row's key. */
  async function statusesOf(jobId: string): Promise<[string, string][]> {
    const { results } = await env.DB.prepare("SELECT dedupe_key, status FROM notifications WHERE job_id = ? ORDER BY id")
      .bind(jobId)
      .all<{ dedupe_key: string; status: string }>();
    return results.map((r) => [r.dedupe_key.startsWith("skipped-streak:") ? "skipped-streak" : r.dedupe_key, r.status]);
  }

  /** Notifications on since `since`, as PUT /api/settings/notifications leaves them. */
  async function turnOnNotifications(since: number): Promise<void> {
    await env.DB.batch(
      putSettingsStmts(
        env.DB,
        { [KEYS.to]: "you@example.com", [KEYS.from]: "storagerelay@example.com", [KEYS.origin]: "https://app.example.com", [KEYS.since]: String(since) },
        since,
      ),
    );
  }

  afterEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM notifications"), env.DB.prepare("DELETE FROM app_settings")]);
  });

  it("one skip records count 1 and no notification row", async () => {
    const { id, runId, live } = await blockedJob();
    const res = await runScheduler(live, at("2026-11-05T19:00:00Z"));
    expect(res.skippedActive).toContain(id);
    expect(await skipState(id)).toEqual({
      skip_count: 1,
      skip_at: Date.parse("2026-11-05T19:00:00Z"),
      skip_reason: "active",
      skip_run_id: runId,
      skip_remote_id: null,
    });
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });

  it("three due occurrences skipped against the same run record 3 and insert one skipped-streak row; a fourth inserts none", async () => {
    const { id, runId, live } = await blockedJob();
    for (const [t, count] of [
      ["2026-11-05T19:00:00Z", 1],
      ["2026-11-05T20:00:00Z", 2],
    ] as const) {
      expect((await runScheduler(live, at(t))).skippedActive, t).toContain(id);
      expect((await skipState(id)).skip_count, t).toBe(count);
      expect(await notificationRows(id), t).toEqual([]);
    }
    const streak = { dedupe_key: `skipped-streak:${id}:${runId}`, kind: "skipped", detail: "streak", job_id: id, run_id: runId };
    expect((await runScheduler(live, at("2026-11-05T21:00:00Z"))).skippedActive).toContain(id);
    expect(await skipState(id)).toMatchObject({ skip_count: 3, skip_at: Date.parse("2026-11-05T21:00:00Z"), skip_run_id: runId });
    expect(await notificationRows(id)).toEqual([streak]);

    expect((await runScheduler(live, at("2026-11-05T22:00:00Z"))).skippedActive).toContain(id);
    expect((await skipState(id)).skip_count).toBe(4);
    expect(await notificationRows(id)).toEqual([streak]);
    // Each occurrence is still audited once, as before.
    expect((await auditRows(id)).filter((r) => r.action === "schedule.skipped_active")).toHaveLength(4);
    await retire(id);
  });

  it("a skip against another run starts at 1", async () => {
    const { id, runId, live } = await blockedJob();
    await runScheduler(live, at("2026-11-05T19:00:00Z"));
    await runScheduler(live, at("2026-11-05T20:00:00Z"));
    expect(await skipState(id)).toMatchObject({ skip_count: 2, skip_run_id: runId });
    // That run ends and another one is started by hand before the next occurrence.
    await finishRuns(id);
    const other = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(other.status, other.text).toBe(202);
    expect((await runScheduler(live, at("2026-11-05T21:00:00Z"))).skippedActive).toContain(id);
    expect(await skipState(id)).toEqual({
      skip_count: 1,
      skip_at: Date.parse("2026-11-05T21:00:00Z"),
      skip_reason: "active",
      skip_run_id: other.json.runId,
      skip_remote_id: null,
    });
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });

  it("a verify in the way (deferred) records no skip", async () => {
    const id = await scheduledJob("0 * * * *", "UTC");
    const verify = await createRun(env.DB, id, "alice@example.com", "manual", { verify: { mode: "quick", versions: true } });
    await setWorkflowInstance(env.DB, verify.id, verify.id);
    expect(await setStatus(env.DB, verify.id, "transferring")).toBe(true);
    const live = envWithWorkflowGet(instanceIn("running"));
    for (const t of ["2026-11-05T19:00:00Z", "2026-11-05T19:05:00Z", "2026-11-05T19:10:00Z"]) {
      expect((await runScheduler(live, at(t))).skippedActive, t).toContain(id);
    }
    expect((await auditRows(id)).map((r) => r.action)).toContain("schedule.deferred_verify");
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });

  it("a failing skip record is logged by class and the tick still audits schedule.skipped_active", async () => {
    const { id, live } = await blockedJob();
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (/\bskip_count\b/.test(sql)) throw new Error("D1_ERROR: skip at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...live, DB: failing } as unknown as Env, at("2026-11-05T19:00:00Z"));
    expect(res.skippedActive).toContain(id);
    expect(res.started).not.toContain(id);
    expect((await auditRows(id)).map((r) => r.action)).toEqual(["job.create", "schedule.claimed", "schedule.skipped_active"]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });

  it("a failing insert of the streak row is logged by class; the count stands, and the next skip makes the row", async () => {
    const { id, runId, live } = await blockedJob();
    await runScheduler(live, at("2026-11-05T19:00:00Z"));
    await runScheduler(live, at("2026-11-05T20:00:00Z"));
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (/INSERT INTO notifications/.test(sql)) throw new Error("D1_ERROR: insert at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...live, DB: failing } as unknown as Env, at("2026-11-05T21:00:00Z"));
    expect(res.skippedActive).toContain(id);
    expect(await skipState(id)).toMatchObject({ skip_count: 3, skip_run_id: runId });
    expect(await notificationRows(id)).toEqual([]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");

    // (M6) The fourth skip tries again: the row is made then, once.
    expect((await runScheduler(live, at("2026-11-05T22:00:00Z"))).skippedActive).toContain(id);
    expect((await skipState(id)).skip_count).toBe(4);
    const streak = { dedupe_key: `skipped-streak:${id}:${runId}`, kind: "skipped", detail: "streak", job_id: id, run_id: runId };
    expect(await notificationRows(id)).toEqual([streak]);
    await runScheduler(live, at("2026-11-05T23:00:00Z"));
    expect(await notificationRows(id)).toEqual([streak]);
    await retire(id);
  });

  it("(I1) at most one streak row per job in 24 hours: a */15 job with hour-long runs", async () => {
    const id = await scheduledJob("*/15 * * * *", "UTC");
    const live = envWithWorkflowGet(instanceIn("running"));
    // tickJob directly: no notifications stage, so the rows stay pending (as with notifications on
    // and the send not yet made).
    const tick = (t: string) =>
      tickJob(live, { id, cron: "*/15 * * * *", tz: "UTC", lastKey: null }, at(t), { started: [], skippedActive: [], skippedReconnect: [] });
    const manualRun = async () => {
      const res = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
      expect(res.status, res.text).toBe(202);
      return res.json.runId;
    };
    const keys = async () => (await notificationRows(id)).map((r) => r["dedupe_key"]);

    // Run A meets four occurrences: one row, at the third.
    const a = await manualRun();
    for (const t of ["2026-11-05T19:00:00Z", "2026-11-05T19:15:00Z", "2026-11-05T19:30:00Z", "2026-11-05T19:45:00Z"]) await tick(t);
    expect((await skipState(id)).skip_count).toBe(4);
    expect(await keys()).toEqual([`skipped-streak:${id}:${a}`]);

    // Run B, the next hour: three skips again, but the job had a streak row 1 hour ago: none.
    await finishRuns(id);
    const b = await manualRun();
    for (const t of ["2026-11-05T20:00:00Z", "2026-11-05T20:15:00Z", "2026-11-05T20:30:00Z", "2026-11-05T20:45:00Z"]) await tick(t);
    expect(await skipState(id)).toMatchObject({ skip_count: 4, skip_run_id: b });
    expect(await keys()).toEqual([`skipped-streak:${id}:${a}`]);

    // Run C, more than 24 hours after A's row: its third skip makes a row.
    await finishRuns(id);
    const c = await manualRun();
    for (const t of ["2026-11-06T19:45:00Z", "2026-11-06T20:00:00Z", "2026-11-06T20:15:00Z"]) await tick(t);
    expect(await skipState(id)).toMatchObject({ skip_count: 3, skip_run_id: c });
    expect(await keys()).toEqual([`skipped-streak:${id}:${a}`, `skipped-streak:${id}:${c}`]);
    await retire(id);
  });

  it("(I1) a dropped streak row does not hold back the job's next streak", async () => {
    const id = await scheduledJob("*/15 * * * *", "UTC");
    const live = envWithWorkflowGet(instanceIn("running"));
    const tick = (t: string) =>
      tickJob(live, { id, cron: "*/15 * * * *", tz: "UTC", lastKey: null }, at(t), { started: [], skippedActive: [], skippedReconnect: [] });
    const runA = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(runA.status, runA.text).toBe(202);
    for (const t of ["2026-11-05T19:00:00Z", "2026-11-05T19:15:00Z", "2026-11-05T19:30:00Z"]) await tick(t);
    await env.DB.prepare("UPDATE notifications SET status = 'dropped' WHERE job_id = ?").bind(id).run();
    await finishRuns(id);
    const runB = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(runB.status, runB.text).toBe(202);
    for (const t of ["2026-11-05T20:00:00Z", "2026-11-05T20:15:00Z", "2026-11-05T20:30:00Z"]) await tick(t);
    expect((await notificationRows(id)).map((r) => r["dedupe_key"])).toEqual([
      `skipped-streak:${id}:${runA.json.runId}`,
      `skipped-streak:${id}:${runB.json.runId}`,
    ]);
    await retire(id);
  });

  it("with notifications on, the tick that makes the third skip also sends the email", async () => {
    const { id, runId, live } = await blockedJob();
    await turnOnNotifications(at("2026-11-05T19:00:00Z").getTime());
    const email = fakeEmail();
    const withEmail = { ...live, EMAIL: email } as Env;
    const name = (await api<{ name: string }>("GET", `/api/jobs/${id}`)).json.name;
    const mine = () => email.sent.filter((m) => m.subject.includes(`"${name}"`));
    await runScheduler(withEmail, at("2026-11-05T19:00:00Z"));
    await runScheduler(withEmail, at("2026-11-05T20:00:00Z"));
    expect(mine()).toEqual([]);
    await runScheduler(withEmail, at("2026-11-05T21:00:00Z"));
    expect(mine().map((m) => m.subject)).toEqual([`StorageRelay: "${name}" was skipped 3 times in a row`]);
    expect(mine()[0]!.text).toContain(`/runs/${runId}`);
    expect(await statusesOf(id)).toEqual([["skipped-streak", "sent"]]);
    // The fourth skip neither makes nor sends another.
    await runScheduler(withEmail, at("2026-11-05T22:00:00Z"));
    expect(mine()).toHaveLength(1);
    expect(await statusesOf(id)).toEqual([["skipped-streak", "sent"]]);
    await retire(id);
  });

  it("notifications off at the third skip: the row is dropped; turned on before the fourth, nothing is made or sent", async () => {
    const { id, live } = await blockedJob();
    for (const t of ["2026-11-05T19:00:00Z", "2026-11-05T20:00:00Z", "2026-11-05T21:00:00Z"]) await runScheduler(live, at(t));
    expect(await statusesOf(id)).toEqual([["skipped-streak", "dropped"]]);
    await turnOnNotifications(at("2026-11-05T21:30:00Z").getTime());
    const email = fakeEmail();
    const name = (await api<{ name: string }>("GET", `/api/jobs/${id}`)).json.name;
    await runScheduler({ ...live, EMAIL: email } as Env, at("2026-11-05T22:00:00Z"));
    expect((await skipState(id)).skip_count).toBe(4);
    expect(await statusesOf(id)).toEqual([["skipped-streak", "dropped"]]);
    expect(email.sent.filter((m) => m.subject.includes(`"${name}"`))).toEqual([]);
    await retire(id);
  });

  it("a failed active-run lookup: the occurrence is skipped and audited as before, nothing is noted", async () => {
    const { id, live } = await blockedJob();
    // The first read of the job's active run (the stuck-run check) answers; the second (which
    // run is in the way) fails.
    let reads = 0;
    const failingLookup = hookedDb(env.DB, {
      first: (row) => {
        if (row !== null && row.job_id === id && ++reads >= 2) throw new Error("D1_ERROR: lookup at /secret/path failed");
        return row;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
    await tickJob({ ...live, DB: failingLookup } as unknown as Env, { id, cron: "0 * * * *", tz: "UTC", lastKey: null }, at("2026-11-05T19:00:00Z"), res);
    expect(res.skippedActive).toContain(id);
    expect((await auditRows(id)).map((r) => r.action)).toEqual(["job.create", "schedule.claimed", "schedule.skipped_active"]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("could not read its active run") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });

  it("from the tick to the view: GET /api/jobs lists lastSkip with the tick's time, though the blocking run was made later", async () => {
    const { id, live } = await blockedJob();
    await runScheduler(live, at("2026-11-05T19:00:00Z"));
    const expected = { at: Date.parse("2026-11-05T19:00:00Z"), count: 1, why: "active", remoteName: null };
    expect((await api<{ lastSkip: unknown }>("GET", `/api/jobs/${id}`)).json.lastSkip).toEqual(expected);
    const list = await api<{ id: string; lastSkip: unknown }[]>("GET", "/api/jobs");
    expect(list.json.find((j) => j.id === id)!.lastSkip).toEqual(expected);
    await retire(id);
  });

  it("when the active run is gone at the lookup, no skip is recorded and no row inserted", async () => {
    const { id } = await blockedJob();
    // The start is refused (run_active), but every single-row read of one of this job's runs
    // answers no row, as when the transfer ended between the refusal and the lookup.
    const blind = hookedDb(env.DB, { first: (row) => (row !== null && row.job_id === id ? null : row) });
    const res: SchedulerResult = { started: [], skippedActive: [], skippedReconnect: [] };
    await tickJob({ ...env, DB: blind } as unknown as Env, { id, cron: "0 * * * *", tz: "UTC", lastKey: null }, at("2026-11-05T19:00:00Z"), res);
    expect(res.skippedActive).toContain(id);
    expect((await auditRows(id)).map((r) => r.action)).toContain("schedule.deferred_ended");
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
    await retire(id);
  });
});

describe("a scheduled run is not started on a remote that needs a reconnect (email notifications v1, Task 8b, R19)", () => {
  /** Hourly UTC jobs: due at every whole hour. */
  const CRON = "0 * * * *";
  const T0 = "2026-11-05T19:00:00Z";
  const ms = (s: string) => Date.parse(s);
  /** The token generation (connected_at) of most remotes here. */
  const C = ms("2026-11-01T08:00:00Z");
  const NO_SKIP = { skip_count: 0, skip_at: null, skip_reason: null, skip_run_id: null, skip_remote_id: null };

  /** Every job made here, switched off after each test so later ticks in this file leave it alone. */
  const made: string[] = [];

  afterEach(async () => {
    for (const id of made.splice(0)) {
      await finishRuns(id);
      await env.DB.prepare("UPDATE jobs SET enabled = 0 WHERE id = ?").bind(id).run();
    }
    // No token row of this describe outlives it: a later tick would make "Reconnect needed" rows.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM notifications"),
      env.DB.prepare("DELETE FROM app_settings"),
      env.DB.prepare("DELETE FROM oauth_tokens"),
    ]);
  });

  interface Access {
    connectedAt?: number | null;
    flagged?: boolean;
    refreshExpiresAt?: number | null;
  }

  /**
   * A Google Drive remote row (its id is its name; nothing reads its config, the Workflows are
   * held) and, unless `token` is false, its oauth_tokens row: generation C and flagged by default.
   */
  async function oauthRemote(s: Access = {}, token = true): Promise<string> {
    const id = `sched-gdrive-${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?1, ?1, 'gdrive', 'sealed-config', 'seed', 1, 1)`,
    )
      .bind(id)
      .run();
    if (token) {
      await env.DB.prepare(
        `INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, refresh_expires_at, connected_at, reconnect_at)
         VALUES (?1, 'tok-seed', 1, NULL, 1, NULL, NULL, NULL)`,
      )
        .bind(id)
        .run();
      await setAccess(id, { connectedAt: C, flagged: true, ...s });
    }
    return id;
  }

  /** Rewrites the remote's token state: a reconnect is a new connectedAt with flagged false. */
  async function setAccess(remoteId: string, s: Access): Promise<void> {
    const flagged = s.flagged ?? false;
    await env.DB.prepare(
      "UPDATE oauth_tokens SET reconnect = ?2, reconnect_at = ?3, refresh_expires_at = ?4, connected_at = ?5 WHERE remote_id = ?1",
    )
      .bind(remoteId, flagged ? "revoked" : null, flagged ? C : null, s.refreshExpiresAt ?? null, s.connectedAt ?? null)
      .run();
  }

  /** An hourly backup job from `src` to `dst`, claim reset; its id. */
  async function jobBetween(src: string, dst: string): Promise<string> {
    const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dst, { schedule: { cron: CRON, tz: "UTC" } }));
    expect(res.status, res.text).toBe(201);
    await resetKey(res.json.id);
    made.push(res.json.id);
    return res.json.id;
  }

  const scheduleAudits = async (jobId: string) => (await auditRows(jobId)).map((r) => r.action).filter((a) => a.startsWith("schedule."));

  async function skipState(jobId: string): Promise<Record<string, unknown>> {
    return (await env.DB.prepare("SELECT skip_count, skip_at, skip_reason, skip_run_id, skip_remote_id FROM jobs WHERE id = ?")
      .bind(jobId)
      .first<Record<string, unknown>>())!;
  }

  async function notificationRows(jobId: string): Promise<Record<string, unknown>[]> {
    const { results } = await env.DB.prepare(
      "SELECT dedupe_key, kind, detail, job_id, remote_id, run_id FROM notifications WHERE job_id = ? ORDER BY id",
    )
      .bind(jobId)
      .all<Record<string, unknown>>();
    return results;
  }

  const rowFor = (jobId: string, remoteId: string, generation: number) => ({
    dedupe_key: `skipped-reconnect:${jobId}:${remoteId}:${generation}`,
    kind: "skipped",
    detail: "reconnect",
    job_id: jobId,
    remote_id: remoteId,
    run_id: null,
  });

  const newResult = (): SchedulerResult => ({ started: [], skippedActive: [], skippedReconnect: [] });
  const scheduled = (id: string) => ({ id, cron: CRON, tz: "UTC", lastKey: null });

  /** env whose TRANSFER_RUN counts the instances it is asked to create (they reach the real, held binding). */
  function countingCreates(): { e: Env; creates: () => number } {
    let n = 0;
    const real = env.TRANSFER_RUN;
    const stub = {
      create: (o?: WorkflowInstanceCreateOptions<TransferRunParams>) => {
        n++;
        return real.create(o);
      },
      createBatch: () => {
        throw new Error("createBatch is not used");
      },
      get: (id: string) => real.get(id),
    } as unknown as Workflow<TransferRunParams>;
    return { e: { ...env, TRANSFER_RUN: stub } as unknown as Env, creates: () => n };
  }

  it("a due job whose source is flagged is not started: no run row, no Workflow, the claim is kept, schedule.skipped_reconnect is audited once, skippedReconnect holds the job", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    const { e, creates } = countingCreates();
    const res = newResult();
    await tickJob(e, scheduled(id), at(T0), res);
    expect(res).toEqual({ started: [], skippedActive: [], skippedReconnect: [id] });
    expect(creates()).toBe(0);
    expect(await runsOf(id)).toEqual([]);
    expect(await lastKey(id)).toBe("2026-11-05T19:00");
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect((await auditRows(id)).find((r) => r.action === "schedule.skipped_reconnect")).toEqual({ action: "schedule.skipped_reconnect", actor: "scheduler" });
    expect(await skipState(id)).toEqual({ skip_count: 1, skip_at: ms(T0), skip_reason: "reconnect", skip_run_id: null, skip_remote_id: src });
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);

    // A later tick inside the window: the occurrence stays claimed; nothing more is audited.
    const again = await runScheduler(env, at("2026-11-05T19:05:00Z"));
    expect(again.skippedReconnect).not.toContain(id);
    expect(again.started).not.toContain(id);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await runsOf(id)).toEqual([]);
  });

  it("a due job whose destination's reported expiry has passed → the same", async () => {
    const dst = await oauthRemote({ flagged: false, refreshExpiresAt: ms(T0) - 60_000 });
    const id = await jobBetween(await createRemote(), dst);
    const res = await runScheduler(env, at(T0));
    expect(res.skippedReconnect).toContain(id);
    expect(res.started).not.toContain(id);
    expect(res.skippedActive).not.toContain(id);
    expect(await runsOf(id)).toEqual([]);
    expect(await lastKey(id)).toBe("2026-11-05T19:00");
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_reason: "reconnect", skip_remote_id: dst });
    expect(await notificationRows(id)).toEqual([rowFor(id, dst, C)]);
  });

  it("an expiry in the future starts the run", async () => {
    const soon = ms(T0) + 3_600_000;
    const src = await oauthRemote({ flagged: false, refreshExpiresAt: soon });
    const dst = await oauthRemote({ flagged: false, refreshExpiresAt: soon });
    const id = await jobBetween(src, dst);
    const res = await runScheduler(env, at(T0));
    expect(res.started).toContain(id);
    expect(res.skippedReconnect).not.toContain(id);
    expect((await runsOf(id)).map((r) => [r.status, r.triggered_by])).toEqual([["queued", "schedule"]]);
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
  });

  it("a job on S3 remotes is started as today; so is one on a Google Drive remote with no token row", async () => {
    const s3 = await jobBetween(await createRemote(), await createRemote());
    const noToken = await jobBetween(await oauthRemote({}, false), await createRemote());
    const res = await runScheduler(env, at(T0));
    for (const id of [s3, noToken]) {
      expect(res.started, id).toContain(id);
      expect(res.skippedReconnect, id).not.toContain(id);
      expect(await runsOf(id), id).toHaveLength(1);
      expect(await scheduleAudits(id), id).toEqual(["schedule.claimed"]);
      expect(await skipState(id), id).toEqual(NO_SKIP);
    }
  });

  it("the next occurrence of the same job is skipped again and inserts no second row; the skip count is 2", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    expect((await runScheduler(env, at(T0))).skippedReconnect).toContain(id);
    expect((await runScheduler(env, at("2026-11-05T20:00:00Z"))).skippedReconnect).toContain(id);
    expect(await skipState(id)).toEqual({ skip_count: 2, skip_at: ms("2026-11-05T20:00:00Z"), skip_reason: "reconnect", skip_run_id: null, skip_remote_id: src });
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect", "schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await runsOf(id)).toEqual([]);
  });

  it("after a reconnect (new connected_at, flag cleared) the next occurrence starts; flagged again after it: a new row (another generation), the count starts at 1", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    expect((await runScheduler(env, at(T0))).skippedReconnect).toContain(id);

    const C2 = ms("2026-11-05T19:30:00Z");
    await setAccess(src, { connectedAt: C2 });
    const next = await runScheduler(env, at("2026-11-05T20:00:00Z"));
    expect(next.started).toContain(id);
    expect(next.skippedReconnect).not.toContain(id);
    expect((await runsOf(id)).map((r) => r.triggered_by)).toEqual(["schedule"]);
    // The run created after the skip clears the note on the job.
    expect((await api<{ lastSkip: unknown }>("GET", `/api/jobs/${id}`)).json.lastSkip).toBeNull();

    await finishRuns(id);
    await setAccess(src, { connectedAt: C2, flagged: true });
    expect((await runScheduler(env, at("2026-11-05T21:00:00Z"))).skippedReconnect).toContain(id);
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C), rowFor(id, src, C2)]);
    // Not "2 times": a run of the job came between the two skips.
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_at: ms("2026-11-05T21:00:00Z"), skip_remote_id: src });
  });

  it("two jobs on the same remote get one row each", async () => {
    const remote = await oauthRemote();
    const a = await jobBetween(remote, await createRemote());
    const b = await jobBetween(await createRemote(), remote);
    const res = await runScheduler(env, at(T0));
    expect(res.skippedReconnect).toEqual(expect.arrayContaining([a, b]));
    expect(await notificationRows(a)).toEqual([rowFor(a, remote, C)]);
    expect(await notificationRows(b)).toEqual([rowFor(b, remote, C)]);
  });

  it("a job blocked by both remotes is noted and mailed for the source; after the source is reconnected, the next occurrence for the destination", async () => {
    const src = await oauthRemote();
    const dst = await oauthRemote({ flagged: false, refreshExpiresAt: ms(T0) - 1 });
    const id = await jobBetween(src, dst);
    await runScheduler(env, at(T0));
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_remote_id: src });
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);

    await setAccess(src, { connectedAt: ms("2026-11-05T19:30:00Z") });
    expect((await runScheduler(env, at("2026-11-05T20:00:00Z"))).skippedReconnect).toContain(id);
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_remote_id: dst });
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C), rowFor(id, dst, C)]);
    expect(await runsOf(id)).toEqual([]);
  });

  it("a job with a blocked remote and an active run is noted as a reconnect skip, not an active-run one", async () => {
    const src = await oauthRemote({ flagged: false });
    const id = await jobBetween(src, await createRemote());
    const manual = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(manual.status, manual.text).toBe(202);
    await setAccess(src, { connectedAt: C, flagged: true });
    const res = await runScheduler(envWithWorkflowGet(instanceIn("running")), at(T0));
    expect(res.skippedReconnect).toContain(id);
    expect(res.skippedActive).not.toContain(id);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_reason: "reconnect", skip_run_id: null, skip_remote_id: src });
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);
    expect((await runsOf(id)).map((r) => r.id)).toEqual([manual.json.runId]);
  });

  it("when the access states cannot be read (hookedDb), the run starts and the failure is logged by class only", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    // Every `.all()` that answers token rows (listAccessStates) fails after it answered.
    const unreadable = hookedDb(env.DB, {
      rows: (rows) => {
        if (rows.some((r) => "refresh_expires_at" in r)) throw new Error("D1_ERROR: tokens at /secret/path unreadable");
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = newResult();
    await tickJob({ ...env, DB: unreadable } as unknown as Env, scheduled(id), at(T0), res);
    expect(res.started).toEqual([id]);
    expect(res.skippedReconnect).toEqual([]);
    expect((await runsOf(id)).map((r) => [r.status, r.triggered_by])).toEqual([["queued", "schedule"]]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("could not check its remotes") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed"]);
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
  });

  it("the access states are read once per tick, however many jobs are due", async () => {
    const remote = await oauthRemote();
    const ids = [await jobBetween(remote, await createRemote()), await jobBetween(await createRemote(), remote)];
    let reads = 0;
    const counted = hookedDb(env.DB, {
      rows: (rows) => {
        if (rows.some((r) => "refresh_expires_at" in r)) reads++;
      },
    });
    const res = await runScheduler({ ...env, DB: counted } as unknown as Env, at(T0));
    expect(res.skippedReconnect).toEqual(expect.arrayContaining(ids));
    // The jobs loop reads them once (notifications are off, so no producer reads them).
    expect(reads).toBe(1);
  });

  it("a failing note is logged by class: the skip, its audit row and the email row stand", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (/\bskip_count\b/.test(sql)) throw new Error("D1_ERROR: note at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = newResult();
    await tickJob({ ...env, DB: failing } as unknown as Env, scheduled(id), at(T0), res);
    expect(res.skippedReconnect).toEqual([id]);
    expect(await runsOf(id)).toEqual([]);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("could not note the skip") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("a failing insert of the email row is logged by class: the skip, its audit row and the note stand", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    const real = env.DB;
    const failing = {
      prepare: (sql: string) => {
        if (/INSERT INTO notifications/.test(sql)) throw new Error("D1_ERROR: insert at /secret/path failed");
        return real.prepare(sql);
      },
      batch: (stmts: D1PreparedStatement[]) => real.batch(stmts),
    } as unknown as D1Database;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = newResult();
    await tickJob({ ...env, DB: failing } as unknown as Env, scheduled(id), at(T0), res);
    expect(res.skippedReconnect).toEqual([id]);
    expect(await runsOf(id)).toEqual([]);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_reason: "reconnect", skip_remote_id: src });
    expect(await notificationRows(id)).toEqual([]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("could not queue the skip email") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("a tick 10 minutes after a skip, with the remote reconnected meanwhile, does not start the skipped occurrence", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    expect((await runScheduler(env, at(T0))).skippedReconnect).toContain(id);
    await setAccess(src, { connectedAt: ms("2026-11-05T19:05:00Z") });
    const later = await runScheduler(env, at("2026-11-05T19:10:00Z"));
    expect(later.started).not.toContain(id);
    expect(later.skippedReconnect).not.toContain(id);
    expect(await runsOf(id)).toEqual([]);
    expect(await lastKey(id)).toBe("2026-11-05T19:00");
    // The next occurrence starts.
    expect((await runScheduler(env, at("2026-11-05T20:00:00Z"))).started).toContain(id);
  });

  it("with notifications on, the skip is mailed once for the job, not at every occurrence", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    await env.DB.batch(
      putSettingsStmts(
        env.DB,
        { [KEYS.to]: "you@example.com", [KEYS.from]: "storagerelay@example.com", [KEYS.origin]: "https://app.example.com", [KEYS.since]: String(ms(T0)) },
        ms(T0),
      ),
    );
    const email = fakeEmail();
    const withEmail = { ...env, EMAIL: email } as Env;
    const name = (await api<{ name: string }>("GET", `/api/jobs/${id}`)).json.name;
    // The remote's own "Reconnect needed" (Task 6) is mailed too; only this job's skip emails count.
    const mine = () => email.sent.filter((m) => m.subject.includes(`"${name}" was not started`));
    for (const t of [T0, "2026-11-05T20:00:00Z", "2026-11-05T21:00:00Z"]) await runScheduler(withEmail, at(t));
    expect(mine().map((m) => m.subject)).toEqual([`StorageRelay: "${name}" was not started: "${src}" needs a reconnect`]);
    expect(mine()[0]!.text).toContain(`https://app.example.com/jobs/${id}`);
    expect((await skipState(id)).skip_count).toBe(3);
  });

  // ------------------------------------------------------------------------ review fixes

  /** Notifications on since `since`, as PUT /api/settings/notifications leaves them. */
  async function notificationsOn(since: number): Promise<void> {
    await env.DB.batch(
      putSettingsStmts(
        env.DB,
        { [KEYS.to]: "you@example.com", [KEYS.from]: "storagerelay@example.com", [KEYS.origin]: "https://app.example.com", [KEYS.since]: String(since) },
        since,
      ),
    );
  }

  /** The job's email rows with the columns a re-arm writes. */
  async function rowStates(jobId: string): Promise<Record<string, unknown>[]> {
    const { results } = await env.DB.prepare(
      "SELECT id, status, attempts, created_at, next_try_at, sent_at, last_error FROM notifications WHERE job_id = ? ORDER BY id",
    )
      .bind(jobId)
      .all<Record<string, unknown>>();
    return results;
  }

  it("(I1) notifications off at the first skip, then on before the next occurrence: one email", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    // No settings: the tick that makes the row drops it.
    await runScheduler(env, at(T0));
    expect((await rowStates(id)).map((r) => r["status"])).toEqual(["dropped"]);

    await notificationsOn(ms("2026-11-05T19:30:00Z"));
    const email = fakeEmail();
    const withEmail = { ...env, EMAIL: email } as Env;
    const name = (await api<{ name: string }>("GET", `/api/jobs/${id}`)).json.name;
    const mine = () => email.sent.filter((m) => m.subject.includes(`"${name}" was not started`));
    // The next occurrence re-arms the dropped row; the one after sends nothing. Failed runs left by
    // earlier tests in this file are mailed in the same ticks and go before skip rows (failures
    // first), so the 5-a-tick budget may not reach this row in the first tick: drain at that
    // instant before counting.
    await runScheduler(withEmail, at("2026-11-05T20:00:00Z"));
    for (let i = 0; i < 20 && mine().length === 0; i++) await runNotifications(withEmail, ms("2026-11-05T20:00:00Z"));
    expect(mine()).toHaveLength(1);
    await runScheduler(withEmail, at("2026-11-05T21:00:00Z"));
    expect(mine()).toHaveLength(1);
    expect((await rowStates(id)).map((r) => r["status"])).toEqual(["sent"]);
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);
  });

  it("(I1) a failed row is re-armed at the next occurrence: pending, attempts 0, made and due at that tick, its error cleared", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    // tickJob directly: no notifications stage, so the rows keep the status the test gives them.
    await tickJob(env, scheduled(id), at(T0), newResult());
    const [made] = await rowStates(id);
    await env.DB.prepare("UPDATE notifications SET status = 'failed', attempts = 5, last_error = 'E_SENDING_REFUSED', next_try_at = ?2 WHERE id = ?1")
      .bind(made!["id"], ms(T0) + 9 * 3_600_000)
      .run();
    const next = ms("2026-11-05T20:00:00Z");
    await tickJob(env, scheduled(id), at("2026-11-05T20:00:00Z"), newResult());
    expect(await rowStates(id)).toEqual([
      { id: made!["id"], status: "pending", attempts: 0, created_at: next, next_try_at: next, sent_at: null, last_error: null },
    ]);
    expect(await notificationRows(id)).toEqual([rowFor(id, src, C)]);
  });

  it("(I1) a sent row is never re-armed, and a pending one is left as it is", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    await tickJob(env, scheduled(id), at(T0), newResult());
    const [made] = await rowStates(id);
    expect(made).toMatchObject({ status: "pending", created_at: ms(T0), next_try_at: ms(T0) });
    // Pending: the next occurrence leaves it alone.
    await tickJob(env, scheduled(id), at("2026-11-05T20:00:00Z"), newResult());
    expect(await rowStates(id)).toEqual([made]);
    // Sent: never re-armed.
    const sentAt = ms("2026-11-05T20:01:00Z");
    await env.DB.prepare("UPDATE notifications SET status = 'sent', attempts = 1, sent_at = ?2 WHERE id = ?1").bind(made!["id"], sentAt).run();
    await tickJob(env, scheduled(id), at("2026-11-05T21:00:00Z"), newResult());
    expect(await rowStates(id)).toEqual([{ ...made, status: "sent", attempts: 1, sent_at: sentAt }]);
    expect((await skipState(id)).skip_count).toBe(3);
  });

  it("(M2) a blocked source and an active verify run: the claim is kept, a reconnect skip, no deferred_verify", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    const verify = await createRun(env.DB, id, "alice@example.com", "manual", { verify: { mode: "quick", versions: true } });
    await setWorkflowInstance(env.DB, verify.id, verify.id);
    expect(await setStatus(env.DB, verify.id, "transferring")).toBe(true);
    const live = envWithWorkflowGet(instanceIn("running"));
    const res = await runScheduler(live, at(T0));
    expect(res.skippedReconnect).toContain(id);
    expect(res.skippedActive).not.toContain(id);
    expect(await lastKey(id)).toBe("2026-11-05T19:00");
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect(await skipState(id)).toMatchObject({ skip_count: 1, skip_reason: "reconnect", skip_remote_id: src });
    // The next tick inside the window starts nothing and claims nothing again.
    const next = await runScheduler(live, at("2026-11-05T19:05:00Z"));
    for (const list of [next.started, next.skippedActive, next.skippedReconnect]) expect(list).not.toContain(id);
    expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_reconnect"]);
    expect((await runsOf(id)).map((r) => r.id)).toEqual([verify.id]);
  });

  it("(M3) a failed states read is shared by the tick: two due jobs both start, the read is tried once", async () => {
    const remote = await oauthRemote();
    const ids = [await jobBetween(remote, await createRemote()), await jobBetween(await createRemote(), remote)];
    let reads = 0;
    const unreadable = hookedDb(env.DB, {
      rows: (rows) => {
        if (rows.some((r) => "refresh_expires_at" in r)) {
          reads++;
          throw new Error("D1_ERROR: tokens at /secret/path unreadable");
        }
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await runScheduler({ ...env, DB: unreadable } as unknown as Env, at(T0));
    expect(reads).toBe(1);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    for (const id of ids) {
      expect(res.started, id).toContain(id);
      expect(res.skippedReconnect, id).not.toContain(id);
      expect((await runsOf(id)).map((r) => r.triggered_by), id).toEqual(["schedule"]);
      expect(lines.some((l) => l.includes(id) && l.includes("could not check its remotes") && l.includes("Error")), id).toBe(true);
    }
    expect(lines.join("\n")).not.toContain("secret");
  });

  it("(M3) the job cannot be read by the check: the run starts and the failure is logged by class only", async () => {
    const src = await oauthRemote();
    const id = await jobBetween(src, await createRemote());
    // The first single-row read of the job itself (the check's getJob) fails; later ones answer.
    let thrown = 0;
    const failingJobRead = hookedDb(env.DB, {
      first: (row) => {
        if (row !== null && row.id === id && "src_remote_id" in row && thrown === 0) {
          thrown++;
          throw new Error("D1_ERROR: job at /secret/path unreadable");
        }
        return row;
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = newResult();
    await tickJob({ ...env, DB: failingJobRead } as unknown as Env, scheduled(id), at(T0), res);
    expect(thrown).toBe(1);
    expect(res.started).toEqual([id]);
    expect(res.skippedReconnect).toEqual([]);
    expect((await runsOf(id)).map((r) => [r.status, r.triggered_by])).toEqual([["queued", "schedule"]]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes(id) && l.includes("could not check its remotes") && l.includes("Error"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
    expect(await skipState(id)).toEqual(NO_SKIP);
    expect(await notificationRows(id)).toEqual([]);
  });

  it("audit A L1: a due job whose destination is of a type this build does not know is not started: no run, nothing opened, the claim kept, schedule.skipped_unknown_type audited, the skip noted (not as a reconnect, though its token row is flagged), no email", async () => {
    const dst = await createRemote();
    const id = await jobBetween(await createRemote(), dst);
    const stored = (await env.DB.prepare("SELECT type, config_sealed FROM remotes WHERE id = ?").bind(dst).first<{ type: string; config_sealed: string }>())!;
    // A newer build's type, and a value that would fail to open (sealed_data_invalid) if anything tried.
    await env.DB.prepare("UPDATE remotes SET type = 'ftpx', config_sealed = 'not sealed' WHERE id = ?").bind(dst).run();
    // As a newer build's OAuth type would have: a token row flagged for a reconnect.
    await env.DB.prepare(
      "INSERT INTO oauth_tokens (remote_id, token_sealed, expires_at, reconnect, updated_at, reconnect_at) VALUES (?, NULL, 0, 'revoked', ?, ?)",
    )
      .bind(dst, ms(T0) - 60_000, ms(T0) - 60_000)
      .run();
    try {
      const { e, creates } = countingCreates();
      const res = newResult();
      await tickJob(e, scheduled(id), at(T0), res);
      expect(res).toEqual({ started: [], skippedActive: [], skippedReconnect: [] });
      expect(creates()).toBe(0);
      expect(await runsOf(id)).toEqual([]);
      expect(await lastKey(id)).toBe("2026-11-05T19:00");
      expect(await scheduleAudits(id)).toEqual(["schedule.claimed", "schedule.skipped_unknown_type"]);
      expect(await skipState(id)).toEqual({ skip_count: 1, skip_at: ms(T0), skip_reason: "unknown_type", skip_run_id: null, skip_remote_id: dst });
      expect(await notificationRows(id)).toEqual([]);
      const view = await api<{ lastSkip: unknown }>("GET", `/api/jobs/${id}`);
      expect(view.json.lastSkip).toMatchObject({ count: 1, why: "unknown_type" });
    } finally {
      await env.DB.prepare("DELETE FROM oauth_tokens WHERE remote_id = ?").bind(dst).run();
      await env.DB.prepare("UPDATE remotes SET type = ?, config_sealed = ? WHERE id = ?").bind(stored.type, stored.config_sealed, dst).run();
    }
  });
});

describe("the scheduled handler", () => {
  it("runs the scheduler at the controller's scheduled time", async () => {
    const id = await scheduledJob("0 2 * * *", "Asia/Jakarta");
    const ctx = createExecutionContext();
    await worker.scheduled!(
      createScheduledController({ scheduledTime: Date.parse("2026-11-05T19:00:00Z"), cron: "*/5 * * * *" }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await runsOf(id)).toEqual([expect.objectContaining({ triggered_by: "schedule" })]);
  });

  it("never throws out, and logs only the error class", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      ...env,
      DB: {
        prepare() {
          throw new TypeError("D1 at /secret/path refused");
        },
      },
    } as unknown as Env;
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: Date.now(), cron: "*/5 * * * *" }), broken, ctx);
    await expect(waitOnExecutionContext(ctx)).resolves.toBeUndefined();
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.some((l) => l.includes("TypeError"))).toBe(true);
    expect(lines.join("\n")).not.toContain("secret");
  });
});
