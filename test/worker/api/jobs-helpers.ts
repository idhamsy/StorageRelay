// Shared helpers for the jobs and runs API tests: requests through the Worker's real fetch
// handler (Access JWT, CSRF guard) or through `app.fetch` with a substituted env.
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, expect } from "vitest";
import type { Env, TransferRunParams } from "../../../src/env.js";
import { app } from "../../../src/index.js";
import { authedRequest } from "../access-token.js";

export const APP = "https://app.example.com";
export const ACTOR = "alice@example.com";

export interface ApiResult<T = unknown> {
  status: number;
  text: string;
  json: T;
}

export interface ApiError {
  error: { code: string; message: string };
}

async function request(method: string, path: string, body?: unknown): Promise<Request> {
  const init: RequestInit = { method };
  if (method !== "GET") {
    init.headers = { origin: APP, "content-type": "application/json" };
    init.body = JSON.stringify(body ?? {});
  }
  return authedRequest(`${APP}${path}`, init);
}

async function result<T>(res: Response): Promise<ApiResult<T>> {
  const text = await res.text();
  return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
}

/** A request through the deployed Worker entrypoint (real bindings). */
export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  return result<T>(await exports.default.fetch(await request(method, path, body)));
}

/** The same request, but handled by the app with `envOverride` as its bindings. */
export async function apiWithEnv<T = unknown>(
  envOverride: Env,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult<T>> {
  return result<T>(await app.fetch(await request(method, path, body), envOverride));
}

let seq = 0;
export const uniqueName = (label: string) => `t9 ${label} ${Date.now()}-${++seq}`;

/** An S3 remote; nothing is contacted, the config only has to validate. */
export async function createRemote(): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/remotes", {
    name: uniqueName("remote"),
    type: "s3",
    config: {
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket: "t9-jobs",
      accessKeyId: "t9-AKID",
      secretAccessKey: "t9-secret",
      pathStyle: true,
    },
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

export function jobBody(src: string, dst: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: uniqueName("job"),
    srcRemoteId: src,
    srcPath: "photos",
    dstRemoteId: dst,
    dstPath: "backup/photos",
    transform: "encrypt",
    kind: "backup",
    ...extra,
  };
}

/** A job between two fresh remotes; returns its id. */
export async function createJob(extra: Record<string, unknown> = {}): Promise<string> {
  const src = await createRemote();
  const dst = await createRemote();
  const res = await api<{ id: string }>("POST", "/api/jobs", jobBody(src, dst, extra));
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

export async function auditRows(target: string): Promise<{ action: string; actor: string }[]> {
  const { results } = await env.DB.prepare("SELECT action, actor FROM audit WHERE target = ? ORDER BY id")
    .bind(target)
    .all<{ action: string; actor: string }>();
  return results;
}

/**
 * For files that test the API and the runs table, not the engine: "Run now" starts a real
 * TransferRun, so from `beforeAll` to `afterAll` every instance created stops at its first step
 * without touching its run (which stays queued).
 */
export function holdWorkflows(): void {
  let hold: Awaited<ReturnType<typeof introspectWorkflow>> | undefined;
  beforeAll(async () => {
    hold = await introspectWorkflow(env.TRANSFER_RUN);
    await hold.modifyAll(async (m) => {
      await m.mockStepResult({ name: "start" }, { halt: "queued" });
    });
  });
  afterAll(async () => {
    await hold?.dispose();
  });
}

/**
 * env whose TRANSFER_RUN.get is `get` (create still reaches the real binding): lets a test say
 * what a run's Workflow instance looks like without a real instance behind it.
 */
export function envWithWorkflowGet(get: (id: string) => Promise<unknown>): Env {
  const real = env.TRANSFER_RUN;
  const stub = {
    create: (o?: WorkflowInstanceCreateOptions<TransferRunParams>) => real.create(o),
    createBatch: () => {
      throw new Error("createBatch is not used");
    },
    get,
  } as unknown as Workflow<TransferRunParams>;
  return { ...env, TRANSFER_RUN: stub } as unknown as Env;
}

/** A `get` answering an instance in `status` for every id. */
export const instanceIn = (status: string) => async (id: string) => ({ id, status: async () => ({ status }) });

/** A `get` that rejects as the Workflows binding does for an unknown instance id. */
export const instanceMissing = async (): Promise<never> => {
  throw new Error("instance.not_found");
};
