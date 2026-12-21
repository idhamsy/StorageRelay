// Audit A L1: a remote of a type this build does not know (the database was written by a newer
// build) is never unsealed: no job is created, imported or pointed at it, Run now and Verify refuse
// a job that uses it, and a job's browse refuses it, all with 409 remote_type_unknown and a job's
// text; an edit that keeps the remote (disable, rename) goes through (review 1). Its stored
// value here would not even open (`not sealed`): a path that tried would answer 500
// sealed_data_invalid (or treat it as unreadable) instead of 409.
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { REMOTE_TYPE_UNKNOWN_MESSAGE } from "../../../src/api/remotes.js";
import { JOB_REMOTE_TYPE_UNKNOWN_MESSAGE, jobSaveRemoteTypeUnknown, loadRemote } from "../../../src/db/remotes.js";
import { ApiError as HttpApiError } from "../../../src/http/errors.js";
import { getAppKeys } from "../../../src/secrets.js";
import { api, createRemote, holdWorkflows, jobBody, type ApiError } from "./jobs-helpers.js";

holdWorkflows();

const UNKNOWN_FOR_JOB = { code: "remote_type_unknown", message: JOB_REMOTE_TYPE_UNKNOWN_MESSAGE };
const unknownForSave = (side: "source" | "destination") => ({ code: "remote_type_unknown", message: jobSaveRemoteTypeUnknown(side) });

/** Remotes made foreign by a test, put back afterwards so no other test meets them. */
const restore: { id: string; type: string; sealed: string }[] = [];

/** Turns remote `id` into one of a type this build does not know, with a value that does not open. */
async function makeForeign(id: string): Promise<void> {
  const row = (await env.DB.prepare("SELECT type, config_sealed FROM remotes WHERE id = ?").bind(id).first<{ type: string; config_sealed: string }>())!;
  restore.push({ id, type: row.type, sealed: row.config_sealed });
  await env.DB.prepare("UPDATE remotes SET type = 'ftpx', config_sealed = 'not sealed' WHERE id = ?").bind(id).run();
}

afterEach(async () => {
  for (const r of restore.splice(0)) {
    await env.DB.prepare("UPDATE remotes SET type = ?, config_sealed = ? WHERE id = ?").bind(r.type, r.sealed, r.id).run();
  }
});

const runsOf = async (jobId: string) =>
  (await env.DB.prepare("SELECT id FROM runs WHERE job_id = ?").bind(jobId).all()).results;

describe("a remote of a type this build does not know (audit A L1)", () => {
  it("loadRemote refuses it with 409 remote_type_unknown before opening its value", async () => {
    const id = await createRemote();
    await makeForeign(id);
    const err = await loadRemote(env.DB, await getAppKeys(env), id).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpApiError);
    expect(err).toMatchObject({ status: 409, code: "remote_type_unknown", message: REMOTE_TYPE_UNKNOWN_MESSAGE });
  });

  it("a job cannot be created with it as the source or the destination, each named", async () => {
    const known = await createRemote();
    const foreign = await createRemote();
    await makeForeign(foreign);
    for (const [body, side] of [
      [jobBody(foreign, known), "source"],
      [jobBody(known, foreign), "destination"],
    ] as const) {
      const res = await api<ApiError>("POST", "/api/jobs", body);
      expect(res.status, res.text).toBe(409);
      expect(res.json.error).toEqual(unknownForSave(side));
    }
  });

  it("a job that uses it can be disabled and renamed (review 1), but not run or verified; no run is created", async () => {
    const src = await createRemote();
    const dst = await createRemote();
    const made = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dst));
    expect(made.status, made.text).toBe(201);
    const id = made.json.id;
    await makeForeign(dst);

    const off = await api<{ enabled: boolean }>("PUT", `/api/jobs/${id}`, { enabled: false });
    expect(off.status, off.text).toBe(200);
    expect(off.json.enabled).toBe(false);
    const renamed = await api<{ name: string }>("PUT", `/api/jobs/${id}`, { name: "renamed on a foreign remote" });
    expect(renamed.status, renamed.text).toBe(200);
    for (const [path, body] of [
      [`/api/jobs/${id}/run`, {}],
      [`/api/jobs/${id}/verify`, { mode: "quick" }],
    ] as const) {
      const res = await api<ApiError>("POST", path, body);
      expect(res.status, `${path} ${res.text}`).toBe(409);
      expect(res.json.error).toEqual(UNKNOWN_FOR_JOB);
    }
    expect(await runsOf(id)).toEqual([]);
  });

  it("a stored mirror job with plain names, or one whose folders overlap once folded, on such a remote can be disabled and renamed (round 3); pointing it at another such remote is refused", async () => {
    // Mirror with plain names, saved while the destination was S3.
    const src = await createRemote();
    const dst = await createRemote();
    const mirror = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dst, { transform: "plain", mirror: true }));
    expect(mirror.status, mirror.text).toBe(201);
    // One remote for both sides, Photos and photos/backup: apart on S3, folded once the type is unknown.
    const one = await createRemote();
    const overlap = await api<{ id: string }>("POST", "/api/jobs", jobBody(one, one, { srcPath: "Photos", dstPath: "photos/backup" }));
    expect(overlap.status, overlap.text).toBe(201);
    await makeForeign(dst);
    await makeForeign(one);
    for (const id of [mirror.json.id, overlap.json.id]) {
      const off = await api<{ enabled: boolean }>("PUT", `/api/jobs/${id}`, { enabled: false });
      expect(off.status, off.text).toBe(200);
      const renamed = await api("PUT", `/api/jobs/${id}`, { name: `renamed ${id}` });
      expect(renamed.status, renamed.text).toBe(200);
    }
    const other = await createRemote();
    await makeForeign(other);
    const moved = await api<ApiError>("PUT", `/api/jobs/${mirror.json.id}`, { dstRemoteId: other });
    expect(moved.status, moved.text).toBe(409);
    expect(moved.json.error).toEqual(unknownForSave("destination"));
  });

  it("an edit that points a job at it is refused, naming the side", async () => {
    const made = await api<{ id: string }>("POST", "/api/jobs", jobBody(await createRemote(), await createRemote()));
    expect(made.status, made.text).toBe(201);
    const foreign = await createRemote();
    await makeForeign(foreign);
    const res = await api<ApiError>("PUT", `/api/jobs/${made.json.id}`, { dstRemoteId: foreign });
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(unknownForSave("destination"));
  });

  it("Run now refuses it as the source too", async () => {
    const src = await createRemote();
    const made = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, await createRemote()));
    expect(made.status, made.text).toBe(201);
    await makeForeign(src);
    const res = await api<ApiError>("POST", `/api/jobs/${made.json.id}/run`, {});
    expect(res.status, res.text).toBe(409);
    expect(res.json.error).toEqual(UNKNOWN_FOR_JOB);
    expect(await runsOf(made.json.id)).toEqual([]);
  });

  it("browsing a job whose source or destination is of such a type answers the job's text, nothing opened", async () => {
    for (const side of ["source", "destination"] as const) {
      const src = await createRemote();
      const dst = await createRemote();
      const made = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dst, { encryptNames: true }));
      expect(made.status, made.text).toBe(201);
      await makeForeign(side === "source" ? src : dst);
      const res = await api<ApiError>("POST", "/api/browse/list", { jobId: made.json.id, path: "backup/photos" });
      expect(res.status, `${side} ${res.text}`).toBe(409);
      expect(res.json.error).toEqual(UNKNOWN_FOR_JOB);
    }
  });
});
