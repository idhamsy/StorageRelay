// The jobs API end to end: validation, CRUD, audit rows, and the active-run guards.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encryptName, splitStoredName } from "@storagerelay/crypto";
import {
  OVERLAPPING_PATHS,
  OVERLAPPING_PATHS_FOLDED,
  PIECE_SOURCE_FOLDER,
  plainNameMirrorAllowed,
  refuseIfReconnectNeeded,
} from "../../../src/api/jobs.js";
import { getJob, recordReconnectSkip, recordSkip, updateJob, type Job as StoredJob, type JobFields } from "../../../src/db/jobs.js";
import { getRemoteRow, loadRemote, updateRemote } from "../../../src/db/remotes.js";
import { createRun, getRun, setStatus } from "../../../src/db/runs.js";
import { parseVerifyState } from "../../../src/db/verify.js";
import { insertVersionStmt } from "../../../src/db/versions.js";
import { SECRET_FIELDS, createProvider, staticCapabilitiesOf } from "../../../src/providers/registry.js";
import { getAppKeys } from "../../../src/secrets.js";
import { authedRequest } from "../access-token.js";
import {
  ACTOR,
  APP,
  api,
  auditRows,
  createJob,
  createRemote,
  jobBody,
  uniqueName,
  holdWorkflows,
  type ApiError,
  type ApiResult,
} from "./jobs-helpers.js";
import { connect as connectOAuth, connectPcloud, resetClients } from "./oauth-flow.js";

holdWorkflows();

interface Job {
  id: string;
  name: string;
  srcRemoteId: string;
  srcPath: string;
  dstRemoteId: string;
  dstPath: string;
  transform: string;
  kind: string;
  encryptNames: boolean;
  includeGlob: string | null;
  excludeGlob: string | null;
  concurrency: number;
  partSizeMib: number;
  strict: boolean;
  mirror: boolean;
  keepVersions: number;
  keepVersionDays: number | null;
  notifyOnSuccess: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

let src: string;
let dst: string;

beforeAll(async () => {
  src = await createRemote();
  dst = await createRemote();
});

async function expectRejected(body: Record<string, unknown>, code: string): Promise<void> {
  const res = await api<ApiError>("POST", "/api/jobs", body);
  expect(res.status, res.text).toBe(400);
  expect(res.json.error.code).toBe(code);
}

describe("job validation", () => {
  it("requires Cloudflare Access", async () => {
    const res = await exports.default.fetch(new Request(`${APP}/api/jobs`));
    expect(res.status).toBe(401);
    await res.text();
  });

  it("refuses '..' and '.' segments in either path", async () => {
    await expectRejected(jobBody(src, dst, { srcPath: "../x" }), "invalid_path");
    await expectRejected(jobBody(src, dst, { dstPath: "a/./b" }), "invalid_path");
    await expectRejected(jobBody(src, dst, { dstPath: "a//b" }), "invalid_path");
    await expectRejected(jobBody(src, dst, { srcPath: 7 }), "invalid_path");
  });

  it("an invalid path names the field it is in, so the UI can mark it", async () => {
    const srcBad = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { srcPath: "a//b" }));
    expect(srcBad.json.error).toEqual({ code: "invalid_path", message: "srcPath: path must not contain empty segments" });
    const dstBad = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { dstPath: "../x" }));
    expect(dstBad.json.error).toEqual({ code: "invalid_path", message: "dstPath: path must not contain '.' or '..' segments" });
  });

  it("refuses unknown remotes", async () => {
    await expectRejected(jobBody(crypto.randomUUID(), dst), "invalid_remote");
    await expectRejected(jobBody(src, crypto.randomUUID()), "invalid_remote");
    await expectRejected(jobBody(src, 42 as unknown as string), "invalid_remote");
  });

  it("refuses concurrency outside 1–3 and part sizes outside 16–1024 MiB", async () => {
    await expectRejected(jobBody(src, dst, { concurrency: 4 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { concurrency: 0 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { concurrency: 1.5 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { partSizeMib: 8 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { partSizeMib: 2048 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { partSizeMib: "64" }), "invalid_job");
  });

  it("refuses unknown transforms and kinds, non-boolean flags and bad globs", async () => {
    await expectRejected(jobBody(src, dst, { transform: "compress" }), "invalid_job");
    await expectRejected(jobBody(src, dst, { transform: undefined }), "invalid_job");
    await expectRejected(jobBody(src, dst, { kind: "sync" }), "invalid_job");
    await expectRejected(jobBody(src, dst, { encryptNames: "yes" }), "invalid_job");
    await expectRejected(jobBody(src, dst, { strict: 1 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { includeGlob: 5 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { excludeGlob: "a\nb" }), "invalid_job");
  });

  it("refuses glob patterns anchored with a leading / or ./ (they are relative to the source folder)", async () => {
    for (const [field, pattern] of [
      ["includeGlob", "/photos/**"],
      ["includeGlob", "./photos/**"],
      ["excludeGlob", "*.tmp, /cache/**"],
      ["excludeGlob", "*.tmp,./cache/**"],
    ] as const) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { [field]: pattern }));
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({
        code: "invalid_glob",
        message: `${field}: patterns are relative to the job's source folder — remove the leading / or ./`,
      });
    }
    const ok = await api("POST", "/api/jobs", jobBody(src, dst, { includeGlob: "photos/**,**/*.jpg", excludeGlob: ".cache/**" }));
    expect(ok.status, ok.text).toBe(201);
  });

  it("refuses bad names like remotes do", async () => {
    await expectRejected(jobBody(src, dst, { name: "" }), "invalid_name");
    await expectRejected(jobBody(src, dst, { name: "x".repeat(101) }), "invalid_name");
    await expectRejected(jobBody(src, dst, { name: "a\u0007b" }), "invalid_name");
  });

  it("refuses the same remote with overlapping paths", async () => {
    await expectRejected(jobBody(src, src, { srcPath: "a", dstPath: "a" }), "overlapping_paths");
    await expectRejected(jobBody(src, src, { srcPath: "a", dstPath: "a/b" }), "overlapping_paths");
    await expectRejected(jobBody(src, src, { srcPath: "a/b/c", dstPath: "/a/" }), "overlapping_paths");
    await expectRejected(jobBody(src, src, { srcPath: "", dstPath: "backup" }), "overlapping_paths");
    // Sibling folders on the same remote, and the same path on two remotes, are fine.
    expect((await api("POST", "/api/jobs", jobBody(src, src, { srcPath: "a", dstPath: "ab" }))).status).toBe(201);
    expect((await api("POST", "/api/jobs", jobBody(src, dst, { srcPath: "a", dstPath: "a" }))).status).toBe(201);
  });

  it("folds case and Unicode form when the remote's type may merge such names (audit 2 A2 L1), with its own message; S3 compares exactly", async () => {
    const dav = await createDavRemote();
    const expectFolded = async (body: Record<string, unknown>) => {
      const res = await api<ApiError>("POST", "/api/jobs", body);
      expect(res.status, res.text).toBe(400);
      expect(res.json.error).toEqual({ code: "overlapping_paths", message: OVERLAPPING_PATHS_FOLDED });
    };
    await expectFolded(jobBody(dav, dav, { srcPath: "Photos", dstPath: "photos/backup" }));
    await expectFolded(jobBody(dav, dav, { srcPath: "photos/Backup", dstPath: "PHOTOS" }));
    // "é" precomposed in one path, "e" + combining acute in the other: one folder after NFC.
    await expectFolded(jobBody(dav, dav, { srcPath: "Caf\u00e9", dstPath: "cafe\u0301/x" }));
    // An overlap as written keeps the plain message, on any type.
    const exact = await api<ApiError>("POST", "/api/jobs", jobBody(dav, dav, { srcPath: "photos", dstPath: "photos/backup" }));
    expect(exact.status, exact.text).toBe(400);
    expect(exact.json.error).toEqual({ code: "overlapping_paths", message: OVERLAPPING_PATHS });
    expect((await api("POST", "/api/jobs", jobBody(dav, dav, { srcPath: "Photos", dstPath: "photos-backup" }))).status).toBe(201);
    // A case-sensitive type keeps Photos and photos apart.
    expect(staticCapabilitiesOf("s3")?.caseSensitiveNames).toBe(true);
    const ok = await api("POST", "/api/jobs", jobBody(src, src, { srcPath: "Photos", dstPath: "photos/backup" }));
    expect(ok.status, ok.text).toBe(201);
    // A PUT is checked the same way.
    const created = await api<{ id: string }>("POST", "/api/jobs", jobBody(dav, dav, { srcPath: "Photos", dstPath: "other" }));
    expect(created.status, created.text).toBe(201);
    const put = await api<ApiError>("PUT", `/api/jobs/${created.json.id}`, { dstPath: "PHOTOS/backup" });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error).toEqual({ code: "overlapping_paths", message: OVERLAPPING_PATHS_FOLDED });
  });

  it("refuses a body that is not a JSON object", async () => {
    await expectRejected([] as unknown as Record<string, unknown>, "invalid_json");
  });
});

describe("jobs CRUD", () => {
  it("creates a job with defaults and normalized paths; GET and list return it", async () => {
    const name = uniqueName("crud");
    const res = await api<Job>("POST", "/api/jobs", {
      name: `  ${name} `,
      srcRemoteId: src,
      srcPath: "/photos/2024/",
      dstRemoteId: dst,
      dstPath: "",
      transform: "plain",
      kind: "migrate",
    });
    expect(res.status, res.text).toBe(201);
    const id = res.json.id;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    const expected = {
      id,
      name,
      srcRemoteId: src,
      srcPath: "photos/2024",
      dstRemoteId: dst,
      dstPath: "",
      transform: "plain",
      kind: "migrate",
      encryptNames: true,
      includeGlob: null,
      excludeGlob: null,
      concurrency: 2,
      partSizeMib: 256,
      strict: false,
      createdBy: ACTOR,
    };
    expect(res.json).toMatchObject(expected);

    const got = await api<Job>("GET", `/api/jobs/${id}`);
    expect(got.status).toBe(200);
    expect(got.json).toEqual(res.json);

    const list = await api<Job[]>("GET", "/api/jobs");
    expect(list.status).toBe(200);
    expect(list.json.find((j) => j.id === id)).toEqual(res.json);
    expect(await auditRows(id)).toEqual([{ action: "job.create", actor: ACTOR }]);
  });

  it("stores every optional field", async () => {
    const res = await api<Job>(
      "POST",
      "/api/jobs",
      jobBody(src, dst, {
        transform: "decrypt",
        encryptNames: false,
        includeGlob: "**/*.jpg",
        excludeGlob: "",
        concurrency: 3,
        partSizeMib: 16,
        strict: true,
      }),
    );
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({
      transform: "decrypt",
      encryptNames: false,
      includeGlob: "**/*.jpg",
      excludeGlob: null,
      concurrency: 3,
      partSizeMib: 16,
      strict: true,
    });
  });

  it("PUT updates the given fields, keeps the rest, and re-validates", async () => {
    const id = await createJob({ concurrency: 1 });
    const before = (await api<Job>("GET", `/api/jobs/${id}`)).json;
    const name = uniqueName("renamed");
    const put = await api<Job>("PUT", `/api/jobs/${id}`, { name, dstPath: "/other/", includeGlob: "*.txt" });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toEqual({
      ...before,
      name,
      dstPath: "other",
      includeGlob: "*.txt",
      updatedAt: put.json.updatedAt,
    });
    expect(put.json.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toEqual(put.json);

    const bad = await api<ApiError>("PUT", `/api/jobs/${id}`, { concurrency: 4 });
    expect(bad.status).toBe(400);
    const overlap = await api<ApiError>("PUT", `/api/jobs/${id}`, { dstRemoteId: before.srcRemoteId, dstPath: "" });
    expect(overlap.status).toBe(400);
    expect(overlap.json.error.code).toBe("overlapping_paths");
    const unknown = await api<ApiError>("PUT", `/api/jobs/${id}`, { srcRemoteId: crypto.randomUUID() });
    expect(unknown.json.error.code).toBe("invalid_remote");
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toEqual(put.json);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: ACTOR },
      { action: "job.update", actor: ACTOR },
    ]);
  });

  it("DELETE removes the job; unknown ids are 404", async () => {
    const id = await createJob();
    const del = await api("DELETE", `/api/jobs/${id}`);
    expect(del.status).toBe(204);
    expect((await api<ApiError>("GET", `/api/jobs/${id}`)).status).toBe(404);
    expect((await api<ApiError>("DELETE", `/api/jobs/${id}`)).status).toBe(404);
    expect((await api<ApiError>("PUT", `/api/jobs/${id}`, { name: "x" })).status).toBe(404);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: ACTOR },
      { action: "job.delete", actor: ACTOR },
    ]);
  });
});

describe("jobs with an active run", () => {
  it("DELETE is 409 while a run is active; afterwards it deletes the job and its runs", async () => {
    const id = await createJob();
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);

    const refused = await api<ApiError>("DELETE", `/api/jobs/${id}`);
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("run_active");
    expect((await api("GET", `/api/jobs/${id}`)).status).toBe(200);

    await setStatus(env.DB, run.json.runId, "succeeded");
    expect((await api("DELETE", `/api/jobs/${id}`)).status).toBe(204);
    expect(await env.DB.prepare("SELECT id FROM runs WHERE job_id = ?").bind(id).first()).toBeNull();
  });

  it("PUT is 409 while a run is active", async () => {
    const id = await createJob();
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);
    const refused = await api<ApiError>("PUT", `/api/jobs/${id}`, { dstPath: "elsewhere" });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("run_active");
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json.dstPath).toBe("backup/photos");
  });
});

// ----------------------------------------------------------------- Plan 3A: mirror and versions

/** Index rows and version rows a finished run of `jobId` would have left (n of each). */
async function seedIndexAndVersions(jobId: string, n = 2): Promise<void> {
  await env.DB.batch([
    ...Array.from({ length: n }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
         VALUES (?, ?, 1, 1, NULL, ?, 1, 'earlier-run')`,
      ).bind(jobId, `f${i}`, `f${i}`),
    ),
    ...Array.from({ length: n }, (_, i) =>
      insertVersionStmt(env.DB, {
        jobId,
        path: `f${i}`,
        dstPath: `backup/photos/f${i}`,
        versionPath: `backup/photos/.ecs-versions/f${i}`,
        size: 1,
        validator: null,
        reason: "replaced",
        createdAt: 1_000 + i,
        runId: "earlier-run",
      }),
    ),
  ]);
}

async function rowCount(table: "index_entries" | "file_versions", jobId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE job_id = ?`).bind(jobId).first<{ n: number }>();
  return row!.n;
}

/** [index entries, version rows] of the job. */
const rowsOf = async (jobId: string) => [await rowCount("index_entries", jobId), await rowCount("file_versions", jobId)];

function fieldsOf(job: StoredJob): JobFields {
  const { id: _id, createdBy: _by, createdAt: _at, updatedAt: _up, ...fields } = job;
  return fields;
}

async function storedJob(id: string): Promise<StoredJob> {
  const job = await getJob(env.DB, id);
  expect(job).not.toBeNull();
  return job!;
}

describe("mirror and previous versions (job fields)", () => {
  it("a job created without the new fields reads back mirror off and no versions", async () => {
    const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst));
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({ mirror: false, keepVersions: 0, keepVersionDays: null });
    expect((await api<Job>("GET", `/api/jobs/${res.json.id}`)).json).toMatchObject({
      mirror: false,
      keepVersions: 0,
      keepVersionDays: null,
    });
  });

  it("stores mirror, keepVersions and keepVersionDays, and PUT changes them", async () => {
    const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { mirror: true, keepVersions: 100, keepVersionDays: 3650 }));
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({ mirror: true, keepVersions: 100, keepVersionDays: 3650 });
    const put = await api<Job>("PUT", `/api/jobs/${res.json.id}`, { mirror: false, keepVersions: 3, keepVersionDays: null });
    expect(put.status, put.text).toBe(200);
    expect(put.json).toMatchObject({ mirror: false, keepVersions: 3, keepVersionDays: null });
    const kept = await api<Job>("PUT", `/api/jobs/${res.json.id}`, { keepVersionDays: 1 });
    expect(kept.json).toMatchObject({ mirror: false, keepVersions: 3, keepVersionDays: 1 });
    expect((await api<Job>("GET", `/api/jobs/${res.json.id}`)).json).toEqual(kept.json);
  });

  it("refuses keepVersions outside 0–100, keepVersionDays outside 1–3650 and a non-boolean mirror", async () => {
    await expectRejected(jobBody(src, dst, { keepVersions: 101 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersions: 1.5 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersions: -1 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersions: null }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersionDays: 0 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersionDays: 3651 }), "invalid_job");
    await expectRejected(jobBody(src, dst, { keepVersionDays: "30" }), "invalid_job");
    await expectRejected(jobBody(src, dst, { mirror: "yes" }), "invalid_job");
    await expectRejected(jobBody(src, dst, { mirror: null }), "invalid_job");
  });

  it("an update that changes dstPath deletes the job's version rows together with its index entries", async () => {
    const id = await createJob();
    const other = await createJob();
    await seedIndexAndVersions(id);
    await seedIndexAndVersions(other);
    const res = await api<Job>("PUT", `/api/jobs/${id}`, { dstPath: "backup/elsewhere" });
    expect(res.status, res.text).toBe(200);
    expect(await rowsOf(id)).toEqual([0, 0]);
    expect(await rowsOf(other)).toEqual([2, 2]);
  });

  it("an update that changes the destination remote deletes the version rows too", async () => {
    const id = await createJob();
    await seedIndexAndVersions(id);
    const res = await api<Job>("PUT", `/api/jobs/${id}`, { dstRemoteId: await createRemote() });
    expect(res.status, res.text).toBe(200);
    expect(await rowsOf(id)).toEqual([0, 0]);
  });

  for (const [label, change] of [
    ["srcPath", { srcPath: "other" }],
    ["transform", { transform: "plain" }],
    ["encryptNames", { encryptNames: false }],
  ] as const) {
    it(`an update that changes only ${label} clears the index and keeps the version rows`, async () => {
      const id = await createJob();
      await seedIndexAndVersions(id);
      const res = await api<Job>("PUT", `/api/jobs/${id}`, change);
      expect(res.status, res.text).toBe(200);
      expect(await rowsOf(id)).toEqual([0, 2]);
    });
  }

  it("an update of the name, mirror or versions settings keeps both the index and the version rows", async () => {
    const id = await createJob();
    await seedIndexAndVersions(id);
    const res = await api<Job>("PUT", `/api/jobs/${id}`, { name: uniqueName("kept"), mirror: true, keepVersions: 5 });
    expect(res.status, res.text).toBe(200);
    expect(await rowsOf(id)).toEqual([2, 2]);
  });

  it("(I3) a stale ifUpdatedAt with a changed dstPath is 409 job_changed and changes nothing at all", async () => {
    // The API passes ifUpdatedAt through from Task 2 on; the guarantee lives in updateJob.
    const id = await createJob();
    await seedIndexAndVersions(id);
    const job = await storedJob(id);
    const stale = job.updatedAt - 1;
    await expect(
      updateJob(env.DB, id, { ...fieldsOf(job), dstPath: "backup/moved" }, ACTOR, stale),
    ).rejects.toMatchObject({ status: 409, code: "job_changed" });
    expect(await rowsOf(id)).toEqual([2, 2]);
    expect(await storedJob(id)).toEqual(job);
    expect(await auditRows(id)).toEqual([{ action: "job.create", actor: ACTOR }]);
  });

  it("updateJob with a stale ifUpdatedAt is 409 job_changed and leaves the row; with the current value it saves", async () => {
    const id = await createJob();
    const job = await storedJob(id);
    const name = uniqueName("optimistic");
    await expect(updateJob(env.DB, id, { ...fieldsOf(job), name, mirror: true }, ACTOR, job.updatedAt + 1)).rejects.toMatchObject({
      status: 409,
      code: "job_changed",
    });
    expect(await storedJob(id)).toEqual(job);

    const saved = await updateJob(env.DB, id, { ...fieldsOf(job), name, mirror: true }, ACTOR, job.updatedAt);
    expect(saved).toMatchObject({ name, mirror: true });
    expect(await storedJob(id)).toEqual(saved);
    // Without ifUpdatedAt the write is unconditional, as before.
    const again = await updateJob(env.DB, id, { ...fieldsOf(saved), keepVersions: 2 }, ACTOR);
    expect(again.keepVersions).toBe(2);
    expect(await auditRows(id)).toEqual([
      { action: "job.create", actor: ACTOR },
      { action: "job.update", actor: ACTOR },
      { action: "job.update", actor: ACTOR },
    ]);
  });

  it("an update that changes only mirror or the versions settings while a run is active is 409 run_active", async () => {
    const id = await createJob();
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);
    for (const change of [{ mirror: true }, { keepVersions: 4 }, { keepVersionDays: 30 }]) {
      const refused = await api<ApiError>("PUT", `/api/jobs/${id}`, change);
      expect(refused.status, JSON.stringify(change)).toBe(409);
      expect(refused.json.error.code).toBe("run_active");
    }
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toMatchObject({ mirror: false, keepVersions: 0, keepVersionDays: null });
    // A schedule-only change still goes through.
    const enabled = await api<Job>("PUT", `/api/jobs/${id}`, { enabled: false });
    expect(enabled.status, enabled.text).toBe(200);
    await setStatus(env.DB, run.json.runId, "succeeded");
    const after = await api<Job>("PUT", `/api/jobs/${id}`, { mirror: true });
    expect(after.status, after.text).toBe(200);
    expect(after.json.mirror).toBe(true);
  });

  it("updateRemote with a moved location clears version rows only of jobs whose destination is that remote", async () => {
    const remote = await createRemote();
    const other = await createRemote();
    const unrelatedDst = await createRemote();
    const create = async (from: string, to: string) => {
      const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(from, to));
      expect(res.status, res.text).toBe(201);
      return res.json.id;
    };
    const asSrc = await create(remote, other);
    const asDst = await create(other, remote);
    const unrelated = await create(other, unrelatedDst);
    for (const j of [asSrc, asDst, unrelated]) await seedIndexAndVersions(j);

    const keys = await getAppKeys(env);
    const current = await loadRemote(env.DB, keys, remote);
    if (current.type !== "s3") throw new Error("expected an S3 remote");
    const name = (await getRemoteRow(env.DB, remote))!.name;

    // A rename alone moves nothing: index and version rows stay.
    await updateRemote(env.DB, keys, remote, uniqueName("renamed"), current, ACTOR);
    expect([await rowsOf(asSrc), await rowsOf(asDst), await rowsOf(unrelated)]).toEqual([
      [2, 2],
      [2, 2],
      [2, 2],
    ]);

    await updateRemote(env.DB, keys, remote, name, { type: "s3", config: { ...current.config, bucket: "t9-moved" } }, ACTOR);
    // The index goes for source and destination jobs; version rows only where it is the destination.
    expect([await rowsOf(asSrc), await rowsOf(asDst), await rowsOf(unrelated)]).toEqual([
      [0, 2],
      [0, 0],
      [2, 2],
    ]);
  });
});

// ------------------------------------------------- email notifications v1, Task 5: notifyOnSuccess

const notifyColumn = async (id: string) =>
  (await env.DB.prepare("SELECT notify_success AS v FROM jobs WHERE id = ?").bind(id).first<{ v: number }>())!.v;

/** When the switch was last turned on (migration 0017; server-only, never in the API's view). */
const notifyAt = async (id: string) =>
  (await env.DB.prepare("SELECT notify_success_at AS v FROM jobs WHERE id = ?").bind(id).first<{ v: number | null }>())!.v;

/** A switch time no save would write, so a save that moves it is visible. */
const SENTINEL_AT = 1_000;
const setNotifyAt = (id: string, at: number) =>
  env.DB.prepare("UPDATE jobs SET notify_success_at = ?1 WHERE id = ?2").bind(at, id).run();

describe("notifyOnSuccess (Email me when this job finishes)", () => {
  it("a new job has notifyOnSuccess false", async () => {
    const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst));
    expect(res.status, res.text).toBe(201);
    expect(res.json.notifyOnSuccess).toBe(false);
    expect((await api<Job>("GET", `/api/jobs/${res.json.id}`)).json.notifyOnSuccess).toBe(false);
    expect(await notifyColumn(res.json.id)).toBe(0);
    expect(await notifyAt(res.json.id)).toBeNull();
    const on = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { notifyOnSuccess: true }));
    expect(on.status, on.text).toBe(201);
    expect(on.json.notifyOnSuccess).toBe(true);
    expect(await notifyColumn(on.json.id)).toBe(1);
  });

  it("a job created with the switch on mails runs from its creation: notify_success_at is its createdAt, and no view carries it", async () => {
    const on = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { notifyOnSuccess: true }));
    expect(on.status, on.text).toBe(201);
    expect(await notifyAt(on.json.id)).toBe(on.json.createdAt);
    const views = [on.json, (await api<Job>("GET", `/api/jobs/${on.json.id}`)).json];
    views.push((await api<Job[]>("GET", "/api/jobs")).json.find((j) => j.id === on.json.id)!);
    for (const view of views) {
      expect(Object.keys(view).filter((k) => /notify/i.test(k))).toEqual(["notifyOnSuccess"]);
    }
  });

  it("turning the switch on stamps notify_success_at; a save that keeps it on does not move it; off clears it; on again moves it", async () => {
    const id = await createJob();
    expect(await notifyAt(id)).toBeNull();
    const on = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true });
    expect(on.status, on.text).toBe(200);
    expect(await notifyAt(id)).toBe(on.json.updatedAt);
    // Saves that keep it on: another field, the switch sent on again, the schedule-only save.
    await setNotifyAt(id, SENTINEL_AT);
    for (const body of [
      { concurrency: 3 },
      { notifyOnSuccess: true },
      { schedule: { cron: "0 4 * * *", tz: "UTC" }, enabled: true, notifyOnSuccess: true },
    ]) {
      const kept = await api<Job>("PUT", `/api/jobs/${id}`, body);
      expect(kept.status, kept.text).toBe(200);
      expect(await notifyAt(id), JSON.stringify(body)).toBe(SENTINEL_AT);
    }
    const off = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: false });
    expect(off.status, off.text).toBe(200);
    expect(await notifyAt(id)).toBeNull();
    // Off stays off, with no time.
    await api<Job>("PUT", `/api/jobs/${id}`, { concurrency: 2 });
    expect(await notifyAt(id)).toBeNull();
    const again = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true });
    expect(again.status, again.text).toBe(200);
    expect(await notifyAt(id)).toBe(again.json.updatedAt);
    expect(again.json.updatedAt).toBeGreaterThan(SENTINEL_AT);
  });

  it("a switch on with no time (set by a Worker older than migration 0017) gets one at the next save", async () => {
    const id = await createJob({ notifyOnSuccess: true });
    await env.DB.prepare("UPDATE jobs SET notify_success_at = NULL WHERE id = ?").bind(id).run();
    const saved = await api<Job>("PUT", `/api/jobs/${id}`, { concurrency: 3 });
    expect(saved.status, saved.text).toBe(200);
    expect(await notifyAt(id)).toBe(saved.json.updatedAt);
  });

  it("a PUT with a stale ifUpdatedAt (409 job_changed) leaves the switch and its time as they were, turning it on or off", async () => {
    const id = await createJob();
    const stale = await api<ApiError>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true, ifUpdatedAt: 1 });
    expect(stale.status, stale.text).toBe(409);
    expect(stale.json.error.code).toBe("job_changed");
    expect(await notifyColumn(id)).toBe(0);
    expect(await notifyAt(id)).toBeNull();
    // From on, with a time no save would write: a stale PUT turning it off clears nothing.
    const on = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true });
    expect(on.status, on.text).toBe(200);
    await setNotifyAt(id, SENTINEL_AT);
    const staleOff = await api<ApiError>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: false, ifUpdatedAt: 1 });
    expect(staleOff.status, staleOff.text).toBe(409);
    expect(staleOff.json.error.code).toBe("job_changed");
    expect(await notifyColumn(id)).toBe(1);
    expect(await notifyAt(id)).toBe(SENTINEL_AT);
  });

  it("PUT sets and clears it, keeps the other fields, the index and the version rows", async () => {
    const id = await createJob();
    await seedIndexAndVersions(id);
    const before = (await api<Job>("GET", `/api/jobs/${id}`)).json;
    const set = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true });
    expect(set.status, set.text).toBe(200);
    expect(set.json).toEqual({ ...before, notifyOnSuccess: true, updatedAt: set.json.updatedAt });
    expect(await notifyColumn(id)).toBe(1);
    // A PUT that leaves it out keeps it.
    const kept = await api<Job>("PUT", `/api/jobs/${id}`, { concurrency: 3 });
    expect(kept.json.notifyOnSuccess).toBe(true);
    const cleared = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: false });
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.json.notifyOnSuccess).toBe(false);
    expect(await notifyColumn(id)).toBe(0);
    expect(await rowsOf(id)).toEqual([2, 2]);
  });

  it("a PUT that changes only notifyOnSuccess leaves the scheduler's claim (last_scheduled_key) alone", async () => {
    const id = await createJob({ kind: "backup", schedule: { cron: "0 3 * * *", tz: "UTC" } });
    const claim = async () =>
      (await env.DB.prepare("SELECT last_scheduled_key AS k FROM jobs WHERE id = ?").bind(id).first<{ k: string | null }>())!.k;
    // A claim that no save would write, so a reset is visible.
    await env.DB.prepare("UPDATE jobs SET last_scheduled_key = '2000-01-01T00:00' WHERE id = ?").bind(id).run();
    const on = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true });
    expect(on.status, on.text).toBe(200);
    expect(await claim()).toBe("2000-01-01T00:00");
    const off = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: false });
    expect(off.status, off.text).toBe(200);
    expect(await claim()).toBe("2000-01-01T00:00");
    // Switching the schedule off does restart the claim: the check above can see a reset.
    await api<Job>("PUT", `/api/jobs/${id}`, { enabled: false });
    expect(await claim()).not.toBe("2000-01-01T00:00");
  });

  it("a non-boolean → 400 invalid_job", async () => {
    for (const v of ["yes", 1, 0, null]) await expectRejected(jobBody(src, dst, { notifyOnSuccess: v }), "invalid_job");
    const id = await createJob();
    const bad = await api<ApiError>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: "true" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toEqual({ code: "invalid_job", message: "notifyOnSuccess must be true or false" });
    expect(await notifyColumn(id)).toBe(0);
  });

  it("it can be switched while a run is active, like the schedule (the run never reads it)", async () => {
    const id = await createJob();
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);
    const on = await api<Job>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: true, enabled: false });
    expect(on.status, on.text).toBe(200);
    expect(on.json).toMatchObject({ notifyOnSuccess: true, enabled: false });
    expect(await notifyAt(id)).toBe(on.json.updatedAt);
    // The locked editor's schedule-only save (web/src/job-form.ts scheduleRequest) with the switch
    // still on: saved, and the switch's time does not move.
    await setNotifyAt(id, SENTINEL_AT);
    const locked = await api<Job>("PUT", `/api/jobs/${id}`, {
      schedule: { cron: "0 5 * * *", tz: "UTC" },
      enabled: true,
      notifyOnSuccess: true,
      ifUpdatedAt: on.json.updatedAt,
    });
    expect(locked.status, locked.text).toBe(200);
    expect(locked.json).toMatchObject({ schedule: { cron: "0 5 * * *", tz: "UTC" }, enabled: true, notifyOnSuccess: true });
    expect(await notifyAt(id)).toBe(SENTINEL_AT);
    // Any other field with it is still refused, and nothing changes.
    const refused = await api<ApiError>("PUT", `/api/jobs/${id}`, { notifyOnSuccess: false, mirror: true });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("run_active");
    expect(await notifyColumn(id)).toBe(1);
    expect(await notifyAt(id)).toBe(SENTINEL_AT);
    await setStatus(env.DB, run.json.runId, "succeeded");
  });
});

// ------------------------------------------------- email notifications v1, Task 8: lastSkip

describe("lastSkip (a skipped scheduled run, R13)", () => {
  type Skip = { at: number; count: number; why: string; remoteName: string | null } | null;
  const skipOf = async (id: string): Promise<{ one: Skip; listed: Skip }> => {
    const one = await api<{ lastSkip: Skip }>("GET", `/api/jobs/${id}`);
    expect(one.status, one.text).toBe(200);
    const list = await api<{ id: string; lastSkip: Skip }[]>("GET", "/api/jobs");
    return { one: one.json.lastSkip, listed: list.json.find((j) => j.id === id)!.lastSkip };
  };

  it("a job never skipped has lastSkip null (POST, GET, list)", async () => {
    const res = await api<{ id: string; lastSkip: Skip }>("POST", "/api/jobs", jobBody(src, dst, { schedule: { cron: "0 2 * * *", tz: "UTC" } }));
    expect(res.status, res.text).toBe(201);
    expect(res.json.lastSkip).toBeNull();
    expect(await skipOf(res.json.id)).toEqual({ one: null, listed: null });
  });

  it("lastSkip is listed while that run is active, still listed after it ended, and null once a later run of the job was created", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" } });
    const blocking = await createRun(env.DB, id, ACTOR);
    // The skip is 10 s ago and the blocking run was made a minute before it; the next run is made now.
    const skipAt = Date.now() - 10_000;
    await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(skipAt - 60_000, blocking.id).run();
    expect(await recordSkip(env.DB, id, blocking.id, skipAt - 1_000)).toBe(1);
    expect(await recordSkip(env.DB, id, blocking.id, skipAt)).toBe(2);
    const expected = { at: skipAt, count: 2, why: "active", remoteName: null };
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });

    // The blocking run ends: the note stays (the owner still sees it the next morning).
    expect(await setStatus(env.DB, blocking.id, "succeeded")).toBe(true);
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
    // A PUT answers it too, so the editor keeps showing it after a save.
    const put = await api<{ lastSkip: Skip }>("PUT", `/api/jobs/${id}`, { enabled: false });
    expect(put.status, put.text).toBe(200);
    expect(put.json.lastSkip).toEqual(expected);

    // The job's next run (a manual one counts) is created after the skip: the note is gone.
    const next = await createRun(env.DB, id, ACTOR);
    expect(await skipOf(id)).toEqual({ one: null, listed: null });
    expect(await setStatus(env.DB, next.id, "succeeded")).toBe(true);
  });

  it("(M3) the blocking run itself never clears the note, even when it was created after skip_at", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" } });
    const blocking = await createRun(env.DB, id, ACTOR);
    // skip_at is the tick's scheduled time; "Run now" was pressed a few seconds after it.
    const skipAt = blocking.createdAt - 5_000;
    expect(await recordSkip(env.DB, id, blocking.id, skipAt)).toBe(1);
    const expected = { at: skipAt, count: 1, why: "active", remoteName: null };
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
    expect(await setStatus(env.DB, blocking.id, "succeeded")).toBe(true);
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
  });

  it("(M4) a verify run created after the skip does not clear the note; the next transfer run does", async () => {
    const id = await createJob({ schedule: { cron: "0 2 * * *", tz: "UTC" } });
    const blocking = await createRun(env.DB, id, ACTOR);
    const skipAt = Date.now() - 10_000;
    await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(skipAt - 60_000, blocking.id).run();
    expect(await recordSkip(env.DB, id, blocking.id, skipAt)).toBe(1);
    expect(await setStatus(env.DB, blocking.id, "succeeded")).toBe(true);
    const expected = { at: skipAt, count: 1, why: "active", remoteName: null };

    const verify = await createRun(env.DB, id, ACTOR, "manual", { verify: { mode: "quick", versions: true } });
    expect(verify.createdAt).toBeGreaterThan(skipAt);
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
    expect(await setStatus(env.DB, verify.id, "succeeded")).toBe(true);
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });

    const transfer = await createRun(env.DB, id, ACTOR);
    expect(await skipOf(id)).toEqual({ one: null, listed: null });
    expect(await setStatus(env.DB, transfer.id, "succeeded")).toBe(true);
  });

  it("recordSkip on a job that is gone returns 0 and writes nothing", async () => {
    const ghost = `gone-${crypto.randomUUID()}`;
    expect(await recordSkip(env.DB, ghost, "some-run", Date.now())).toBe(0);
    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id = ?").bind(ghost).first<{ n: number }>();
    expect(row!.n).toBe(0);
  });
});

/** A finished run of `jobId` as mirrorDecide leaves one it skipped for `n` too many deletions. */
async function tooManyRun(jobId: string, n: number): Promise<string> {
  const run = await createRun(env.DB, jobId, ACTOR);
  expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
  await env.DB.prepare("UPDATE runs SET mirror_state = 'skipped:too_many', mirror_pending = ? WHERE id = ?").bind(n, run.id).run();
  return run.id;
}

const NOTHING_TO_APPROVE = {
  code: "nothing_to_approve",
  message: "nothing to approve: the job's last finished run did not skip this many deletions as too many",
};

const COUNT_REQUIRED = {
  code: "invalid_run",
  message: "allowLargeDeletion needs approvedCount, the number of deletions approved (a whole number of at least 1)",
};

describe("runs with the large-deletion approval", () => {
  it("(review I-3) createRun(…, { allowLargeDelete: true, approvedCount }) approves the count of the latest finished too_many run and audits run.start and run.allow_large_delete", async () => {
    const jobId = await createJob();
    await tooManyRun(jobId, 7);
    const run = await createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true, approvedCount: 7 });
    expect(run).toMatchObject({
      status: "queued",
      allowLargeDelete: true,
      allowDeleteMax: 7,
      mirrorPending: null,
      filesDeleted: 0,
      warning: null,
      mirrorState: null,
    });
    expect(await getRun(env.DB, run.id)).toEqual(run);
    expect(await auditRows(run.id)).toEqual([
      { action: "run.start", actor: ACTOR },
      { action: "run.allow_large_delete", actor: ACTOR },
    ]);
  });

  it("(review I-3) createRun with the approval → 409 nothing_to_approve unless the latest finished run is skipped:too_many with exactly that count; no run, no audit row", async () => {
    const jobId = await createJob();
    const refused = async (approvedCount = 5) => {
      const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE job_id = ?").bind(jobId).first<{ n: number }>();
      const err = await createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true, approvedCount }).catch(
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ name: "ApiError", status: 409, ...NOTHING_TO_APPROVE });
      const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE job_id = ?").bind(jobId).first<{ n: number }>();
      expect(after!.n).toBe(before!.n);
    };
    await refused(); // no run at all
    const older = await tooManyRun(jobId, 5);
    const latest = await createRun(env.DB, jobId, ACTOR);
    expect(await setStatus(env.DB, latest.id, "succeeded")).toBe(true);
    await env.DB.prepare("UPDATE runs SET mirror_state = 'go' WHERE id = ?").bind(latest.id).run();
    await refused(); // an older too_many run does not count: the latest went ahead
    expect(older).not.toBe(latest.id);
    await env.DB.prepare("UPDATE runs SET mirror_state = 'skipped:empty_scan' WHERE id = ?").bind(latest.id).run();
    await refused(); // another skip is not a count to approve
    // The count the user confirmed is not the one waiting (a newer run skipped another count).
    await tooManyRun(jobId, 11);
    await refused(7);
    await refused(12);
    // A count that is not a positive integer never reaches D1.
    await expect(createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true })).rejects.toBeInstanceOf(RangeError);
    for (const approvedCount of [0, -1, 1.5, Number.NaN]) {
      await expect(createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true, approvedCount })).rejects.toBeInstanceOf(
        RangeError,
      );
    }
    // An active run: run_active, as without the option.
    await tooManyRun(jobId, 3);
    const active = await createRun(env.DB, jobId, ACTOR);
    const err = await createRun(env.DB, jobId, ACTOR, "manual", { allowLargeDelete: true, approvedCount: 3 }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ status: 409, code: "run_active" });
    expect(await auditRows(active.id)).toEqual([{ action: "run.start", actor: ACTOR }]);
  });

  it("without the option the flag is off and only run.start is audited", async () => {
    const run = await createRun(env.DB, await createJob(), ACTOR);
    expect(run.allowLargeDelete).toBe(false);
    expect((await getRun(env.DB, run.id))!.allowLargeDelete).toBe(false);
    expect(await auditRows(run.id)).toEqual([{ action: "run.start", actor: ACTOR }]);
  });
});

// --------------------------------------------- Plan 3A Task 2: run option, mirror rule, PUT guard

/** A request whose body is exactly `body` (the shared helper always sends a JSON value). */
async function rawApi<T = unknown>(method: "POST" | "PUT", path: string, body: string): Promise<ApiResult<T>> {
  const res = await exports.default.fetch(
    await authedRequest(`${APP}${path}`, {
      method,
      headers: { origin: APP, "content-type": "application/json" },
      body,
    }),
  );
  const text = await res.text();
  return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
}

/** A WebDAV remote; nothing is contacted, the config only has to validate. */
async function createDavRemote(): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", {
    name: uniqueName("dav"),
    type: "webdav",
    config: { baseUrl: "https://dav.fake.test/dav/t2-mirror/", username: "user", password: "pass" },
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

async function runCount(jobId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE job_id = ?").bind(jobId).first<{ n: number }>();
  return row!.n;
}

const MIRROR_UNSUPPORTED = {
  code: "mirror_unsupported",
  message: "mirror deletions on this destination need encrypted names (it may treat A.txt and a.txt as one file)",
};

describe("Run now with the large-deletion approval", () => {
  it("Run now with { allowLargeDeletion: true, approvedCount: 7 } on a mirror job whose last run skipped 7 stores the approval with cap 7", async () => {
    const id = await createJob({ mirror: true });
    await tooManyRun(id, 7);
    const res = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 7 });
    expect(res.status, res.text).toBe(202);
    const run = await getRun(env.DB, res.json.runId);
    expect(run).toMatchObject({ jobId: id, triggeredBy: "manual", allowLargeDelete: true, allowDeleteMax: 7 });
    expect(await auditRows(res.json.runId)).toEqual([
      { action: "run.start", actor: ACTOR },
      { action: "run.allow_large_delete", actor: ACTOR },
    ]);
  });

  it("(review I-3) Run now approving 7 while the last finished run skipped 11 → 409 nothing_to_approve, no run; approving 11 → cap 11", async () => {
    const id = await createJob({ mirror: true });
    await tooManyRun(id, 11);
    const before = await runCount(id);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 7 });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(NOTHING_TO_APPROVE);
    expect(await runCount(id)).toBe(before); // (createRun's own test shows no audit row lands either)
    // The count it did skip is approved.
    const ok = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 11 });
    expect(ok.status, ok.text).toBe(202);
    expect(await getRun(env.DB, ok.json.runId)).toMatchObject({ allowLargeDelete: true, allowDeleteMax: 11 });
  });

  it("(review I-3) Run now with allowLargeDeletion but no valid approvedCount → 400 invalid_run; approvedCount alone → 400; no run is created", async () => {
    const id = await createJob({ mirror: true });
    await tooManyRun(id, 7);
    const before = await runCount(id);
    for (const approvedCount of [undefined, 0, -7, 7.5, "7", null, true]) {
      const body = approvedCount === undefined ? { allowLargeDeletion: true } : { allowLargeDeletion: true, approvedCount };
      const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, body);
      expect(res.status, `${JSON.stringify(approvedCount)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(COUNT_REQUIRED);
    }
    for (const body of [{ approvedCount: 7 }, { allowLargeDeletion: false, approvedCount: 7 }]) {
      const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, body);
      expect(res.status, `${JSON.stringify(body)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_run", message: "approvedCount is only allowed with allowLargeDeletion: true" });
    }
    expect(await runCount(id)).toBe(before);
  });

  it("(review I-3) Run now with allowLargeDeletion and no skipped:too_many run before → 409 nothing_to_approve, and no run is created", async () => {
    const id = await createJob({ mirror: true });
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 7 });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(NOTHING_TO_APPROVE);
    expect(await runCount(id)).toBe(0);
    // Without the option the same job runs.
    const ok = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(ok.status, ok.text).toBe(202);
    expect(await getRun(env.DB, ok.json.runId)).toMatchObject({ allowLargeDelete: false, allowDeleteMax: null });
  });

  it("Run now with allowLargeDeletion on a job without mirror → 400 invalid_run, and no run is created", async () => {
    const id = await createJob();
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 1 });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error).toEqual({ code: "invalid_run", message: "allowLargeDeletion needs a job with mirror deletions on" });
    expect(await runCount(id)).toBe(0);
    // An unknown job is still 404, also with the option.
    const missing = await api<ApiError>("POST", `/api/jobs/${crypto.randomUUID()}/run`, { allowLargeDeletion: true, approvedCount: 1 });
    expect(missing.status, missing.text).toBe(404);
    // false asks for nothing, so it is fine on any job.
    const ok = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: false });
    expect(ok.status, ok.text).toBe(202);
    expect((await getRun(env.DB, ok.json.runId))!.allowLargeDelete).toBe(false);
    expect(await auditRows(ok.json.runId)).toEqual([{ action: "run.start", actor: ACTOR }]);
  });

  it("Run now with an empty body still works; a non-object body → 400 invalid_json; allowLargeDeletion: 1 → 400 invalid_run", async () => {
    for (const body of ["", "  \n\t "]) {
      const id = await createJob({ mirror: true });
      const res = await rawApi<{ runId: string }>("POST", `/api/jobs/${id}/run`, body);
      expect(res.status, `${JSON.stringify(body)}: ${res.text}`).toBe(202);
      expect((await getRun(env.DB, res.json.runId))!.allowLargeDelete).toBe(false);
    }

    const id = await createJob({ mirror: true });
    for (const body of ["[]", "null", "42", '"x"', "{not json", '[{"allowLargeDeletion":true}]']) {
      const res = await rawApi<ApiError>("POST", `/api/jobs/${id}/run`, body);
      expect(res.status, `${body}: ${res.text}`).toBe(400);
      expect(res.json.error.code).toBe("invalid_json");
    }
    for (const value of [1, "true", null, {}]) {
      const res = await api<ApiError>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: value });
      expect(res.status, `${JSON.stringify(value)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_run", message: "allowLargeDeletion must be true or false" });
    }
    expect(await runCount(id)).toBe(0);
  });

  it("readBody is unchanged: POST /api/jobs and PUT /api/jobs/:id with an empty body are still 400 invalid_json", async () => {
    const id = await createJob();
    const before = (await api<Job>("GET", `/api/jobs/${id}`)).json;
    for (const body of ["", "   "]) {
      const post = await rawApi<ApiError>("POST", "/api/jobs", body);
      expect(post.status, post.text).toBe(400);
      expect(post.json.error.code).toBe("invalid_json");
      const put = await rawApi<ApiError>("PUT", `/api/jobs/${id}`, body);
      expect(put.status, put.text).toBe(400);
      expect(put.json.error.code).toBe("invalid_json");
    }
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toEqual(before);
  });
});

describe("mirror name rule, versions folder, PUT ifUpdatedAt and glob segments", () => {
  it("mirror with plaintext names to a WebDAV destination → 400 mirror_unsupported; with encrypted names → 201; to S3 with plaintext names → 201", async () => {
    const s3 = await createRemote();
    const dav = await createDavRemote();

    for (const plaintext of [
      { transform: "encrypt", encryptNames: false },
      { transform: "plain" },
      { transform: "decrypt" },
      { transform: "decrypt", encryptNames: true },
    ]) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(s3, dav, { mirror: true, ...plaintext }));
      expect(res.status, `${JSON.stringify(plaintext)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(MIRROR_UNSUPPORTED);
    }

    const encrypted = await api<Job>("POST", "/api/jobs", jobBody(s3, dav, { mirror: true, transform: "encrypt" }));
    expect(encrypted.status, encrypted.text).toBe(201);
    expect(encrypted.json).toMatchObject({ mirror: true, transform: "encrypt", encryptNames: true });
    const toS3 = await api<Job>("POST", "/api/jobs", jobBody(dav, s3, { mirror: true, transform: "plain" }));
    expect(toS3.status, toS3.text).toBe(201);
    // Without mirror, plaintext names to WebDAV are fine.
    const noMirror = await api<Job>("POST", "/api/jobs", jobBody(s3, dav, { transform: "plain" }));
    expect(noMirror.status, noMirror.text).toBe(201);

    // PUT applies the rule to the merged job: switching names to plaintext, or mirror on.
    for (const [jobId, change] of [
      [encrypted.json.id, { encryptNames: false }],
      [encrypted.json.id, { transform: "plain" }],
      [noMirror.json.id, { mirror: true }],
    ] as const) {
      const before = (await api<Job>("GET", `/api/jobs/${jobId}`)).json;
      const res = await api<ApiError>("PUT", `/api/jobs/${jobId}`, change);
      expect(res.status, `${JSON.stringify(change)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(MIRROR_UNSUPPORTED);
      expect((await api<Job>("GET", `/api/jobs/${jobId}`)).json).toEqual(before);
    }
    // Moving the plaintext job's destination to S3 lets mirror on.
    const moved = await api<Job>("PUT", `/api/jobs/${noMirror.json.id}`, { mirror: true, dstRemoteId: s3 });
    expect(moved.status, moved.text).toBe(200);
    expect(moved.json).toMatchObject({ mirror: true, dstRemoteId: s3 });
  });

  it("PUT moving a plaintext mirror job's destination from S3 to WebDAV → 400 mirror_unsupported, job unchanged", async () => {
    const s3 = await createRemote();
    const dav = await createDavRemote();
    const created = await api<Job>("POST", "/api/jobs", jobBody(src, s3, { mirror: true, transform: "plain" }));
    expect(created.status, created.text).toBe(201);
    const before = (await api<Job>("GET", `/api/jobs/${created.json.id}`)).json;
    const res = await api<ApiError>("PUT", `/api/jobs/${created.json.id}`, { dstRemoteId: dav });
    expect(res.status, res.text).toBe(400);
    expect(res.json.error).toEqual(MIRROR_UNSUPPORTED);
    expect((await api<Job>("GET", `/api/jobs/${created.json.id}`)).json).toEqual(before);
    // The same move with mirror switched off in the same edit is fine.
    const off = await api<Job>("PUT", `/api/jobs/${created.json.id}`, { dstRemoteId: dav, mirror: false });
    expect(off.status, off.text).toBe(200);
    expect(off.json).toMatchObject({ mirror: false, dstRemoteId: dav });
  });

  it("the plaintext mirror rule fails closed: only a type declaring caseSensitiveNames === true allows it", () => {
    expect(plainNameMirrorAllowed("s3")).toBe(true);
    expect(plainNameMirrorAllowed("webdav")).toBe(false);
    expect(plainNameMirrorAllowed("sftp")).toBe(false);
    // A remote type this build does not know (a future adapter, a stale or tampered row).
    for (const type of ["ftp", "ftpx", "PCLOUD", "DROPBOX", "SFTP", "GDRIVE", "S3", "", "__proto__", "constructor", "toString"]) {
      expect(plainNameMirrorAllowed(type), type).toBe(false);
      expect(staticCapabilitiesOf(type), type).toBeNull();
    }
    // Of the known types, exactly WebDAV, SFTP, OneDrive and Dropbox are refused (derived from the same table).
    expect(Object.keys(SECRET_FIELDS).filter((type) => !plainNameMirrorAllowed(type))).toEqual(["webdav", "sftp", "onedrive", "dropbox"]);
    expect(plainNameMirrorAllowed("gdrive")).toBe(true);
  });

  it("a mirror job with plaintext names onto an SFTP destination is refused (mirror_unsupported); with encrypted names it saves", async () => {
    const s3 = await createRemote();
    // An SFTP remote; nothing is contacted, the config only has to validate.
    const created = await api<{ id: string }>("POST", "/api/remotes", {
      name: uniqueName("sftp"),
      type: "sftp",
      config: {
        host: "sftp.example.com",
        username: "backup",
        auth: "password",
        password: "t9-sftp-password",
        root: "backups",
        hostKeySha256: `SHA256:${"Ab0+/".repeat(8)}abc`,
      },
    });
    expect(created.status, created.text).toBe(201);
    const sftp = created.json.id;

    for (const plaintext of [{ transform: "encrypt", encryptNames: false }, { transform: "plain" }, { transform: "decrypt" }]) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(s3, sftp, { mirror: true, ...plaintext }));
      expect(res.status, `${JSON.stringify(plaintext)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(MIRROR_UNSUPPORTED);
    }
    const encrypted = await api<Job>("POST", "/api/jobs", jobBody(s3, sftp, { mirror: true, transform: "encrypt" }));
    expect(encrypted.status, encrypted.text).toBe(201);
    expect(encrypted.json).toMatchObject({ mirror: true, transform: "encrypt", encryptNames: true, dstRemoteId: sftp });
    // SFTP as the source of a plaintext mirror onto S3 is fine: the rule is about the destination.
    const fromSftp = await api<Job>("POST", "/api/jobs", jobBody(sftp, s3, { mirror: true, transform: "plain" }));
    expect(fromSftp.status, fromSftp.text).toBe(201);
    // PUT switching the encrypted job to plaintext names is refused too, the job unchanged.
    const before = (await api<Job>("GET", `/api/jobs/${encrypted.json.id}`)).json;
    const put = await api<ApiError>("PUT", `/api/jobs/${encrypted.json.id}`, { encryptNames: false });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error).toEqual(MIRROR_UNSUPPORTED);
    expect((await api<Job>("GET", `/api/jobs/${encrypted.json.id}`)).json).toEqual(before);
  });

  it("the static capabilities are the ones each type's Provider declares (one source of truth)", () => {
    const s3 = createProvider({
      type: "s3",
      config: {
        endpoint: "https://s3.fake.test",
        region: "auto",
        bucket: "b",
        accessKeyId: "id",
        secretAccessKey: "secret",
        pathStyle: true,
        prefix: "",
        fixedPartSize: false,
      },
    });
    const dav = createProvider({
      type: "webdav",
      config: { baseUrl: "https://dav.fake.test/dav/", username: "user", password: "pass" },
    });
    const sftp = createProvider({
      type: "sftp",
      config: {
        host: "sftp.example.com",
        port: 22,
        username: "u",
        auth: "password",
        password: "p",
        privateKey: "",
        passphrase: "",
        hostKeySha256: `SHA256:${"a".repeat(43)}`,
        root: "",
      },
    });
    expect(staticCapabilitiesOf("s3")).toEqual({ caseSensitiveNames: s3.capabilities.caseSensitiveNames });
    expect(staticCapabilitiesOf("webdav")).toEqual({ caseSensitiveNames: dav.capabilities.caseSensitiveNames });
    expect(staticCapabilitiesOf("sftp")).toEqual({ caseSensitiveNames: sftp.capabilities.caseSensitiveNames });
    expect(sftp.capabilities.caseSensitiveNames).toBe(false);
    expect(s3.capabilities.caseSensitiveNames).toBe(true);
    expect(dav.capabilities.caseSensitiveNames).toBe(false);
  });

  it("dstPath a/.ecs-versions/b → 400 invalid_path", async () => {
    const dir = { code: "invalid_path", message: "dstPath: must not be inside .ecs-versions" };
    for (const dstPath of ["a/.ecs-versions/b", "/a/.ecs-versions/b/", ".ecs-versions", "a/.ecs-versions"]) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { dstPath }));
      expect(res.status, `${dstPath}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(dir);
    }
    const id = await createJob();
    const put = await api<ApiError>("PUT", `/api/jobs/${id}`, { dstPath: "backup/.ecs-versions/x" });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error).toEqual(dir);
    // Only a whole segment counts.
    const ok = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { dstPath: "a/.ecs-versions-old/b" }));
    expect(ok.status, ok.text).toBe(201);
  });

  it("dstPath with a folded variant of .ecs-versions in any segment → 400 invalid_path", async () => {
    const dir = { code: "invalid_path", message: "dstPath: must not be inside .ecs-versions" };
    for (const dstPath of [
      "a/.ECS-Versions/x",
      ".ECS-VERSIONS",
      "a/b/.Ecs-Versions",
      "a/.ecs-versions./x",
      "a/.ecs-versions /x",
      "a/.ecs-versions. . /x",
      "a/\uff0eecs-versions/x",
    ]) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { dstPath }));
      expect(res.status, `${JSON.stringify(dstPath)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(dir);
    }
    const id = await createJob();
    const put = await api<ApiError>("PUT", `/api/jobs/${id}`, { dstPath: "a/.ECS-Versions/x" });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error).toEqual(dir);
    // Folding does not widen the rule to other names.
    for (const dstPath of ["a/.ECS-Versions-old/x", "a/ecs-versions/x", "a/.ecs_versions/x"]) {
      const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { dstPath }));
      expect(res.status, `${dstPath}: ${res.text}`).toBe(201);
    }
  });

  it("a decrypt job with encrypted names whose srcPath ends in a piece of a long name → 400 invalid_path (plan 2026-12-04 Ruling 20)", async () => {
    expect(PIECE_SOURCE_FOLDER).toBe(
      "srcPath: this folder is one piece of a long encrypted name (a folder named 0…). Choose the folder above it, or the folder named 1… at the end of the name",
    );
    const refused = { code: "invalid_path", message: PIECE_SOURCE_FOLDER };
    const keys = (await getAppKeys(env)).subkeys;
    const [piece, last] = splitStoredName(await encryptName(keys, "n".repeat(132)));
    const restore = { transform: "decrypt", encryptNames: true, kind: "migrate" };
    for (const srcPath of [`backup/${piece!}`, piece!, `/backup/${piece!}/`]) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { ...restore, srcPath }));
      expect(res.status, `${srcPath.slice(0, 12)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual(refused);
    }
    // On update: the source folder, or the transform or the names of a job whose folder is such a piece.
    const id = await createJob({ ...restore, srcPath: "backup" });
    const put = await api<ApiError>("PUT", `/api/jobs/${id}`, { srcPath: `backup/${piece!}` });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error).toEqual(refused);
    const plainId = await createJob({ transform: "plain", srcPath: `backup/${piece!}` });
    const toDecrypt = await api<ApiError>("PUT", `/api/jobs/${plainId}`, { transform: "decrypt", encryptNames: true, kind: "migrate" });
    expect(toDecrypt.status, toDecrypt.text).toBe(400);
    expect(toDecrypt.json.error).toEqual(refused);
    const namesId = await createJob({ transform: "decrypt", encryptNames: false, kind: "migrate", srcPath: `backup/${piece!}` });
    const toNames = await api<ApiError>("PUT", `/api/jobs/${namesId}`, { encryptNames: true });
    expect(toNames.status, toNames.text).toBe(400);
    expect(toNames.json.error).toEqual(refused);

    // Accepted: the same folder on a plain job, a decrypt job with plain names and an encrypt job.
    for (const fields of [{ transform: "plain" }, { transform: "decrypt", encryptNames: false, kind: "migrate" }, { transform: "encrypt" }]) {
      const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { ...fields, srcPath: `backup/${piece!}` }));
      expect(res.status, `${JSON.stringify(fields)}: ${res.text}`).toBe(201);
    }
    // Accepted on a decrypt job with encrypted names: a folder that ends in a whole group, a short
    // "0" name, a "0" name of 143 characters not all of the alphabet, a piece that is not the last
    // segment.
    for (const srcPath of [
      `backup/${piece!}/${last!}`,
      "backup/0abc",
      `backup/0${"a".repeat(141)}8`,
      `backup/0${"A".repeat(142)}`,
      `backup/${piece!}/plain`,
      `${piece!}/${last!}`,
    ]) {
      const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { ...restore, srcPath }));
      expect(res.status, `${srcPath.slice(0, 12)}: ${res.text}`).toBe(201);
    }
    const ok = await api<Job>("PUT", `/api/jobs/${id}`, { srcPath: `backup/${piece!}/${last!}` });
    expect(ok.status, ok.text).toBe(200);
  });

  it("keepVersionDays is stored as sent even when keepVersions is 0", async () => {
    const res = await api<Job>("POST", "/api/jobs", jobBody(src, dst, { keepVersions: 0, keepVersionDays: 30 }));
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({ keepVersions: 0, keepVersionDays: 30 });
  });

  it("PUT with a stale ifUpdatedAt → 409 job_changed; with the stored updatedAt → 200; without it → 200", async () => {
    const id = await createJob();
    await seedIndexAndVersions(id);
    const before = (await api<Job>("GET", `/api/jobs/${id}`)).json;

    // A stale value with a changed dstPath: nothing changes, index and version rows included.
    const stale = await api<ApiError>("PUT", `/api/jobs/${id}`, { dstPath: "backup/moved", ifUpdatedAt: before.updatedAt - 1 });
    expect(stale.status, stale.text).toBe(409);
    expect(stale.json.error.code).toBe("job_changed");
    expect(await rowsOf(id)).toEqual([2, 2]);
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toEqual(before);
    expect(await auditRows(id)).toEqual([{ action: "job.create", actor: ACTOR }]);

    const name = uniqueName("current");
    const current = await api<Job>("PUT", `/api/jobs/${id}`, { name, ifUpdatedAt: before.updatedAt });
    expect(current.status, current.text).toBe(200);
    expect(current.json.name).toBe(name);
    expect(current.json).not.toHaveProperty("ifUpdatedAt");
    expect(await rowsOf(id)).toEqual([2, 2]);

    const without = await api<Job>("PUT", `/api/jobs/${id}`, { keepVersions: 2 });
    expect(without.status, without.text).toBe(200);
    expect(without.json).toMatchObject({ name, keepVersions: 2 });

    for (const bad of [-1, 1.5, "1", null, true]) {
      const res = await api<ApiError>("PUT", `/api/jobs/${id}`, { name: uniqueName("bad"), ifUpdatedAt: bad });
      expect(res.status, `${JSON.stringify(bad)}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_job", message: "ifUpdatedAt must be a non-negative integer" });
    }
    expect((await api<Job>("GET", `/api/jobs/${id}`)).json).toEqual(without.json);
  });

  it("globs ../x, a/../b and ./a are refused with invalid_glob; **/*.jpg, a..b and .hidden/** are accepted", async () => {
    for (const [field, pattern] of [
      ["includeGlob", "../x"],
      ["includeGlob", "a/../b"],
      ["excludeGlob", "a/.."],
      ["excludeGlob", "**/a/./b"],
      ["excludeGlob", "*.tmp, ../up/**"],
    ] as const) {
      const res = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { [field]: pattern }));
      expect(res.status, `${pattern}: ${res.text}`).toBe(400);
      expect(res.json.error).toEqual({ code: "invalid_glob", message: `${field}: patterns must not contain . or .. segments` });
    }
    const dotSlash = await api<ApiError>("POST", "/api/jobs", jobBody(src, dst, { includeGlob: "./a" }));
    expect(dotSlash.status, dotSlash.text).toBe(400);
    expect(dotSlash.json.error.code).toBe("invalid_glob");

    const ok = await api<Job>(
      "POST",
      "/api/jobs",
      jobBody(src, dst, { includeGlob: "**/*.jpg, a..b", excludeGlob: ".hidden/**,*.,**/..cache/*" }),
    );
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json).toMatchObject({ includeGlob: "**/*.jpg, a..b", excludeGlob: ".hidden/**,*.,**/..cache/*" });

    const id = await createJob();
    const put = await api<ApiError>("PUT", `/api/jobs/${id}`, { excludeGlob: "x/../y" });
    expect(put.status, put.text).toBe(400);
    expect(put.json.error.code).toBe("invalid_glob");
  });
});

// ----------------------------------------------------------------- Plan 3D: verify runs

/** One index row, as a finished run of `jobId` would have left it. */
async function seedEntry(jobId: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id)
     VALUES (?, 'a.txt', 1, 1, NULL, 'backup/photos/a.txt', 113, 'earlier-run')`,
  )
    .bind(jobId)
    .run();
}

describe("POST /api/jobs/:id/verify (Plan 3D)", () => {
  it("POST /api/jobs/:id/verify answers 202 { runId } and starts a verify run; mode 'deep' → 400 invalid_run; an empty index → 409 nothing_to_verify", async () => {
    const id = await createJob();
    const empty = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(empty.status, empty.text).toBe(409);
    expect(empty.json.error).toEqual({ code: "nothing_to_verify", message: "nothing to verify: the job has not stored any file yet" });
    expect(await runCount(id)).toBe(0);

    await seedEntry(id);
    for (const body of [{ mode: "deep" }, {}, { mode: 1 }, { mode: "quick", versions: "yes" }, { mode: "quick", versions: null }, { mode: "quick", extra: true }]) {
      const res = await api<ApiError>("POST", `/api/jobs/${id}/verify`, body);
      expect(res.status, `${JSON.stringify(body)}: ${res.text}`).toBe(400);
      expect(res.json.error.code).toBe("invalid_run");
    }
    expect(await runCount(id)).toBe(0);

    const ok = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "full", versions: false });
    expect(ok.status, ok.text).toBe(202);
    expect(Object.keys(ok.json)).toEqual(["runId"]);
    const run = await getRun(env.DB, ok.json.runId);
    expect(run).toMatchObject({
      jobId: id,
      kind: "verify",
      verifyMode: "full",
      status: "queued",
      triggeredBy: "manual",
      createdBy: ACTOR,
      workflowInstanceId: ok.json.runId,
    });
    expect(parseVerifyState(run!.verifyState).versions).toBe(false);
    expect(await auditRows(ok.json.runId)).toEqual([{ action: "run.verify", actor: ACTOR }]);
    expect((await env.TRANSFER_RUN.get(ok.json.runId)).id).toBe(ok.json.runId);

    // versions defaults to true.
    await setStatus(env.DB, ok.json.runId, "succeeded");
    const again = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(again.status, again.text).toBe(202);
    expect(await getRun(env.DB, again.json.runId)).toMatchObject({ kind: "verify", verifyMode: "quick" });
    expect(parseVerifyState((await getRun(env.DB, again.json.runId))!.verifyState).versions).toBe(true);

    expect((await api<ApiError>("POST", `/api/jobs/${crypto.randomUUID()}/verify`, { mode: "quick" })).status).toBe(404);
  });

  it("a job with no live copy but previous versions has something to verify, unless versions is false", async () => {
    const id = await createJob();
    await env.DB.batch([
      insertVersionStmt(env.DB, {
        jobId: id,
        path: "gone.txt",
        dstPath: "backup/photos/gone.txt",
        versionPath: "backup/photos/.ecs-versions/gone.txt",
        size: 1,
        validator: null,
        reason: "deleted",
        createdAt: 1_000,
        runId: "earlier-run",
      }),
    ]);
    const without = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "quick", versions: false });
    expect(without.status, without.text).toBe(409);
    expect(without.json.error.code).toBe("nothing_to_verify");
    const withVersions = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(withVersions.status, withVersions.text).toBe(202);
  });

  it("Run now during a verify → 409 run_active; verify during a run → 409 run_active", async () => {
    const id = await createJob();
    await seedEntry(id);
    const verify = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(verify.status, verify.text).toBe(202);
    for (const status of ["queued", "transferring", "finalizing", "cancelling"] as const) {
      if (status !== "queued") await env.DB.prepare("UPDATE runs SET status = ? WHERE id = ?").bind(status, verify.json.runId).run();
      const run = await api<ApiError>("POST", `/api/jobs/${id}/run`);
      expect(run.status, `${status}: ${run.text}`).toBe(409);
      expect(run.json.error.code).toBe("run_active");
      const second = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "full" });
      expect(second.status, second.text).toBe(409);
      expect(second.json.error.code).toBe("run_active");
    }
    await setStatus(env.DB, verify.json.runId, "cancelled");

    // A transfer run blocks a verify, also when the index is empty (run_active comes first).
    const other = await createJob();
    const transfer = await api<{ runId: string }>("POST", `/api/jobs/${other}/run`);
    expect(transfer.status, transfer.text).toBe(202);
    const blocked = await api<ApiError>("POST", `/api/jobs/${other}/verify`, { mode: "quick" });
    expect(blocked.status, blocked.text).toBe(409);
    expect(blocked.json.error.code).toBe("run_active");
    expect(await runCount(other)).toBe(1);
  });

  it("the large-deletion approval ignores a verify run finished in between", async () => {
    const id = await createJob({ mirror: true });
    await seedEntry(id);
    const tooMany = await tooManyRun(id, 5);
    const verify = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(verify.status, verify.text).toBe(202);
    expect(await setStatus(env.DB, verify.json.runId, "succeeded")).toBe(true);
    // The verify run is unambiguously the newest finished run of the job.
    const created = (await getRun(env.DB, tooMany))!.createdAt;
    await env.DB.prepare("UPDATE runs SET created_at = ? WHERE id = ?").bind(created + 60_000, verify.json.runId).run();

    const approved = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`, { allowLargeDeletion: true, approvedCount: 5 });
    expect(approved.status, approved.text).toBe(202);
    expect(await getRun(env.DB, approved.json.runId)).toMatchObject({ kind: "transfer", allowLargeDelete: true, allowDeleteMax: 5 });
  });
});

// ------------------------------------------- email notifications v1, Task 2: the "Run now" refusal

describe("Run now and Verify on a remote that needs a reconnect (R12)", () => {
  afterAll(resetClients);

  interface Connected {
    id: string;
    name: string;
  }

  /** A job between two connected Google Drive remotes (the fake token endpoint; nothing is transferred). */
  async function oauthJob(): Promise<{ id: string; src: Connected; dst: Connected }> {
    const src = await connectOAuth("gdrive", "t2-src");
    const dst = await connectOAuth("gdrive", "t2-dst");
    const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(src.id, dst.id));
    expect(res.status, res.text).toBe(201);
    return { id: res.json.id, src, dst };
  }

  const flag = (remoteId: string) =>
    env.DB.prepare("UPDATE oauth_tokens SET reconnect = 'revoked', reconnect_at = ? WHERE remote_id = ?").bind(Date.now(), remoteId).run();
  const expireAt = (remoteId: string, at: number) =>
    env.DB.prepare("UPDATE oauth_tokens SET refresh_expires_at = ? WHERE remote_id = ?").bind(at, remoteId).run();
  const refusal = (name: string) => ({ code: "reconnect_needed", message: `Reconnect ${name} first` });

  it("Run now on a job whose source is flagged → 409 reconnect_needed naming it; no run row, no Workflow", async () => {
    const { id, src } = await oauthJob();
    await flag(src.id);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(refusal(src.name));
    // startRun was never reached: no run row, so no Workflow instance (its id is the run's).
    expect(await runCount(id)).toBe(0);
  });

  it("Run now on a job whose destination's refresh_expires_at is in the past → the same, naming the destination", async () => {
    const { id, dst } = await oauthJob();
    await expireAt(dst.id, Date.now() - 60_000);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(refusal(dst.name));
    expect(await runCount(id)).toBe(0);
  });

  it("Run now with an expiry in the future (even within the warning window) starts the run", async () => {
    const { id, src, dst } = await oauthJob();
    await expireAt(src.id, Date.now() + 3_600_000);
    await expireAt(dst.id, Date.now() + 7 * 86_400_000);
    const res = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(res.status, res.text).toBe(202);
    expect(await getRun(env.DB, res.json.runId)).toMatchObject({ jobId: id, kind: "transfer", status: "queued" });
  });

  it("Run now with both remotes blocked names the source (the first given)", async () => {
    const { id, src, dst } = await oauthJob();
    await flag(dst.id);
    await expireAt(src.id, Date.now() - 1);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(refusal(src.name));
    // The helper itself: the first of the ids in the order given; ids without a token row (S3, unknown) pass.
    const thrown = (ids: string[]) =>
      refuseIfReconnectNeeded(env.DB, ids, Date.now()).then(
        () => null,
        (err: { status: number; code: string; message: string }) => ({ status: err.status, code: err.code, message: err.message }),
      );
    expect(await thrown([dst.id, src.id])).toEqual({ status: 409, ...refusal(dst.name) });
    expect(await thrown([src.id, dst.id])).toEqual({ status: 409, ...refusal(src.name) });
    expect(await thrown([crypto.randomUUID(), await createRemote()])).toBeNull();
  });

  it("Run now of an unknown job is still 404 not_found", async () => {
    const res = await api<ApiError>("POST", `/api/jobs/${crypto.randomUUID()}/run`);
    expect(res.status, res.text).toBe(404);
    expect(res.json.error.code).toBe("not_found");
  });

  it("Verify checks the destination only: a flagged source still verifies; a flagged destination is refused", async () => {
    const { id, src, dst } = await oauthJob();
    await seedEntry(id);
    await flag(src.id);
    const ok = await api<{ runId: string }>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(ok.status, ok.text).toBe(202);
    expect(await getRun(env.DB, ok.json.runId)).toMatchObject({ kind: "verify" });
    await setStatus(env.DB, ok.json.runId, "succeeded");

    await flag(dst.id);
    const refused = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error).toEqual(refusal(dst.name));
    expect(await runCount(id)).toBe(1);
  });

  it("Verify with a flagged destination and an empty index → reconnect_needed, not nothing_to_verify (the refusal comes first)", async () => {
    const { id, dst } = await oauthJob();
    await flag(dst.id);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(refusal(dst.name));
    expect(await runCount(id)).toBe(0);
  });

  it("Verify on a job with an active run and a flagged destination → run_active (it comes first)", async () => {
    const { id, dst } = await oauthJob();
    await seedEntry(id);
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);
    await flag(dst.id);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/verify`, { mode: "quick" });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error.code).toBe("run_active");
  });

  it("Run now on a job with an active run and a flagged source → reconnect_needed (the refusal comes before startRun)", async () => {
    const { id, src } = await oauthJob();
    const run = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(run.status, run.text).toBe(202);
    await flag(src.id);
    const res = await api<ApiError>("POST", `/api/jobs/${id}/run`);
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(refusal(src.name));
    expect(await runCount(id)).toBe(1);
  });

  // ------------------------------------------ Task 8b: a scheduled run skipped for a reconnect

  type Skip = { at: number; count: number; why: string; remoteName: string | null } | null;
  const skipOf = async (id: string): Promise<{ one: Skip; listed: Skip }> => {
    const one = await api<{ lastSkip: Skip }>("GET", `/api/jobs/${id}`);
    expect(one.status, one.text).toBe(200);
    const list = await api<{ id: string; lastSkip: Skip }[]>("GET", "/api/jobs");
    return { one: one.json.lastSkip, listed: list.json.find((j) => j.id === id)!.lastSkip };
  };
  const skipColumns = async (id: string) =>
    env.DB.prepare("SELECT skip_count, skip_reason, skip_run_id, skip_remote_id FROM jobs WHERE id = ?").bind(id).first();

  it("(Task 8b) lastSkip has why reconnect and the remote's name, and is null once a run of the job was created after it", async () => {
    const { id, src } = await oauthJob();
    await flag(src.id);
    const skipAt = Date.now() - 10_000;
    expect(await recordReconnectSkip(env.DB, id, src.id, skipAt - 1_000)).toBe(1);
    expect(await recordReconnectSkip(env.DB, id, src.id, skipAt)).toBe(2);
    const expected = { at: skipAt, count: 2, why: "reconnect", remoteName: src.name };
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
    expect(await skipColumns(id)).toEqual({ skip_count: 2, skip_reason: "reconnect", skip_run_id: null, skip_remote_id: src.id });

    // Run now on that job is refused by Task 2's check (no run row, so the note stays).
    const refused = await api<ApiError>("POST", `/api/jobs/${id}/run`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error).toEqual(refusal(src.name));
    expect(await runCount(id)).toBe(0);
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });

    // The source reconnected (flag cleared): Run now starts, and the note is gone.
    await env.DB.prepare("UPDATE oauth_tokens SET reconnect = NULL, reconnect_at = NULL WHERE remote_id = ?").bind(src.id).run();
    const started = await api<{ runId: string }>("POST", `/api/jobs/${id}/run`);
    expect(started.status, started.text).toBe(202);
    expect(await skipOf(id)).toEqual({ one: null, listed: null });
    await setStatus(env.DB, started.json.runId, "succeeded");
  });

  it("(Task 8b) recordReconnectSkip counts per reason and remote: another remote, or an active-run skip in between, starts at 1", async () => {
    const { id, src, dst } = await oauthJob();
    const now = Date.now();
    expect(await recordReconnectSkip(env.DB, id, src.id, now - 3_000)).toBe(1);
    expect(await recordReconnectSkip(env.DB, id, dst.id, now - 2_000)).toBe(1);
    expect(await recordReconnectSkip(env.DB, id, dst.id, now - 1_000)).toBe(2);
    const run = await createRun(env.DB, id, ACTOR);
    expect(await recordSkip(env.DB, id, run.id, now)).toBe(1);
    expect(await recordReconnectSkip(env.DB, id, dst.id, now + 1_000)).toBe(1);
    expect(await skipColumns(id)).toEqual({ skip_count: 1, skip_reason: "reconnect", skip_run_id: null, skip_remote_id: dst.id });
    // And back: an active-run skip after a reconnect one starts at 1 too.
    expect(await recordSkip(env.DB, id, run.id, now + 2_000)).toBe(1);
    await setStatus(env.DB, run.id, "succeeded");
    // A job that is gone: 0, nothing written.
    expect(await recordReconnectSkip(env.DB, `gone-${crypto.randomUUID()}`, src.id, now)).toBe(0);
  });

  it("(Task 8b, M8) the remote of a reconnect skip deleted since: lastSkip has remoteName null", async () => {
    const { id, src } = await oauthJob();
    const skipAt = Date.now() - 10_000;
    expect(await recordReconnectSkip(env.DB, id, src.id, skipAt)).toBe(1);
    // A job's remote cannot be deleted: the job is moved to another remote first.
    const moved = await api("PUT", `/api/jobs/${id}`, { srcRemoteId: await createRemote() });
    expect(moved.status, moved.text).toBe(200);
    const removed = await api("DELETE", `/api/remotes/${src.id}`);
    expect(removed.status, removed.text).toBe(204);
    const expected = { at: skipAt, count: 1, why: "reconnect", remoteName: null };
    expect(await skipOf(id)).toEqual({ one: expected, listed: expected });
  });
});

// ------------------------------------------- the pCloud plan's Task 11, item 27: one pCloud remote's two folders

describe("the overlap check on one pCloud remote compares names as written (R17)", () => {
  afterAll(resetClients);

  it("Photos and photos/backup are two folders; Photos and Photos/backup overlap", async () => {
    // pCloud keeps A.txt and a.txt apart (measured at Gate 0 and Gate A step 7).
    expect(staticCapabilitiesOf("pcloud")?.caseSensitiveNames).toBe(true);
    const pc = await connectPcloud("t11-overlap");
    const ok = await api("POST", "/api/jobs", jobBody(pc.id, pc.id, { srcPath: "Photos", dstPath: "photos/backup" }));
    expect(ok.status, ok.text).toBe(201);
    const refused = await api<ApiError>("POST", "/api/jobs", jobBody(pc.id, pc.id, { srcPath: "Photos", dstPath: "Photos/backup" }));
    expect(refused.status, refused.text).toBe(400);
    expect(refused.json.error).toEqual({ code: "overlapping_paths", message: OVERLAPPING_PATHS });
  });
});
