// The plan phase of a whole run onto a destination that already holds the job's files (plan
// 2026-11-23 "transfer speed", Task 8, built as Task 4 of the speed plan of 2026-12-18): each
// destination folder is listed once instead of one `dst.stat` per file. A file of its own, so its
// blocks do not meet the ones other branches add to transfer-run.test.ts.
//
// Runs are started with "Run now" and driven to the end with `introspectWorkflow` (sleeps and
// retry delays disabled), as in transfer-run.test.ts. Every S3 object here is under the bucket
// BUCKET of the routed fake (reset in afterAll).
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { countEntries } from "../../../src/db/index-entries.js";
import { getRun, type Run } from "../../../src/db/runs.js";
import { __testing } from "../../../src/workflows/transfer-run.js";
import { api } from "../api/jobs-helpers.js";

const BUCKET = "t13-plan-listing";
const S3 = "https://s3.fake.test";
const LONG = { timeout: 300_000 };

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

async function control(name: string, body: unknown): Promise<void> {
  const r = await fetch(`${S3}/${name}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  const status = r.status;
  await r.body?.cancel();
  expect(status).toBe(204);
}

afterEach(() => __testing.reset());

afterAll(async () => {
  await control("__reset", { pathPrefix: `/${BUCKET}/` });
});

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

interface S3Side {
  id: string;
  /** "/<bucket>/<prefix>/<rel>", as the control endpoints name it. */
  controlPath(rel: string): string;
}

/** An S3 remote under a fresh prefix of BUCKET, created through the API. */
async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t13-AK",
    secretAccessKey: "t13-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: true,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique("t13 s3"), type: "s3", config });
  expect(res.status, res.text).toBe(201);
  return { id: res.json.id, controlPath: (rel) => `/${BUCKET}/${prefix}/${rel}` };
}

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", { name: unique("t13 job"), kind: "backup", concurrency: 2, ...fields });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

interface Finished {
  runId: string;
  run: Run;
  outputs: { status: string; continuedAs?: string }[];
}

/** The instance's output, copied: the RPC result it came in is disposed (workerd warns otherwise). */
async function outputOf(instance: { getOutput(): Promise<unknown> }): Promise<Finished["outputs"][number]> {
  const raw = (await instance.getOutput()) as Finished["outputs"][number];
  const out = { ...raw };
  const dispose = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (dispose !== undefined) (raw as unknown as Record<symbol, (() => void) | undefined>)[dispose]?.();
  return out;
}

/** "Run now" on `jobId`, then waits for every Workflow instance of the run to complete. */
async function runJob(jobId: string): Promise<Finished> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(res.status, res.text).toBe(202);
    const runId = res.json.runId;
    const outputs: Finished["outputs"] = [];
    for (let n = 0; ; n++) {
      const instance = (await intro.get())[n];
      expect(instance, `instance ${n}`).toBeDefined();
      await instance!.waitForStatus("complete");
      const out = await outputOf(instance!);
      outputs.push(out);
      if (out.continuedAs === undefined) break;
    }
    const run = await getRun(env.DB, runId);
    expect(run).not.toBeNull();
    return { runId, run: run!, outputs };
  } finally {
    await intro.dispose();
  }
}

/** The count of `kind` in a step's timing string (`kind=count/total/longest`), 0 when absent. */
function countOf(t: string, kind: string): number {
  const part = t.split(";").find((p) => p.startsWith(`${kind}=`));
  return part === undefined ? 0 : Number(part.slice(kind.length + 1).split("/")[0]);
}

describe("(plan 2026-11-23 Task 8) the plan lists a destination folder once instead of one stat per file", () => {
  it("(11) 300 files in 20 folders already at the destination, no index: all adopted, none copied; the plan steps' dst.stat + dst.list under 100 in all (300 with a stat per file)", LONG, async () => {
    const rels = Array.from({ length: 300 }, (_, i) => `d${String(i % 20).padStart(2, "0")}/f${String(i).padStart(3, "0")}.txt`);
    const bytesOf = (i: number) => new Uint8Array([i % 251]);
    const src = await s3Side("pl-src");
    const dst = await s3Side("pl-dst");
    // The source first: the destination's copies are then not older than it (adoption's age check).
    for (const [side, base] of [
      [src, "in"],
      [dst, "out"],
    ] as const) {
      for (let i = 0; i < rels.length; i += 50) {
        await Promise.all(rels.slice(i, i + 50).map((rel, k) => control("__mutate", { path: side.controlPath(`${base}/${rel}`), bytes: b64(bytesOf(i + k)) })));
      }
    }
    // A new job onto the populated folder: its index is empty, so the plan adopts.
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "plain" });
    const plans: { name: string; t: string }[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      if (name.startsWith("plan:") && typeof result.t === "string") plans.push({ name, t: result.t });
    };

    const done = await runJob(job);
    expect(done.run.error, "the run's error").toBeNull();
    expect(done.run).toMatchObject({ status: "succeeded", filesTotal: 300, filesSkipped: 300, filesFailed: 0, bytesDone: 300 });
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND action = 'skip' AND status = 'skipped'")
      .bind(done.runId)
      .first<{ n: number }>();
    expect(row!.n).toBe(300);
    expect(await countEntries(env.DB, job)).toBe(300);

    expect(plans.length).toBeGreaterThan(0);
    // Every kind is in each line (nothing left out under `more=`), so the sums are whole.
    for (const p of plans) expect(p.t, p.name).not.toContain("more=");
    const stats = plans.reduce((n, p) => n + countOf(p.t, "dst.stat"), 0);
    const lists = plans.reduce((n, p) => n + countOf(p.t, "dst.list"), 0);
    expect(stats + lists).toBeLessThan(100);
    // One page (300 items): the root's listing, and per folder its first file's stat and one listing.
    expect({ stats, lists }).toEqual({ stats: 20, lists: 21 });
  });
});
