// src/db/versions.ts: the file_versions queries (listing, marking expired, paging, deleting).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  deleteVersionsStmt,
  expiredVersions,
  insertVersionStmt,
  listVersions,
  markExpiredVersions,
  type FileVersion,
} from "../../src/db/versions.js";
import { api, createJob } from "./api/jobs-helpers.js";

type NewVersion = Omit<FileVersion, "id" | "expired">;

const version = (jobId: string, path: string, createdAt: number, over: Partial<NewVersion> = {}): NewVersion => ({
  jobId,
  path,
  dstPath: `out/${path}`,
  versionPath: `out/.ecs-versions/${path}.${createdAt}`,
  size: 10,
  validator: null,
  reason: "replaced",
  createdAt,
  runId: `run-${createdAt}`,
  ...over,
});

/** Inserts the versions in order (so their ids ascend in that order). */
async function insert(...versions: NewVersion[]): Promise<void> {
  await env.DB.batch(versions.map((v) => insertVersionStmt(env.DB, v)));
}

const countOf = async (jobId: string): Promise<number> =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM file_versions WHERE job_id = ?").bind(jobId).first<{ n: number }>())!.n;

const [t1, t2, t3, t4] = [1_000, 2_000, 3_000, 4_000];

describe("file_versions queries", () => {
  it("listVersions is newest first and scoped to the job and path", async () => {
    const jobId = await createJob();
    const otherJob = await createJob();
    await insert(
      version(jobId, "a", t2),
      version(jobId, "a", t1, { reason: "deleted", validator: '"etag"', size: 7 }),
      version(jobId, "b", t3),
      version(otherJob, "a", t4),
      // Same created_at as the first row (another run): the later id comes first.
      version(jobId, "a", t2, { runId: "run-tie" }),
    );
    const list = await listVersions(env.DB, jobId, "a");
    expect(list.map((v) => [v.createdAt, v.runId])).toEqual([
      [t2, "run-tie"],
      [t2, `run-${t2}`],
      [t1, `run-${t1}`],
    ]);
    expect(list[0]!.id).toBeGreaterThan(list[1]!.id);
    expect(list[2]).toEqual({
      id: expect.any(Number),
      jobId,
      path: "a",
      dstPath: "out/a",
      versionPath: `out/.ecs-versions/a.${t1}`,
      size: 7,
      validator: '"etag"',
      reason: "deleted",
      createdAt: t1,
      runId: `run-${t1}`,
      expired: false,
    });
    expect((await listVersions(env.DB, jobId, "b")).map((v) => v.createdAt)).toEqual([t3]);
    expect((await listVersions(env.DB, otherJob, "a")).map((v) => v.createdAt)).toEqual([t4]);
    expect(await listVersions(env.DB, jobId, "missing")).toEqual([]);
  });

  it("markExpiredVersions(keep = 2) marks only what lies beyond the newest 2 of each path", async () => {
    const jobId = await createJob();
    const otherJob = await createJob();
    // path a: versions at t1 < t2 < t3 < t4 (inserted out of order); path b: one version
    await insert(version(jobId, "a", t3), version(jobId, "a", t1), version(jobId, "a", t4), version(jobId, "a", t2));
    await insert(version(jobId, "b", t1), version(otherJob, "a", t1), version(otherJob, "a", t2), version(otherJob, "a", t3));
    expect(await markExpiredVersions(env.DB, jobId, 2, null)).toBe(2);
    expect((await listVersions(env.DB, jobId, "a")).map((v) => [v.createdAt, v.expired])).toEqual([
      [t4, false],
      [t3, false],
      [t2, true],
      [t1, true],
    ]);
    expect((await listVersions(env.DB, jobId, "b")).map((v) => v.expired)).toEqual([false]);
    // Another job's versions are untouched.
    expect((await listVersions(env.DB, otherJob, "a")).map((v) => v.expired)).toEqual([false, false, false]);
    expect(await markExpiredVersions(env.DB, jobId, 2, null)).toBe(0); // idempotent
  });

  it("markExpiredVersions with a cutoff also marks versions older than it, even inside the newest N", async () => {
    const jobId = await createJob();
    await insert(version(jobId, "a", t1), version(jobId, "a", t2), version(jobId, "a", t3), version(jobId, "a", t4));
    await insert(version(jobId, "b", t1));
    // keep 3 alone would mark t1 of path a; the cutoff between t2 and t3 also marks t2 and b's t1.
    expect(await markExpiredVersions(env.DB, jobId, 3, 2_500)).toBe(3);
    expect((await listVersions(env.DB, jobId, "a")).map((v) => [v.createdAt, v.expired])).toEqual([
      [t4, false],
      [t3, false],
      [t2, true],
      [t1, true],
    ]);
    expect((await listVersions(env.DB, jobId, "b")).map((v) => v.expired)).toEqual([true]);
    // A version exactly at the cutoff is kept.
    expect(await markExpiredVersions(env.DB, jobId, 100, t3)).toBe(0);
    expect(await markExpiredVersions(env.DB, jobId, 100, t3 + 1)).toBe(1);
    await expect(markExpiredVersions(env.DB, jobId, -1, null)).rejects.toThrow(RangeError);
    await expect(markExpiredVersions(env.DB, jobId, 1.5, null)).rejects.toThrow(RangeError);
  });

  it("expiredVersions pages by id after a cursor; deleteVersionsStmt removes exactly the ids given", async () => {
    const jobId = await createJob();
    const otherJob = await createJob();
    await insert(...[1, 2, 3, 4, 5].map((i) => version(jobId, "a", i * 1_000)));
    await insert(version(otherJob, "a", t1), version(otherJob, "a", t2));
    // keep 1: the four older versions of a expire; the other job's expired row must not show.
    expect(await markExpiredVersions(env.DB, jobId, 1, null)).toBe(4);
    expect(await markExpiredVersions(env.DB, otherJob, 1, null)).toBe(1);

    const page1 = await expiredVersions(env.DB, jobId, 0, 2);
    const page2 = await expiredVersions(env.DB, jobId, page1.at(-1)!.id, 2);
    const page3 = await expiredVersions(env.DB, jobId, page2.at(-1)!.id, 2);
    expect(page1.map((v) => v.createdAt)).toEqual([1_000, 2_000]);
    expect(page2.map((v) => v.createdAt)).toEqual([3_000, 4_000]);
    expect(page3).toEqual([]);
    expect([...page1, ...page2].every((v) => v.expired && v.jobId === jobId)).toBe(true);
    expect(page1[0]!.id).toBeLessThan(page1[1]!.id);

    const res = await deleteVersionsStmt(env.DB, page1.map((v) => v.id)).run();
    expect(res.meta.changes).toBe(2);
    expect((await listVersions(env.DB, jobId, "a")).map((v) => v.createdAt)).toEqual([5_000, 4_000, 3_000]);
    expect(await countOf(otherJob)).toBe(2);
    expect((await expiredVersions(env.DB, jobId, 0, 10)).map((v) => v.createdAt)).toEqual([3_000, 4_000]);

    expect(() => deleteVersionsStmt(env.DB, [])).toThrow(RangeError);
    expect(() => deleteVersionsStmt(env.DB, Array.from({ length: 100 }, (_, i) => i + 1))).toThrow(RangeError);
    await expect(expiredVersions(env.DB, jobId, 0, 0)).rejects.toThrow(RangeError);
  });

  it("migration 0010 indexes file_versions by (job_id, id) for the paging of verify runs and the all-versions list", async () => {
    const row = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'file_versions_job'")
      .first<{ sql: string }>();
    expect(row?.sql).toContain("file_versions(job_id, id)");
  });

  it("deleting the job cascades its versions", async () => {
    const jobId = await createJob();
    const otherJob = await createJob();
    await insert(version(jobId, "a", t1), version(jobId, "b", t2), version(otherJob, "a", t1));
    expect(await countOf(jobId)).toBe(2);
    const del = await api("DELETE", `/api/jobs/${jobId}`);
    expect(del.status, del.text).toBe(204);
    expect(await countOf(jobId)).toBe(0);
    expect(await countOf(otherJob)).toBe(1);
  });
});
