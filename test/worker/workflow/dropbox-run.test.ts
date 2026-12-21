// Whole runs with Dropbox remotes (the Dropbox plan of 2026-11-27, Task 9): the TransferRun
// Workflow end to end, as cloud-providers.test.ts does for Google Drive and OneDrive. The remote
// is connected through the real OAuth flow (test/worker/api/oauth-flow.ts: the routed fake token
// endpoint issues the tokens); runs are started with "Run now" or "Verify" and driven to the end
// with `introspectWorkflow` (sleeps and retry delays disabled).
//
// Every test has a PRIVATE fake Dropbox (test/fakes/fake-dropbox.ts), not the routed one: a whole
// run may send a finish again (a step retried after its commit landed), and a repeated finish
// needs a named model (`finishRepeat`, plan R4), which the routed instance has none of. The fake
// is reached through a spy on this isolate's fetch (the Workflow's steps run here too): every
// request to content.dropboxapi.com and to api.dropboxapi.com goes to it, except the token
// endpoint `/oauth2/token`, which stays the routed OAuth fake's. The private fake's `isLive` is
// its own (any token but those the test killed), so a revocation is the OAuth fake's
// (`oauthFake.revoke`, the refresh fails) plus the private fake refusing the access token the
// store holds. Its account is the routed fake's (DROPBOX_ACCOUNT_ID), whichever fake answers the
// connect's identity request.
//
// The S3 side is the routed S3 fake under the bucket BUCKET (reset in afterAll); every OAuth remote
// has its own client id (reset in afterAll).
import { HEADER_LENGTH, createDecryptStream } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DESTINATION_GONE_NO_STATUS,
  NAME_CASE_CONFLICT,
  NAME_CASE_CONFLICT_HELP,
  NAME_REFUSED_BY_STORAGE,
  NOT_DOWNLOADABLE,
  emptyFoldersWarning,
  nameClash,
} from "../../../shared/item-messages.js";
import { getEntry } from "../../../src/db/index-entries.js";
import { listItems, type RunItem } from "../../../src/db/items.js";
import { loadRemote, providerFor } from "../../../src/db/remotes.js";
import { getRun, type Run, type VerifyMode } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { SKIPPED_LINK, skippedLinksWarning } from "../../../src/engine/scan.js";
import { UPLOAD_GONE, transferPart } from "../../../src/engine/transfer-parts.js";
import { SOURCE_CHANGED } from "../../../src/engine/transfer-whole.js";
import { FINDING_TEXT } from "../../../src/engine/verify.js";
import { produceAccess } from "../../../src/notify/produce.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import type { ListPage, Provider } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { __testing } from "../../../src/workflows/transfer-run.js";
import { createFakeDropbox, type FakeDropboxOptions, type FakeDropboxServer } from "../../fakes/fake-dropbox.js";
import { DROPBOX_ACCOUNT_ID, DROPBOX_EMAIL, api, connect, finish, oauthFake, resetClients, start, storedTokens, unique } from "../api/oauth-flow.js";
import { b64, controlPost, readAll, sha256Hex, streamOf, testBytes, wrap } from "../provider-helpers.js";

const MiB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const LONG = { timeout: 180_000 };
const noSleep = { sleep: async () => {} };
const BUCKET = "t9d-dropbox";
const S3 = "https://s3.fake.test";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every Dropbox path of this file is under this top-level folder (each test's fake is its own). */
const TOP = `t9d-${RUN}`;
/** 40 MiB + 7: three parts of 16 MiB (plain), or of 16 MiB of ciphertext (encrypt). */
const BIG = 40 * MiB + 7;
const DST_REFUSED = "destination refused access — reconnect the remote";

// ------------------------------------------------------------------------------------ bytes

async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  const out = new Uint8Array(await new Response((await p.read(path)).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
}

// ------------------------------------------------------------------------------------ the private Dropbox

interface BoxItem {
  path: string;
  kind: string;
  rev: string | null;
  size: number | null;
}

interface BoxSession {
  sessionId: string;
  committed: string | null;
  fromUpload: boolean;
  live: boolean;
}

interface Box {
  fake: FakeDropboxServer;
  /** Access tokens the fake refuses from now on (`invalid_access_token`). */
  dead: Set<string>;
  /**
   * Every request the Worker sent to Dropbox's two hosts (not the token endpoint): route and
   * status; a `get_metadata` also its `path`, an `upload` its `path` and `mode` (`targetOf`).
   */
  sent: { route: string; status: number; path?: string; mode?: unknown }[];
  /** A control request (`__seed`, `__mutate`, `__fault`, `__age-session`, …); expects 204. */
  control(name: string, body: Record<string, unknown>): Promise<void>;
  /** The fake's items (paths with a leading "/", real case) and sessions; with `prefix`, under it. */
  dump(prefix?: string): Promise<{ items: BoxItem[]; sessions: BoxSession[] }>;
}

/**
 * What a request names: the `path` of a `get_metadata` (its JSON body, read from a clone), the
 * `path` and `mode` of an `upload` (its argument header); nothing for any other route.
 */
async function targetOf(req: Request, route: string): Promise<{ path?: string; mode?: unknown }> {
  if (route === "files/get_metadata") {
    const b = (await req.clone().json()) as { path?: unknown };
    return typeof b.path === "string" ? { path: b.path } : {};
  }
  if (route === "files/upload") {
    const arg = req.headers.get("dropbox-api-arg");
    if (arg === null) return {};
    const a = JSON.parse(arg) as { path?: unknown; mode?: unknown };
    return { ...(typeof a.path === "string" ? { path: a.path } : {}), mode: a.mode };
  }
  return {};
}

/**
 * A private fake Dropbox for this test, reached through a spy on fetch (restored in afterEach).
 * One per test: a second spy would call the first. `finishRepeat` is "remembered" unless `opts`
 * names the other model.
 */
function useDropbox(opts: FakeDropboxOptions = {}): Box {
  // A second spy would call the first: fail loudly instead of chaining two fakes.
  if (vi.isMockFunction(globalThis.fetch)) throw new Error("one private Dropbox per test");
  const dead = new Set<string>();
  const fake = createFakeDropbox({
    finishRepeat: "remembered",
    ...opts,
    account: { accountId: DROPBOX_ACCOUNT_ID, email: DROPBOX_EMAIL },
    isLive: (token) => token !== "" && !dead.has(token),
  });
  const sent: Box["sent"] = [];
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const ours = url.hostname === "content.dropboxapi.com" || (url.hostname === "api.dropboxapi.com" && url.pathname !== "/oauth2/token");
    if (!ours) return real(req);
    const route = url.pathname.replace(/^\/2\//, "");
    const entry: Box["sent"][number] = { route, status: 0, ...(await targetOf(req, route)) };
    sent.push(entry);
    const res = await fake.handle(req);
    entry.status = res.status;
    return res;
  });
  return {
    fake,
    dead,
    sent,
    control: async (name, body) => {
      const r = await fake.handle(
        new Request(`https://api.dropboxapi.com/${name}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      const text = await r.text();
      expect(r.status, `${name}: ${text}`).toBe(204);
    },
    dump: async (prefix = "") => {
      const r = await fake.handle(new Request(`https://api.dropboxapi.com/__dump?prefix=${encodeURIComponent(prefix)}`));
      expect(r.status).toBe(200);
      return (await r.json()) as { items: BoxItem[]; sessions: BoxSession[] };
    },
  };
}

// ------------------------------------------------------------------------------------ sides

interface S3Side {
  id: string;
  provider: Provider;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Files under "out/", relative to it, sorted. */
  outNames(): Promise<string[]>;
  /** Multipart uploads the fake still holds under this side. */
  uploads(): Promise<unknown[]>;
}

async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t9d-AK",
    secretAccessKey: "t9d-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: false,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: `t9d s3 ${unique(label)}`, type: "s3", config });
  expect(res.status, res.text).toBe(201);
  const provider = createS3Provider(config, { retry: noSleep });
  const dump = async () => {
    const r = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(`/${BUCKET}/${prefix}/`)}`);
    return (await r.json()) as { objects: { path: string; isDir?: boolean }[]; uploads: unknown[] };
  };
  const out = `/${BUCKET}/${prefix}/out/`;
  return {
    id: res.json.id,
    provider,
    put: (rel, bytes) => provider.write(rel, streamOf(bytes), bytes.length),
    outNames: async () =>
      (await dump()).objects
        .filter((o) => o.isDir !== true && o.path.startsWith(out))
        .map((o) => o.path.slice(out.length))
        .sort(),
    uploads: async () => (await dump()).uploads,
  };
}

interface DropboxSide {
  id: string;
  name: string;
  clientSecret: string;
  /** The remote-relative folder of this side: jobs use `<base>/in` and `<base>/out`. */
  base: string;
  /** A provider of the remote, built as the Workflow builds it (its own tokens, through the spy). */
  reader(): Promise<Provider>;
  /** Creates or replaces `<base>/<rel>` out of band. */
  seed(rel: string, bytes: Uint8Array): Promise<void>;
  /** Files under `<base>/<dir>/` (relative to it), sorted, with their sizes and revs. */
  files(dir: string): Promise<{ path: string; size: number | null; rev: string | null }[]>;
}

async function dropboxSide(box: Box, label: string): Promise<DropboxSide> {
  const remote = await connect("dropbox", label);
  const base = `${TOP}/${unique(label)}`;
  const keys = await getAppKeys(env);
  return {
    id: remote.id,
    name: remote.name,
    clientSecret: remote.clientSecret,
    base,
    reader: () => providerFor(env.DB, keys, remote.id),
    seed: (rel, bytes) => box.control("__seed", { path: `/${base}/${rel}`, bytes: b64(bytes) }),
    files: async (dir) => {
      const prefix = `/${base}/${dir}/`;
      return (await box.dump(prefix)).items
        .filter((i) => i.kind === "file" && i.path.startsWith(prefix))
        .map((i) => ({ path: i.path.slice(prefix.length), size: i.size, rev: i.rev }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
  };
}

/** The user revokes the app at Dropbox: the grant at the token endpoint, and the access token the store holds. */
async function revoke(box: Box, side: DropboxSide): Promise<void> {
  const config = (await loadRemote(env.DB, await getAppKeys(env), side.id)).config as { refreshToken: string };
  await oauthFake.revoke(config.refreshToken);
  const t = await storedTokens(side.id);
  if (t !== null) box.dead.add(t.accessToken);
}

/** A reconnect of `side` through the whole flow, with the same account and app. */
async function reconnect(side: DropboxSide): Promise<void> {
  const a = await start({ remoteId: side.id });
  const r = await finish("dropbox", a, { clientSecret: side.clientSecret });
  expect(r.error, r.location ?? "").toBeNull();
  expect(r.connected).toBe(side.id);
}

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: `t9d job ${unique("job")}`,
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

/** Starts a run with `begin` (answers its id), then waits for every Workflow instance it uses. */
async function drive(begin: () => Promise<string>): Promise<Finished> {
  const intro = await introspectWorkflow(env.TRANSFER_RUN);
  try {
    await intro.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
    });
    const runId = await begin();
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

/** "Run now". */
const runJob = (jobId: string) =>
  drive(async () => {
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/run`);
    expect(res.status, res.text).toBe(202);
    return res.json.runId;
  });

/** A verify run. */
const verifyRun = (jobId: string, mode: VerifyMode) =>
  drive(async () => {
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/verify`, { mode });
    expect(res.status, res.text).toBe(202);
    return res.json.runId;
  });

async function itemsOf(runId: string): Promise<RunItem[]> {
  return (await listItems(env.DB, runId, { limit: 500 })).items;
}

/**
 * A run's items as the API shows them (`GET /api/runs/:id/items`, every page by its cursor): a
 * verify run's findings live in `verify_findings`, not in `run_items` (as all-providers-read.test.ts reads them).
 */
async function findingsOf(runId: string): Promise<{ path: string; action: string; status: string; error: string | null }[]> {
  const out: { path: string; action: string; status: string; error: string | null }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const q = cursor === undefined ? "" : `?cursor=${cursor}`;
    const r = await api<{ items: { path: string; action: string; status: string; error: string | null }[]; cursor?: string }>(
      "GET",
      `/api/runs/${runId}/items${q}`,
    );
    expect(r.status, r.text).toBe(200);
    out.push(...r.json.items.map((i) => ({ path: i.path, action: i.action, status: i.status, error: i.error })));
    if (r.json.cursor === undefined) break;
    cursor = r.json.cursor;
  }
  return out;
}

function itemAt(items: RunItem[], path: string): RunItem {
  const i = items.find((x) => x.path === path);
  expect(i, path).toBeDefined();
  return i!;
}

function expectSucceeded(f: Finished, filesDone: number, bytesDone: number): void {
  // First, so a failed run shows its own error text.
  expect(f.run.error, "the run's error").toBeNull();
  expect(f.outputs.at(-1)).toEqual({ status: "succeeded" });
  expect(f.run).toMatchObject({ status: "succeeded", filesTotal: filesDone, filesDone, filesFailed: 0, bytesDone, error: null });
}

const routes = (box: Box, route: string, from = 0) => box.sent.slice(from).filter((s) => s.route === route);

afterEach(() => {
  __testing.reset();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await controlPost(S3, "/__reset", { pathPrefix: `/${BUCKET}/` }).catch(() => undefined);
  await resetClients();
});

// ================================================================================== Dropbox as the destination

describe("Dropbox as the destination", LONG, () => {
  it("encrypt S3 → Dropbox with encrypted names: small files, a file in parts and an empty file arrive at their sizes; the second run copies nothing; quick and full verify are clean; a flipped byte is found by full verify", async () => {
    const box = useDropbox();
    const src = await s3Side("enc");
    const big = testBytes(BIG, 9001);
    await src.put("in/big.bin", big);
    let small = 0;
    for (let i = 0; i < 4; i++) {
      await src.put(`in/s/f-${i}.txt`, testBytes(100 + i, 9010 + i));
      small += 100 + i;
    }
    await src.put("in/empty.txt", new Uint8Array(0));
    // An empty folder: on S3 an empty "in/hollow/" key, the folder marker (src/providers/s3.ts).
    await src.put("in/hollow/", new Uint8Array(0));
    const dst = await dropboxSide(box, "enc");
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: true,
      partSizeMib: 16,
    });

    const first = await runJob(job);
    expectSucceeded(first, 6, BIG + small);
    // The empty folder is counted, not recreated (the app copies files only).
    expect(first.run.warning ?? "").toContain(emptyFoldersWarning(1));
    // Every object is where the index says, at the size it recorded; no plaintext name.
    const rels = ["big.bin", "empty.txt", "s/f-0.txt", "s/f-1.txt", "s/f-2.txt", "s/f-3.txt"];
    const outItems = (await box.dump(`/${dst.base}/out/`)).items.filter((i) => i.path.startsWith(`/${dst.base}/out/`));
    const files = outItems.filter((i) => i.kind === "file");
    expect(files).toHaveLength(rels.length);
    // One folder (s/, its name encrypted); nothing was made for the empty one.
    expect(outItems.filter((i) => i.kind === "folder")).toHaveLength(1);
    const sizes = new Map(files.map((i) => [i.path.slice(1), i.size]));
    for (const rel of rels) {
      const e = await getEntry(env.DB, job, rel);
      expect(e, rel).not.toBeNull();
      expect(sizes.get(e!.dstPath), rel).toBe(e!.dstSize);
    }
    const plainNames = new Set(["big.bin", "empty.txt", "hollow", "s", "f-0.txt", "f-1.txt", "f-2.txt", "f-3.txt"]);
    for (const f of files) {
      for (const seg of f.path.slice(`/${dst.base}/out/`.length).split("/")) expect(plainNames.has(seg), f.path).toBe(false);
    }
    // The large file went up through one session in parts, and no session is left open.
    expect(routes(box, "files/upload_session/start")).toHaveLength(1);
    expect(routes(box, "files/upload_session/finish").filter((s) => s.status === 200)).toHaveLength(1);
    expect(box.fake.pendingSessions()).toBe(0);
    const reader = await dst.reader();
    const bigEntry = await getEntry(env.DB, job, "big.bin");
    expect(await sha256Hex(await decryptAll(reader, bigEntry!.dstPath))).toBe(await sha256Hex(big));
    const emptyEntry = await getEntry(env.DB, job, "empty.txt");
    expect(await decryptAll(reader, emptyEntry!.dstPath)).toEqual(new Uint8Array(0));

    const second = await runJob(job);
    expect(second.outputs).toEqual([{ status: "succeeded" }]);
    expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 6, filesDone: 0, filesSkipped: 6, filesFailed: 0 });

    for (const mode of ["quick", "full"] as const) {
      const clean = await verifyRun(job, mode);
      expect(clean.outputs.at(-1), mode).toEqual({ status: "succeeded" });
      expect(clean.run, mode).toMatchObject({ kind: "verify", verifyMode: mode, status: "succeeded", filesFailed: 0, error: null });
    }

    // One byte of s/f-0.txt's first chunk flipped at Dropbox (the header stays intact).
    const f0 = await getEntry(env.DB, job, "s/f-0.txt");
    const original = await readAll(reader, f0!.dstPath);
    const flipped = original.slice();
    flipped[HEADER_LENGTH + 10] = flipped[HEADER_LENGTH + 10]! ^ 0x01;
    await box.control("__seed", { path: `/${f0!.dstPath}`, bytes: b64(flipped) });
    const bad = await verifyRun(job, "full");
    expect(bad.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
    expect(bad.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, error: null });
    // A verify run's findings are verify_findings rows, read through the API as every verify test does.
    expect(await findingsOf(bad.runId)).toEqual([{ path: "s/f-0.txt", action: "verify", status: "failed", error: FINDING_TEXT.corrupt }]);
  });

  it("mirror + versions S3 → Dropbox: a replaced file is kept under .ecs-versions, a deleted one leaves the live folder for .ecs-versions, and finalize prunes beyond keepVersions", async () => {
    const box = useDropbox();
    const src = await s3Side("mv");
    const v = [100, 110, 120].map((n, i) => testBytes(n, 9100 + i));
    const bBytes = testBytes(200, 9110);
    await src.put("in/a.txt", v[0]!);
    await src.put("in/b.txt", bBytes);
    await src.put("in/c.txt", testBytes(300, 9111));
    await src.put("in/d.txt", testBytes(400, 9112));
    const dst = await dropboxSide(box, "mv");
    // Mirror onto Dropbox needs encrypted names (it ignores case: the API refuses plaintext names).
    const job = await createJob({
      srcRemoteId: src.id,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: true,
      mirror: true,
      keepVersions: 1,
    });
    expectSucceeded(await runJob(job), 4, 1000);
    const versionFiles = async () =>
      (await dst.files("out")).filter((f) => f.path.startsWith(".ecs-versions/")).map((f) => `${dst.base}/out/${f.path}`).sort();
    const liveFiles = async () => (await dst.files("out")).filter((f) => !f.path.startsWith(".ecs-versions/"));

    // Run 2: a.txt changes; its first copy becomes a version.
    await src.put("in/a.txt", v[1]!);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 3, filesFailed: 0 });
    const afterSecond = await listVersions(env.DB, job, "a.txt");
    expect(afterSecond).toMatchObject([{ reason: "replaced", expired: false }]);
    const firstVersion = afterSecond[0]!.versionPath;
    expect(firstVersion).toContain("/.ecs-versions/");
    expect(await versionFiles()).toEqual([firstVersion]);

    // Run 3: a.txt changes again (keep 1: the oldest version is pruned) and b.txt is removed.
    await src.put("in/a.txt", v[2]!);
    await src.provider.delete("in/b.txt");
    const third = await runJob(job);
    expect(third.outputs).toEqual([{ status: "succeeded" }]);
    expect(third.run).toMatchObject({ status: "succeeded", filesDone: 1, filesDeleted: 1, filesFailed: 0, mirrorState: "go", error: null });
    const aVersions = await listVersions(env.DB, job, "a.txt");
    expect(aVersions).toMatchObject([{ reason: "replaced", expired: false }]);
    const bVersions = await listVersions(env.DB, job, "b.txt");
    expect(bVersions).toMatchObject([{ reason: "deleted", runId: third.runId, expired: false }]);
    expect(await versionFiles()).toEqual([aVersions[0]!.versionPath, bVersions[0]!.versionPath].sort());
    expect(await versionFiles()).not.toContain(firstVersion); // pruned in finalize
    expect(await liveFiles()).toHaveLength(3); // a, c, d (encrypted names)

    const reader = await dst.reader();
    expect(await decryptAll(reader, aVersions[0]!.versionPath)).toEqual(v[1]);
    expect(await decryptAll(reader, bVersions[0]!.versionPath)).toEqual(bBytes);
    const aEntry = await getEntry(env.DB, job, "a.txt");
    expect(await decryptAll(reader, aEntry!.dstPath)).toEqual(v[2]);
    expect(box.fake.pendingSessions()).toBe(0);
  });

  it("plain S3 → Dropbox: of Report.txt and report.txt one is copied and the other fails as a case clash; desktop.ini is refused by the storage; mirror with plaintext names is refused when the job is saved", async () => {
    const box = useDropbox();
    const src = await s3Side("case");
    const upper = testBytes(1500, 9201);
    const lower = testBytes(1700, 9202);
    await src.put("in/Report.txt", upper);
    await src.put("in/report.txt", lower);
    await src.put("in/desktop.ini", testBytes(20, 9203));
    await src.put("in/other.txt", testBytes(30, 9204));
    const dst = await dropboxSide(box, "case");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 3 });

    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 2, filesFailed: 2 });
    const items = await itemsOf(done.runId);
    // Goal 8a: the plan copies the first in code-point order and fails the other naming it.
    expect(itemAt(items, "Report.txt")).toMatchObject({ status: "done" });
    expect(itemAt(items, "report.txt")).toMatchObject({ status: "failed", error: nameClash("case", "Report.txt") });
    expect(itemAt(items, "desktop.ini")).toMatchObject({ status: "failed", error: NAME_REFUSED_BY_STORAGE });
    expect(itemAt(items, "other.txt")).toMatchObject({ status: "done" });
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["Report.txt", "other.txt"]);
    expect(await readAll(await dst.reader(), `${dst.base}/out/Report.txt`)).toEqual(upper);

    // Mirror needs encrypted names on Dropbox (it ignores case).
    for (const plaintext of [{ transform: "plain" }, { transform: "encrypt", encryptNames: false }]) {
      const res = await api<{ error: { code: string } }>("POST", "/api/jobs", {
        name: `t9d job ${unique("mirror")}`,
        kind: "backup",
        srcRemoteId: src.id,
        srcPath: "in",
        dstRemoteId: dst.id,
        dstPath: `${dst.base}/mirror`,
        mirror: true,
        ...plaintext,
      });
      expect(res.status, res.text).toBe(400);
      expect(res.json.error.code).toBe("mirror_unsupported");
    }
    await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/mirror`, mirror: true, transform: "encrypt", encryptNames: true });
  });

  it("(I9.1) a case-only rename at the source between two runs, plain names: every renamed file fails NAME_CASE_CONFLICT with what to do; nothing at Dropbox is overwritten or deleted", async () => {
    const box = useDropbox();
    const src = await s3Side("rename");
    const a = testBytes(1000, 9301);
    const x = testBytes(200, 9302);
    await src.put("in/a.txt", a);
    await src.put("in/Docs/x.txt", x);
    await src.put("in/keep.txt", testBytes(30, 9303));
    const dst = await dropboxSide(box, "rename");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 3, 1230);
    const before = await dst.files("out");
    expect(before.map((f) => f.path)).toEqual(["Docs/x.txt", "a.txt", "keep.txt"]);

    // At the source: a.txt becomes A.txt, the folder Docs becomes docs (with a new file in it too).
    await src.provider.delete("in/a.txt");
    await src.put("in/A.txt", testBytes(1100, 9304));
    await src.provider.delete("in/Docs/x.txt");
    await src.put("in/docs/x.txt", testBytes(210, 9305));
    await src.put("in/docs/y.txt", testBytes(220, 9306));
    const sentBefore = box.sent.length;

    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 0, filesSkipped: 1, filesFailed: 3 });
    const items = await itemsOf(second.runId);
    for (const path of ["A.txt", "docs/x.txt", "docs/y.txt"]) {
      expect(itemAt(items, path), path).toMatchObject({ status: "failed", error: NAME_CASE_CONFLICT });
      expect(itemAt(items, path).error, path).toContain(NAME_CASE_CONFLICT_HELP);
    }
    // keep.txt is unchanged: the scan settled it (no item; its entry carries the run's mark).
    expect(items.map((i) => i.path).sort()).toEqual(["A.txt", "docs/x.txt", "docs/y.txt"]);
    expect((await getEntry(env.DB, job, "keep.txt"))?.seenRunId).toBe(second.runId);
    // Dropbox holds exactly what it held: the same files, the same revs, the old bytes.
    expect(await dst.files("out")).toEqual(before);
    expect(await readAll(await dst.reader(), `${dst.base}/out/a.txt`)).toEqual(a);
    expect(routes(box, "files/delete_v2", sentBefore)).toEqual([]);
    expect(routes(box, "files/move_v2", sentBefore)).toEqual([]);
  });

  it("(fewer D1 writes, Task 8) plain S3 → Dropbox: entries without a stored clash key take the slow path once and get it; then every unchanged file is settled; a new a.txt beside the settled A.txt fails nameClash naming it, and Dropbox keeps A.txt", async () => {
    const box = useDropbox();
    const src = await s3Side("settle-clash");
    const upper = testBytes(400, 9351);
    await src.put("in/A.txt", upper);
    await src.put("in/keep.txt", testBytes(30, 9352));
    const dst = await dropboxSide(box, "settle-clash");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 2, 430);
    const keys = async () =>
      (await env.DB.prepare("SELECT path, fold FROM index_entries WHERE job_id = ? ORDER BY path").bind(job).all()).results;
    // The copies stored their keys (Ruling 6).
    expect(await keys()).toEqual([
      { path: "A.txt", fold: "a.txt" },
      { path: "keep.txt", fold: "keep.txt" },
    ]);

    // As entries made before migration 0019: no key. The next run gives every file a row and
    // stores the keys again.
    await env.DB.prepare("UPDATE index_entries SET fold = NULL WHERE job_id = ?").bind(job).run();
    const slow = await runJob(job);
    expect(slow.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesSkipped: 2, filesUnchanged: 0 });
    expect((await itemsOf(slow.runId)).map((i) => [i.path, i.status])).toEqual([
      ["A.txt", "skipped"],
      ["keep.txt", "skipped"],
    ]);
    expect(await keys()).toEqual([
      { path: "A.txt", fold: "a.txt" },
      { path: "keep.txt", fold: "keep.txt" },
    ]);

    const settled = await runJob(job);
    expect(settled.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesSkipped: 2, filesUnchanged: 2 });
    expect(await itemsOf(settled.runId)).toEqual([]);

    // A twin appears at the source: it loses against the settled A.txt (Ruling 5).
    await src.put("in/a.txt", testBytes(500, 9353));
    const sentBefore = box.sent.length;
    const twin = await runJob(job);
    expect(twin.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 0, filesSkipped: 2, filesUnchanged: 2, filesFailed: 1 });
    expect((await itemsOf(twin.runId)).map((i) => [i.path, i.status, i.error])).toEqual([["a.txt", "failed", nameClash("case", "A.txt")]]);
    expect((await getEntry(env.DB, job, "A.txt"))?.seenRunId).toBe(twin.runId);
    expect(await getEntry(env.DB, job, "a.txt")).toBeNull();
    expect(routes(box, "files/upload", sentBefore)).toEqual([]);
    expect(await readAll(await dst.reader(), `${dst.base}/out/A.txt`)).toEqual(upper);
  });

  it("(speed Task 2) plain S3 → Dropbox, 30 new small files in 3 folders: 30 uploads with add and no look at a file's own path; after 5 change at the source, each of those is looked at first and committed with update; all 30 hold the source's bytes", async () => {
    const box = useDropbox();
    const src = await s3Side("expect-new");
    let files = Array.from({ length: 30 }, (_, i) => ({ rel: `d${i % 3}/f${i}.txt`, bytes: testBytes(100 + i, 9400 + i) }));
    for (const f of files) await src.put(`in/${f.rel}`, f.bytes);
    const dst = await dropboxSide(box, "expect-new");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 3 });
    const out = `/${dst.base}/out/`;
    const aFile = (s: Box["sent"][number]) => s.path?.endsWith(".txt") === true;

    expectSucceeded(await runJob(job), 30, files.reduce((n, f) => n + f.bytes.length, 0));
    const uploads = routes(box, "files/upload");
    expect(uploads.map((s) => [s.status, s.mode])).toEqual(files.map(() => [200, "add"]));
    expect(uploads.map((s) => s.path).sort()).toEqual(files.map((f) => `${out}${f.rel}`).sort());
    // The hint reached the adapter through the Workflow's wrappers (`sided`, `timedProvider`): no
    // file was looked at. (Dropbox has no name set, so the names wrapper is never on it.)
    expect(routes(box, "files/get_metadata").filter(aFile)).toEqual([]);

    // Five change at the source: they have index entries, so each is looked at and replaced by its rev.
    const changed = files.slice(0, 5).map((f, i) => ({ rel: f.rel, bytes: testBytes(200 + i, 9450 + i) }));
    for (const c of changed) await src.put(`in/${c.rel}`, c.bytes);
    const from = box.sent.length;
    const second = await runJob(job);
    expect(second.run.error, "the run's error").toBeNull();
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 5, filesFailed: 0 });
    const tail = box.sent.slice(from);
    const replaced = routes(box, "files/upload", from);
    expect(replaced.map((s) => s.status)).toEqual([200, 200, 200, 200, 200]);
    for (const u of replaced) expect(u.mode).toMatchObject({ ".tag": "update" });
    expect(replaced.map((s) => s.path).sort()).toEqual(changed.map((c) => `${out}${c.rel}`).sort());
    for (const c of changed) {
      const p = `${out}${c.rel}`;
      const look = tail.findIndex((s) => s.route === "files/get_metadata" && s.path === p);
      const up = tail.findIndex((s) => s.route === "files/upload" && s.path === p);
      expect(look, p).toBeGreaterThanOrEqual(0);
      expect(look, p).toBeLessThan(up);
    }
    files = files.map((f) => changed.find((c) => c.rel === f.rel) ?? f);
    const reader = await dst.reader();
    for (const f of files) expect(await readAll(reader, `${dst.base}/out/${f.rel}`), f.rel).toEqual(f.bytes);
    expect((await dst.files("out")).length).toBe(30);
  });

  it("(speed Task 2) a file at Dropbox without an index entry, under a new file's name in another case: that item fails as a case clash after one refused add; the file is untouched; the others are copied", async () => {
    const box = useDropbox();
    const src = await s3Side("expect-new-case");
    await src.put("in/note.txt", testBytes(500, 9601));
    await src.put("in/a.txt", testBytes(50, 9602));
    await src.put("in/sub/b.txt", testBytes(60, 9603));
    const dst = await dropboxSide(box, "expect-new-case");
    const theirs = testBytes(300, 9604);
    await dst.seed("out/Note.txt", theirs);
    const [before] = await dst.files("out");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });

    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 3, filesDone: 2, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(itemAt(items, "note.txt")).toMatchObject({ status: "failed", error: NAME_CASE_CONFLICT });
    expect(itemAt(items, "note.txt").error).toContain(NAME_CASE_CONFLICT_HELP);
    expect(itemAt(items, "a.txt")).toMatchObject({ status: "done" });
    expect(itemAt(items, "sub/b.txt")).toMatchObject({ status: "done" });
    // The refused add, then the look that names the clash; nothing else was sent for that name.
    const note = `/${dst.base}/out/note.txt`;
    const mine = routes(box, "files/upload").filter((s) => s.path === note);
    expect(mine.map((s) => [s.status, s.mode])).toEqual([[409, "add"]]);
    const refused = box.sent.indexOf(mine[0]!);
    expect(box.sent.slice(refused + 1).some((s) => s.route === "files/get_metadata" && s.path === note)).toBe(true);
    const after = await dst.files("out");
    expect(after.map((f) => f.path)).toEqual(["Note.txt", "a.txt", "sub/b.txt"]);
    expect(after[0]).toEqual(before);
    expect(await readAll(await dst.reader(), `${dst.base}/out/Note.txt`)).toEqual(theirs);
    expect(routes(box, "files/delete_v2")).toEqual([]);
  });

  it("a 429 storm on commits (Retry-After: 2), small uploads and a session's finish: the run finishes and no item fails", async () => {
    const box = useDropbox();
    const src = await s3Side("storm");
    let total = 0;
    for (let i = 0; i < 6; i++) {
      await src.put(`in/f-${i}.txt`, testBytes(50 + i, 9401 + i));
      total += 50 + i;
    }
    const big = testBytes(BIG, 9410);
    await src.put("in/big.bin", big);
    const dst = await dropboxSide(box, "storm");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: 16 });
    // Every small write is a `files/upload`, keyed by its folded path; a session's commit is its
    // `finish`, keyed by the commit's path.
    await box.control("__fault", { method: "POST", pathPrefix: `/2/files/upload:/${dst.base}/out/`, status: 429, count: 4, retryAfter: 2 });
    await box.control("__fault", { method: "POST", pathPrefix: `/2/files/upload_session/finish:/${dst.base}/out/`, status: 429, count: 2, retryAfter: 2 });

    const done = await runJob(job);
    expectSucceeded(done, 7, total + BIG);
    expect(routes(box, "files/upload").filter((s) => s.status === 429)).toHaveLength(4);
    expect(routes(box, "files/upload_session/finish").filter((s) => s.status === 429)).toHaveLength(2);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["big.bin", "f-0.txt", "f-1.txt", "f-2.txt", "f-3.txt", "f-4.txt", "f-5.txt"]);
    expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(box.fake.pendingSessions()).toBe(0);
  });

  for (const model of ["remembered", "recommit"] as const) {
    it(`(review I3) a session's finish whose answer is lost after it landed, finishRepeat "${model}": the finish is sent again, the run is clean, one file, one session`, async () => {
      const box = useDropbox({ finishRepeat: model });
      const src = await s3Side(`lost-${model}`);
      const big = testBytes(BIG, model === "remembered" ? 9420 : 9421);
      await src.put("in/big.bin", big);
      const dst = await dropboxSide(box, `lost-${model}`);
      const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: 16 });
      // The finish is applied in full, then its answer is lost (a network error for the Worker).
      await box.control("__fault", { method: "POST", pathPrefix: `/2/files/upload_session/finish:/${dst.base}/out/`, status: 0, count: 1, lost: true });

      const done = await runJob(job);
      expectSucceeded(done, 1, BIG);
      expect(await dst.files("out")).toMatchObject([{ path: "big.bin", size: BIG }]);
      expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
      expect(routes(box, "files/upload_session/start")).toHaveLength(1);
      // The lost one, then the one sent again (its answer under either model: the file as committed).
      expect(routes(box, "files/upload_session/finish")).toHaveLength(2);
      expect(box.fake.pendingSessions()).toBe(0);
    });
  }

  it("(I9.6) an empty App-folder root: the connection test, stat(\"\") and list(\"\") answer, and a job writing into the root itself succeeds", async () => {
    const box = useDropbox();
    const dst = await dropboxSide(box, "root");
    const p = await dst.reader();
    expect(await p.testConnection()).toMatchObject({ ok: true });
    expect(await p.stat("")).toMatchObject({ isDir: true });
    expect((await p.list("")).entries).toEqual([]);

    const src = await s3Side("root");
    await src.put("in/a.txt", testBytes(40, 9501));
    await src.put("in/sub/b.txt", testBytes(50, 9502));
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: "", transform: "plain" });
    expectSucceeded(await runJob(job), 2, 90);
    const root = await p.list("");
    expect(root.entries.map((e) => [e.path, e.isDir]).sort()).toEqual([
      ["a.txt", false],
      ["sub", true],
    ]);
    expect(await readAll(p, "sub/b.txt")).toEqual(testBytes(50, 9502));
  });
});

// ================================================================================== Dropbox as the source

describe("Dropbox as the source", LONG, () => {
  it("decrypt Dropbox → S3 restores the bytes; the large file is read back in ranged parts", async () => {
    const box = useDropbox();
    const plain = await s3Side("dec-src");
    const big = testBytes(BIG, 9601);
    const small = testBytes(999, 9602);
    await plain.put("in/big.bin", big);
    await plain.put("in/small.txt", small);
    const vault = await dropboxSide(box, "dec");
    const enc = await createJob({
      srcRemoteId: plain.id,
      dstRemoteId: vault.id,
      dstPath: `${vault.base}/vault`,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: 16,
    });
    expect((await runJob(enc)).run.status).toBe("succeeded");

    const back = await s3Side("dec-dst");
    const from = box.sent.length;
    const dec = await createJob({
      srcRemoteId: vault.id,
      srcPath: `${vault.base}/vault`,
      dstRemoteId: back.id,
      transform: "decrypt",
      encryptNames: false,
      partSizeMib: 16,
    });
    const done = await runJob(dec);
    expect(done.run).toMatchObject({ status: "succeeded", filesDone: 2, filesFailed: 0 });
    expect(await back.outNames()).toEqual(["big.bin", "small.txt"]);
    expect(await sha256Hex(await readAll(back.provider, "out/big.bin"))).toBe(await sha256Hex(big));
    expect(await readAll(back.provider, "out/small.txt")).toEqual(small);
    // The large file's parts were ranged downloads (one at least per part, three parts).
    expect(routes(box, "files/download", from).filter((s) => s.status === 206).length).toBeGreaterThanOrEqual(3);
  });

  it("plain Dropbox → S3: a Paper document fails NOT_DOWNLOADABLE, a symlink is skipped, a file changed during the scan fails source_changed, an empty folder is counted; the rest is copied", async () => {
    const box = useDropbox();
    const src = await dropboxSide(box, "special");
    const keep = testBytes(300, 9701);
    await src.seed("in/keep.txt", keep);
    await src.seed("in/notes.paper", testBytes(50, 9702));
    await box.control("__mutate", { path: `/${src.base}/in/notes.paper`, downloadable: false });
    await src.seed("in/link.txt", testBytes(10, 9703));
    await box.control("__mutate", { path: `/${src.base}/in/link.txt`, symlink: "/elsewhere/target.txt" });
    await src.seed("in/changed.txt", testBytes(400, 9704));
    await box.control("__seed", { path: `/${src.base}/in/empty`, kind: "folder" });
    const dst = await s3Side("special");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });

    // changed.txt changes once its folder was listed: after the scan saw it, before its copy.
    let changed = false;
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string): Promise<ListPage> => {
          const page = await p.src.list(dir, cursor);
          if (!changed && dir === `${src.base}/in`) {
            changed = true;
            await src.seed("in/changed.txt", testBytes(450, 9705));
          }
          return page;
        },
      }),
      dst: p.dst,
    });
    const done = await runJob(job);
    expect(changed).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesTotal: 4, filesDone: 1, filesSkipped: 1, filesFailed: 2 });
    const items = await itemsOf(done.runId);
    expect(itemAt(items, "keep.txt")).toMatchObject({ status: "done" });
    expect(itemAt(items, "notes.paper")).toMatchObject({ status: "failed", error: NOT_DOWNLOADABLE });
    expect(itemAt(items, "link.txt")).toMatchObject({ status: "skipped", error: SKIPPED_LINK });
    expect(itemAt(items, "changed.txt")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(done.run.warning ?? "").toContain(skippedLinksWarning(1));
    expect(done.run.warning ?? "").toContain(emptyFoldersWarning(1));
    expect(await dst.outNames()).toEqual(["keep.txt"]);
    expect(await readAll(dst.provider, "out/keep.txt")).toEqual(keep);
  });

  it("(Task 4 review M5) a file listed twice in one scan (changed while its folder was being listed): the item fails source_changed and nothing of it is copied; the next run copies the new bytes", async () => {
    // Two entries a page: the listing of in/ takes several pages, and a.txt, changed after the
    // first page, is served again on a later one with its new size (the change feed of a cursor).
    const box = useDropbox({ maxPage: 2 });
    const src = await dropboxSide(box, "twice");
    for (const [i, name] of ["a.txt", "b.txt", "c.txt", "d.txt"].entries()) await src.seed(`in/${name}`, testBytes(100 + 10 * i, 9801 + i));
    const dst = await s3Side("twice");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain" });
    const after = testBytes(150, 9809);

    const listed: string[] = [];
    let changed = false;
    __testing.wrapProviders = (p) => ({
      src: wrap(p.src, {
        list: async (dir: string, cursor?: string): Promise<ListPage> => {
          const page = await p.src.list(dir, cursor);
          if (dir === `${src.base}/in`) listed.push(...page.entries.map((e) => `${e.path.slice(dir.length + 1)}:${e.size}`));
          if (!changed && dir === `${src.base}/in` && cursor === undefined) {
            changed = true;
            await src.seed("in/a.txt", after);
          }
          return page;
        },
      }),
      dst: p.dst,
    });
    const first = await runJob(job);
    expect(changed).toBe(true);
    // The scan was served a.txt twice: at its old size on the first page, at its new one later.
    expect(listed.filter((e) => e.startsWith("a.txt:"))).toEqual(["a.txt:100", "a.txt:150"]);
    const items = await itemsOf(first.runId);
    // The item keeps the first row (the insert ignores the second); the copy compares the source
    // with that snapshot, finds it changed and copies nothing of it.
    expect(itemAt(items, "a.txt")).toMatchObject({ size: 100, status: "failed", error: SOURCE_CHANGED });
    for (const name of ["b.txt", "c.txt", "d.txt"]) expect(itemAt(items, name), name).toMatchObject({ status: "done" });
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 3, filesFailed: 1 });
    expect(await dst.outNames()).toEqual(["b.txt", "c.txt", "d.txt"]);

    __testing.reset();
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 3, filesFailed: 0 });
    expect(await readAll(dst.provider, "out/a.txt")).toEqual(after);
  });

  it("(I9.2) the source file changed between two parts (same size, other bytes): the item ends source_changed, the destination's upload is abandoned, nothing is at its path", async () => {
    const box = useDropbox();
    const src = await dropboxSide(box, "between");
    const w = await src.reader();
    const two = testBytes(BIG, 9901);
    await w.write(`${src.base}/in/two.bin`, streamOf(two), two.length);
    await src.seed("in/keep.txt", testBytes(500, 9902));
    const dst = await s3Side("between");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain", partSizeMib: 16 });

    let replaced = false;
    __testing.transferPart = async (ctx, item, k, opts) => {
      const r = await transferPart(ctx, item, k, opts);
      if (item.path === "two.bin" && k === 0 && r === "ok" && !replaced) {
        replaced = true;
        // The same size: only the content hash (the validator) tells the two apart.
        const other = testBytes(BIG, 9903);
        const p = await src.reader();
        await p.write(`${src.base}/in/two.bin`, streamOf(other), other.length);
      }
      return r;
    };
    const done = await runJob(job);
    expect(replaced).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(itemAt(items, "two.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(itemAt(items, "keep.txt")).toMatchObject({ status: "done" });
    expect(await dst.outNames()).toEqual(["keep.txt"]);
    expect(await dst.uploads()).toEqual([]);
  });
});

// ================================================================================== access and sessions

describe("Dropbox: refused access and lost sessions", LONG, () => {
  it("the refresh token revoked mid-run: the run ends 'refused access — reconnect the remote', the remote is flagged, Run now is refused until a reconnect, and the next run is clean", async () => {
    const box = useDropbox();
    const src = await s3Side("revoked");
    for (let i = 0; i < 3; i++) await src.put(`in/r-${i}.txt`, testBytes(500 + i, 10_001 + i));
    const dst = await dropboxSide(box, "revoked");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false });

    // After the scan (its step is the first that builds providers; the second is the plan's) the
    // user revokes the app's access at Dropbox.
    let calls = 0;
    __testing.wrapProviders = async (p) => {
      if (++calls === 2) await revoke(box, dst);
      return p;
    };
    const done = await runJob(job);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(done.outputs.at(-1)).toEqual({ status: "failed" });
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED });
    const listed = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
    expect(listed.json.find((r) => r.id === dst.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
    for (const item of await itemsOf(done.runId)) expect(item.error ?? "").not.toMatch(/rt-|at-\d/);

    const refused = await api<{ error: { code: string; message: string } }>("POST", `/api/jobs/${job}/run`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error).toEqual({ code: "reconnect_needed", message: `Reconnect ${dst.name} first` });

    __testing.reset();
    await reconnect(dst);
    const again = await runJob(job);
    expect(again.run.error).toBeNull();
    expect(again.run).toMatchObject({ status: "succeeded", filesFailed: 0 });
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["r-0.txt", "r-1.txt", "r-2.txt"]);
    expect(await decryptAll(await dst.reader(), `${dst.base}/out/r-1.txt`)).toEqual(testBytes(501, 10_002));
    expect(again.run.filesDone + again.run.filesSkipped).toBe(3);
  });

  it("(I9.3) the refresh token revoked while a file is in parts (between part 2 and part 3): the run ends with the reconnect message; after a reconnect the next run uploads the file again in a new session and is clean", async () => {
    const box = useDropbox();
    const src = await s3Side("revoked-parts");
    const big = testBytes(BIG, 10_101);
    await src.put("in/big.bin", big);
    const dst = await dropboxSide(box, "revoked-parts");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false, partSizeMib: 16 });

    let revoked = false;
    __testing.transferPart = async (ctx, item, k, opts) => {
      const r = await transferPart(ctx, item, k, opts);
      if (k === 1 && r === "ok" && !revoked) {
        revoked = true;
        await revoke(box, dst);
      }
      return r;
    };
    const done = await runJob(job);
    expect(revoked).toBe(true);
    expect(done.outputs.at(-1)).toEqual({ status: "failed" });
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED });
    expect(routes(box, "files/upload_session/start")).toHaveLength(1);
    expect(await dst.files("out")).toEqual([]);

    __testing.reset();
    await reconnect(dst);
    const from = box.sent.length;
    const again = await runJob(job);
    expectSucceeded(again, 1, BIG);
    // A new session for the file: the first run's is never used again.
    expect(routes(box, "files/upload_session/start", from)).toHaveLength(1);
    expect(await sha256Hex(await decryptAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    // Dropbox has no call that drops a session: the first run's stays until its 7 days end.
    expect(box.fake.pendingSessions()).toBe(1);
  });

  // Task 10 round 2 (owner decision 2026-11-30, after Gate A step 7): a run with nothing to copy
  // makes one access check at the destination (`dst-check`, users/get_current_account).
  describe("the run's access check", () => {
    const CHECK = "users/get_current_account";

    /** An S3 source with two files, a plain job to Dropbox, and its first run (which copies both). */
    async function copiedOnce(box: Box, label: string) {
      const src = await s3Side(label);
      await src.put("in/c-0.txt", testBytes(300, 10_301));
      await src.put("in/c-1.txt", testBytes(301, 10_302));
      const dst = await dropboxSide(box, label);
      const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
      const connected = box.sent.length; // the connect's own identity request is not the run's
      const first = await runJob(job);
      expectSucceeded(first, 2, 601);
      // A run with files to copy reaches Dropbox through its uploads: no check is sent.
      expect(routes(box, CHECK, connected)).toEqual([]);
      return { src, dst, job };
    }

    it("a healthy run with nothing to copy succeeds and sends Dropbox exactly one request, the check", async () => {
      const box = useDropbox();
      const { job } = await copiedOnce(box, "check-ok");
      const from = box.sent.length;
      const second = await runJob(job);
      expect(second.run.error).toBeNull();
      expect(second.outputs).toEqual([{ status: "succeeded" }]);
      // The check counts no file and changes no figure.
      expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 2, filesDone: 0, filesSkipped: 2, filesFailed: 0, bytesDone: 601 });
      expect(box.sent.slice(from)).toEqual([{ route: CHECK, status: 200 }]);
    });

    it("access revoked, nothing to copy: the run fails with the reconnect message, the remote is flagged 'Reconnect needed' and gets its email row; after a reconnect the next run succeeds", async () => {
      const box = useDropbox();
      const { dst, job } = await copiedOnce(box, "check-revoked");
      await revoke(box, dst);
      const from = box.sent.length;
      const done = await runJob(job);
      expect(done.outputs.at(-1)).toEqual({ status: "failed" });
      expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED, filesDone: 0, filesFailed: 0 });
      // One request with the dead token; the refresh is refused at the token endpoint, and nothing
      // more goes to Dropbox (no retry, no abort: a connect failure no retry can fix).
      expect(box.sent.slice(from)).toEqual([{ route: CHECK, status: 401 }]);
      for (const item of await itemsOf(done.runId)) expect(item.status, item.path).not.toBe("failed");
      const listed = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
      expect(listed.json.find((r) => r.id === dst.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
      // The flag is what makes the banner and the "Reconnect needed" email (the tick's producer).
      await produceAccess(env.DB, Date.now());
      const rows = await env.DB.prepare("SELECT kind, detail FROM notifications WHERE remote_id = ?").bind(dst.id).all<{ kind: string; detail: string }>();
      expect(rows.results).toEqual([{ kind: "reconnect", detail: "revoked" }]);

      await reconnect(dst);
      const again = await runJob(job);
      expect(again.run.error).toBeNull();
      expect(again.run).toMatchObject({ status: "succeeded", filesDone: 0, filesSkipped: 2, filesFailed: 0 });
    });

    it("a 503 and a 429 at the check (past the adapter's own retries) are retried by the step: the run succeeds and the remote is not flagged", async () => {
      const box = useDropbox();
      const { dst, job } = await copiedOnce(box, "check-transient");
      // The adapter tries 4 times: all four fail, so the step's first attempt answers `retry`.
      await box.control("__fault", { method: "POST", pathPrefix: `/2/${CHECK}:`, status: 503, count: 2 });
      await box.control("__fault", { method: "POST", pathPrefix: `/2/${CHECK}:`, status: 429, count: 2, retryAfter: 1 });
      const from = box.sent.length;
      const done = await runJob(job);
      expect(done.run.error).toBeNull();
      expect(done.outputs).toEqual([{ status: "succeeded" }]);
      expect(done.run).toMatchObject({ status: "succeeded", filesDone: 0, filesSkipped: 2, filesFailed: 0 });
      expect(box.sent.slice(from).map((s) => s.status)).toEqual([503, 503, 429, 429, 200]);
      expect(routes(box, CHECK, from)).toHaveLength(5);
      const listed = await api<{ id: string; auth?: string }[]>("GET", "/api/remotes");
      expect(listed.json.find((r) => r.id === dst.id)?.auth).not.toBe("reconnect");
    });

    it("a check that keeps failing with 503 does not fail a run that had nothing to do", async () => {
      const box = useDropbox();
      const { job } = await copiedOnce(box, "check-down");
      await box.control("__fault", { method: "POST", pathPrefix: `/2/${CHECK}:`, status: 503, count: 1000 });
      const from = box.sent.length;
      const done = await runJob(job);
      expect(done.run.error).toBeNull();
      expect(done.outputs).toEqual([{ status: "succeeded" }]);
      expect(done.run).toMatchObject({ status: "succeeded", filesDone: 0, filesSkipped: 2, filesFailed: 0 });
      // Every attempt of the step (the first and its 5 retries) tried 4 times; nothing else was sent.
      expect(box.sent.slice(from)).toEqual(Array.from({ length: 24 }, () => ({ route: CHECK, status: 503 })));
    });
  });

  it("(I9.4) an upload session older than 7 days, at a part and at the finish: the item fails (the upload is gone), and the next run is clean", async () => {
    const box = useDropbox();
    const src = await s3Side("expired");
    const dst = await dropboxSide(box, "expired");
    /** The one session begun and neither committed nor expired, made 8 days old by the fake's clock. */
    const ageLive = async () => {
      const live = (await box.dump()).sessions.filter((s) => s.committed === null && !s.fromUpload && s.live);
      expect(live).toHaveLength(1);
      await box.control("__age-session", { sessionId: live[0]!.sessionId, ms: 8 * DAY });
    };

    for (const at of ["part", "finish"] as const) {
      const big = testBytes(BIG, at === "part" ? 10_201 : 10_202);
      await src.put(`in-${at}/big.bin`, big);
      await src.put(`in-${at}/keep.txt`, testBytes(60, 10_203));
      const job = await createJob({
        srcRemoteId: src.id,
        srcPath: `in-${at}`,
        dstRemoteId: dst.id,
        dstPath: `${dst.base}/out-${at}`,
        transform: "plain",
        partSizeMib: 16,
      });
      let aged = false;
      __testing.wrapProviders = (p) => ({
        src: p.src,
        dst: wrap(p.dst, {
          uploadPart: async (...args: Parameters<Provider["uploadPart"]>) => {
            if (at === "part" && !aged && args[1] === 2) {
              aged = true;
              await ageLive();
            }
            return p.dst.uploadPart(...args);
          },
          finishUpload: async (...args: Parameters<Provider["finishUpload"]>) => {
            if (at === "finish" && !aged) {
              aged = true;
              await ageLive();
            }
            return p.dst.finishUpload(...args);
          },
        }),
      });
      const done = await runJob(job);
      expect(aged, at).toBe(true);
      expect(done.run, at).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
      // At a part the append's `not_found`; at the finish `lookup_failed/not_found`: both NotFound.
      const expected = at === "part" ? DESTINATION_GONE_NO_STATUS : UPLOAD_GONE;
      expect(itemAt(await itemsOf(done.runId), "big.bin"), at).toMatchObject({ status: "failed", error: expected });
      expect((await dst.files(`out-${at}`)).map((f) => f.path), at).toEqual(["keep.txt"]);

      __testing.reset();
      const again = await runJob(job);
      expect(again.run.error, at).toBeNull();
      expect(again.run, at).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 1, filesFailed: 0 });
      expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out-${at}/big.bin`)), at).toBe(await sha256Hex(big));
    }
    expect(box.fake.pendingSessions()).toBe(0);
  });
});
