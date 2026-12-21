// The calls the SPA makes, end to end against the fakes: create two remotes, browse the source,
// preview a schedule, create an encrypt backup job, "Run now", poll the run until it is
// terminal (as the Run page does), then read it through the UI's own progress maths.
//
// Uses only the bucket "t16-ui" (each test under a fresh prefix) and resets only that.
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { progressView } from "../../web/src/progress.js";
import type { Run } from "../../web/src/run-types.js";
import { api } from "./api/jobs-helpers.js";

const S3 = "https://s3.fake.test";
const BUCKET = "t16-ui";
const LONG = { timeout: 120_000 };

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

async function control(name: string, body: unknown): Promise<void> {
  const res = await fetch(`${S3}/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
  const status = res.status;
  await res.body?.cancel();
  expect(status).toBe(204);
}

afterAll(async () => {
  await control("__reset", { pathPrefix: `/${BUCKET}/` });
});

async function s3Remote(prefix: string): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", {
    name: unique("t16 remote"),
    type: "s3",
    config: {
      endpoint: S3,
      region: "us-east-1",
      bucket: BUCKET,
      accessKeyId: "t16-AK",
      secretAccessKey: "t16-SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
    },
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

describe("the UI's API flow", () => {
  it("create remotes and an encrypt job, Run now, poll to the end: succeeded, 100 %, terminal", LONG, async () => {
    const srcPrefix = unique("src");
    for (const [name, text] of [
      ["in/a.txt", "alpha"],
      ["in/sub/b.txt", "bravo bravo"],
    ] as const) {
      await control("__mutate", { path: `/${BUCKET}/${srcPrefix}/${name}`, bytes: btoa(text) });
    }
    const src = await s3Remote(srcPrefix);
    const dst = await s3Remote(unique("dst"));

    // The folder picker's first request.
    const listing = await api<{ entries: { path: string; isDir: boolean }[] }>("POST", `/api/remotes/${src}/list`, { path: "" });
    expect(listing.status, listing.text).toBe(200);
    expect(listing.json.entries).toEqual([expect.objectContaining({ path: "in", isDir: true })]);

    // The schedule section's preview, then the save.
    const preview = await api<{ summary: string | null; tz: string; nextRuns: string[] }>("POST", "/api/schedule/preview", {
      cron: "0 2 * * *",
      tz: "Asia/Jakarta",
    });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.json.nextRuns).toHaveLength(3);

    const created = await api<{ id: string; nextRun: string | null }>("POST", "/api/jobs", {
      name: unique("t16 job"),
      srcRemoteId: src,
      srcPath: "in",
      dstRemoteId: dst,
      dstPath: "out",
      transform: "encrypt",
      kind: "backup",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      schedule: { cron: "0 2 * * *", tz: "Asia/Jakarta" },
      enabled: true,
    });
    expect(created.status, created.text).toBe(201);
    // Two requests apart, so the first preview run may have passed in between: membership, not index.
    expect(preview.json.nextRuns.slice(0, 2)).toContain(created.json.nextRun);
    const jobId = created.json.id;

    const intro = await introspectWorkflow(env.TRANSFER_RUN);
    try {
      await intro.modifyAll(async (m) => {
        await m.disableSleeps();
        await m.disableRetryDelays();
      });
      const started = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
      expect(started.status, started.text).toBe(202);
      const runId = started.json.runId;

      // Poll as the Run page does (without the 2 s wait) until the run is terminal.
      let run: Run | undefined;
      const deadline = Date.now() + 100_000;
      for (;;) {
        const res = await api<Run>("GET", `/api/runs/${runId}`);
        expect(res.status, res.text).toBe(200);
        run = res.json;
        if (progressView(run, Date.now()).terminal || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(run.status).toBe("succeeded");
      expect(run.filesTotal).toBe(2);
      expect(run.filesDone).toBe(2);
      expect(run.percent).toBe(100);
      const view = progressView(run, Date.now());
      expect(view.percent).toBe(100);
      expect(view.terminal).toBe(true);
      expect(view.etaText).toBeNull();
      expect(view.filesLine).toBe("2 / 2");

      // The failed-files table's request: none here.
      const failed = await api<{ items: unknown[] }>("GET", `/api/runs/${runId}/items?status=failed`);
      expect(failed.status).toBe(200);
      expect(failed.json.items).toEqual([]);

      // The Jobs list's request for the latest run.
      const latest = await api<Run[]>("GET", `/api/runs?jobId=${jobId}&limit=1`);
      expect(latest.json.map((r) => r.id)).toEqual([runId]);

      // Cancelling a finished run is refused with a message the Run page shows.
      const cancel = await api<{ error: { code: string } }>("POST", `/api/runs/${runId}/cancel`);
      expect(cancel.status).toBe(409);
      expect(cancel.json.error.code).toBe("run_finished");
    } finally {
      await intro.dispose();
    }
  });

  it("an unknown run id is a 404 the Run page shows as 'run not found'", async () => {
    const res = await api<{ error: { code: string; message: string } }>("GET", `/api/runs/${crypto.randomUUID()}`);
    expect(res.status).toBe(404);
    expect(res.json.error).toEqual({ code: "not_found", message: "run not found" });
  });
});
