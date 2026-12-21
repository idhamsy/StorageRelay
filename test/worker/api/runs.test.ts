// Runs: "Run now" with its single-active-run guarantee (Review Focus 4), the run views,
// cancellation, the repository's status timestamps and atomic counters, and run items.
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { stillFailing } from "../../../shared/item-messages.js";
import { markSeenStmts } from "../../../src/db/index-entries.js";
import { listItems, listItemsPage, nextItems, updateItem, upsertScanned } from "../../../src/db/items.js";
import {
  addStats,
  createRun,
  getRun,
  listRuns,
  setStatus,
  setWorkflowInstance,
  workflowEnded,
  type Run,
} from "../../../src/db/runs.js";
import { getJob } from "../../../src/db/jobs.js";
import { KEEP_FULL_RUNS, pruneChunk } from "../../../src/db/retention.js";
import { failItem } from "../../../src/engine/transfer-parts.js";
import type { TransferCtx } from "../../../src/engine/transfer-whole.js";
import { FINDING_TEXT } from "../../../src/engine/verify.js";
import type { Env, TransferRunParams } from "../../../src/env.js";
import type { Entry } from "../../../src/providers/types.js";
import {
  ACTOR,
  api,
  apiWithEnv,
  auditRows,
  createJob,
  envWithWorkflowGet,
  holdWorkflows,
  instanceIn,
  instanceMissing,
  type ApiError,
  type ApiResult,
} from "./jobs-helpers.js";

holdWorkflows();

interface RunView {
  id: string;
  jobId: string;
  workflowInstanceId: string | null;
  status: string;
  filesTotal: number;
  filesDone: number;
  filesSkipped: number;
  filesFailed: number;
  bytesTotal: number;
  bytesDone: number;
  error: string | null;
  triggeredBy: string;
  createdBy: string;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  percent: number;
}

interface ItemView {
  path: string;
  size: number;
  status: string;
  action: string;
}

/** env with TRANSFER_RUN wrapped so every `create` call is recorded (and optionally fails). */
function envWithSpiedWorkflow(opts: { fail?: boolean } = {}): { env: Env; created: string[] } {
  const created: string[] = [];
  const real = env.TRANSFER_RUN;
  const spied = {
    get: (id: string) => real.get(id),
    createBatch: () => {
      throw new Error("createBatch is not used");
    },
    create: async (o?: WorkflowInstanceCreateOptions<TransferRunParams>) => {
      created.push(o?.id ?? "");
      if (opts.fail) throw new Error("internal: workflow backend at 10.0.0.7 refused the instance");
      return real.create(o);
    },
  } as unknown as Workflow<TransferRunParams>;
  return { env: { ...env, TRANSFER_RUN: spied } as unknown as Env, created };
}

async function runRows(jobId: string): Promise<{ id: string; status: string }[]> {
  const { results } = await env.DB.prepare("SELECT id, status FROM runs WHERE job_id = ? ORDER BY created_at")
    .bind(jobId)
    .all<{ id: string; status: string }>();
  return results;
}

describe("POST /api/jobs/:id/run", () => {
  it("returns 202 with the run id, creates the run and its Workflow instance", async () => {
    const jobId = await createJob();
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(res.status, res.text).toBe(202);
    const runId = res.json.runId;

    const run = await getRun(env.DB, runId);
    expect(run).toMatchObject({
      id: runId,
      jobId,
      workflowInstanceId: runId,
      status: "queued",
      triggeredBy: "manual",
      createdBy: ACTOR,
      startedAt: null,
      endedAt: null,
    });
    const instance = await env.TRANSFER_RUN.get(runId);
    expect(instance.id).toBe(runId);
    expect(await auditRows(runId)).toEqual([{ action: "run.start", actor: ACTOR }]);
  });

  it("a second POST while the first run is queued is 409 run_active and creates no second Workflow", async () => {
    const jobId = await createJob();
    const spy = envWithSpiedWorkflow();
    const first = await apiWithEnv<{ runId: string }>(spy.env, "POST", `/api/jobs/${jobId}/run`);
    expect(first.status, first.text).toBe(202);

    const second = await apiWithEnv<ApiError>(spy.env, "POST", `/api/jobs/${jobId}/run`);
    expect(second.status).toBe(409);
    expect(second.json.error.code).toBe("run_active");
    expect(spy.created).toEqual([first.json.runId]);
    expect(await runRows(jobId)).toEqual([{ id: first.json.runId, status: "queued" }]);

    // Every active status blocks, cancelling included; a terminal one does not.
    for (const status of ["scanning", "transferring", "cancelling"] as const) {
      await env.DB.prepare("UPDATE runs SET status = ? WHERE id = ?").bind(status, first.json.runId).run();
      const again = await apiWithEnv<ApiError>(spy.env, "POST", `/api/jobs/${jobId}/run`);
      expect(again.status).toBe(409);
    }
    expect(spy.created).toHaveLength(1);
    await setStatus(env.DB, first.json.runId, "cancelled");
    const next = await apiWithEnv<{ runId: string }>(spy.env, "POST", `/api/jobs/${jobId}/run`);
    expect(next.status).toBe(202);
    expect(spy.created).toEqual([first.json.runId, next.json.runId]);
  });

  it("two simultaneous POSTs start exactly one run and one Workflow", async () => {
    const jobId = await createJob();
    const spy = envWithSpiedWorkflow();
    const results = await Promise.all([
      apiWithEnv(spy.env, "POST", `/api/jobs/${jobId}/run`),
      apiWithEnv(spy.env, "POST", `/api/jobs/${jobId}/run`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(spy.created).toHaveLength(1);
    expect(await runRows(jobId)).toHaveLength(1);
  });

  it("when the Workflow cannot be created, the run is failed with a generic error and the job can run again", async () => {
    const jobId = await createJob();
    const spy = envWithSpiedWorkflow({ fail: true });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let res: ApiResult<ApiError>;
    try {
      res = await apiWithEnv<ApiError>(spy.env, "POST", `/api/jobs/${jobId}/run`);
    } finally {
      logged.mockRestore();
    }
    expect(res.status).toBe(500);
    expect(res.json.error.code).toBe("run_start_failed");
    expect(res.text).not.toContain("10.0.0.7");
    const [row] = await runRows(jobId);
    const run = await getRun(env.DB, row!.id);
    expect(run?.status).toBe("failed");
    expect(run?.error).toBe("the run could not be started");
    expect(run?.workflowInstanceId).toBeNull();
    expect(run?.endedAt).not.toBeNull();

    const retry = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(retry.status, retry.text).toBe(202);
  });

  it("an unknown job is 404", async () => {
    const res = await api<ApiError>("POST", `/api/jobs/${crypto.randomUUID()}/run`);
    expect(res.status).toBe(404);
  });

  it("createRun records a scheduled trigger", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, "scheduler", "schedule");
    expect(run).toMatchObject({ jobId, status: "queued", triggeredBy: "schedule", createdBy: "scheduler" });
  });
});

describe("run views", () => {
  it("GET /api/runs/:id returns the run with a derived percent; GET /api/runs?jobId= lists the job's runs", async () => {
    const jobId = await createJob();
    const { json } = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    await addStats(env.DB, json.runId, { filesTotal: 4, bytesTotal: 400, bytesDone: 100, filesDone: 1 });

    const one = await api<RunView>("GET", `/api/runs/${json.runId}`);
    expect(one.status).toBe(200);
    expect(one.json).toMatchObject({ id: json.runId, jobId, status: "queued", bytesDone: 100, percent: 25 });

    await setStatus(env.DB, json.runId, "succeeded");
    const second = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    const list = await api<RunView[]>("GET", `/api/runs?jobId=${jobId}`);
    expect(list.status).toBe(200);
    expect(list.json.map((r) => r.id)).toEqual([second.json.runId, json.runId]);
    expect(list.json[0]!.percent).toBe(0);
    // A successful run is 100% even when its byte counters fall short.
    expect(list.json[1]).toMatchObject({ status: "succeeded", bytesDone: 100, bytesTotal: 400, percent: 100 });

    expect((await api("GET", `/api/runs/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await api("GET", "/api/runs?limit=0")).status).toBe(400);
  });

  it("GET /api/runs/:id of a transferring run whose only unsettled bytes belonged to a failed file answers percent 100", async () => {
    const jobId = await createJob();
    const job = await getJob(env.DB, jobId);
    const run = await createRun(env.DB, jobId, ACTOR, "manual"); // no Workflow instance: nothing else moves the run
    const file = (path: string, size: number): Entry => ({ path, size, mtime: 1000, isDir: false, validator: null });
    await upsertScanned(env.DB, run.id, [file("done.bin", 100), file("refused.bin", 300)]);
    expect(await updateItem(env.DB, run.id, "done.bin", { action: "copy", status: "done", dstPath: "out/done.bin" })).toBe(true);
    expect(await updateItem(env.DB, run.id, "refused.bin", { action: "copy", status: "active", dstPath: "out/refused.bin" })).toBe(true);
    expect(await addStats(env.DB, run.id, { filesTotal: 2, bytesTotal: 400, filesDone: 1, bytesDone: 100 })).toBe(true);
    expect(await setStatus(env.DB, run.id, "transferring")).toBe(true);
    expect((await api<RunView>("GET", `/api/runs/${run.id}`)).json).toMatchObject({ status: "transferring", percent: 25 });

    // The orchestrator fails the item (a step whose retries ran out). An item without an upload
    // session: failItem reads and writes only the database, so no provider is needed.
    const [refused] = await nextItems(env.DB, run.id, { status: "active" }, 10);
    const ctx = { db: env.DB, run, job } as unknown as TransferCtx;
    expect(await failItem(ctx, refused!, stillFailing("Transient"))).toBe(true);

    const one = await api<RunView>("GET", `/api/runs/${run.id}`);
    expect(one.status, one.text).toBe(200);
    expect(one.json).toMatchObject({
      status: "transferring",
      filesTotal: 2,
      filesDone: 1,
      filesFailed: 1,
      bytesDone: 100,
      bytesTotal: 100,
      percent: 100,
    });
  });

  it("the run view shows kind and verifyMode and never verifyState (GET one, GET list, cancel)", async () => {
    const jobId = await createJob();
    const verify = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "full", versions: true } });
    expect(verify.verifyState).not.toBeNull(); // stored, but not shown

    const one = await api<Record<string, unknown>>("GET", `/api/runs/${verify.id}`);
    expect(one.status, one.text).toBe(200);
    expect(one.json).toMatchObject({ id: verify.id, kind: "verify", verifyMode: "full" });
    expect(one.json).not.toHaveProperty("verifyState");
    expect(one.text).not.toContain("verifyState");

    const list = await api<Record<string, unknown>[]>("GET", `/api/runs?jobId=${jobId}`);
    expect(list.json.map((r) => r.id)).toEqual([verify.id]);
    for (const r of list.json) expect(r).not.toHaveProperty("verifyState");

    const cancelled = await api<Record<string, unknown>>("POST", `/api/runs/${verify.id}/cancel`);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.json).toMatchObject({ id: verify.id, kind: "verify" });
    expect(cancelled.json).not.toHaveProperty("verifyState");

    // A transfer run: kind transfer, verifyMode null, no verifyState either.
    await setStatus(env.DB, verify.id, "cancelled");
    const transfer = await createRun(env.DB, jobId, ACTOR);
    const shown = await api<Record<string, unknown>>("GET", `/api/runs/${transfer.id}`);
    expect(shown.json).toMatchObject({ kind: "transfer", verifyMode: null });
    expect(shown.json).not.toHaveProperty("verifyState");
  });

  it("(fewer D1 writes, Task 2) the run view carries filesUnchanged; the scan's sentinel mirror state `settled` is shown as null (GET one, GET list, cancel); other states as they are", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    expect(run.filesUnchanged).toBe(0);
    expect(await getRun(env.DB, run.id)).toEqual(run);
    await env.DB.prepare(
      "UPDATE runs SET files_total = 7, files_skipped = 7, files_unchanged = 7, mirror_state = 'settled' WHERE id = ?",
    )
      .bind(run.id)
      .run();
    // Stored as it is: only the view hides the sentinel.
    expect(await getRun(env.DB, run.id)).toMatchObject({ filesUnchanged: 7, filesSkipped: 7, mirrorState: "settled" });

    const one = await api<Record<string, unknown>>("GET", `/api/runs/${run.id}`);
    expect(one.status, one.text).toBe(200);
    expect(one.json).toMatchObject({ id: run.id, filesTotal: 7, filesSkipped: 7, filesUnchanged: 7, mirrorState: null });
    expect(one.text).not.toContain("settled");
    expect(one.json).not.toHaveProperty("bytesUnchanged");

    const list = await api<Record<string, unknown>[]>("GET", `/api/runs?jobId=${jobId}`);
    expect(list.json).toHaveLength(1);
    expect(list.json[0]).toMatchObject({ id: run.id, filesUnchanged: 7, mirrorState: null });

    const cancelled = await api<Record<string, unknown>>("POST", `/api/runs/${run.id}/cancel`);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.json).toMatchObject({ id: run.id, mirrorState: null });

    for (const state of ["go", "skipped:too_many"]) {
      await env.DB.prepare("UPDATE runs SET mirror_state = ? WHERE id = ?").bind(state, run.id).run();
      expect((await api<Record<string, unknown>>("GET", `/api/runs/${run.id}`)).json).toMatchObject({ mirrorState: state });
    }
  });

  it("(history trim) GET /api/runs/:id says itemsTrimmed: false for the job's 2 newest runs and an active run, true from the third; the list and cancel never carry it", async () => {
    const jobId = await createJob();
    const base = Date.now() - 3_600_000;
    const finished: string[] = []; // oldest first
    for (let i = 0; i < KEEP_FULL_RUNS + 1; i++) {
      const run = await createRun(env.DB, jobId, ACTOR);
      expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
      await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(base + i * 60_000, run.id).run();
      finished.push(run.id);
    }
    const trimmedOf = async (id: string): Promise<unknown> => {
      const res = await api<Record<string, unknown>>("GET", `/api/runs/${id}`);
      expect(res.status, res.text).toBe(200);
      return res.json.itemsTrimmed;
    };
    const trimmedAll = async (ids: string[]): Promise<unknown[]> => {
      const out: unknown[] = [];
      for (const id of ids) out.push(await trimmedOf(id));
      return out;
    };
    // Oldest first, so finished[i] is rank finished.length - i: trimmed beyond KEEP_FULL_RUNS
    // ([true, false, false] with 2).
    const rankOf = (i: number, newer = 0) => finished.length - i + newer;
    expect(await trimmedAll(finished)).toEqual(finished.map((_, i) => rankOf(i) > KEEP_FULL_RUNS));

    // An active run is never trimmed, and it counts in the rank (Ruling 2): each finished run moves
    // down one ([true, true, false] with 2).
    const active = await createRun(env.DB, jobId, ACTOR);
    expect(await trimmedOf(active.id)).toBe(false);
    expect(await trimmedAll(finished)).toEqual(finished.map((_, i) => rankOf(i, 1) > KEEP_FULL_RUNS));

    // The run list and the cancel answer do not carry the field (one query per run would be wasted).
    const list = await api<Record<string, unknown>[]>("GET", `/api/runs?jobId=${jobId}`);
    expect(list.status, list.text).toBe(200);
    expect(list.json).toHaveLength(KEEP_FULL_RUNS + 2);
    for (const r of list.json) expect(r).not.toHaveProperty("itemsTrimmed");
    const cancelled = await api<Record<string, unknown>>("POST", `/api/runs/${active.id}/cancel`);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.json).not.toHaveProperty("itemsTrimmed");
    expect(await trimmedOf(active.id)).toBe(false); // cancelling: still active

    // A verify run is never trimmed, whatever its rank.
    expect(await setStatus(env.DB, active.id, "cancelled")).toBe(true);
    const verifies: string[] = [];
    for (let i = 0; i < KEEP_FULL_RUNS + 1; i++) {
      const verify = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "quick", versions: false } });
      expect(await setStatus(env.DB, verify.id, "succeeded")).toBe(true);
      verifies.push(verify.id);
    }
    // The oldest is rank KEEP_FULL_RUNS + 1 of its kind: a transfer run there would answer true.
    // (Equal created_at values are fine: the row id breaks the tie.)
    expect(await trimmedAll(verifies)).toEqual(verifies.map(() => false));
  });
});

/** A queued run with a recorded Workflow instance id but no real instance behind it. */
async function queuedRunWithInstance(): Promise<string> {
  const run = await createRun(env.DB, await createJob(), ACTOR);
  await setWorkflowInstance(env.DB, run.id, run.id);
  return run.id;
}

async function ageRun(runId: string, ms: number): Promise<void> {
  await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(Date.now() - ms, runId).run();
}

async function cancelWith(e: Env, runId: string) {
  return apiWithEnv<RunView & ApiError>(e, "POST", `/api/runs/${runId}/cancel`);
}

describe("POST /api/runs/:id/cancel", () => {
  it("moves a queued run whose Workflow is running to cancelling; repeating it is harmless", async () => {
    const jobId = await createJob();
    const { json } = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    const running = envWithWorkflowGet(instanceIn("running"));
    const res = await cancelWith(running, json.runId);
    expect(res.status, res.text).toBe(200);
    expect(res.json.status).toBe("cancelling");
    expect((await getRun(env.DB, json.runId))?.status).toBe("cancelling");
    const again = await cancelWith(running, json.runId);
    expect(again.status).toBe(200);
    expect(again.json.status).toBe("cancelling");
    expect(await auditRows(json.runId)).toEqual([
      { action: "run.start", actor: ACTOR },
      { action: "run.cancel", actor: ACTOR },
    ]);
  });

  it("is 409 for a finished run and 404 for an unknown one", async () => {
    const jobId = await createJob();
    const { json } = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    await setStatus(env.DB, json.runId, "succeeded");
    const res = await api<ApiError>("POST", `/api/runs/${json.runId}/cancel`);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("run_finished");
    expect((await getRun(env.DB, json.runId))?.status).toBe("succeeded");
    expect((await api("POST", `/api/runs/${crypto.randomUUID()}/cancel`)).status).toBe(404);
  });
});

describe("cancelling a stuck run frees its job", () => {
  it("a queued run that never got a Workflow instance within 60 s is cancelled at once; the job runs again", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await ageRun(run.id, 61_000);
    const res = await api<RunView>("POST", `/api/runs/${run.id}/cancel`);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ status: "cancelled", error: "run never started" });
    expect(res.json.endedAt).toBeTypeOf("number");
    expect(await auditRows(run.id)).toEqual([
      { action: "run.start", actor: ACTOR },
      { action: "run.cancel", actor: ACTOR },
    ]);
    const next = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(next.status, next.text).toBe(202);
  });

  it("a fresh queued run without an instance only becomes cancelling; once stale, a click frees it if no Workflow runs it", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const first = await api<RunView>("POST", `/api/runs/${run.id}/cancel`);
    expect(first.json.status).toBe("cancelling");
    await ageRun(run.id, 61_000);
    // Cancelling, not queued: the never-started rule no longer applies, the instance (whose id
    // is the run id) is asked instead. One that is running keeps the run cancelling.
    expect((await cancelWith(envWithWorkflowGet(instanceIn("running")), run.id)).json.status).toBe("cancelling");
    const second = await cancelWith(envWithWorkflowGet(instanceMissing), run.id);
    expect(second.json).toMatchObject({ status: "cancelled", error: "the run's workflow had already ended" });
  });

  it("a fresh run without an instance is never finished early, even when no instance answers yet", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    await setStatus(env.DB, run.id, "cancelling");
    const res = await cancelWith(envWithWorkflowGet(instanceMissing), run.id);
    expect(res.json.status).toBe("cancelling"); // startRun may be between createRun and create
  });

  it("a queued or cancelling run whose Workflow ended is cancelled", async () => {
    for (const [wfStatus, runStatus] of [
      ["errored", "queued"],
      ["terminated", "cancelling"],
      ["complete", "queued"],
    ] as const) {
      const runId = await queuedRunWithInstance();
      if (runStatus === "cancelling") await setStatus(env.DB, runId, "cancelling");
      const res = await cancelWith(envWithWorkflowGet(instanceIn(wfStatus)), runId);
      expect(res.status, res.text).toBe(200);
      expect(res.json).toMatchObject({ status: "cancelled", error: "the run's workflow had already ended" });
    }
  });

  it("a Workflow instance that does not exist frees the run", async () => {
    // The message Workflow bindings use (checked against Miniflare's). The real binding is not
    // probed here: Miniflare reports its internal not-found rejection as an uncaught exception.
    const missing = envWithWorkflowGet(async () => {
      throw new Error("instance.not_found");
    });
    const runId = await queuedRunWithInstance();
    const res = await cancelWith(missing, runId);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ status: "cancelled", error: "the run's workflow had already ended" });
  });

  it("(R1) only the binding's instance.not_found code counts as a missing instance, never another \"not found\"", async () => {
    const run = { id: "r-probe", workflowInstanceId: "r-probe" } as Run;
    const rejecting = (message: string) => ({
      get: async (): Promise<never> => {
        throw new Error(message);
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const message of ["instance.not_found", "(instance.not_found) Instance not found", "workflows API: instance.not_found"]) {
      expect(await workflowEnded(rejecting(message), run), message).toBe(true);
    }
    for (const message of ["binding not found", "Not Found", "not_found", "route not_found", "instance.not_founded"]) {
      expect(await workflowEnded(rejecting(message), run), message).toBe(false);
    }
    logged.mockRestore();
  });

  it("an error stored earlier is kept", async () => {
    const runId = await queuedRunWithInstance();
    await env.DB.prepare("UPDATE runs SET error = 'earlier' WHERE id = ?").bind(runId).run();
    const res = await cancelWith(envWithWorkflowGet(instanceIn("errored")), runId);
    expect(res.json).toMatchObject({ status: "cancelled", error: "earlier" });
  });

  it("a failed probe keeps the normal cancelling request", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const a = await queuedRunWithInstance();
      const getFails = envWithWorkflowGet(async () => {
        throw new Error("workflows backend unavailable");
      });
      const res = await cancelWith(getFails, a);
      expect(res.status, res.text).toBe(200);
      expect(res.json.status).toBe("cancelling");

      const b = await queuedRunWithInstance();
      const statusFails = envWithWorkflowGet(async (id) => ({
        id,
        status: async () => {
          throw new Error("timeout");
        },
      }));
      expect((await cancelWith(statusFails, b)).json.status).toBe("cancelling");
    } finally {
      logged.mockRestore();
    }
  });

  it("a working run whose Workflow ended is cancelled with one click, from any active status", async () => {
    for (const [runStatus, get] of [
      ["scanning", instanceIn("terminated")],
      ["planning", instanceIn("complete")],
      ["transferring", instanceIn("errored")],
      ["transferring", instanceMissing],
      ["finalizing", instanceIn("errored")],
    ] as const) {
      const runId = await queuedRunWithInstance();
      expect(await setStatus(env.DB, runId, runStatus)).toBe(true);
      const res = await cancelWith(envWithWorkflowGet(get), runId);
      expect(res.status, res.text).toBe(200);
      expect(res.json, runStatus).toMatchObject({ status: "cancelled", error: "the run's workflow had already ended" });
      expect(res.json.endedAt).toBeTypeOf("number");
      expect(await auditRows(runId)).toEqual([
        { action: "run.start", actor: ACTOR },
        { action: "run.cancel", actor: ACTOR },
      ]);
    }
  });

  it("a run whose Workflow is alive is never finished directly: it becomes cancelling", async () => {
    for (const wf of ["queued", "running", "paused", "waiting", "unknown"]) {
      const runId = await queuedRunWithInstance();
      await setStatus(env.DB, runId, "transferring");
      const res = await cancelWith(envWithWorkflowGet(instanceIn(wf)), runId);
      expect(res.json.status, wf).toBe("cancelling");
    }
  });

  it("an instance that ended because the run continued in a new one does not finish the run", async () => {
    // The probe sees the old instance complete, but meanwhile the run recorded its next instance.
    const runId = await queuedRunWithInstance();
    await setStatus(env.DB, runId, "transferring");
    const continued = envWithWorkflowGet(async (id) => {
      await setWorkflowInstance(env.DB, runId, `${runId}-c1`);
      return { id, status: async () => ({ status: "complete" }) };
    });
    const res = await cancelWith(continued, runId);
    expect(res.json).toMatchObject({ status: "cancelling", workflowInstanceId: `${runId}-c1` });
  });
});

describe("runs repository", () => {
  it("setStatus stamps started_at once and ended_at on terminal statuses", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    expect(await setStatus(env.DB, run.id, "scanning")).toBe(true);
    const scanning = await getRun(env.DB, run.id);
    expect(scanning?.startedAt).toBeTypeOf("number");
    expect(scanning?.endedAt).toBeNull();
    await setStatus(env.DB, run.id, "transferring");
    expect((await getRun(env.DB, run.id))?.startedAt).toBe(scanning?.startedAt);
    await setStatus(env.DB, run.id, "failed", "the source could not be read");
    const failed = await getRun(env.DB, run.id);
    expect(failed).toMatchObject({ status: "failed", error: "the source could not be read" });
    expect(failed?.endedAt).toBeTypeOf("number");
    // A finished run stays finished.
    expect(await setStatus(env.DB, run.id, "transferring")).toBe(false);
    expect((await getRun(env.DB, run.id))?.status).toBe("failed");
  });

  it("setStatus never moves a run backwards or back to queued", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    expect(await setStatus(env.DB, run.id, "queued")).toBe(true);
    expect((await getRun(env.DB, run.id))?.startedAt).toBeNull();
    expect(await setStatus(env.DB, run.id, "scanning")).toBe(true);
    expect(await setStatus(env.DB, run.id, "queued")).toBe(false);
    expect(await setStatus(env.DB, run.id, "planning")).toBe(true);
    expect(await setStatus(env.DB, run.id, "scanning")).toBe(false);
    expect(await setStatus(env.DB, run.id, "finalizing")).toBe(true);
    expect(await setStatus(env.DB, run.id, "transferring")).toBe(false);
    expect(await setStatus(env.DB, run.id, "finalizing")).toBe(true);
    expect((await getRun(env.DB, run.id))?.status).toBe("finalizing");
    expect(await setStatus(env.DB, run.id, "cancelling")).toBe(true);
    expect(await setStatus(env.DB, run.id, "queued")).toBe(false);
    expect((await getRun(env.DB, run.id))?.status).toBe("cancelling");
  });

  it("a run that ends straight from queued gets no started_at", async () => {
    for (const end of ["failed", "cancelled"] as const) {
      const run = await createRun(env.DB, await createJob(), ACTOR);
      expect(await setStatus(env.DB, run.id, end)).toBe(true);
      const after = await getRun(env.DB, run.id);
      expect(after?.startedAt).toBeNull();
      expect(after?.endedAt).toBeTypeOf("number");
    }
  });

  it("a cancelling run only moves to a terminal status", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await setStatus(env.DB, run.id, "cancelling");
    expect(await setStatus(env.DB, run.id, "transferring")).toBe(false);
    expect(await setStatus(env.DB, run.id, "cancelled")).toBe(true);
    expect((await getRun(env.DB, run.id))?.status).toBe("cancelled");
  });

  it("with unlessCancelling, a cancelling run refuses even a terminal status (the cancel wins)", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    await setStatus(env.DB, run.id, "transferring");
    expect(await setStatus(env.DB, run.id, "finalizing", undefined, { unlessCancelling: true })).toBe(true);
    await setStatus(env.DB, run.id, "cancelling");
    expect(await setStatus(env.DB, run.id, "succeeded", undefined, { unlessCancelling: true })).toBe(false);
    expect(await setStatus(env.DB, run.id, "failed", "x", { unlessCancelling: true })).toBe(false);
    expect((await getRun(env.DB, run.id))?.status).toBe("cancelling");
    expect(await setStatus(env.DB, run.id, "cancelled")).toBe(true);
  });

  it("(fewer D1 writes, Task 5, Ruling 9) queued or scanning → planning credits bytes_unchanged to bytes_done in the same statement; a repeated planning, and every other move, credits nothing; a run cancelled while scanning keeps 0", async () => {
    const bytesDone = async (id: string) => (await getRun(env.DB, id))!.bytesDone;
    const settledRun = async (from: "queued" | "scanning") => {
      const run = await createRun(env.DB, await createJob(), ACTOR);
      if (from === "scanning") expect(await setStatus(env.DB, run.id, "scanning")).toBe(true);
      await env.DB.prepare("UPDATE runs SET bytes_total = 100, bytes_unchanged = 70 WHERE id = ?").bind(run.id).run();
      return run.id;
    };
    for (const from of ["queued", "scanning"] as const) {
      const id = await settledRun(from);
      expect(await bytesDone(id), from).toBe(0);
      expect(await setStatus(env.DB, id, "planning")).toBe(true);
      expect(await bytesDone(id), from).toBe(70);
      // A continuation resuming in the plan phase runs plan-start again: planning → planning.
      expect(await setStatus(env.DB, id, "planning")).toBe(true);
      expect(await bytesDone(id), from).toBe(70);
      for (const next of ["transferring", "finalizing", "succeeded"] as const) {
        expect(await setStatus(env.DB, id, next)).toBe(true);
        expect(await bytesDone(id), `${from} → ${next}`).toBe(70);
      }
    }
    // Scanning straight to transferring (no plan-start) credits nothing either.
    const skipped = await settledRun("scanning");
    expect(await setStatus(env.DB, skipped, "transferring")).toBe(true);
    expect(await bytesDone(skipped)).toBe(0);
    await setStatus(env.DB, skipped, "succeeded");
    // A run cancelled while scanning: 0, as today.
    const cancelled = await settledRun("scanning");
    await env.DB.prepare("UPDATE runs SET status = 'cancelling' WHERE id = ?").bind(cancelled).run();
    expect(await setStatus(env.DB, cancelled, "cancelled")).toBe(true);
    expect(await bytesDone(cancelled)).toBe(0);
  });

  it("addStats increments atomically under parallel calls", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await Promise.all([
      addStats(env.DB, run.id, { filesDone: 1, bytesDone: 10 }),
      addStats(env.DB, run.id, { filesDone: 1, bytesDone: 32, filesFailed: 1 }),
      addStats(env.DB, run.id, { filesSkipped: 2 }),
    ]);
    expect(await getRun(env.DB, run.id)).toMatchObject({
      filesDone: 2,
      bytesDone: 42,
      filesFailed: 1,
      filesSkipped: 2,
      filesTotal: 0,
    });
    await expect(addStats(env.DB, run.id, { bytesDone: 1.5 })).rejects.toThrow(RangeError);
  });

  it("addStats refuses negative deltas and leaves finished runs alone", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    await expect(addStats(env.DB, run.id, { filesDone: 2, bytesDone: -1 })).rejects.toThrow(RangeError);
    expect((await getRun(env.DB, run.id))?.filesDone).toBe(0);
    expect(await addStats(env.DB, run.id, { filesDone: 1 })).toBe(true);
    await setStatus(env.DB, run.id, "succeeded");
    expect(await addStats(env.DB, run.id, { filesDone: 5, bytesDone: 50 })).toBe(false);
    expect(await getRun(env.DB, run.id)).toMatchObject({ filesDone: 1, bytesDone: 0 });
  });

  it("migration 0002 indexes run items by status and path", async () => {
    const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'run_items_status_path'")
      .first<{ sql: string }>();
    expect(row?.sql).toContain("run_items(run_id, status, path)");
  });
});

describe("run items", () => {
  const entry = (path: string, size = 1): Entry => ({ path, size, mtime: 1000, isDir: false, validator: `"${path}"` });

  it("upsertScanned stores files (not folders) once; nextItems and updateItem drive them", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await upsertScanned(env.DB, run.id, [entry("b.txt", 2), entry("a.txt", 1), { ...entry("dir"), isDir: true }]);
    await upsertScanned(env.DB, run.id, [entry("a.txt", 5)]);
    const pending = await nextItems(env.DB, run.id, { status: "pending" }, 10);
    expect(pending.map((i) => [i.path, i.size])).toEqual([
      ["a.txt", 5],
      ["b.txt", 2],
    ]);
    expect(pending[0]).toMatchObject({ runId: run.id, action: "pending", validator: '"a.txt"', attempts: 0 });

    expect(await updateItem(env.DB, run.id, "a.txt", { action: "copy", status: "done", partsDone: 1, dstPath: "x" })).toBe(
      true,
    );
    expect(await updateItem(env.DB, run.id, "missing", { status: "done" })).toBe(false);
    expect((await nextItems(env.DB, run.id, { status: "pending" }, 10)).map((i) => i.path)).toEqual(["b.txt"]);
    expect((await nextItems(env.DB, run.id, { action: "copy", status: ["done", "failed"] }, 10))[0]).toMatchObject({
      path: "a.txt",
      dstPath: "x",
      partsDone: 1,
    });
  });

  it("GET /api/runs/:id/items pages at most 200 items and filters by status", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    const entries = Array.from({ length: 250 }, (_, i) => entry(`f/${String(i).padStart(3, "0")}.bin`));
    await upsertScanned(env.DB, run.id, entries);
    await updateItem(env.DB, run.id, "f/007.bin", { status: "failed", error: "source_changed" });

    const first = await api<{ items: ItemView[]; cursor?: string }>("GET", `/api/runs/${run.id}/items`);
    expect(first.status, first.text).toBe(200);
    expect(first.json.items).toHaveLength(200);
    expect(first.json.items[0]).toEqual({
      path: "f/000.bin",
      size: 1,
      mtime: 1000,
      action: "pending",
      status: "pending",
      dstPath: null,
      partsTotal: 0,
      partsDone: 0,
      error: null,
      attempts: 0,
    });
    expect(first.json.cursor).toBeTypeOf("string");
    const second = await api<{ items: ItemView[]; cursor?: string }>(
      "GET",
      `/api/runs/${run.id}/items?cursor=${encodeURIComponent(first.json.cursor!)}`,
    );
    expect(second.json.items).toHaveLength(50);
    expect(second.json.items[0]!.path).toBe("f/200.bin");
    expect(second.json.cursor).toBeUndefined();

    const failed = await api<{ items: ItemView[] }>("GET", `/api/runs/${run.id}/items?status=failed`);
    expect(failed.json.items.map((i) => i.path)).toEqual(["f/007.bin"]);
    expect((await api<ApiError>("GET", `/api/runs/${run.id}/items?status=bogus`)).status).toBe(400);
    expect((await api<ApiError>("GET", `/api/runs/${run.id}/items?cursor=%%%`)).status).toBe(400);
    expect((await api<ApiError>("GET", `/api/runs/${crypto.randomUUID()}/items`)).status).toBe(404);
  });

  it("listItems pages by path", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await upsertScanned(env.DB, run.id, [entry("c"), entry("a"), entry("b")]);
    const page = await listItems(env.DB, run.id, { limit: 2 });
    expect(page.items.map((i) => i.path)).toEqual(["a", "b"]);
    expect(page.cursor).toBe("b");
    const rest = await listItems(env.DB, run.id, { cursor: "b", limit: 2 });
    expect(rest.items.map((i) => i.path)).toEqual(["c"]);
    expect(rest.cursor).toBeUndefined();
  });

  it("items?action=delete returns only delete items; action=purge → 400 invalid_action", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    await upsertScanned(env.DB, run.id, ["a", "b", "c", "d", "e"].map((p) => entry(p)));
    await updateItem(env.DB, run.id, "a", { action: "copy", status: "done" });
    await updateItem(env.DB, run.id, "b", { action: "delete", status: "done" });
    await updateItem(env.DB, run.id, "c", { action: "skip", status: "skipped" });
    await updateItem(env.DB, run.id, "d", { action: "delete", status: "failed", error: "x" });

    const items = (q: string) => api<{ items: ItemView[] }>("GET", `/api/runs/${run.id}/items?${q}`);
    const deletes = await items("action=delete");
    expect(deletes.status, deletes.text).toBe(200);
    expect(deletes.json.items.map((i) => [i.path, i.action, i.status])).toEqual([
      ["b", "delete", "done"],
      ["d", "delete", "failed"],
    ]);
    expect((await items("action=copy")).json.items.map((i) => i.path)).toEqual(["a"]);
    expect((await items("action=skip")).json.items.map((i) => i.path)).toEqual(["c"]);
    expect((await items("action=pending")).json.items.map((i) => i.path)).toEqual(["e"]);
    // Combined with status, and an empty value means no filter.
    expect((await items("action=delete&status=failed")).json.items.map((i) => i.path)).toEqual(["d"]);
    expect((await items("action=")).json.items.map((i) => i.path)).toEqual(["a", "b", "c", "d", "e"]);

    const bad = await api<ApiError>("GET", `/api/runs/${run.id}/items?action=purge`);
    expect(bad.status, bad.text).toBe(400);
    expect(bad.json.error).toEqual({ code: "invalid_action", message: "action must be one of pending, copy, skip, delete, verify" });
    // A transfer run has no verify items.
    expect((await items("action=verify")).json.items).toEqual([]);
  });

  it("(fewer D1 writes, Task 10) a run whose scan settled files lists only its other items, with every filter: unchanged files are counted, never listed", async () => {
    const jobId = await createJob();
    const run = await createRun(env.DB, jobId, ACTOR);
    // Three unchanged files backed up by an earlier run: the scan marks their entries and counts them.
    await env.DB.batch(
      ["u1", "u2", "u3"].map((p) =>
        env.DB.prepare(
          `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id)
           VALUES (?, ?, 1, 1000, NULL, ?, 1, 'earlier', NULL)`,
        ).bind(jobId, p, `out/${p}`),
      ),
    );
    for (const g of markSeenStmts(env.DB, run.id, jobId, ["u1", "u2", "u3"])) await env.DB.batch(g.stmts);
    await upsertScanned(env.DB, run.id, ["a", "b", "c", "d", "e"].map((p) => entry(p)));
    await updateItem(env.DB, run.id, "a", { action: "copy", status: "done" });
    await updateItem(env.DB, run.id, "b", { action: "delete", status: "done" });
    await updateItem(env.DB, run.id, "c", { action: "skip", status: "skipped", error: "a link" });
    await updateItem(env.DB, run.id, "d", { action: "copy", status: "failed", error: "x" });

    const shown = await api<Record<string, unknown>>("GET", `/api/runs/${run.id}`);
    expect(shown.json).toMatchObject({ filesUnchanged: 3, mirrorState: null });
    const items = async (q: string) => {
      const r = await api<{ items: ItemView[] }>("GET", `/api/runs/${run.id}/items${q === "" ? "" : `?${q}`}`);
      expect(r.status, r.text).toBe(200);
      return r.json.items.map((i) => i.path);
    };
    expect(await items("")).toEqual(["a", "b", "c", "d", "e"]);
    expect(await items("status=skipped")).toEqual(["c"]);
    expect(await items("status=failed")).toEqual(["d"]);
    expect(await items("status=done")).toEqual(["a", "b"]);
    expect(await items("status=pending")).toEqual(["e"]);
    expect(await items("action=skip")).toEqual(["c"]);
    expect(await items("action=delete")).toEqual(["b"]);
    expect(await items("action=copy")).toEqual(["a", "d"]);
    expect(await items("action=skip&status=skipped")).toEqual(["c"]);
  });

  it("(history trim) a trimmed run lists its failed files and Deletions as before; unreached and unchanged files are gone, and a cursor on one of them is 400 invalid_cursor", async () => {
    const jobId = await createJob();
    const runs: string[] = []; // oldest first: ranks 3, 2, 1
    for (let i = 0; i < KEEP_FULL_RUNS + 1; i++) {
      // Finished at once: a job has at most one active run. The items are written below (the
      // item writers do not look at the run's status).
      const run = await createRun(env.DB, jobId, ACTOR);
      expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
      await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?")
        .bind(Date.now() - 3_600_000 + i * 60_000, run.id)
        .run();
      runs.push(run.id);
    }
    const old = runs[0]!;
    const newest = runs[KEEP_FULL_RUNS]!;
    await upsertScanned(
      env.DB,
      old,
      ["a-unreached-1", "a-unreached-2", "b-copied", "c-refused", "d-unchanged", "e-left", "f-deleted"].map((p) => entry(p)),
    );
    await updateItem(env.DB, old, "b-copied", { action: "copy", status: "done" });
    await updateItem(env.DB, old, "c-refused", { action: "copy", status: "failed", error: "x" });
    await updateItem(env.DB, old, "d-unchanged", { action: "skip", status: "skipped" });
    await updateItem(env.DB, old, "e-left", { action: "delete", status: "skipped", error: "not deleted: too many" });
    await updateItem(env.DB, old, "f-deleted", { action: "delete", status: "done" });
    // The unreached files of the newest run and of the one at the boundary (rank KEEP_FULL_RUNS)
    // stay listed: ranks 1 and 2 are whole.
    const second = runs[1]!; // rank KEEP_FULL_RUNS
    await upsertScanned(env.DB, newest, [entry("z-unreached")]);
    await upsertScanned(env.DB, second, [entry("y-unreached")]);

    type Page = { items: ItemView[]; cursor?: string };
    const items = (runId: string, q: string) => api<Page>("GET", `/api/runs/${runId}/items?${q}`);
    const paths = async (runId: string, q: string) => (await items(runId, q)).json.items.map((i) => i.path);

    const failedBefore = await items(old, "status=failed");
    expect(failedBefore.json.items.map((i) => i.path)).toEqual(["c-refused"]);
    const leftBefore = await items(old, "action=delete&status=skipped");
    expect(leftBefore.json.items.map((i) => i.path)).toEqual(["e-left"]);
    // A cursor that names an unreached file (the first of two, so the page has a cursor).
    const unreached = await items(old, "status=pending&limit=1");
    expect(unreached.json.items.map((i) => i.path)).toEqual(["a-unreached-1"]);
    const droppedCursor = unreached.json.cursor!;
    expect(droppedCursor).toMatch(/^[0-9]{1,16}$/);
    expect((await items(old, `cursor=${droppedCursor}`)).status).toBe(200);

    // Chunks until the cleanup has nothing left (other tests' history in this file goes too).
    for (let n = 0; ; n++) {
      const r = await pruneChunk(env.DB, Date.now());
      if (r.items + r.trimmed + r.queue + r.findings + r.runs + r.audit === 0) break;
      if (n > 500) throw new Error("retention did not finish");
    }

    expect((await api<Record<string, unknown>>("GET", `/api/runs/${old}`)).json.itemsTrimmed).toBe(true);
    expect((await items(old, "status=failed")).json).toEqual(failedBefore.json);
    expect((await items(old, "action=delete&status=skipped")).json).toEqual(leftBefore.json);
    expect(await paths(old, "status=pending")).toEqual([]);
    expect(await paths(old, "action=skip")).toEqual([]);
    expect(await paths(old, "")).toEqual(["b-copied", "c-refused", "e-left", "f-deleted"]);
    const refused = await api<ApiError>("GET", `/api/runs/${old}/items?cursor=${droppedCursor}`);
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json.error.code).toBe("invalid_cursor");

    expect((await api<Record<string, unknown>>("GET", `/api/runs/${newest}`)).json.itemsTrimmed).toBe(false);
    expect(await paths(newest, "status=pending")).toEqual(["z-unreached"]);
    expect((await api<Record<string, unknown>>("GET", `/api/runs/${second}`)).json.itemsTrimmed).toBe(false);
    expect(await paths(second, "status=pending")).toEqual(["y-unreached"]);
  });
});

describe("verify runs and the job's latest transfer run (Plan 3D)", () => {
  it("a verify run that finished after a too_many run does not cancel the approval: the approved run is still created", async () => {
    const jobId = await createJob();
    const tooMany = await createRun(env.DB, jobId, ACTOR);
    expect(await setStatus(env.DB, tooMany.id, "succeeded")).toBe(true);
    await env.DB.prepare("UPDATE runs SET mirror_state = 'skipped:too_many', mirror_pending = 4 WHERE id = ?")
      .bind(tooMany.id)
      .run();
    const verify = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "quick", versions: false } });
    expect(await setStatus(env.DB, verify.id, "succeeded")).toBe(true);
    // The verify run is unambiguously the newest finished run of the job.
    await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(tooMany.createdAt + 60_000, verify.id).run();

    const approved = await createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true, approvedCount: 4 });
    expect(approved).toMatchObject({ kind: "transfer", status: "queued", allowLargeDelete: true, allowDeleteMax: 4 });
  });

  it("listRuns(job, n, 'transfer') leaves verify runs out", async () => {
    const jobId = await createJob();
    const first = await createRun(env.DB, jobId, ACTOR);
    await setStatus(env.DB, first.id, "succeeded");
    const verify = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "full", versions: true } });
    await setStatus(env.DB, verify.id, "succeeded");
    const last = await createRun(env.DB, jobId, ACTOR);
    // Distinct times, newest last, so the order is not left to the insertion order alone.
    for (const [i, id] of [first.id, verify.id, last.id].entries()) {
      await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(first.createdAt + i * 1_000, id).run();
    }

    expect((await listRuns(env.DB, jobId, 10, "transfer")).map((r) => r.id)).toEqual([last.id, first.id]);
    expect((await listRuns(env.DB, jobId, 10, "verify")).map((r) => r.id)).toEqual([verify.id]);
    expect((await listRuns(env.DB, jobId, 10)).map((r) => r.id)).toEqual([last.id, verify.id, first.id]);
    expect((await listRuns(env.DB, jobId, 1, "transfer")).map((r) => r.id)).toEqual([last.id]);
    const everyVerify = await listRuns(env.DB, null, 200, "verify");
    expect(everyVerify.map((r) => r.id)).toContain(verify.id);
    expect(everyVerify.every((r) => r.kind === "verify")).toBe(true);
  });
});

describe("run items cursor: a row id (decision 19)", () => {
  const entry = (path: string): Entry => ({ path, size: 1, mtime: 1000, isDir: false, validator: null });

  /** The old cursor format: the last path, base64url (UTF-8). */
  const base64url = (path: string) => {
    let bin = "";
    for (const b of new TextEncoder().encode(path)) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  const rowIdOf = async (runId: string, path: string): Promise<number> =>
    (await env.DB.prepare("SELECT rowid AS id FROM run_items WHERE run_id = ? AND path = ?").bind(runId, path).first<{
      id: number;
    }>())!.id;

  type Page = { items: ItemView[]; cursor?: string };
  const page = (runId: string, q = "") => api<Page>("GET", `/api/runs/${runId}/items${q === "" ? "" : `?${q}`}`);

  /** Every page of `q`, following the cursors; returns the paths in order and the cursors seen. */
  async function walk(runId: string, q: string): Promise<{ paths: string[]; cursors: string[] }> {
    const paths: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 100; n++) {
      const res = await page(runId, [q, cursor === undefined ? "" : `cursor=${cursor}`].filter((x) => x !== "").join("&"));
      expect(res.status, res.text).toBe(200);
      paths.push(...res.json.items.map((i) => i.path));
      if (res.json.cursor === undefined) return { paths, cursors };
      cursors.push(res.json.cursor);
      cursor = res.json.cursor;
    }
    throw new Error("paging did not end");
  }

  it("listItemsPage pages by path and its cursor is the last item's row id; the id of another run's row, or of no row, answers null", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const other = await createRun(env.DB, await createJob(), ACTOR);
    await upsertScanned(env.DB, run.id, [entry("c"), entry("a"), entry("b")]); // row ids: c < a < b
    await upsertScanned(env.DB, other.id, [entry("z")]);

    const first = await listItemsPage(env.DB, run.id, { limit: 2 });
    expect(first!.items.map((i) => i.path)).toEqual(["a", "b"]);
    expect(first!.nextId).toBe(await rowIdOf(run.id, "b"));
    expect(first!.items[0]).not.toHaveProperty("row_id");
    const rest = await listItemsPage(env.DB, run.id, { limit: 2, afterId: first!.nextId! });
    expect(rest!.items.map((i) => i.path)).toEqual(["c"]);
    expect(rest!.nextId).toBeUndefined();
    // After "c" (the lowest row id but the last path): nothing follows.
    expect((await listItemsPage(env.DB, run.id, { limit: 2, afterId: await rowIdOf(run.id, "c") }))!.items).toEqual([]);

    expect(await listItemsPage(env.DB, run.id, { limit: 2, afterId: await rowIdOf(other.id, "z") })).toBeNull();
    expect(await listItemsPage(env.DB, run.id, { limit: 2, afterId: 2 ** 40 })).toBeNull();
    await expect(listItemsPage(env.DB, run.id, { limit: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it("GET /api/runs/:id/items answers a cursor of decimal digits that does not decode (base64url) to a path", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    await upsertScanned(env.DB, run.id, Array.from({ length: 250 }, (_, i) => entry(`f/${String(i).padStart(3, "0")}.bin`)));

    const first = await page(run.id);
    expect(first.status, first.text).toBe(200);
    expect(first.json.items.at(-1)!.path).toBe("f/199.bin");
    const cursor = first.json.cursor!;
    expect(cursor).toMatch(/^[0-9]{1,16}$/);
    expect(cursor).toBe(String(await rowIdOf(run.id, "f/199.bin")));
    expect(cursor).not.toBe(base64url("f/199.bin"));
    expect(cursor).not.toContain("199.bin");

    const second = await page(run.id, `cursor=${cursor}`);
    expect(second.json.items.map((i) => i.path)).toEqual(
      Array.from({ length: 50 }, (_, i) => `f/${String(200 + i).padStart(3, "0")}.bin`),
    );
    expect(second.json.cursor).toBeUndefined();
  });

  it("an old-format cursor (base64url of a path), another run's cursor and a cursor whose row was deleted → 400 invalid_cursor", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const other = await createRun(env.DB, await createJob(), ACTOR);
    await upsertScanned(env.DB, run.id, ["a", "b", "c", "d"].map(entry));
    await upsertScanned(env.DB, other.id, ["a", "b", "c", "d"].map(entry));
    const otherCursor = (await page(other.id, "limit=2")).json.cursor!;
    const ownCursor = (await page(run.id, "limit=2")).json.cursor!;
    expect(otherCursor).not.toBe(ownCursor);

    const refused = async (cursor: string) => {
      const res = await api<ApiError>("GET", `/api/runs/${run.id}/items?cursor=${encodeURIComponent(cursor)}`);
      expect(res.status, `${cursor}: ${res.text}`).toBe(400);
      expect(res.json.error.code).toBe("invalid_cursor");
    };
    await refused(base64url("b")); // "Yg"
    await refused(base64url("a/very/long/path.txt"));
    await refused(otherCursor);
    await refused("abc");
    await refused("-1");
    await refused("+5");
    await refused("1.5");
    await refused("12345678901234567"); // 17 digits
    await refused("9999999999999999"); // 16 digits, above the largest safe integer
    await refused(String(2 ** 40)); // no such row

    // The row the cursor names was deleted (a pruned run's items).
    expect((await page(run.id, `cursor=${ownCursor}`)).status).toBe(200);
    await env.DB.prepare("DELETE FROM run_items WHERE run_id = ? AND path = 'b'").bind(run.id).run();
    await refused(ownCursor);
    // An empty cursor is the first page.
    expect((await page(run.id, "cursor=")).json.items.map((i) => i.path)).toEqual(["a", "c", "d"]);
  });

  it("a run with a 4,000-character path pages past it (no cursor cap is hit)", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const long = `b/${"x".repeat(3_998)}`;
    expect(long).toHaveLength(4_000);
    await upsertScanned(env.DB, run.id, [entry("a"), entry(long), entry("c")]);

    const { paths, cursors } = await walk(run.id, "limit=1");
    expect(paths).toEqual(["a", long, "c"]);
    expect(cursors).toHaveLength(2);
    for (const c of cursors) expect(c).toMatch(/^[0-9]{1,16}$/);
  });

  it("the status and action filters page with the row-id cursor as they did with the path cursor", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const names = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    await upsertScanned(env.DB, run.id, [...names].reverse().map(entry)); // row ids against path order
    for (const [i, path] of names.entries()) {
      if (i % 3 === 0) await updateItem(env.DB, run.id, path, { action: "delete", status: i % 2 === 0 ? "skipped" : "done" });
      else if (i % 3 === 1) await updateItem(env.DB, run.id, path, { action: "copy", status: "failed", error: "x" });
    }
    const expected = (pred: (i: number) => boolean) => names.filter((_, i) => pred(i));

    expect((await walk(run.id, "status=failed&limit=2")).paths).toEqual(expected((i) => i % 3 === 1));
    expect((await walk(run.id, "action=delete&limit=2")).paths).toEqual(expected((i) => i % 3 === 0));
    expect((await walk(run.id, "action=delete&status=skipped&limit=1")).paths).toEqual(
      expected((i) => i % 3 === 0 && i % 2 === 0),
    );
    expect((await walk(run.id, "status=pending&limit=3")).paths).toEqual(expected((i) => i % 3 === 2));
    // A cursor taken from one filter continues by path under another: the row only gives the path.
    const deletes = await page(run.id, "action=delete&limit=1");
    const after = await page(run.id, `status=failed&cursor=${deletes.json.cursor!}`);
    expect(after.json.items.map((i) => i.path)).toEqual(expected((i) => i % 3 === 1));
  });
});

// ----------------------------------------------------------------- Plan 3D: verify runs

describe("verify runs in the runs API (Plan 3D)", () => {
  type Finding = { path: string; versionAt: number; size: number; code: string };
  type FindingItem = {
    path: string;
    size: number;
    mtime: null;
    action: string;
    status: string;
    dstPath: null;
    partsTotal: number;
    partsDone: number;
    error: string;
    attempts: number;
    versionAt: number;
  };
  type Page = { items: FindingItem[]; cursor?: string };

  async function verifyRunWith(findings: readonly Finding[]): Promise<string> {
    const run = await createRun(env.DB, await createJob(), ACTOR, "manual", { verify: { mode: "full", versions: true } });
    for (const f of findings) {
      await env.DB.prepare("INSERT INTO verify_findings (run_id, path, version_at, size, code) VALUES (?, ?, ?, ?, ?)")
        .bind(run.id, f.path, f.versionAt, f.size, f.code)
        .run();
    }
    return run.id;
  }

  const findingRowId = async (runId: string, path: string): Promise<number> =>
    (await env.DB.prepare("SELECT rowid AS id FROM verify_findings WHERE run_id = ? AND path = ?").bind(runId, path).first<{
      id: number;
    }>())!.id;

  const page = (runId: string, q = "") => api<Page>("GET", `/api/runs/${runId}/items${q === "" ? "" : `?${q}`}`);

  async function walk(runId: string, q: string): Promise<{ paths: string[]; cursors: string[] }> {
    const paths: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    for (let n = 0; n < 100; n++) {
      const res = await page(runId, [q, cursor === undefined ? "" : `cursor=${cursor}`].filter((x) => x !== "").join("&"));
      expect(res.status, res.text).toBe(200);
      paths.push(...res.json.items.map((i) => i.path));
      if (res.json.cursor === undefined) return { paths, cursors };
      cursors.push(res.json.cursor);
      cursor = res.json.cursor;
    }
    throw new Error("paging did not end");
  }

  // Inserted out of path order: findings page by row id (the order they were found).
  const FINDINGS: readonly Finding[] = [
    { path: "z/last.bin", versionAt: 0, size: 10, code: "corrupt" },
    { path: "a/first.txt", versionAt: 0, size: 20, code: "missing" },
    { path: "m/mid.txt", versionAt: 1_700_000_000_000, size: 30, code: "unreadable" },
    { path: "b/two.txt", versionAt: 0, size: 40, code: "too_large" },
    { path: "c/three.txt", versionAt: 0, size: 50, code: "wrong_key" },
  ];

  it("items of a verify run are its findings with the fixed sentence per code, paged, filterable by status", async () => {
    const runId = await verifyRunWith(FINDINGS);
    const all = await page(runId);
    expect(all.status, all.text).toBe(200);
    expect(all.json.cursor).toBeUndefined();
    expect(all.json.items[0]).toEqual({
      path: "z/last.bin",
      size: 10,
      mtime: null,
      action: "verify",
      status: "failed",
      dstPath: null,
      partsTotal: 0,
      partsDone: 0,
      error: FINDING_TEXT.corrupt,
      attempts: 0,
      versionAt: 0,
    });
    expect(all.json.items.map((i) => [i.path, i.status, i.error, i.versionAt])).toEqual([
      ["z/last.bin", "failed", "damaged: its content failed the check", 0],
      ["a/first.txt", "failed", "missing at the destination", 0],
      ["m/mid.txt", "skipped", "not verified: the file could not be read", 1_700_000_000_000],
      ["b/two.txt", "skipped", "not verified: too large for this storage", 0],
      ["c/three.txt", "failed", "encrypted under another master key", 0],
    ]);

    // Paged: limit 2 gives three pages, the cursor of each the last item's row id.
    const { paths, cursors } = await walk(runId, "limit=2");
    expect(paths).toEqual(FINDINGS.map((f) => f.path));
    expect(cursors).toEqual([String(await findingRowId(runId, "a/first.txt")), String(await findingRowId(runId, "b/two.txt"))]);

    // status=failed: the damaged ones; status=skipped: the ones not verified; any other: none.
    expect((await walk(runId, "status=failed&limit=1")).paths).toEqual(["z/last.bin", "a/first.txt", "c/three.txt"]);
    expect((await walk(runId, "status=skipped")).paths).toEqual(["m/mid.txt", "b/two.txt"]);
    for (const status of ["pending", "active", "done"]) expect((await page(runId, `status=${status}`)).json.items).toEqual([]);
    // action: verify (or none) lists them; a transfer action lists nothing.
    expect((await page(runId, "action=verify")).json.items).toHaveLength(5);
    for (const action of ["pending", "copy", "skip", "delete"]) expect((await page(runId, `action=${action}`)).json.items).toEqual([]);
    expect((await page(runId, "action=verify&status=skipped")).json.items.map((i) => i.path)).toEqual(["m/mid.txt", "b/two.txt"]);
  });

  it("the items cursor of a verify run is a row id; letters, a sign or 17 digits → 400 invalid_cursor", async () => {
    const runId = await verifyRunWith(FINDINGS);
    const other = await verifyRunWith(FINDINGS.slice(0, 2));
    const first = await page(runId, "limit=2");
    const cursor = first.json.cursor!;
    expect(cursor).toMatch(/^[0-9]{1,16}$/);
    expect(cursor).toBe(String(await findingRowId(runId, "a/first.txt")));
    expect((await page(runId, `cursor=${cursor}&limit=2`)).json.items.map((i) => i.path)).toEqual(["m/mid.txt", "b/two.txt"]);

    const refused = async (c: string) => {
      const res = await api<ApiError>("GET", `/api/runs/${runId}/items?cursor=${encodeURIComponent(c)}`);
      expect(res.status, `${c}: ${res.text}`).toBe(400);
      expect(res.json.error.code).toBe("invalid_cursor");
    };
    await refused("abc");
    await refused("1a");
    await refused("-1");
    await refused("+5");
    await refused("1.5");
    await refused("12345678901234567"); // 17 digits
    await refused("9999999999999999"); // above the largest safe integer
    await refused(String(await findingRowId(other, "a/first.txt"))); // another run's finding
    await refused(String(2 ** 40)); // no such row
    // An empty cursor is the first page.
    expect((await page(runId, "cursor=")).json.items).toHaveLength(5);
  });

  it("a transfer run's items still page with the row-id cursor of Task 1 after the route learned about verify runs", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    const entry = (path: string): Entry => ({ path, size: 1, mtime: 1000, isDir: false, validator: null });
    await upsertScanned(env.DB, run.id, ["c", "a", "d", "b"].map(entry));
    const first = await api<{ items: ItemView[]; cursor?: string }>("GET", `/api/runs/${run.id}/items?limit=2`);
    expect(first.status, first.text).toBe(200);
    expect(first.json.items.map((i) => i.path)).toEqual(["a", "b"]);
    expect(first.json.items[0]).not.toHaveProperty("versionAt");
    const rowOfB = await env.DB.prepare("SELECT rowid AS id FROM run_items WHERE run_id = ? AND path = 'b'").bind(run.id).first<{ id: number }>();
    expect(first.json.cursor).toBe(String(rowOfB!.id));
    const rest = await api<{ items: ItemView[]; cursor?: string }>("GET", `/api/runs/${run.id}/items?limit=2&cursor=${first.json.cursor!}`);
    expect(rest.json.items.map((i) => i.path)).toEqual(["c", "d"]);
    expect(rest.json.cursor).toBeUndefined();
    // The transfer side still refuses what it refused: letters, and a row of no item of this run.
    for (const c of ["abc", String(2 ** 40)]) {
      const bad = await api<ApiError>("GET", `/api/runs/${run.id}/items?cursor=${c}`);
      expect(bad.status, `${c}: ${bad.text}`).toBe(400);
      expect(bad.json.error.code).toBe("invalid_cursor");
    }
  });

  it("GET /api/runs?kind=verify lists only verify runs; the view has kind and verifyMode and no verifyState", async () => {
    const jobId = await createJob();
    const transfer = await createRun(env.DB, jobId, ACTOR);
    await setStatus(env.DB, transfer.id, "succeeded");
    const verify = await createRun(env.DB, jobId, ACTOR, "manual", { verify: { mode: "quick", versions: false } });

    const verifies = await api<Record<string, unknown>[]>("GET", `/api/runs?jobId=${jobId}&kind=verify`);
    expect(verifies.status, verifies.text).toBe(200);
    expect(verifies.json.map((r) => r.id)).toEqual([verify.id]);
    expect(verifies.json[0]).toMatchObject({ kind: "verify", verifyMode: "quick" });
    expect(verifies.json[0]).not.toHaveProperty("verifyState");
    expect(verifies.text).not.toContain("verifyState");

    const transfers = await api<Record<string, unknown>[]>("GET", `/api/runs?jobId=${jobId}&kind=transfer`);
    expect(transfers.json.map((r) => r.id)).toEqual([transfer.id]);
    expect(transfers.json[0]).toMatchObject({ kind: "transfer", verifyMode: null });

    expect((await api<unknown[]>("GET", `/api/runs?jobId=${jobId}`)).json).toHaveLength(2);
    expect((await api<unknown[]>("GET", `/api/runs?jobId=${jobId}&kind=`)).json).toHaveLength(2);
    // Across jobs too.
    const everyVerify = await api<Record<string, unknown>[]>("GET", "/api/runs?kind=verify&limit=200");
    expect(everyVerify.json.every((r) => r.kind === "verify")).toBe(true);

    for (const kind of ["audit", "VERIFY", "transfer,verify"]) {
      const bad = await api<ApiError>("GET", `/api/runs?kind=${encodeURIComponent(kind)}`);
      expect(bad.status, `${kind}: ${bad.text}`).toBe(400);
      expect(bad.json.error).toEqual({ code: "invalid_kind", message: "kind must be one of transfer, verify" });
    }
  });
});
