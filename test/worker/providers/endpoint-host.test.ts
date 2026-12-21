// S3 and WebDAV remotes whose stored endpoint the host rules refuse (host-rules.ts; audit B L1,
// C L-1; ruling R6). The API refuses such a value at save (registry.test.ts), so these remotes are
// written around it, as an older rule set or a direct write could leave them. Every operation that
// would reach the remote fails connect-fatal HostNotAllowed before any request is sent, and the
// API answers a test and a listing of such a remote with the HOST_NOT_ALLOWED text.
// The test run sets ALLOW_LOCAL_HTTP="true": none of the hosts below is localhost or 127.0.0.1.
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { HOST_NOT_ALLOWED } from "../../../src/api/remotes.js";
import { insertRemote, providerFor } from "../../../src/db/remotes.js";
import type { RemoteConfig } from "../../../src/providers/registry.js";
import type { S3Config } from "../../../src/providers/s3.js";
import { isConnectFatal, type Provider } from "../../../src/providers/types.js";
import type { WebdavConfig } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { authedRequest } from "../access-token.js";

const APP = "https://app.example.com";
const ACTOR = "alice@example.com";

const S3_BASE: S3Config = {
  endpoint: "https://s3.fake.test",
  region: "us-east-1",
  bucket: "endpoint-host",
  accessKeyId: "eh-AKID",
  secretAccessKey: "eh-secret",
  pathStyle: true,
  prefix: "",
  fixedPartSize: false,
};
const DAV_BASE: WebdavConfig = { baseUrl: "https://dav.fake.test/dav/endpoint-host/", username: "me", password: "eh-password" };

const S3_REFUSED = ["https://10.0.0.5:9000", "https://[::1]", "https://nas.lan", "https://[::ffff:127.0.0.1]", "https://169.254.169.254"];
const DAV_REFUSED = ["https://192.168.1.10/dav/", "https://[::1]/dav/", "https://db.internal/dav/", "https://[64:ff9b::7f00:1]/dav/"];

let seq = 0;

/** Stores a remote with `config` directly in D1 (no validation), returning its id. */
async function stored(config: RemoteConfig): Promise<string> {
  const id = crypto.randomUUID();
  const now = Date.now();
  await insertRemote(
    env.DB,
    await getAppKeys(env),
    { id, name: `eh ${config.type} ${now}-${++seq}`, type: config.type, createdAt: now, updatedAt: now, createdBy: ACTOR },
    config,
  );
  return id;
}

const oneByte = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new Uint8Array([1]));
      c.close();
    },
  });

type Operation = [name: string, run: (p: Provider) => Promise<unknown>];

/** The operations both adapters send requests for. */
const COMMON: Operation[] = [
  ["testConnection", (p) => p.testConnection()],
  ["list", (p) => p.list("")],
  ["list a folder", (p) => p.list("dir")],
  ["stat", (p) => p.stat("a.bin")],
  ["read", (p) => p.read("a.bin")],
  ["read a range", (p) => p.read("a.bin", { start: 0, end: 1 })],
  ["write", (p) => p.write("a.bin", oneByte(), 1)],
  ["delete", (p) => p.delete("a.bin")],
  ["move", (p) => p.move("a.bin", "b.bin")],
];
// S3 has no folders (mkdirs is a no-op that sends nothing); WebDAV has no multipart upload or
// copy (each is a Fatal "not supported" that sends nothing).
const S3_OPERATIONS: Operation[] = [
  ...COMMON,
  ["beginUpload", (p) => p.beginUpload("a.bin")],
  ["copy", (p) => p.copy("a.bin", "b.bin")],
  ["copy with a known source", (p) => p.copy("a.bin", "b.bin", { size: 1, validator: null })],
];
const DAV_OPERATIONS: Operation[] = [...COMMON, ["mkdirs", (p) => p.mkdirs("dir/sub")]];

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return undefined;
}

/** Runs every operation on the stored remote with `fetch` observed: each fails HostNotAllowed, and nothing is fetched. */
async function expectEveryOperationRefused(id: string, operations: Operation[], message: string, host: string): Promise<void> {
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 500 }));
  try {
    const provider = await providerFor(env.DB, await getAppKeys(env), id);
    for (const [name, run] of operations) {
      const err = await caught(run(provider));
      expect(isConnectFatal(err), `${host} ${name}: ${String(err)}`).toBe(true);
      expect((err as { code: unknown }).code, `${host} ${name}`).toBe("HostNotAllowed");
      expect((err as Error).message, `${host} ${name}`).toBe(message);
    }
    expect(spy, host).not.toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
}

describe("a stored S3 or WebDAV endpoint the host rules refuse", () => {
  it("an S3 remote stored with a private endpoint (written around the API) fails every operation connect-fatal HostNotAllowed, and no request is sent", async () => {
    for (const endpoint of S3_REFUSED) {
      const id = await stored({ type: "s3", config: { ...S3_BASE, endpoint } });
      await expectEveryOperationRefused(id, S3_OPERATIONS, "s3 endpoint: HostNotAllowed", endpoint);
    }
    // Virtual-host style builds the same refusal.
    const id = await stored({ type: "s3", config: { ...S3_BASE, endpoint: "https://10.0.0.5", pathStyle: false } });
    await expectEveryOperationRefused(id, S3_OPERATIONS, "s3 endpoint: HostNotAllowed", "virtual-host");
  });

  it("the same for a WebDAV remote", async () => {
    for (const baseUrl of DAV_REFUSED) {
      const id = await stored({ type: "webdav", config: { ...DAV_BASE, baseUrl } });
      await expectEveryOperationRefused(id, DAV_OPERATIONS, "webdav URL: HostNotAllowed", baseUrl);
    }
  });

  it("the API answers a test and a listing of such a remote with 409 host_not_allowed and the HOST_NOT_ALLOWED text", async () => {
    const ids = [
      await stored({ type: "s3", config: { ...S3_BASE, endpoint: "https://169.254.169.254" } }),
      await stored({ type: "webdav", config: { ...DAV_BASE, baseUrl: "https://[::1]/dav/" } }),
    ];
    for (const id of ids) {
      const tested = await api<{ ok: boolean; detail?: string }>("POST", `/api/remotes/${id}/test`);
      expect(tested.status, tested.text).toBe(200);
      expect(tested.json).toEqual({ ok: false, detail: HOST_NOT_ALLOWED });
      const listed = await api<{ error: { code: string; message: string } }>("POST", `/api/remotes/${id}/list`, { path: "" });
      expect(listed.status, listed.text).toBe(409);
      expect(listed.json.error).toEqual({ code: "host_not_allowed", message: HOST_NOT_ALLOWED });
      for (const host of ["169.254.169.254", "::1"]) {
        expect(tested.text).not.toContain(host);
        expect(listed.text).not.toContain(host);
      }
    }
  });
});

async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: T }> {
  const init: RequestInit = { method, headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify(body ?? {}) };
  const res = await exports.default.fetch(await authedRequest(`${APP}${path}`, init));
  const text = await res.text();
  return { status: res.status, text, json: (text === "" ? null : JSON.parse(text)) as T };
}
