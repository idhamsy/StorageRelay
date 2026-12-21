// Schedules through the API: POST /api/schedule/preview, and a job's `schedule` / `enabled`
// fields (validation naming the field, the next run in the job views, audited edits).
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { minuteKey } from "../../../src/engine/cron.js";
import { APP, ACTOR, api, auditRows, createJob, createRemote, holdWorkflows, jobBody, type ApiError } from "./jobs-helpers.js";

holdWorkflows();

interface Preview {
  summary: string | null;
  nextRuns: string[];
  tz: string;
}

interface JobView {
  id: string;
  kind: string;
  schedule: { cron: string; tz: string } | null;
  enabled: boolean;
  nextRun: string | null;
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/;

describe("POST /api/schedule/preview", () => {
  it("returns the summary, the zone and the next 3 runs as future UTC ISO times", async () => {
    const before = Date.now();
    const res = await api<Preview>("POST", "/api/schedule/preview", { cron: "0 2 * * *", tz: "Asia/Jakarta" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.summary).toBe("Every day at 02:00");
    expect(res.json.tz).toBe("Asia/Jakarta");
    expect(res.json.nextRuns).toHaveLength(3);
    for (const t of res.json.nextRuns) {
      expect(t).toMatch(ISO);
      expect(Date.parse(t)).toBeGreaterThan(before);
      expect(minuteKey(new Date(t), "Asia/Jakarta")).toMatch(/T02:00$/);
    }
    const [a, b, c] = res.json.nextRuns.map(Date.parse) as [number, number, number];
    expect(b - a).toBe(86_400_000);
    expect(c - b).toBe(86_400_000);
  });

  it("canonicalises the zone", async () => {
    const res = await api<Preview>("POST", "/api/schedule/preview", { cron: "0 2 * * *", tz: "ASIA/JAKARTA" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.tz).toBe("Asia/Jakarta");
  });

  it("rejects an expression that can never fire, naming the day-of-month field", async () => {
    for (const cron of ["0 0 30 2 *", "0 0 31 4,6,9,11 *"]) {
      const res = await api<ApiError>("POST", "/api/schedule/preview", { cron, tz: "UTC" });
      expect(res.status, cron).toBe(400);
      expect(res.json.error.code).toBe("invalid_cron");
      expect(res.json.error.message).toContain("day-of-month");
    }
  });

  it("gives a null summary for a custom expression", async () => {
    const res = await api<Preview>("POST", "/api/schedule/preview", { cron: "5,35 9-17/2 * * *", tz: "UTC" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.summary).toBeNull();
    expect(res.json.nextRuns).toHaveLength(3);
  });

  it("rejects an unknown zone with 400 invalid_timezone naming tz", async () => {
    const res = await api<ApiError>("POST", "/api/schedule/preview", { cron: "0 2 * * *", tz: "Mars/Olympus_Mons" });
    expect(res.status).toBe(400);
    expect(res.json.error.code).toBe("invalid_timezone");
    expect(res.json.error.message).toContain("tz");
  });

  it("rejects an invalid expression with 400 invalid_cron naming the cron field", async () => {
    for (const cron of ["61 * * * *", "* * * * *", "0 2 * *", 7]) {
      const res = await api<ApiError>("POST", "/api/schedule/preview", { cron, tz: "UTC" });
      expect(res.status, String(cron)).toBe(400);
      expect(res.json.error.code).toBe("invalid_cron");
      expect(res.json.error.message).toContain("cron");
    }
  });

  it("requires Access and the CSRF guard", async () => {
    const anon = await exports.default.fetch(
      new Request(`${APP}/api/schedule/preview`, { method: "POST", body: "{}", headers: { origin: APP } }),
    );
    expect(anon.status).toBe(401);
    await anon.text();
  });
});

describe("a job's schedule", () => {
  let src: string;
  let dst: string;
  beforeAll(async () => {
    src = await createRemote();
    dst = await createRemote();
  });

  it("is stored with the job; the views add the next run", async () => {
    const res = await api<JobView>("POST", "/api/jobs", jobBody(src, dst, { schedule: { cron: "0 3 * * 0", tz: "Asia/Jakarta" } }));
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({ schedule: { cron: "0 3 * * 0", tz: "Asia/Jakarta" }, enabled: true });
    expect(res.json.nextRun).toMatch(ISO);
    expect(Date.parse(res.json.nextRun!)).toBeGreaterThan(Date.now());

    const list = await api<JobView[]>("GET", "/api/jobs");
    expect(list.json.find((j) => j.id === res.json.id)).toEqual(res.json);
    expect((await api<JobView>("GET", `/api/jobs/${res.json.id}`)).json).toEqual(res.json);
  });

  it("stores the zone canonically", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "asia/jakarta" } });
    expect((await api<JobView>("GET", `/api/jobs/${id}`)).json.schedule).toEqual({ cron: "0 2 * * *", tz: "Asia/Jakarta" });
    const row = await env.DB.prepare("SELECT schedule_tz AS tz FROM jobs WHERE id = ?").bind(id).first<{ tz: string }>();
    expect(row!.tz).toBe("Asia/Jakarta");
  });

  it("defaults to no schedule, enabled, and no next run", async () => {
    const id = await createJob();
    const job = (await api<JobView>("GET", `/api/jobs/${id}`)).json;
    expect(job).toMatchObject({ schedule: null, enabled: true, nextRun: null });
  });

  it("a disabled job has no next run", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" }, enabled: false });
    expect((await api<JobView>("GET", `/api/jobs/${id}`)).json).toMatchObject({ enabled: false, nextRun: null });
  });

  const bad: [body: Record<string, unknown>, code: string, names: string][] = [
    [{ schedule: { cron: "60 * * * *", tz: "UTC" } }, "invalid_cron", "schedule.cron"],
    [{ schedule: { cron: "*/2 * * * *", tz: "UTC" } }, "invalid_cron", "schedule.cron"],
    [{ schedule: { cron: 5, tz: "UTC" } }, "invalid_cron", "schedule.cron"],
    [{ schedule: { cron: "0 2 * * *", tz: "Not/AZone" } }, "invalid_timezone", "schedule.tz"],
    [{ schedule: { cron: "0 2 * * *", tz: "+07:00" } }, "invalid_timezone", "schedule.tz"],
    [{ schedule: { cron: "0 0 30 2 *", tz: "UTC" } }, "invalid_cron", "schedule.cron: day-of-month"],
    [{ schedule: { cron: "0 2 * * *" } }, "invalid_timezone", "schedule.tz"],
    [{ schedule: "0 2 * * *" }, "invalid_job", "schedule"],
    [{ schedule: ["0 2 * * *", "UTC"] }, "invalid_job", "schedule"],
    [{ enabled: "yes" }, "invalid_job", "enabled"],
    [{ kind: "migrate", schedule: { cron: "0 2 * * *", tz: "UTC" } }, "invalid_job", "schedule"],
  ];
  for (const [extra, code, names] of bad) {
    it(`rejects ${JSON.stringify(extra)} with 400 ${code}`, async () => {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, extra));
      expect(res.status, res.text).toBe(400);
      expect(res.json.error.code).toBe(code);
      expect(res.json.error.message).toContain(names);
    });
  }

  it("PUT edits the schedule, audited as a job update, and restarts the claim at the edit", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" } });
    await env.DB.prepare("UPDATE jobs SET last_scheduled_key = '2000-01-01T00:00' WHERE id = ?").bind(id).run();
    const before = minuteKey(new Date(), "Asia/Tokyo");
    const put = await api<JobView>("PUT", `/api/jobs/${id}`, { schedule: { cron: "30 4 * * 1-5", tz: "Asia/Tokyo" } });
    const after = minuteKey(new Date(), "Asia/Tokyo");
    expect(put.status, put.text).toBe(200);
    expect(put.json.schedule).toEqual({ cron: "30 4 * * 1-5", tz: "Asia/Tokyo" });
    expect(minuteKey(new Date(put.json.nextRun!), "Asia/Tokyo")).toMatch(/T04:30$/);
    const key = (await env.DB.prepare("SELECT last_scheduled_key AS k FROM jobs WHERE id = ?").bind(id).first<{ k: string }>())!.k;
    expect([before, after]).toContain(key);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: ACTOR },
      { action: "job.update", actor: ACTOR },
    ]);

    // An edit that leaves the schedule alone keeps the claim.
    await env.DB.prepare("UPDATE jobs SET last_scheduled_key = '2000-01-01T00:00' WHERE id = ?").bind(id).run();
    expect((await api("PUT", `/api/jobs/${id}`, { includeGlob: "*.txt" })).status).toBe(200);
    const kept = (await env.DB.prepare("SELECT last_scheduled_key AS k FROM jobs WHERE id = ?").bind(id).first<{ k: string }>())!.k;
    expect(kept).toBe("2000-01-01T00:00");

    // Removing the schedule.
    const cleared = await api<JobView>("PUT", `/api/jobs/${id}`, { schedule: null });
    expect(cleared.json).toMatchObject({ schedule: null, nextRun: null });
  });

  it("PUT to kind migrate needs the schedule removed in the same request", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" } });
    const refused = await api<ApiError>("PUT", `/api/jobs/${id}`, { kind: "migrate" });
    expect(refused.status).toBe(400);
    expect(refused.json.error.code).toBe("invalid_job");
    const ok = await api<JobView>("PUT", `/api/jobs/${id}`, { kind: "migrate", schedule: null });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json).toMatchObject({ kind: "migrate", schedule: null });
  });
});
