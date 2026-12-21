// Whole runs with Google Drive and OneDrive remotes (Plan 3C Task 9): the TransferRun Workflow
// end to end. The remotes are connected through the real OAuth flow (test/worker/api/oauth-flow.ts)
// against the routed fakes (vitest.worker.config.ts): the fake token endpoint issues the access
// tokens, and the Drive and Graph fakes accept only those, so expiring or revoking one mid-run is
// seen by the adapters exactly as a provider would show it. Runs are started with "Run now" and
// driven to the end with `introspectWorkflow` (sleeps and retry delays disabled), as in
// sftp-run.test.ts.
//
// The fakes are shared with other test files: every Drive and OneDrive path here is under the
// top-level folder TOP, every S3 object under the bucket BUCKET (all reset in afterAll), and every
// remote has its own OAuth client id.
import { HEADER_LENGTH, createDecryptStream, readHeader } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { nameClash } from "../../../shared/item-messages.js";
import { getEntry } from "../../../src/db/index-entries.js";
import { listItems, selectItems, type RunItem } from "../../../src/db/items.js";
import { providerFor, loadRemote } from "../../../src/db/remotes.js";
import { getRun, type Run } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { getExportSize, putExportSize } from "../../../src/db/oauth.js";
import { DUPLICATE_NAME, EXPORT_TOO_LARGE, exportTooLargeWarning } from "../../../src/engine/scan.js";
import { openPartSession, transferPart } from "../../../src/engine/transfer-parts.js";
import { SOURCE_CHANGED, SOURCE_MISSING, type TransferCtx } from "../../../src/engine/transfer-whole.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { Transient, type Provider, type UploadSession } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { __testing, partCost, pathHash } from "../../../src/workflows/transfer-run.js";
import {
  DRIVE,
  GRAPH,
  api,
  connect,
  oauthFake,
  resetClients,
  storedTokens,
  unique,
  type OAuthKind,
} from "../api/oauth-flow.js";
import { b64, controlPost, driveMutate, readAll, sha256Hex, streamOf, testBytes, wrap } from "../provider-helpers.js";

const MiB = 1024 * 1024;
const LONG = { timeout: 180_000 };
const noSleep = { sleep: async () => {} };
const BUCKET = "t9-cloud";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every WebDAV path of this file is under this folder (reset in afterAll). */
const DAV_ROOT = `/dav/t9c-${RUN}/`;
/** Every Drive and OneDrive path of this file is under this top-level folder. */
const TOP = `t9c-${RUN}`;
/** 40 MiB + 7: three parts of 16 MiB once encrypted. */
const BIG = 40 * MiB + 7;
const SRC_REFUSED = "source refused access — reconnect the remote";

// ------------------------------------------------------------------------------------ bytes

async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  const out = new Uint8Array(await new Response((await p.read(path)).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
}

// ------------------------------------------------------------------------------------ sides

interface S3Side {
  id: string;
  provider: Provider;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Files under "out/", relative to it, sorted. */
  outNames(): Promise<string[]>;
}

async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t9c-AK",
    secretAccessKey: "t9c-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: false,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: `t9c s3 ${unique(label)}`, type: "s3", config });
  expect(res.status, res.text).toBe(201);
  const provider = createS3Provider(config, { retry: noSleep });
  const controlPath = (rel: string) => `/${BUCKET}/${prefix}/${rel}`;
  return {
    id: res.json.id,
    provider,
    put: (rel, bytes) => provider.write(rel, streamOf(bytes), bytes.length),
    outNames: async () => {
      const r = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(controlPath("out/"))}`);
      const d = (await r.json()) as { objects: { path: string; isDir?: boolean }[] };
      return d.objects
        .filter((o) => o.isDir !== true)
        .map((o) => o.path.slice(controlPath("out/").length))
        .sort();
    },
  };
}

interface DavSide {
  id: string;
  provider: Provider;
  /** Files under "out/", relative to it, sorted. */
  outNames(): Promise<string[]>;
}

/** A WebDAV remote on the routed fake, in a folder of its own under DAV_ROOT. */
async function davSide(label: string): Promise<DavSide> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`${DAV_ROOT.slice("/dav/".length)}${root}`);
  const baseUrl = `${DAV}${DAV_ROOT}${root}/`;
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: `t9c dav ${unique(label)}`, type: "webdav", config: { baseUrl, ...creds } });
  expect(res.status, res.text).toBe(201);
  const out = `${DAV_ROOT}${root}/out/`;
  return {
    id: res.json.id,
    provider: createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep }),
    outNames: async () => {
      const r = await fetch(`${DAV}/__dump?prefix=${encodeURIComponent(out)}`);
      const d = (await r.json()) as { objects: { path: string; isDir?: boolean }[] };
      return d.objects
        .filter((o) => o.isDir !== true)
        .map((o) => o.path.slice(out.length))
        .sort();
    },
  };
}

interface CloudFile {
  path: string;
  size: number;
}

interface CloudSide {
  id: string;
  type: OAuthKind;
  clientId: string;
  /** The remote-relative folder of this side: jobs use `<base>/in` and `<base>/out`. */
  base: string;
  /** A provider of the remote, built as the Workflow builds it (its own tokens). */
  reader(): Promise<Provider>;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Live files under `<base>/<dir>/` (relative to it), from the fake's dump; no trashed ones. */
  files(dir: string): Promise<CloudFile[]>;
  /** Upload sessions the fake still holds under `<base>/`. */
  sessions(): Promise<unknown[]>;
}

/**
 * A connected Drive or OneDrive remote. With `encodeNames`, "Encode special names" is then turned
 * on through the API (a `PUT` of `config.encodeNames`, as the remote form saves it).
 */
async function cloudSide(type: OAuthKind, label: string, opts: { encodeNames?: boolean } = {}): Promise<CloudSide> {
  const remote = await connect(type, label);
  if (opts.encodeNames !== undefined) {
    const res = await api("PUT", `/api/remotes/${remote.id}`, { name: remote.name, config: { encodeNames: opts.encodeNames } });
    expect(res.status, res.text).toBe(200);
  }
  const base = `${TOP}/${unique(label)}`;
  const keys = await getAppKeys(env);
  const reader = () => providerFor(env.DB, keys, remote.id);
  const origin = type === "gdrive" ? DRIVE : GRAPH;
  const dump = async () => {
    const r = await fetch(`${origin}/__dump?prefix=${encodeURIComponent(`/${base}/`)}`);
    expect(r.status).toBe(200);
    return (await r.json()) as {
      files?: { path: string; size: number | null; mimeType: string; trashed: boolean }[];
      items?: { path: string; kind: string; size: number }[];
      sessions: unknown[];
    };
  };
  return {
    id: remote.id,
    type,
    clientId: remote.clientId,
    base,
    reader,
    put: async (rel, bytes) => {
      const p = await reader();
      await p.write(`${base}/${rel}`, streamOf(bytes), bytes.length);
    },
    files: async (dir) => {
      const d = await dump();
      const prefix = `/${base}/${dir}/`;
      const all: CloudFile[] =
        type === "gdrive"
          ? (d.files ?? [])
              .filter((f) => !f.trashed && !f.mimeType.endsWith(".folder"))
              .map((f) => ({ path: f.path, size: f.size ?? 0 }))
          : (d.items ?? []).filter((i) => i.kind === "file").map((i) => ({ path: i.path, size: i.size }));
      return all
        .filter((f) => f.path.startsWith(prefix))
        .map((f) => ({ path: f.path.slice(prefix.length), size: f.size }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
    sessions: async () => (await dump()).sessions,
  };
}

/**
 * The native names of every live file under `<base>/<dir>/` on the Drive fake, as the chain of
 * names from that folder down (read through the files' parents, so a name holding "/" stays one
 * name), sorted.
 */
async function driveNames(base: string, dir: string): Promise<string[][]> {
  const r = await fetch(`${DRIVE}/__dump?prefix=${encodeURIComponent(`/${base}/${dir}/`)}`);
  expect(r.status).toBe(200);
  const d = (await r.json()) as { files: { id: string; path: string; name: string; mimeType: string; parent: string | null; trashed: boolean }[] };
  const top = d.files.find((f) => f.path === `/${base}/${dir}` && f.mimeType.endsWith(".folder"));
  expect(top, `/${base}/${dir}`).toBeDefined();
  const byId = new Map(d.files.map((f) => [f.id, f]));
  const out: string[][] = [];
  for (const f of d.files) {
    if (f.trashed || f.mimeType.endsWith(".folder")) continue;
    const names: string[] = [];
    for (let cur = f; cur.id !== top!.id; ) {
      names.unshift(cur.name);
      const up = cur.parent === null ? undefined : byId.get(cur.parent);
      expect(up, `the parent of ${cur.name}`).toBeDefined();
      cur = up!;
    }
    out.push(names);
  }
  return out.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
}

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: `t9c job ${unique("job")}`,
    kind: "backup",
    concurrency: 2,
    srcPath: "in",
    dstPath: "out",
    ...fields,
  });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

interface Finished {
  runId: string;
  run: Run;
  outputs: { status: string; continuedAs?: string }[];
}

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

async function itemsOf(runId: string): Promise<RunItem[]> {
  return (await listItems(env.DB, runId, { limit: 500 })).items;
}

function expectSucceeded(f: Finished, filesDone: number, bytesDone: number): void {
  // First, so a failed run shows its own error text.
  expect(f.run.error, "the run's error").toBeNull();
  expect(f.outputs.at(-1)).toEqual({ status: "succeeded" });
  expect(f.run).toMatchObject({ status: "succeeded", filesTotal: filesDone, filesDone, filesFailed: 0, bytesDone, error: null });
}

/**
 * The whole fetch of this isolate, observed (the Workflow's steps run here too): `see` gets every
 * request, `answered` its response status. Restored by afterEach.
 */
function observeFetch(see: (req: Request) => void, answered?: (req: Request, status: number) => void): void {
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input as RequestInfo, init);
    see(req);
    const res = await real(req);
    answered?.(req, res.status);
    return res;
  });
}

afterEach(() => {
  __testing.reset();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await controlPost(DRIVE, "/__reset", { pathPrefix: `/${TOP}/` }).catch(() => undefined);
  await controlPost(GRAPH, "/__reset", { pathPrefix: `/${TOP}/` }).catch(() => undefined);
  await controlPost(S3, "/__reset", { pathPrefix: `/${BUCKET}/` }).catch(() => undefined);
  await controlPost(DAV, "/__reset", { pathPrefix: DAV_ROOT }).catch(() => undefined);
  await resetClients();
});

// ================================================================================== tests

describe("Google Drive in whole runs", LONG, () => {
  it("encrypt S3 → Drive: small files and one multipart file arrive; the second run copies nothing", async () => {
    const src = await s3Side("s3-drive");
    const big = testBytes(BIG, 9101);
    await src.put("in/big.bin", big);
    let small = 0;
    for (let i = 0; i < 5; i++) {
      await src.put(`in/s/f-${i}.txt`, testBytes(100 + i, 9200 + i));
      small += 100 + i;
    }
    const dst = await cloudSide("gdrive", "s3-drive");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: 16,
    });

    const first = await runJob(job);
    expectSucceeded(first, 6, BIG + small);
    const files1 = await dst.files("out");
    expect(files1.map((f) => f.path)).toEqual(["big.bin", "s/f-0.txt", "s/f-1.txt", "s/f-2.txt", "s/f-3.txt", "s/f-4.txt"]);
    expect(await dst.sessions()).toEqual([]);
    const reader = await dst.reader();
    expect(await sha256Hex(await decryptAll(reader, `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(await decryptAll(reader, `${dst.base}/out/s/f-3.txt`)).toEqual(testBytes(103, 9203));

    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 6, filesDone: 0, filesSkipped: 6, filesFailed: 0 });
    expect(await dst.files("out")).toEqual(files1);
  });

  it("encrypt Drive → S3 with the token expiring mid-run: the run refreshes and succeeds", async () => {
    const src = await cloudSide("gdrive", "expiring");
    const bytes = [testBytes(3000, 9301), testBytes(70_000, 9302), testBytes(12, 9303)];
    for (let i = 0; i < bytes.length; i++) await src.put(`in/f-${i}.bin`, bytes[i]!);
    const dst = await s3Side("expiring");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });

    // After the scan (the second step that builds providers), the access token every later step
    // finds in the store is expired at the provider: Drive answers 401, the adapter refreshes.
    let calls = 0;
    let expired: string | null = null;
    __testing.wrapProviders = async (p) => {
      calls++;
      if (calls === 2 && expired === null) {
        const t = await storedTokens(src.id);
        expect(t).not.toBeNull();
        expired = t!.accessToken;
        await oauthFake.expire(expired);
      }
      return p;
    };
    const done = await runJob(job);
    expectSucceeded(done, 3, 3000 + 70_000 + 12);
    expect(expired).not.toBeNull();
    const after = await storedTokens(src.id);
    expect(after?.accessToken).not.toBe(expired);
    // The refreshed token was saved for the next step and the next run; the remote is fine.
    const listed = await api<{ id: string; auth?: string }[]>("GET", "/api/remotes");
    expect(listed.json.find((r) => r.id === src.id)?.auth).toBe("ok");
    expect(await dst.outNames()).toEqual(["f-0.bin", "f-1.bin", "f-2.bin"]);
    for (let i = 0; i < bytes.length; i++) expect(await decryptAll(dst.provider, `out/f-${i}.bin`)).toEqual(bytes[i]);
  });

  it("decrypt Drive → S3 restores the bytes", async () => {
    // Encrypted onto Drive first (one file large enough to be read back in ranged parts).
    const plain = await s3Side("dec-src");
    const big = testBytes(18 * MiB + 5, 9401);
    const small = testBytes(999, 9402);
    await plain.put("in/big.bin", big);
    await plain.put("in/small.txt", small);
    const drive = await cloudSide("gdrive", "dec");
    const enc = await createJob({ srcRemoteId: plain.id, dstRemoteId: drive.id, dstPath: `${drive.base}/vault`, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    expect((await runJob(enc)).run.status).toBe("succeeded");

    const back = await s3Side("dec-dst");
    const dec = await createJob({ srcRemoteId: drive.id, srcPath: `${drive.base}/vault`, dstRemoteId: back.id, transform: "decrypt", encryptNames: false, partSizeMib: 16 });
    const done = await runJob(dec);
    expect(done.run).toMatchObject({ status: "succeeded", filesDone: 2, filesFailed: 0 });
    expect(await back.outNames()).toEqual(["big.bin", "small.txt"]);
    expect(await sha256Hex(await readAll(back.provider, "out/big.bin"))).toBe(await sha256Hex(big));
    expect(await readAll(back.provider, "out/small.txt")).toEqual(small);
  });

  // Real account, 2026-12-18: the platform started a batch step again ("internal workflows error")
  // while its first attempt's small upload was still going; both attempts opened a create session
  // for the same new name, the first committed first, and the retry's D20 check found the older
  // file. Same bytes (a plain job): the retry removes its own copy and the item is done, once.
  it("a batch step started again while its first attempt's small Drive upload commits first: the item ends done once, one live file", async () => {
    const src = await s3Side("restart");
    const bytes = testBytes(2000, 9601);
    await src.put("in/x.bin", bytes);
    const dst = await cloudSide("gdrive", "restart");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 1 });

    const latch = () => {
      let open!: () => void;
      const wait = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { wait, open };
    };
    const firstHeld = latch(); // attempt 1's session is open and its bytes are held
    const secondHeld = latch(); // attempt 2's session is open and its bytes are held
    const firstDone = latch(); // attempt 1's write (its commit and D20 check) has settled
    /** `body`, held after its first chunk: `reached` is called, then nothing more flows until `until`. */
    const held = (body: ReadableStream<Uint8Array>, reached: () => void, until: Promise<unknown>) => {
      let first = true;
      return body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, controller) {
            controller.enqueue(chunk);
            if (first) {
              first = false;
              reached();
              await until;
            }
          },
        }),
      );
    };
    let stale: Promise<unknown> | null = null;
    __testing.stepBody = (name, body) => {
      if (name !== "batch:0") return body;
      stale = body;
      // The platform gives up on the attempt while its upload is held, and starts the step again;
      // the first attempt's callback goes on.
      return firstHeld.wait.then(() => ({ retry: "Transient" }));
    };
    let writes = 0;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          writes++;
          if (writes === 1) {
            // Attempt 1 commits once attempt 2 has opened its own create session.
            try {
              return await p.dst.write(path, held(body, firstHeld.open, secondHeld.wait), size);
            } finally {
              firstDone.open();
            }
          }
          if (writes === 2) {
            // Attempt 2 commits after attempt 1, strictly later (Drive's createdTime decides).
            const after = firstDone.wait.then(() => new Promise((resolve) => setTimeout(resolve, 5)));
            return p.dst.write(path, held(body, secondHeld.open, after), size);
          }
          return p.dst.write(path, body, size);
        },
      }),
    });

    const done = await runJob(job);
    expect(stale).not.toBeNull();
    await stale; // the first attempt's body, which outlived its step
    expect(writes).toBe(2);
    expectSucceeded(done, 1, bytes.length);
    const items = await itemsOf(done.runId);
    expect(items.map((i) => [i.path, i.status])).toEqual([["x.bin", "done"]]);
    expect(await getEntry(env.DB, job, "x.bin")).not.toBeNull();
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ?").bind(job).first<{ n: number }>();
    expect(n?.n).toBe(1);
    expect(await dst.files("out")).toEqual([{ path: "x.bin", size: bytes.length }]);
    expect(await readAll(await dst.reader(), `${dst.base}/out/x.bin`)).toEqual(bytes);
  });

  it("a multipart part to Drive retried under a persisted plan resends no byte the session already has", async () => {
    const src = await s3Side("retry");
    const big = testBytes(BIG, 9501);
    await src.put("in/big.bin", big);
    const dst = await cloudSide("gdrive", "retry");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    // Every byte range PUT to a Drive upload session (status queries carry no bytes).
    const ranges: { start: number; end: number }[] = [];
    observeFetch((req) => {
      const url = new URL(req.url);
      if (url.hostname !== "www.googleapis.com" || req.method !== "PUT" || !url.pathname.startsWith("/upload/")) return;
      const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(req.headers.get("content-range") ?? "");
      if (m !== null) ranges.push({ start: Number(m[1]), end: Number(m[2]) + 1 });
    });

    // The state a crash leaves after part 2 went up but before the database recorded it: the
    // part is sent, then the item's row (session, carry) and the run's bytes are put back as they
    // were, with part_in_flight = 1, and the step fails. S3's ETag is a strong validator, so the
    // retry re-seals the same part under the persisted plan and the session skips what it holds.
    let crashed = false;
    const outcomes: unknown[] = [];
    __testing.transferPart = async (ctx, item, k, opts) => {
      if (k === 1 && !crashed) {
        crashed = true;
        const row = await env.DB.prepare("SELECT session_sealed, unsent_sealed FROM run_items WHERE run_id = ? AND path = ?")
          .bind(ctx.run.id, item.path)
          .first<{ session_sealed: string; unsent_sealed: string | null }>();
        const bytes = await env.DB.prepare("SELECT bytes_done FROM runs WHERE id = ?").bind(ctx.run.id).first<{ bytes_done: number }>();
        expect(await transferPart(ctx, item, k, opts)).toBe("ok");
        await env.DB.prepare(
          "UPDATE run_items SET session_sealed = ?, unsent_sealed = ?, parts_done = 1, part_in_flight = 1 WHERE run_id = ? AND path = ?",
        )
          .bind(row!.session_sealed, row!.unsent_sealed, ctx.run.id, item.path)
          .run();
        await env.DB.prepare("UPDATE runs SET bytes_done = ? WHERE id = ?").bind(bytes!.bytes_done, ctx.run.id).run();
        throw new Transient("connection lost");
      }
      const r = await transferPart(ctx, item, k, opts);
      outcomes.push(r);
      return r;
    };

    const done = await runJob(job);
    expectSucceeded(done, 1, BIG);
    expect(crashed).toBe(true);
    expect(outcomes).not.toContain("restarted");
    expect((await itemsOf(done.runId))[0]).toMatchObject({ status: "done" });
    // The ranges sent cover the file once: in order, no gap, no byte twice.
    const [file] = await dst.files("out");
    expect(file!.path).toBe("big.bin");
    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    let at = 0;
    for (const r of sorted) {
      expect(r.start, JSON.stringify(sorted)).toBe(at);
      at = r.end;
    }
    expect(at).toBe(file!.size);
    expect(await sha256Hex(await decryptAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
  });

  it("the refresh token revoked mid-run: the run fails 'refused access — reconnect the remote' and the remote shows auth: 'reconnect'", async () => {
    const src = await cloudSide("gdrive", "revoked");
    for (let i = 0; i < 3; i++) await src.put(`in/r-${i}.txt`, testBytes(500 + i, 9600 + i));
    const dst = await s3Side("revoked");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });
    const refreshToken = ((await loadRemote(env.DB, await getAppKeys(env), src.id)).config as { refreshToken: string }).refreshToken;

    // After the scan the user revokes the app's access at Google (grant, refresh and access tokens).
    let calls = 0;
    __testing.wrapProviders = async (p) => {
      if (++calls === 2) await oauthFake.revoke(refreshToken);
      return p;
    };
    const done = await runJob(job);
    expect(done.outputs.at(-1)).toEqual({ status: "failed" });
    expect(done.run.status).toBe("failed");
    expect(done.run.error).toBe(SRC_REFUSED);
    expect(done.run.error).toContain("refused access — reconnect the remote");
    const listed = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
    expect(listed.json.find((r) => r.id === src.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
    // Nothing secret in what the run stored.
    for (const item of await itemsOf(done.runId)) expect(item.error ?? "").not.toMatch(/rt-|at-\d/);
  });

  it("a source folder with two files of one name: that item fails DUPLICATE_NAME, the rest copy", async () => {
    const src = await cloudSide("gdrive", "dup");
    // Drive allows two files of one name in a folder (created out of band, as another app would).
    for (const content of ["first twin", "second twin"]) {
      await controlPost(DRIVE, "/__mutate", { parent: `/${src.base}/in`, name: "twin.txt", bytes: btoa(content) });
    }
    await controlPost(DRIVE, "/__mutate", { parent: `/${src.base}/in`, name: "solo.txt", bytes: btoa("solo") });
    const dst = await s3Side("dup");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "twin.txt")).toMatchObject({ status: "failed", error: DUPLICATE_NAME });
    expect(items.find((i) => i.path === "solo.txt")).toMatchObject({ status: "done" });
    expect(await dst.outNames()).toEqual(["solo.txt"]);
    expect(new TextDecoder().decode(await readAll(dst.provider, "out/solo.txt"))).toBe("solo");
  });
});

describe("Google documents in whole runs (Task 10)", LONG, () => {
  const DOC = "application/vnd.google-apps.document";
  const T = "2026-11-01T10:00:00.000Z";

    it("workflow: encrypt Drive → S3 copies an exported document; the next run skips it", async () => {
    const src = await cloudSide("gdrive", "gdoc");
    const exported = testBytes(70_000, 9901);
    const docId = await driveMutate({ parent: `/${src.base}/in`, name: "Report", mimeType: DOC, exportBytes: b64(exported), modifiedTime: T });
    const plain = testBytes(1234, 9902);
    await src.put("in/plain.bin", plain);
    // A stale size for this very version in the cache: the scan lists it, the transfer's stat
    // exports the document and settles the size (D19).
    await putExportSize(env.DB, src.id, docId, T, 60_000, Date.now());
    const dst = await s3Side("gdoc");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false });

    const first = await runJob(job);
    expectSucceeded(first, 2, exported.length + plain.length);
    expect(first.run.bytesTotal).toBe(exported.length + plain.length);
    expect(await dst.outNames()).toEqual(["Report.docx", "plain.bin"]);
    expect(await decryptAll(dst.provider, "out/Report.docx")).toEqual(exported);
    expect(await decryptAll(dst.provider, "out/plain.bin")).toEqual(plain);
    expect(await getExportSize(env.DB, src.id, docId, Date.now())).toEqual({ modifiedTime: T, size: exported.length });

    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 0, filesSkipped: 2, filesFailed: 0 });
  });

  it("mirror: a document that became too large keeps its destination copy (its failed item sits at the indexed path; nothing is deleted)", async () => {
    const src = await cloudSide("gdrive", "gdoc-mirror");
    const docId = await driveMutate({ parent: `/${src.base}/in`, name: "Report", mimeType: DOC, exportBytes: b64(testBytes(5000, 9911)), modifiedTime: T });
    await src.put("in/b.txt", testBytes(20, 9912));
    const dst = await s3Side("gdoc-mirror");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: `${src.base}/in`,
      dstRemoteId: dst.id,
      transform: "plain",
      encryptNames: false,
      mirror: true,
    });
    expectSucceeded(await runJob(job), 2, 5000 + 20);
    expect(await dst.outNames()).toEqual(["Report.docx", "b.txt"]);

    // The document is edited past the export limit (Drive refuses to export it), and b.txt is deleted.
    await driveMutate({ id: docId, exportBytes: b64(testBytes(6000, 9913)) });
    await controlPost(DRIVE, "/__fault", {
      method: "GET",
      pathPrefix: `/drive/v3/files/${docId}/export`,
      status: 403,
      count: 1,
      reason: "exportSizeLimitExceeded",
      path: `/${src.base}/in/Report`,
    });
    await (await src.reader()).delete(`${src.base}/in/b.txt`);

    const second = await runJob(job);
    expect(second.run).toMatchObject({
      status: "succeeded_with_errors",
      filesFailed: 1,
      filesDeleted: 1,
      warning: exportTooLargeWarning(1),
    });
    const items = await itemsOf(second.runId);
    expect(items.find((i) => i.path === "Report.docx")).toMatchObject({ status: "failed", error: EXPORT_TOO_LARGE });
    expect(await dst.outNames()).toEqual(["Report.docx"]);
  });
});

describe("OneDrive in whole runs", LONG, () => {
  it("encrypt S3 → OneDrive with versions on: the replaced file is copied to .ecs-versions before the upload commits", async () => {
    const src = await s3Side("versions");
    const v1 = testBytes(2000, 9701);
    const v2 = testBytes(2100, 9702);
    await src.put("in/a.txt", v1);
    await src.put("in/b.txt", testBytes(10, 9703));
    const dst = await cloudSide("onedrive", "versions");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      keepVersions: 2,
    });
    expectSucceeded(await runJob(job), 2, 2010);

    await src.put("in/a.txt", v2);
    const events: string[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        copy: async (from: string, to: string, known?: Parameters<Provider["copy"]>[2]) => {
          await p.dst.copy(from, to, known);
          events.push(`copied ${to.includes("/.ecs-versions/") ? "version" : "other"}`);
        },
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          await p.dst.write(path, body, size);
          events.push(`written ${path.slice(path.lastIndexOf("/") + 1)}`);
        },
      }),
    });
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 1, filesFailed: 0 });
    expect(events).toEqual(["copied version", "written a.txt"]);

    const versions = await listVersions(env.DB, job, "a.txt");
    expect(versions).toMatchObject([{ reason: "replaced", expired: false }]);
    const versionPath = versions[0]!.versionPath;
    expect(versionPath).toContain("/.ecs-versions/");
    const reader = await dst.reader();
    expect(await decryptAll(reader, versionPath)).toEqual(v1);
    expect(await decryptAll(reader, `${dst.base}/out/a.txt`)).toEqual(v2);
    const out = await dst.files("out");
    expect(out.filter((f) => f.path.startsWith(".ecs-versions/"))).toHaveLength(1);
    expect(out.filter((f) => !f.path.startsWith(".ecs-versions/")).map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
  });

  it("(final review B I-1) plain S3 → OneDrive with two names differing only in case: one is done, the other fails name-case, the destination keeps the done one's bytes", async () => {
    const src = await s3Side("case");
    const upper = testBytes(1500, 9721);
    const lower = testBytes(1700, 9722);
    await src.put("in/Report.txt", upper);
    await src.put("in/report.txt", lower);
    await src.put("in/other.txt", testBytes(20, 9723));
    const dst = await cloudSide("onedrive", "case");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 3 });

    for (const n of [1, 2]) {
      const done = await runJob(job);
      expect(done.run, `run ${n}`).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
      const items = await itemsOf(done.runId);
      const cased = items.filter((i) => i.path.toLowerCase() === "report.txt");
      // Run 2: Report.txt is unchanged and the only entry with its clash key, so the scan settled
      // it (no item; plan 2026-12-02 "fewer D1 writes", Task 8); it still wins its group.
      expect(cased, `run ${n}`).toHaveLength(n === 1 ? 2 : 1);
      const failed = cased.filter((i) => i.status === "failed");
      expect(failed, `run ${n}`).toHaveLength(1);
      // Goal 8a: the plan copies the first in code-point order and fails the other naming it.
      expect(failed[0]).toMatchObject({ path: "report.txt", error: nameClash("case", "Report.txt") });
      if (n === 1) expect(cased.find((i) => i.status !== "failed")).toMatchObject({ path: "Report.txt", status: "done" });
      else expect((await getEntry(env.DB, job, "Report.txt"))?.seenRunId).toBe(done.runId);
      // One file at the destination, under the done item's name, holding its bytes.
      const files = await dst.files("out");
      expect(files.map((f) => f.path)).toEqual(["Report.txt", "other.txt"]);
      expect(await readAll(await dst.reader(), `${dst.base}/out/Report.txt`)).toEqual(upper);
    }
  });

  it("(I-1, folders) plain S3 → OneDrive with Docs/a.txt and docs/a.txt: one is done, the other fails name-case, the destination keeps the done one's bytes", async () => {
    const src = await s3Side("folder-case");
    const upper = testBytes(1200, 9761);
    const lower = testBytes(1300, 9762);
    await src.put("in/Docs/a.txt", upper);
    await src.put("in/docs/a.txt", lower);
    await src.put("in/other.txt", testBytes(30, 9763));
    const dst = await cloudSide("onedrive", "folder-case");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 3 });

    for (const n of [1, 2]) {
      const done = await runJob(job);
      expect(done.run, `run ${n}`).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
      const items = await itemsOf(done.runId);
      const cased = items.filter((i) => i.path.toLowerCase() === "docs/a.txt");
      // Run 2: Docs/a.txt is settled by the scan (no item, Task 8 of plan 2026-12-02) and still wins.
      expect(cased, `run ${n}`).toHaveLength(n === 1 ? 2 : 1);
      const failed = cased.filter((i) => i.status === "failed");
      expect(failed, `run ${n}`).toHaveLength(1);
      // Goal 8a: the plan fails the second in code-point order, naming the folder it differs in
      // with the folder variant of the message.
      expect(failed[0]).toMatchObject({ path: "docs/a.txt", error: nameClash("case", "Docs", "folder") });
      if (n === 1) expect(cased.find((i) => i.status !== "failed")).toMatchObject({ path: "Docs/a.txt", status: "done" });
      else expect((await getEntry(env.DB, job, "Docs/a.txt"))?.seenRunId).toBe(done.runId);
      // One file at the destination, in the folder spelt as the done item's, holding its bytes.
      expect((await dst.files("out")).map((f) => f.path)).toEqual(["Docs/a.txt", "other.txt"]);
      expect(await readAll(await dst.reader(), `${dst.base}/out/Docs/a.txt`)).toEqual(upper);
    }
  });

  it("(fix wave V) plain S3 → OneDrive with versions: Report.txt and report.txt never share a version folder; the done one's kept version is neither lost nor pruned by the other", async () => {
    const src = await s3Side("case-versions");
    const dst = await cloudSide("onedrive", "case-versions");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "plain",
      keepVersions: 1,
      concurrency: 3,
    });
    const names = ["Report.txt", "report.txt"] as const;
    const contents: Record<string, Uint8Array[]> = { "Report.txt": [], "report.txt": [] };
    let kept: string | null = null;
    for (let n = 1; n <= 3; n++) {
      for (const [i, name] of names.entries()) {
        const bytes = testBytes(1000 + 10 * n + i, 9770 + 10 * n + i);
        contents[name]!.push(bytes);
        await src.put(`in/${name}`, bytes);
      }
      const done = await runJob(job);
      expect(done.run, `run ${n}`).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
      const items = await itemsOf(done.runId);
      const ok = items.find((i) => i.status === "done");
      const failed = items.find((i) => i.status === "failed");
      expect(ok, `run ${n}`).toBeDefined();
      kept ??= ok!.path;
      expect(ok!.path, `run ${n}`).toBe(kept);
      // The other one fails at the plan with the clash message (goal 8a), before any version step.
      expect(ok!.path, `run ${n}`).toBe("Report.txt");
      expect(failed!.error, `run ${n}`).toBe(nameClash("case", "Report.txt"));
      const other = kept === "Report.txt" ? "report.txt" : "Report.txt";
      expect(await listVersions(env.DB, job, other), `run ${n}`).toEqual([]);

      const reader = await dst.reader();
      expect(await readAll(reader, `${dst.base}/out/${kept}`)).toEqual(contents[kept]![n - 1]);
      const live = (await listVersions(env.DB, job, kept)).filter((v) => !v.expired);
      if (n === 1) expect(live).toEqual([]);
      else {
        expect(live, `run ${n}`).toHaveLength(1);
        expect(live[0]!.versionPath).toContain(`/.ecs-versions/${kept}/`);
        expect(await readAll(reader, live[0]!.versionPath), `run ${n}`).toEqual(contents[kept]![n - 2]);
      }
      // Every version file sits in the done one's own version folder.
      const folders = new Set((await dst.files("out")).filter((f) => f.path.startsWith(".ecs-versions/")).map((f) => f.path.split("/")[1]));
      expect([...folders], `run ${n}`).toEqual(n === 1 ? [] : [kept]);
    }
  });

  it("plain OneDrive → S3: a 5xx on a ranged read is retried; a file replaced between parts fails source_changed", async () => {
    const src = await cloudSide("onedrive", "ranged");
    const one = testBytes(33 * MiB + 11, 9801);
    const two = testBytes(33 * MiB + 13, 9802);
    await src.put("in/one.bin", one);
    await src.put("in/two.bin", two);
    const dst = await s3Side("ranged");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain", partSizeMib: 16 });

    // The first download of one.bin's data URL answers 503 once: the read is retried. The data
    // URLs carry no path, so the answers are counted by host: this fault is the only 503 armed.
    await controlPost(GRAPH, "/__fault", { method: "GET", pathPrefix: `/__data/download/${src.base}/in/one.bin`, status: 503, count: 1, retryAfter: 0 });
    const dataAnswers: number[] = [];
    observeFetch(
      () => {},
      (req, status) => {
        if (new URL(req.url).hostname === "data.graph.fake.test" && req.method === "GET") dataAnswers.push(status);
      },
    );
    // two.bin is replaced at the source after its first part.
    let replaced = false;
    __testing.transferPart = async (ctx, item, k, opts) => {
      const r = await transferPart(ctx, item, k, opts);
      if (item.path === "two.bin" && k === 0 && r === "ok" && !replaced) {
        replaced = true;
        await controlPost(GRAPH, "/__mutate", { path: `/${src.base}/in/two.bin`, bytes: b64(testBytes(1000, 9803)) });
      }
      return r;
    };
    const done = await runJob(job);
    expect(replaced).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "one.bin")).toMatchObject({ status: "done" });
    expect(items.find((i) => i.path === "two.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(await dst.outNames()).toEqual(["one.bin"]);
    expect(await sha256Hex(await readAll(dst.provider, "out/one.bin"))).toBe(await sha256Hex(one));
    // The fault fired exactly once, and the read went on past it.
    expect(dataAnswers.filter((s) => s === 503)).toHaveLength(1);
    expect(dataAnswers.filter((s) => s === 206 || s === 200).length).toBeGreaterThan(1);
  });

  it("three large files to OneDrive in one run, one after another, each with a part that leaves a large carry: all arrive identical, and no page query returned unsent_sealed", async () => {
    // Multipart items go up one at a time (Flow.multipart), each carrying its unsent bytes from
    // part to part. Encrypt parts are m × (1 MiB + 16) bytes, so a carry is a multiple of 16 and
    // never a full 320 KiB − 1; with m = 19 the first part of each file leaves 262,448 bytes
    // (more than 80 % of a 320 KiB unit).
    const src = await s3Side("carry");
    const files = [0, 1, 2].map((i) => testBytes(19 * MiB + 1000 + i, 9901 + i));
    for (let i = 0; i < files.length; i++) await src.put(`in/c-${i}.bin`, files[i]!);
    const dst = await cloudSide("onedrive", "carry");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: 19,
      concurrency: 3,
    });
    const carries: number[] = [];
    const unsentSeen: number[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        uploadPart: async (s: UploadSession, n: number, body: ReadableStream<Uint8Array>, size: number, carry?: Uint8Array) => {
          const r = await p.dst.uploadPart(s, n, body, size, carry);
          carries.push(r.carry?.length ?? 0);
          return r;
        },
      }),
    });
    __testing.transferPart = async (ctx, item, k, opts) => {
      const r = await transferPart(ctx, item, k, opts);
      const row = await env.DB.prepare("SELECT length(unsent_sealed) AS n FROM run_items WHERE run_id = ? AND path = ?")
        .bind(ctx.run.id, item.path)
        .first<{ n: number | null }>();
      if (row?.n !== null && row?.n !== undefined) unsentSeen.push(row.n);
      // Page queries (the engine's selectItems) never carry the column.
      for (const i of await selectItems(env.DB, ctx.run.id, { where: "1 = 1", limit: 500 })) {
        expect(Object.keys(i).some((key) => /unsent/i.test(key))).toBe(false);
      }
      return r;
    };
    const done = await runJob(job);
    expectSucceeded(done, 3, files.reduce((n, f) => n + f.length, 0));
    expect(carries.filter((c) => c === 262_448)).toHaveLength(3);
    expect(Math.max(...carries)).toBeLessThan(2 * 327_680);
    expect(unsentSeen.length).toBeGreaterThanOrEqual(3); // the carry was stored between the parts
    const reader = await dst.reader();
    for (let i = 0; i < files.length; i++) {
      expect(await sha256Hex(await decryptAll(reader, `${dst.base}/out/c-${i}.bin`)), `c-${i}`).toBe(await sha256Hex(files[i]!));
    }
    expect(await dst.sessions()).toEqual([]);
    for (const i of await itemsOf(done.runId)) expect(i.sessionSealed).toBeNull();
    const unsentLeft = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND unsent_sealed IS NOT NULL")
      .bind(done.runId)
      .first<{ n: number }>();
    expect(unsentLeft!.n).toBe(0);
  });
});

describe("a OneDrive source reads from the item's own download address (plan 2026-11-23 Task 5, R23)", LONG, () => {
  /** Every download URL of the files `marked` makes carries it, in its path and query (the fake's `downloadTag`). */
  const MARK = "tok7zq";
  const GRAPH_HOST = "graph.microsoft.com";
  const DATA_HOST = "data.graph.fake.test";

  /** Creates or replaces `<base>/in/<rel>` on the Graph fake, its download URLs marked. */
  async function marked(src: CloudSide, rel: string, bytes: Uint8Array, extra: Record<string, unknown> = {}): Promise<void> {
    await controlPost(GRAPH, "/__mutate", { path: `/${src.base}/in/${rel}`, bytes: b64(bytes), downloadTag: MARK, ...extra });
  }

  interface SourceRequest {
    url: URL;
    method: string;
    status: number;
  }

  /** Every request to the Graph API and data origins from now on, with its answer's status. */
  function sourceRequests(): SourceRequest[] {
    const seen: SourceRequest[] = [];
    observeFetch(
      () => {},
      (req, status) => {
        const url = new URL(req.url);
        if (url.hostname === GRAPH_HOST || url.hostname === DATA_HOST) seen.push({ url, method: req.method, status });
      },
    );
    return seen;
  }

  /**
   * `readWithEntry`'s item request (Task 5b, R23 revision 4): an item GET on the API origin without
   * `$select` (`stat`, `list` and `read` send one), so its answer carries the download address.
   */
  const asksWholeItem = (r: SourceRequest) =>
    r.url.hostname === GRAPH_HOST &&
    r.method === "GET" &&
    !r.url.pathname.endsWith("/content") &&
    !r.url.pathname.endsWith("/children") &&
    !r.url.searchParams.has("$select");
  const isContent = (r: SourceRequest) => r.url.hostname === GRAPH_HOST && r.url.pathname.endsWith("/content");
  const isData = (r: SourceRequest) => r.url.hostname === DATA_HOST;
  /** Item requests that address `<…>/in/<rel>` by path. */
  const itemGets = (seen: SourceRequest[], rel: string) =>
    seen.filter((r) => r.url.hostname === GRAPH_HOST && r.method === "GET" && decodeURIComponent(r.url.pathname).endsWith(`/in/${rel}:`));

  it("(15) a file changed after the scan is still caught: new bytes of the same size, a grown file, a new modification time all fail source_changed and nothing of them is written; an unchanged file costs two source requests", async () => {
    const src = await cloudSide("onedrive", "rwe-changed");
    const files = Array.from({ length: 6 }, (_, i) => testBytes(1000 + i, 9960 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `f${i}.bin`, files[i]!);
    const dst = await s3Side("rwe-changed");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });

    // Once the plan has run (items planned as copies), before any file is read.
    let changed = false;
    __testing.wrapProviders = async (p, runId) => {
      if (!changed) {
        const planned = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND action = 'copy'")
          .bind(runId)
          .first<{ n: number }>();
        if ((planned?.n ?? 0) > 0) {
          changed = true;
          await marked(src, "f1.bin", testBytes(1001, 9999)); // the same size, other bytes: its hash changes
          await marked(src, "f2.bin", testBytes(1003, 9962)); // grown by one byte
          await marked(src, "f3.bin", files[3]!, { mtime: Date.now() + 120_000 }); // the same bytes, another time
        }
      }
      return p;
    };
    const seen = sourceRequests();
    const done = await runJob(job);
    expect(changed).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 3, filesFailed: 3 });
    const items = await itemsOf(done.runId);
    for (const rel of ["f1.bin", "f2.bin", "f3.bin"]) {
      expect(items.find((i) => i.path === rel), rel).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    }
    for (const rel of ["f0.bin", "f4.bin", "f5.bin"]) expect(items.find((i) => i.path === rel), rel).toMatchObject({ status: "done" });
    expect(await dst.outNames()).toEqual(["f0.bin", "f4.bin", "f5.bin"]);
    for (const i of [0, 4, 5]) expect(await readAll(dst.provider, `out/f${i}.bin`)).toEqual(files[i]);

    // An unchanged file: its item (without $select, so it carries the address) and the download from the address.
    for (const rel of ["f0.bin", "f4.bin", "f5.bin"]) {
      const gets = itemGets(seen, rel);
      expect(gets, rel).toHaveLength(1);
      expect(asksWholeItem(gets[0]!), rel).toBe(true);
    }
    // A changed file: the same two, then today's stat (with its $select: no address).
    for (const rel of ["f1.bin", "f2.bin", "f3.bin"]) {
      expect(itemGets(seen, rel).map(asksWholeItem), rel).toEqual([true, false]);
    }
    expect(seen.filter(isContent)).toEqual([]);
    expect(seen.filter(isData).map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
  });

  it("(16) the address is in no log line, no D1 row and no step result; the timing string counts both requests under http.src.GET, with no new kind", async () => {
    const src = await cloudSide("onedrive", "rwe-hygiene");
    const files = Array.from({ length: 20 }, (_, i) => testBytes(500 + i * 37, 9970 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `h${i}.bin`, files[i]!);
    // One file's address answers 401 once: that file takes today's …/content path.
    await controlPost(GRAPH, "/__fault", { method: "GET", pathPrefix: `/__data/download/${src.base}/in/h7.bin`, status: 401, count: 1 });
    const dst = await s3Side("rwe-hygiene");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });
    const results: { name: string; text: string; t: string | null }[] = [];
    __testing.onStepCost = (name, _cost, result) => {
      const t = (result as { t?: unknown }).t;
      results.push({ name, text: JSON.stringify(result), t: typeof t === "string" ? t : null });
    };
    const spies = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m));
    const seen = sourceRequests();
    const done = await runJob(job);
    expectSucceeded(done, 20, files.reduce((n, f) => n + f.length, 0));

    // The addresses that were used carry the marker, so the scans below look for the right thing.
    const data = seen.filter(isData);
    expect(data).toHaveLength(21);
    for (const r of data) expect(r.url.href).toContain(MARK);
    expect(data.filter((r) => r.status === 401)).toHaveLength(1);
    expect(seen.filter(isContent).map((r) => r.status)).toEqual([302]);
    expect(seen.filter(asksWholeItem)).toHaveLength(20);

    const forbidden = [MARK, DATA_HOST, "tempauth"];
    const lines = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" ")));
    // Positive control: the steps' own timing lines were seen, so the spies did capture the run.
    expect(lines.some((l) => l.includes("step-timing"))).toBe(true);
    for (const line of lines) for (const bad of forbidden) expect(line, line).not.toContain(bad);
    // Every row of every table of the test database.
    const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    let rows = 0;
    for (const { name } of tables.results) {
      if (name.startsWith("_cf_") || name.startsWith("sqlite_")) continue;
      const all = await env.DB.prepare(`SELECT * FROM "${name.replace(/"/g, '""')}"`).all();
      rows += all.results.length;
      const text = JSON.stringify(all.results);
      for (const bad of forbidden) expect(text, name).not.toContain(bad);
    }
    expect(rows).toBeGreaterThan(20);
    // Every step result, the timing strings among them.
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) for (const bad of forbidden) expect(r.text, r.name).not.toContain(bad);
    const timings = results.filter((r) => r.name.startsWith("batch:") && r.t !== null);
    expect(timings.length).toBeGreaterThan(0);
    // Task 5c added the kinds file.small and file.large, and the counters src.bytes, dst.bytes,
    // small.bytes, large.bytes and more (entries left out of a string over its limit). Plan
    // 2026-12-02 "fewer D1 writes", Task 1, added the counter d1.written (rows written, a count).
    const KIND = /^(?:file|file\.(?:small|large)|buffer|d1\.(?:query|batch)|(?:src|dst)\.[A-Za-z][A-Za-z0-9]{0,31}|http\.(?:src|dst)\.[A-Z]{1,16})=\d+\/\d+\/\d+$/;
    const COUNTER = /^(?:files|small|wide|d1\.(?:stmts|written)|(?:src|dst|small|large)\.bytes|more|(?:src|dst)\.[A-Z]{1,16}\.(?:\d{3}|error))=\d+$/;
    let gets = 0;
    const counters = new Map<string, number>();
    for (const { t } of timings) {
      for (const part of t!.split(";")) {
        expect(KIND.test(part) || COUNTER.test(part), part).toBe(true);
        const [name, value] = part.split("=") as [string, string];
        if (name === "http.src.GET") gets += Number(value.split("/")[0]);
        if (COUNTER.test(part)) counters.set(name, (counters.get(name) ?? 0) + Number(value));
      }
    }
    // 20 items, 20 addresses, and for h7 today's …/content and its download.
    expect(gets).toBe(42);
    expect(counters.get("src.GET.401")).toBe(1);
    expect(counters.get("src.GET.302")).toBe(1);
  });

  it("(17) one request or body of a file's source open at a time, never more than the lane's width (6 since Task 5b) at once, each body ended before the destination is called; the run equals the same run without readWithEntry", async () => {
    const src = await cloudSide("onedrive", "rwe-lane");
    const files = Array.from({ length: 12 }, (_, i) => testBytes(2000 + i * 101, 9990 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `l${i}.bin`, files[i]!);
    const total = files.reduce((n, f) => n + f.length, 0);
    const withEntry = await s3Side("rwe-lane-a");
    const without = await s3Side("rwe-lane-b");
    const fields = { srcRemoteId: src.id, srcPath: `${src.base}/in`, transform: "encrypt", encryptNames: false };
    const jobA = await createJob({ ...fields, dstRemoteId: withEntry.id });
    const jobB = await createJob({ ...fields, dstRemoteId: without.id });

    const relOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const watch = () => {
      const open = new Map<string, number>();
      const ended = new Set<string>();
      const w = { now: 0, most: 0, perFile: 0, early: [] as string[] };
      const inc = (rel: string) => {
        const n = (open.get(rel) ?? 0) + 1;
        open.set(rel, n);
        w.perFile = Math.max(w.perFile, n);
        w.now++;
        w.most = Math.max(w.most, w.now);
      };
      const dec = (rel: string) => {
        open.set(rel, (open.get(rel) ?? 1) - 1);
        w.now--;
      };
      const tracked = (rel: string, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
        inc(rel);
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          dec(rel);
        };
        const reader = body.getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const r = await reader.read();
            if (r.done) {
              close();
              ended.add(rel);
              controller.close();
            } else controller.enqueue(r.value);
          },
          async cancel(reason) {
            close();
            await reader.cancel(reason);
          },
        });
      };
      async function during<T>(rel: string, fn: () => Promise<T>): Promise<T> {
        inc(rel);
        try {
          return await fn();
        } finally {
          dec(rel);
        }
      }
      __testing.wrapProviders = (p) => ({
        src: wrap(p.src, {
          ...(p.src.readWithEntry === undefined
            ? {}
            : {
                readWithEntry: async (path: string) => {
                  const rel = relOf(path);
                  const got = await during(rel, () => p.src.readWithEntry!(path));
                  return { entry: got.entry, body: tracked(rel, got.body) };
                },
              }),
          stat: (path: string) => during(relOf(path), () => p.src.stat(path)),
          read: async (path: string, range?: { start: number; end: number }, opts?: Parameters<Provider["read"]>[2]) => {
            const rel = relOf(path);
            return tracked(rel, await during(rel, () => p.src.read(path, range, opts)));
          },
        }),
        dst: wrap(p.dst, {
          write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
            if (!ended.has(relOf(path))) w.early.push(relOf(path));
            return p.dst.write(path, body, size);
          },
        }),
      });
      return w;
    };

    let seen = sourceRequests();
    const a = watch();
    const doneA = await runJob(jobA);
    expectSucceeded(doneA, 12, total);
    expect(a.perFile).toBe(1);
    expect(a.most).toBeGreaterThanOrEqual(1);
    // The lane's width: OneDrive reads 6 (Task 5b, R2), S3 writes 6.
    expect(a.most).toBeLessThanOrEqual(6);
    expect(a.early).toEqual([]);
    expect(seen.filter(asksWholeItem)).toHaveLength(12);
    expect(seen.filter(isContent)).toEqual([]);

    // The same run with readWithEntry removed: stat, then read (…/content), as before Task 5.
    vi.restoreAllMocks();
    seen = sourceRequests();
    const b = watch();
    const inner = __testing.wrapProviders!;
    __testing.wrapProviders = async (p, runId) => {
      const w = await inner(p, runId);
      return { src: wrap(w.src, { readWithEntry: undefined }), dst: w.dst };
    };
    const doneB = await runJob(jobB);
    expectSucceeded(doneB, 12, total);
    expect(b.perFile).toBe(1);
    expect(b.most).toBeLessThanOrEqual(6);
    expect(b.early).toEqual([]);
    expect(seen.filter(asksWholeItem)).toEqual([]);
    expect(seen.filter(isContent)).toHaveLength(12);

    const statusOf = async (runId: string) =>
      (await itemsOf(runId)).map((i) => `${i.path} ${i.status} ${i.size} ${i.error}`).sort();
    expect(await statusOf(doneA.runId)).toEqual(await statusOf(doneB.runId));
    expect(doneA.run).toMatchObject({ filesDone: doneB.run.filesDone, bytesDone: doneB.run.bytesDone, filesFailed: 0 });
    expect(await withEntry.outNames()).toEqual(await without.outNames());
    for (let i = 0; i < files.length; i++) {
      expect(await decryptAll(withEntry.provider, `out/l${i}.bin`), `l${i}`).toEqual(files[i]);
      expect(await decryptAll(without.provider, `out/l${i}.bin`), `l${i}`).toEqual(files[i]);
    }
  });

  /** A batch step's timing string `t` as name → count (a counter's value; a kind's first number). */
  const timingCounts = (t: string): Map<string, number> =>
    new Map(
      t.split(";").map((part): [string, number] => {
        const [name, value] = part.split("=") as [string, string];
        return [name, Number(value.split("/")[0])];
      }),
    );

  /** The timing string of every batch step attempt that has one, by step name, from now on. */
  function batchTimings(): Map<string, string> {
    const out = new Map<string, string>();
    __testing.onStepCost = (name, _cost, result) => {
      const t = (result as { t?: unknown }).t;
      if (name.startsWith("batch:") && typeof t === "string") out.set(name, t);
    };
    return out;
  }

  it("(Task 5b 14) OneDrive → WebDAV, 30 small files, concurrency 2: batch:0 runs 6 wide; 2 source requests a file (the item without $select, then its address) and no 302; one request or body of a file open at a time, never more than 6", async () => {
    const src = await cloudSide("onedrive", "rwe-dav");
    const files = Array.from({ length: 30 }, (_, i) => testBytes(700 + i * 53, 9930 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `w${i}.bin`, files[i]!);
    const total = files.reduce((n, f) => n + f.length, 0);
    const dst = await davSide("rwe-dav");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain", concurrency: 2 });

    // Source requests and bodies open, per file and across the lane.
    const relOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
    const open = new Map<string, number>();
    const w = { now: 0, most: 0, perFile: 0 };
    const inc = (rel: string) => {
      const n = (open.get(rel) ?? 0) + 1;
      open.set(rel, n);
      w.perFile = Math.max(w.perFile, n);
      w.now++;
      w.most = Math.max(w.most, w.now);
    };
    const dec = (rel: string) => {
      open.set(rel, (open.get(rel) ?? 1) - 1);
      w.now--;
    };
    const tracked = (rel: string, body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
      inc(rel);
      let closed = false;
      const close = () => {
        if (!closed) {
          closed = true;
          dec(rel);
        }
      };
      const reader = body.getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const r = await reader.read();
          if (r.done) {
            close();
            controller.close();
          } else controller.enqueue(r.value);
        },
        async cancel(reason) {
          close();
          await reader.cancel(reason);
        },
      });
    };
    async function during<T>(rel: string, fn: () => Promise<T>): Promise<T> {
      inc(rel);
      try {
        return await fn();
      } finally {
        dec(rel);
      }
    }
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        readWithEntry: async (path: string) => {
          const rel = relOf(path);
          const got = await during(rel, () => p.src.readWithEntry!(path));
          return { entry: got.entry, body: tracked(rel, got.body) };
        },
        stat: (path: string) => during(relOf(path), () => p.src.stat(path)),
        read: async (path: string, range?: { start: number; end: number }, opts?: Parameters<Provider["read"]>[2]) => {
          const rel = relOf(path);
          return tracked(rel, await during(rel, () => p.src.read(path, range, opts)));
        },
      }),
      dst: p.dst,
    });
    const timings = batchTimings();
    const seen = sourceRequests();
    const done = await runJob(job);
    expectSucceeded(done, 30, total);

    const first = timings.get("batch:0");
    expect(first).toBeDefined();
    const c0 = timingCounts(first!);
    expect([c0.get("files"), c0.get("small"), c0.get("wide")]).toEqual([30, 30, 6]);
    let gets = 0;
    for (const t of timings.values()) {
      const c = timingCounts(t);
      gets += c.get("http.src.GET") ?? 0;
      expect(c.get("src.GET.302"), t).toBeUndefined();
    }
    expect(gets).toBe(60);
    // 30 to the Graph origin (each file's item, without $select), 30 to the data origin (its address).
    expect(seen.filter(asksWholeItem)).toHaveLength(30);
    expect(seen.filter(isData).map((r) => r.status)).toEqual(Array.from({ length: 30 }, () => 200));
    expect(seen.filter(isContent)).toEqual([]);
    expect(seen.some((r) => r.status === 302)).toBe(false);
    expect(w.perFile).toBe(1);
    expect(w.most).toBeGreaterThanOrEqual(1);
    expect(w.most).toBeLessThanOrEqual(6);
    expect(await dst.outNames()).toEqual(Array.from({ length: 30 }, (_, i) => `w${i}.bin`).sort());
    for (let i = 0; i < files.length; i++) expect(await readAll(dst.provider, `out/w${i}.bin`), `w${i}`).toEqual(files[i]);
  });

  it("(Task 5b 15) OneDrive → OneDrive: the lane is 4 wide (the destination's smallWrites)", async () => {
    const src = await cloudSide("onedrive", "rwe-o2o-src");
    const files = Array.from({ length: 8 }, (_, i) => testBytes(400 + i * 31, 9940 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `o${i}.bin`, files[i]!);
    const dst = await cloudSide("onedrive", "rwe-o2o-dst");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: `${src.base}/in`,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "plain",
    });
    const timings = batchTimings();
    expectSucceeded(await runJob(job), 8, files.reduce((n, f) => n + f.length, 0));
    const c0 = timingCounts(timings.get("batch:0")!);
    expect([c0.get("files"), c0.get("small"), c0.get("wide")]).toEqual([8, 8, 4]);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(Array.from({ length: 8 }, (_, i) => `o${i}.bin`).sort());
  });

  it("(Task 5b fix 1) Graph answering 400 to every item request without $select: every file copies through stat and …/content; once a step's provider was refused it never sends that form again (at most the lane's 6 in flight before it); nothing of the refusal reaches a log, an item or the run", async () => {
    const src = await cloudSide("onedrive", "rwe-refused");
    const files = Array.from({ length: 30 }, (_, i) => testBytes(600 + i * 41, 9950 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `r${i}.bin`, files[i]!);
    const total = files.reduce((n, f) => n + f.length, 0);
    const dst = await s3Side("rwe-refused");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });

    // The isolate's fetch (the Workflow's steps run here too): Graph refuses the whole-item form.
    const seen: SourceRequest[] = [];
    let refused = 0;
    const real = globalThis.fetch.bind(globalThis);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = input instanceof Request && init === undefined ? input : new Request(input as RequestInfo, init);
      const url = new URL(req.url);
      if (asksWholeItem({ url, method: req.method, status: 0 })) {
        refused++;
        seen.push({ url, method: req.method, status: 400 });
        const body = { error: { code: "invalidRequest", message: `refused ${MARK} https://elsewhere.fake.test/x` } };
        return new Response(JSON.stringify(body), { status: 400, headers: { "content-type": "application/json" } });
      }
      const res = await real(req);
      if (url.hostname === GRAPH_HOST || url.hostname === DATA_HOST) seen.push({ url, method: req.method, status: res.status });
      return res;
    });
    const spies = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m));
    const timings = batchTimings();
    const done = await runJob(job);
    expectSucceeded(done, 30, total);
    for (let i = 0; i < files.length; i++) expect(await readAll(dst.provider, `out/r${i}.bin`), `r${i}`).toEqual(files[i]);

    // batch:0 held every file, 6 wide: only files that started before the first refusal asked.
    const c0 = timingCounts(timings.get("batch:0")!);
    expect([c0.get("files"), c0.get("wide")]).toEqual([30, 6]);
    expect(refused).toBeGreaterThanOrEqual(1);
    expect(refused).toBeLessThanOrEqual(6);
    // Every file: one stat (its $select) and today's …/content, then the download it redirects to.
    for (let i = 0; i < files.length; i++) {
      const gets = itemGets(seen, `r${i}.bin`);
      expect(gets.filter((r) => r.url.searchParams.has("$select")).map((r) => r.status), `r${i}`).toEqual([200]);
      expect(gets.filter((r) => !r.url.searchParams.has("$select")).length, `r${i}`).toBeLessThanOrEqual(1);
    }
    expect(seen.filter(isContent).map((r) => r.status)).toEqual(Array.from({ length: 30 }, () => 302));
    expect(seen.filter(isData).map((r) => r.status)).toEqual(Array.from({ length: 30 }, () => 200));
    expect(seen.filter((r) => asksWholeItem(r) && r.status !== 400)).toEqual([]);

    // Nothing of the refusal (its marker, its URL, its code) anywhere it could travel.
    const lines = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" ")));
    expect(lines.some((l) => l.includes("step-timing"))).toBe(true);
    const forbidden = [MARK, "elsewhere.fake.test", "invalidRequest", "refused"];
    for (const line of lines) for (const bad of forbidden) expect(line, line).not.toContain(bad);
    for (const item of await itemsOf(done.runId)) expect(item.error, item.path).toBeNull();
    expect(done.run.error).toBeNull();
    expect(done.run.warning ?? "").not.toContain("refused");
  });

  it("(Task 5b fix 1) a file gone before its read: the item request without $select answers 404 and the item fails source_missing as before; the other files still read through the whole item", async () => {
    const src = await cloudSide("onedrive", "rwe-gone");
    const files = Array.from({ length: 5 }, (_, i) => testBytes(800 + i, 9960 + i));
    for (let i = 0; i < files.length; i++) await marked(src, `m${i}.bin`, files[i]!);
    const dst = await s3Side("rwe-gone");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });
    // Once the plan has run (items planned as copies), before any file is read: m3 is deleted.
    let gone = false;
    __testing.wrapProviders = async (p, runId) => {
      if (!gone) {
        const planned = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND action = 'copy'")
          .bind(runId)
          .first<{ n: number }>();
        if ((planned?.n ?? 0) > 0) {
          gone = true;
          await (await src.reader()).delete(`${src.base}/in/m3.bin`);
        }
      }
      return p;
    };
    const seen = sourceRequests();
    const done = await runJob(job);
    expect(gone).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 4, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(items.find((i) => i.path === "m3.bin")).toMatchObject({ status: "failed", error: SOURCE_MISSING });
    for (const rel of ["m0.bin", "m1.bin", "m2.bin", "m4.bin"]) expect(items.find((i) => i.path === rel), rel).toMatchObject({ status: "done" });
    expect(itemGets(seen, "m3.bin").filter(asksWholeItem).map((r) => r.status)).toEqual([404]);
    for (const rel of ["m0.bin", "m1.bin", "m2.bin", "m4.bin"]) {
      expect(itemGets(seen, rel).map((r) => `${asksWholeItem(r)} ${r.status}`), rel).toEqual(["true 200"]);
    }
    expect(seen.filter(isContent)).toEqual([]);
  });
});

describe("Drive and OneDrive combined (final review B M-6)", LONG, () => {
  it("encrypt Drive → OneDrive: a small file and a multipart file arrive identical; the second run copies nothing", async () => {
    const src = await cloudSide("gdrive", "d2o");
    const big = testBytes(17 * MiB + 9, 9731);
    const small = testBytes(4321, 9732);
    await src.put("in/big.bin", big);
    await src.put("in/sub/small.txt", small);
    const dst = await cloudSide("onedrive", "d2o");
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: `${src.base}/in`,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: 16,
    });
    expectSucceeded(await runJob(job), 2, big.length + small.length);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["big.bin", "sub/small.txt"]);
    expect(await dst.sessions()).toEqual([]);
    const reader = await dst.reader();
    expect(await sha256Hex(await decryptAll(reader, `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(await decryptAll(reader, `${dst.base}/out/sub/small.txt`)).toEqual(small);

    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 0, filesSkipped: 2, filesFailed: 0 });
  });

  it("encrypt S3 → Drive with versions on: the replaced file is kept under .ecs-versions (files.copy)", async () => {
    const src = await s3Side("drive-versions");
    const v1 = testBytes(2000, 9741);
    const v2 = testBytes(2100, 9742);
    await src.put("in/a.txt", v1);
    const dst = await cloudSide("gdrive", "versions");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      keepVersions: 2,
    });
    expectSucceeded(await runJob(job), 1, 2000);
    await src.put("in/a.txt", v2);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0 });
    const versions = await listVersions(env.DB, job, "a.txt");
    expect(versions).toMatchObject([{ reason: "replaced", expired: false }]);
    const reader = await dst.reader();
    expect(await decryptAll(reader, versions[0]!.versionPath)).toEqual(v1);
    expect(await decryptAll(reader, `${dst.base}/out/a.txt`)).toEqual(v2);
    const out = await dst.files("out");
    expect(out.filter((f) => f.path.startsWith(".ecs-versions/"))).toHaveLength(1);
    expect(out.filter((f) => !f.path.startsWith(".ecs-versions/")).map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("plain S3 → Drive mirror: a file deleted at the source goes to the Drive trash", async () => {
    const src = await s3Side("drive-mirror");
    await src.put("in/keep.txt", testBytes(30, 9751));
    await src.put("in/gone.txt", testBytes(40, 9752));
    const dst = await cloudSide("gdrive", "drive-mirror");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", mirror: true });
    expectSucceeded(await runJob(job), 2, 70);
    await src.provider.delete("in/gone.txt");
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesFailed: 0 });
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["keep.txt"]);
    const r = await fetch(`${DRIVE}/__dump?prefix=${encodeURIComponent(`/${dst.base}/out/`)}`);
    const dump = (await r.json()) as { files: { path: string; trashed: boolean }[] };
    expect(dump.files.filter((f) => f.path === `/${dst.base}/out/gone.txt`).map((f) => f.trashed)).toEqual([true]);
  });
});

// ------------------------------------------------- retried parts from Drive and OneDrive (fix wave Task 7)

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** The header's wrapped file key and nonce prefix (hex): two plans share neither. */
function planIdentity(header: Uint8Array): { wrappedFileKey: string; noncePrefix: string } {
  const h = readHeader(header);
  return { wrappedFileKey: hexOf(h.wrappedFileKey), noncePrefix: hexOf(h.noncePrefix) };
}

/**
 * Sets `__testing.transferPart` so that part 1's first attempt leaves the state a crash leaves
 * after the part went up but before the database recorded it (as in "a multipart part to Drive
 * retried under a persisted plan …"): the part is sent, the item's row (session, carry) and the
 * run's bytes are put back with part_in_flight = 1, and the step fails Transient. `retry` may
 * replace the context of the attempt that follows (part 1's retry). `first` gets the header of
 * the plan the crashed attempt sealed under. Every outcome after the crash is in `outcomes`.
 */
function crashAfterPart1(opts: { retry?: (ctx: TransferCtx) => TransferCtx } = {}) {
  const seen = { crashed: false, retried: false, outcomes: [] as unknown[], first: null as Uint8Array | null };
  __testing.transferPart = async (ctx, item, k, o) => {
    if (k === 1 && !seen.crashed) {
      seen.crashed = true;
      const row = await env.DB.prepare("SELECT session_sealed, unsent_sealed FROM run_items WHERE run_id = ? AND path = ?")
        .bind(ctx.run.id, item.path)
        .first<{ session_sealed: string; unsent_sealed: string | null }>();
      const opened = await openPartSession(ctx.sessionKey, ctx.run.id, item.path, row!.session_sealed);
      seen.first = Uint8Array.from(atob(opened!.plan!.header), (c) => c.charCodeAt(0));
      const bytes = await env.DB.prepare("SELECT bytes_done FROM runs WHERE id = ?").bind(ctx.run.id).first<{ bytes_done: number }>();
      expect(await transferPart(ctx, item, k, o)).toBe("ok");
      await env.DB.prepare(
        "UPDATE run_items SET session_sealed = ?, unsent_sealed = ?, parts_done = 1, part_in_flight = 1 WHERE run_id = ? AND path = ?",
      )
        .bind(row!.session_sealed, row!.unsent_sealed, ctx.run.id, item.path)
        .run();
      await env.DB.prepare("UPDATE runs SET bytes_done = ? WHERE id = ?").bind(bytes!.bytes_done, ctx.run.id).run();
      throw new Transient("connection lost");
    }
    let c = ctx;
    if (k === 1 && !seen.retried) {
      seen.retried = true;
      c = opts.retry?.(ctx) ?? ctx;
    }
    const r = await transferPart(c, item, k, o);
    seen.outcomes.push(r);
    return r;
  };
  return seen;
}

describe("(fix wave Task 7, A L1) a retried part from a Drive or OneDrive source restarts under a fresh plan", LONG, () => {
  for (const [type, name] of [
    ["gdrive", "a Google Drive"],
    ["onedrive", "a OneDrive"],
  ] as const) {
    const title =
      type === "gdrive"
        ? `a multipart encrypt from ${name} source whose part is retried restarts the file under a fresh plan and finishes; the stored file decrypts to the source`
        : "the same from a OneDrive source";
    it(title, async () => {
      const src = await cloudSide(type, `t7-${type}`);
      const big = testBytes(BIG, type === "gdrive" ? 9951 : 9952);
      await src.put("in/big.bin", big);
      const dst = await s3Side(`t7-${type}`);
      const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
      const seen = crashAfterPart1();

      const done = await runJob(job);
      expectSucceeded(done, 1, BIG);
      expect(seen.crashed).toBe(true);
      // Its conditional read is check-then-read: the source unchanged proves nothing, so no re-seal.
      expect(seen.outcomes).toContain("restarted");
      expect((await itemsOf(done.runId))[0]).toMatchObject({ status: "done", attempts: 1 });
      expect(await dst.outNames()).toEqual(["big.bin"]);
      const stored = await readAll(dst.provider, "out/big.bin");
      expect(planIdentity(stored.subarray(0, HEADER_LENGTH))).not.toEqual(planIdentity(seen.first!));
      expect(await sha256Hex(await decryptAll(dst.provider, "out/big.bin"))).toBe(await sha256Hex(big));
    });
  }

  it("a Drive source replaced after the retry's re-stat: the retry reads nothing and restarts; no byte of the new content is sealed under the old plan", async () => {
    const src = await cloudSide("gdrive", "t7-replaced");
    const before = testBytes(BIG, 9953);
    const after = testBytes(BIG, 9954); // the same size: only the md5 tells them apart
    await src.put("in/big.bin", before);
    const dst = await s3Side("t7-replaced");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    // Every upload begun at the destination, and every part sent: under which upload, and
    // whether the source had been replaced by then.
    const begun: string[] = [];
    const sent: { uploadId: string; afterReplace: boolean }[] = [];
    let replaced = false;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        beginUpload: async (...args: Parameters<Provider["beginUpload"]>) => {
          const s = await p.dst.beginUpload(...args);
          begun.push(String(s.uploadId));
          return s;
        },
        uploadPart: (...args: Parameters<Provider["uploadPart"]>) => {
          sent.push({ uploadId: String(args[0].uploadId), afterReplace: replaced });
          return p.dst.uploadPart(...args);
        },
      }),
    });
    // The retry's re-stat answers the old metadata; right after it the file is replaced. A re-seal
    // under the persisted plan would read the new bytes next (Drive checks its md5 in a metadata
    // request of its own, then downloads by id).
    let retryReads = 0;
    const seen = crashAfterPart1({
      retry: (ctx) => ({
        ...ctx,
        src: wrap(ctx.src, {
          stat: async (path: string) => {
            const e = await ctx.src.stat(path);
            if (!replaced) {
              replaced = true;
              await src.put("in/big.bin", after);
            }
            return e;
          },
          read: (...args: Parameters<Provider["read"]>) => {
            retryReads++;
            return ctx.src.read(...args);
          },
        }),
      }),
    });

    const done = await runJob(job);
    expectSucceeded(done, 1, BIG);
    expect(replaced).toBe(true);
    expect(seen.outcomes).toContain("restarted");
    // The retry read nothing: it restarted before any source read under the old plan.
    expect(retryReads).toBe(0);
    expect(begun.length).toBe(2);
    expect(sent.filter((x) => x.afterReplace && x.uploadId === begun[0])).toEqual([]);
    expect(await dst.outNames()).toEqual(["big.bin"]);
    const stored = await readAll(dst.provider, "out/big.bin");
    const first = planIdentity(seen.first!);
    const final = planIdentity(stored.subarray(0, HEADER_LENGTH));
    expect(final.wrappedFileKey).not.toBe(first.wrappedFileKey);
    expect(final.noncePrefix).not.toBe(first.noncePrefix);
    expect(await sha256Hex(await decryptAll(dst.provider, "out/big.bin"))).toBe(await sha256Hex(after));
  });
});

describe("the step scope (contextFor)", LONG, () => {
  it("every provider a step's context builds is closed when that step ends", async () => {
    // contextFor builds both sides with providerFor and `track`s them; the step's scope closes
    // them. Each provider handed to a step gets a close() that records (S3 has none of its own,
    // and the scope looks close() up when it closes): without contextFor's track, nothing closes.
    const src = await s3Side("scope-src");
    await src.put("in/a.txt", testBytes(50, 9971));
    const dst = await s3Side("scope-dst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, transform: "plain" });
    const handed: { runId: string; closed: number }[] = [];
    let openAtNextStep = 0;
    __testing.wrapProviders = (p, runId) => {
      // Steps run one at a time: by now every provider of the previous context of this run is
      // closed, unless this is a second context inside one step (the run below builds one per step).
      // Only this run's contexts count (the seam is global to the isolate).
      openAtNextStep = Math.max(openAtNextStep, handed.filter((h) => h.runId === runId && h.closed === 0).length);
      for (const side of [p.src, p.dst]) {
        const rec = { runId, closed: 0 };
        handed.push(rec);
        side.close = async () => {
          rec.closed++;
        };
      }
      return p;
    };
    const done = await runJob(job);
    expectSucceeded(done, 1, 50);
    const ours = handed.filter((h) => h.runId === done.runId);
    expect(ours.length).toBeGreaterThanOrEqual(8); // janitor, scan, plan, batch, …: a context (2 sides) each
    expect(ours.map((h) => h.closed)).toEqual(ours.map(() => 1));
    expect(openAtNextStep).toBe(0);
  });
});

describe("both providers", LONG, () => {
  it("mirror with plaintext names is refused for a OneDrive destination and allowed for Drive", async () => {
    const src = await s3Side("mirror");
    const one = await cloudSide("onedrive", "mirror");
    const drive = await cloudSide("gdrive", "mirror");
    for (const plaintext of [{ transform: "encrypt", encryptNames: false }, { transform: "plain" }]) {
      const res = await api<{ error: { code: string } }>("POST", "/api/jobs", {
        name: `t9c job ${unique("mirror")}`,
        kind: "backup",
        srcRemoteId: src.id,
        srcPath: "in",
        dstRemoteId: one.id,
        dstPath: `${one.base}/out`,
        mirror: true,
        ...plaintext,
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error.code).toBe("mirror_unsupported");
      await createJob({ srcRemoteId: src.id, dstRemoteId: drive.id, dstPath: `${drive.base}/out`, mirror: true, ...plaintext });
    }
    // Encrypted names onto OneDrive are fine (lower-case base32 never collides by case).
    await createJob({ srcRemoteId: src.id, dstRemoteId: one.id, dstPath: `${one.base}/out`, mirror: true, transform: "encrypt", encryptNames: true });
  });

  it("no run_items.session_sealed value of a Drive or OneDrive upload contains an upload URL in clear", async () => {
    for (const type of ["gdrive", "onedrive"] as const) {
      const src = await s3Side(`hyg-${type}`);
      const big = testBytes(17 * MiB + 9, 9950);
      await src.put("in/hygiene.bin", big);
      const dst = await cloudSide(type, `hyg-${type}`);
      const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
      const urls: string[] = [];
      __testing.wrapProviders = (p) => ({
        src: p.src,
        dst: wrap(p.dst, {
          beginUpload: async (path: string, hint?: Parameters<Provider["beginUpload"]>[1]) => {
            const s = await p.dst.beginUpload(path, hint);
            urls.push(String(s.uri ?? s.url));
            return s;
          },
        }),
      });
      const seen: string[] = [];
      __testing.transferPart = async (ctx, item, k, opts) => {
        const r = await transferPart(ctx, item, k, opts);
        const row = await env.DB.prepare("SELECT session_sealed, unsent_sealed FROM run_items WHERE run_id = ? AND path = ?")
          .bind(ctx.run.id, item.path)
          .first<{ session_sealed: string | null; unsent_sealed: string | null }>();
        seen.push(`${row?.session_sealed ?? ""} ${row?.unsent_sealed ?? ""}`);
        return r;
      };
      const done = await runJob(job);
      expectSucceeded(done, 1, big.length);
      expect(urls.length, type).toBeGreaterThanOrEqual(1);
      expect(seen.length, type).toBeGreaterThanOrEqual(2);
      for (const text of seen) {
        expect(text.trim(), type).not.toBe("");
        for (const url of urls) {
          expect(text, type).not.toContain(url);
          const u = new URL(url);
          if (u.search.length > 1) expect(text, type).not.toContain(u.search.slice(1));
          expect(text, type).not.toContain(u.pathname);
        }
        for (const marker of ["upload_id", "googleapis", "graph.fake.test", "__data", "https:"]) {
          expect(text, `${type} ${marker}`).not.toContain(marker);
        }
      }
      __testing.reset();
    }
  });
});

describe("the subrequest budget of part steps (D21)", LONG, () => {
  it("partCost grows with the job's part size and a 256 MiB part costs at least 2 × 32 + the fixed share", () => {
    const base = 12 + 30; // BASE_COST + the fixed per-part share
    expect(partCost({ partSizeMib: 256 })).toBe(base + 2 * 32 + 12);
    expect(partCost({ partSizeMib: 256 })).toBeGreaterThanOrEqual(base + 2 * 32);
    expect(partCost({ partSizeMib: 16 })).toBe(base + 2 * 2 + 12);
    expect(partCost({ partSizeMib: 17 })).toBe(base + 2 * 3 + 12); // a partial fragment counts whole
    expect(partCost({ partSizeMib: 1024 })).toBe(base + 2 * 128 + 12);
    let last = 0;
    for (const mib of [16, 32, 64, 100, 256, 512, 1024]) {
      const c = partCost({ partSizeMib: mib });
      expect(c, String(mib)).toBeGreaterThan(last);
      last = c;
    }
  });

  it("a run of many parts continues in a fresh instance before the budget, with the derived cost", async () => {
    const src = await s3Side("budget");
    const big = testBytes(BIG, 9990);
    await src.put("in/big.bin", big);
    const dst = await cloudSide("gdrive", "budget");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false, partSizeMib: 16 });
    const costs: { name: string; cost: number }[] = [];
    // From the first part on, every instance continues as soon as it has made progress: one part
    // per instance. (Lowered only then: earlier, a resumed scan would continue forever.)
    __testing.onStepCost = (name, cost) => {
      costs.push({ name, cost });
      if (name.startsWith("part:")) __testing.subrequestsPerInstance = 1;
    };
    const done = await runJob(job);
    expectSucceeded(done, 1, BIG);
    expect(done.outputs.length).toBeGreaterThanOrEqual(3);
    for (const o of done.outputs.slice(0, -1)) expect(o.continuedAs).toEqual(expect.any(String));

    const hash = await pathHash("big.bin");
    const partSteps = costs.filter((c) => c.name.startsWith(`part:${hash}:`) || c.name.startsWith(`parts-begin:${hash}:`) || c.name.startsWith(`parts-finish:${hash}:`));
    expect(partSteps.length).toBeGreaterThanOrEqual(5); // begin, 3 parts, finish
    for (const c of partSteps) expect(c.cost, c.name).toBe(partCost({ partSizeMib: 16 }));
    // The parts were spread over several instances: a fresh one took over before the budget ran out.
    const partInstances = new Set<number>();
    let instance = 0;
    for (const c of costs) {
      if (c.name === "resume") instance++;
      if (c.name.startsWith(`part:${hash}:`)) partInstances.add(instance);
    }
    expect(partInstances.size).toBeGreaterThanOrEqual(2);
    expect(await sha256Hex(await decryptAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
  });
});

// ------------------------------------------------------------------ whole runs with encoded names (Task 11)

describe("(name encoding) Drive and OneDrive names in whole runs (goals 2, 3)", LONG, () => {
  it("Drive names with / are restored to Drive exactly", async () => {
    const src = await cloudSide("gdrive", "t11-slash", { encodeNames: true });
    // Names Drive holds and a path cannot: a folder "2023/24" holding "Invoice 01/2024.pdf", and a file named ".".
    const invoice = testBytes(2400, 9811);
    const dot = testBytes(240, 9812);
    const folder = await driveMutate({ parent: `/${src.base}/in`, name: "2023/24", mimeType: "application/vnd.google-apps.folder" });
    await driveMutate({ parent: folder, name: "Invoice 01/2024.pdf", bytes: b64(invoice) });
    await driveMutate({ parent: `/${src.base}/in`, name: ".", bytes: b64(dot) });
    expect(await driveNames(src.base, "in")).toEqual([["."], ["2023/24", "Invoice 01/2024.pdf"]]);

    const vault = await s3Side("t11-slash");
    const enc = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: vault.id, transform: "encrypt", encryptNames: true });
    const encDone = await runJob(enc);
    expectSucceeded(encDone, 2, invoice.length + dot.length);
    // The standard paths: "/" in a name is ／, the name "." is ‛.
    expect((await itemsOf(encDone.runId)).map((i) => i.path).sort()).toEqual(["2023／24/Invoice 01／2024.pdf", "‛."]);

    const dst = await cloudSide("gdrive", "t11-slash-back", { encodeNames: true });
    const dec = await createJob({
      srcRemoteId: vault.id,
      srcPath: "out",
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "decrypt",
      encryptNames: true,
    });
    const decDone = await runJob(dec);
    expectSucceeded(decDone, 2, decDone.run.bytesTotal);
    expect(await driveNames(dst.base, "out")).toEqual([["."], ["2023/24", "Invoice 01/2024.pdf"]]);
    const reader = await dst.reader();
    expect(await readAll(reader, `${dst.base}/out/2023／24/Invoice 01／2024.pdf`)).toEqual(invoice);
    expect(await readAll(reader, `${dst.base}/out/‛.`)).toEqual(dot);
  });

  it("plain names OneDrive refuses are stored under substitutes and come back as the originals", async () => {
    const NAMES = ["12:30 notes.txt", "con.txt", "draft.", "a\\b.txt"];
    const src = await s3Side("t11-subs-src");
    for (const [i, n] of NAMES.entries()) await src.put(`in/${n}`, testBytes(300 + i, 9821 + i));
    const one = await cloudSide("onedrive", "t11-subs", { encodeNames: true });
    const out = await createJob({ srcRemoteId: src.id, dstRemoteId: one.id, dstPath: `${one.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(out), 4, 300 + 301 + 302 + 303);
    // What the Graph fake (which refuses every name OneDrive refuses) holds.
    expect((await one.files("out")).map((f) => f.path)).toEqual(["12：30 notes.txt", "a＼b.txt", "draft．", "‛con.txt"].sort());

    const back = await s3Side("t11-subs-back");
    const restore = await createJob({ srcRemoteId: one.id, srcPath: `${one.base}/out`, dstRemoteId: back.id, transform: "plain" });
    expectSucceeded(await runJob(restore), 4, 300 + 301 + 302 + 303);
    expect(await back.outNames()).toEqual([...NAMES].sort());
    for (const [i, n] of NAMES.entries()) expect(await readAll(back.provider, `out/${n}`), n).toEqual(testBytes(300 + i, 9821 + i));
  });
});
