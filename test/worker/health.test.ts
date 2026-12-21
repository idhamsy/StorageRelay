import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import cliPackage from "../../packages/cli/package.json";
import cryptoPackage from "../../packages/crypto/package.json";
import { VERSION } from "../../src/api/health.js";
import { ApiError, jsonError } from "../../src/http/errors.js";
import { VERSION as APP_VERSION } from "../../src/version.js";
import { authedRequest } from "./access-token.js";

const TABLES = ["remotes", "jobs", "runs", "scan_queue", "run_items", "index_entries", "audit"];

describe("GET /api/health", () => {
  it("returns 200 with ok and the version", async () => {
    const res = await exports.default.fetch(await authedRequest("http://example.com/api/health"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ ok: true, version: "0.1.0" });
  });

  it("VERSION equals the version of packages/cli/package.json and of packages/crypto/package.json", () => {
    // One constant (src/version.ts); health re-exports it, settings and the settings file use it.
    expect(VERSION).toBe(APP_VERSION);
    expect(cliPackage.version).toBe(APP_VERSION);
    expect(cryptoPackage.version).toBe(APP_VERSION);
  });

  it("an unknown /api route is a JSON 404", async () => {
    const res = await exports.default.fetch(await authedRequest("http://example.com/api/nope"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
  });
});

describe("jsonError", () => {
  it("maps an ApiError to its status, code and message", async () => {
    const res = jsonError(new ApiError(409, "conflict", "a run is already active"));
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ error: { code: "conflict", message: "a run is already active" } });
  });

  it("maps anything else to a generic 500 that does not echo the error", async () => {
    const res = jsonError(new Error("secret=hunter2"));
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).not.toContain("hunter2");
    expect(JSON.parse(body)).toEqual({ error: { code: "internal", message: expect.any(String) } });
  });
});

describe("D1 schema", () => {
  it("has every table", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(expect.arrayContaining(TABLES));
  });

  it("allows at most one active run per job (runs_one_active_per_job)", async () => {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at) VALUES (?, ?, 's3', 'x', 'test', ?, ?)",
      ).bind("r1", "remote one", now, now),
      env.DB.prepare(
        `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, created_by, created_at, updated_at)
         VALUES ('j1', 'job one', 'r1', '/', 'r1', '/backup', 'encrypt', 'backup', 'test', ?, ?)`,
      ).bind(now, now),
    ]);
    const insertRun = (id: string, status: string) =>
      env.DB.prepare(
        "INSERT INTO runs (id, job_id, status, triggered_by, created_by, created_at) VALUES (?, 'j1', ?, 'manual', 'test', ?)",
      )
        .bind(id, status, now)
        .run();

    await insertRun("run-done", "succeeded");
    await insertRun("run-active", "queued");
    await expect(insertRun("run-second", "transferring")).rejects.toThrow(/UNIQUE constraint failed/);
    // Finished runs do not count against the limit.
    await expect(insertRun("run-failed", "failed")).resolves.toBeDefined();
  });
});
