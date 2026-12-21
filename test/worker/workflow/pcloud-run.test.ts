// Whole runs with pCloud remotes (the pCloud plan of 2026-11-29, Task 9): the TransferRun Workflow
// end to end, as dropbox-run.test.ts does for Dropbox. The remote is connected through the real
// OAuth flow (`connectPcloud`, test/worker/api/oauth-flow.ts: the routed fake token endpoint issues
// the token); runs are started with "Run now" or "Verify" and driven to the end with
// `introspectWorkflow` (sleeps and retry delays disabled).
//
// Every test has a PRIVATE fake pCloud (test/fakes/fake-pcloud.ts), not the routed pair: most runs
// here fault or count `upload_*` calls (their keys name no path, so the routed guard refuses such
// a fault and a prefixed dump does not show them), read `pendingSessions()`, use `saveRepeat:
// "gone"`, `writeAccess: false`, `rateLimit`, `staleSizeAfterSave`, the clock, `cut`, or the read
// counts, which only a private fake gives (the plan's Task 9, revision 7.3.1). The fake is reached
// through a spy on this isolate's fetch (the Workflow's steps run here too), as dropbox-run.test.ts
// does: every request to api.pcloud.com and eapi.pcloud.com goes to it, except the token endpoint
// `/oauth2_token`, which stays the routed OAuth fake's. The private fake's account id is the
// userid the test's code was registered with (`/__pcloud_code { userid }`), so the connect's
// `userinfo` check passes; its tokens are live unless the test revokes one (`/__revoke`).
//
// After every test one helper looks at everything the Worker sent the fake: only the methods the
// adapter uses (never a link method, `logout` or `listtokens`), only the two API hosts, no
// `access_token` or `auth` parameter in a query or a form, every `readfile` a GET whose query is
// exactly `fileid`, `offset` and `count` and that asked for `cache: "no-store"` (the runtime adds
// `cache-control: no-cache` and `pragma: no-cache` for that mode when it sends; the spy stands
// where the runtime's fetch would, so it checks the mode the adapter asked for), every
// `uploadfile` under a temp name, no URL or form value holding a bearer token the Worker sent;
// and that the fake holds no `.ecs-tmp-` name at the end. A request to any other pCloud host is
// recorded and answered 599 by the spy (it never leaves the isolate), and the helper fails on it.
//
// Expected noise: runs that fail a file mid-transfer to S3 (a source changed or replaced while it
// is read, a part that breaks) make workerd log "Network connection lost" for the errored outbound
// S3 request body even though the fetch rejection is handled (as test/worker/engine/
// transfer-whole.test.ts notes). Those lines are not failures; the assertions say what was stored.
//
// The S3 side is the routed S3 fake under the bucket BUCKET (reset in afterAll); every OAuth remote
// has its own client id (reset in afterAll).
import { HEADER_LENGTH, createDecryptStream } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DUPLICATE_FOLDER,
  DUPLICATE_NAME,
  FOLDER_IN_THE_WAY,
  IN_THE_WAY,
  PCLOUD_CRYPTO_FOLDER,
  PCLOUD_FOLDER_TOO_LARGE,
  PCLOUD_WRITE_REFUSED,
  VERSION_PATH_TOO_LONG,
  emptyFoldersWarning,
  pathTooLong,
  pathTooLongForTemp,
} from "../../../shared/item-messages.js";
import { getEntry } from "../../../src/db/index-entries.js";
import { listItems, type RunItem } from "../../../src/db/items.js";
import { providerFor } from "../../../src/db/remotes.js";
import { getRun, type Run, type VerifyMode } from "../../../src/db/runs.js";
import { listVersions, type FileVersion } from "../../../src/db/versions.js";
import { isTempName } from "../../../src/engine/streams.js";
import { UPLOAD_GONE, transferPart } from "../../../src/engine/transfer-parts.js";
import { SOURCE_CHANGED } from "../../../src/engine/transfer-whole.js";
import { FINDING_TEXT } from "../../../src/engine/verify.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import type { ListPage, Provider } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { __testing } from "../../../src/workflows/transfer-run.js";
import { createFakePcloud, type FakePcloudOptions, type FakePcloudServer } from "../../fakes/fake-pcloud.js";
import { accessToken } from "../access-token.js";
import { APP, api, connectPcloud, finishPcloud, newPcloudUserid, resetClients, start, storedTokens, unique, type PcloudKind } from "../api/oauth-flow.js";
import { b64, controlPost, readAll, sha256Hex, streamOf, testBytes, wrap } from "../provider-helpers.js";

const MiB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;
const LONG = { timeout: 300_000 };
const noSleep = { sleep: async () => {} };
const BUCKET = "t9p-pcloud";
const S3 = "https://s3.fake.test";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every pCloud path of this file is under this top-level folder (each test's fake is its own). */
const TOP = `t9p-${RUN}`;
/**
 * The part size of every job that goes in parts here: the API's smallest (16 to 1,024), as the
 * Dropbox runs use it (dropbox-run.test.ts); no seam takes a job below it (the jobs table checks it).
 */
const PART_MIB = 16;
/** 40 MiB + 7: three parts of 16 MiB (plain), or of 16 chunks of ciphertext (encrypt). */
const BIG = 40 * MiB + 7;
const DST_REFUSED = "destination refused access — reconnect the remote";
const FORM_TYPE = "application/x-www-form-urlencoded";
const utf8 = new TextEncoder();
const bytesOf = (s: string) => utf8.encode(s).length;

// ------------------------------------------------------------------------------------ bytes

async function decryptAll(p: Provider, path: string): Promise<Uint8Array> {
  const { subkeys } = await getAppKeys(env);
  const d = createDecryptStream(subkeys);
  const out = new Uint8Array(await new Response((await p.read(path)).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
}

// ------------------------------------------------------------------------------------ the private pCloud

/** pCloud's two API hosts (src/oauth/pcloud.ts PCLOUD_API_ORIGIN). */
const API_HOSTS: ReadonlySet<string> = new Set(["api.pcloud.com", "eapi.pcloud.com"]);

/** The methods the adapter calls (src/providers/pcloud.ts: its ApiMethod union, `uploadfile`, `upload_write`, `readfile`). */
const USED_METHODS: ReadonlySet<string> = new Set([
  "userinfo",
  "listfolder",
  "stat",
  "createfolderifnotexists",
  "renamefile",
  "copyfile",
  "deletefile",
  "deletefolder",
  "upload_create",
  "upload_info",
  "upload_save",
  "upload_delete",
  "uploadfile",
  "upload_write",
  "readfile",
]);

/** One request the Worker sent to pCloud's API hosts (not the token endpoint). */
interface Sent {
  /** The method: the path without its "/". */
  route: string;
  /** The whole URL. */
  url: string;
  host: string;
  /** The HTTP method. */
  verb: string;
  /** The query's parameters and, for a POST form, the form's. */
  params: Record<string, string>;
  /** The cache mode the caller asked for (the init's, else the Request's). */
  cache: string | undefined;
  /** A PUT's Content-Length (0 for any other request). */
  bytes: number;
  /** An `access_token` or `auth` parameter in the query or the form. */
  tokenParam: boolean;
  /** The answer's HTTP status (0: no answer, a network failure). */
  status: number;
  /** The answer's X-Error (pCloud's `result` of a refusal), or null. */
  xError: string | null;
}

interface PcItem {
  path: string;
  kind: string;
  id: string;
  size: number | null;
  hash: string | null;
}

interface PcDump {
  items: PcItem[];
  trash: PcItem[];
  maxReadsInFlight: Record<string, number>;
  readCalls: number;
}

interface Box {
  fake: FakePcloudServer;
  region: PcloudKind;
  /** The account id the fake answers and the codes are registered with. */
  userid: string;
  /** Added to Date.now() for the fake's clock: move it to age an upload session (support: 10 idle days). */
  clock: { offset: number };
  sent: Sent[];
  /** Hosts of pCloud other than the two API hosts that anything tried to reach (none may; answered 599, never sent). */
  foreign: string[];
  /** Every bearer token the Worker sent the fake (the stored tokens). */
  tokens: ReadonlySet<string>;
  /** A control request (`__seed`, `__fault`, `__revoke`, …); expects 204. */
  control(name: string, body: Record<string, unknown>): Promise<void>;
  /** The fake's items and trash (paths with a leading "/"); with `prefix`, under it. */
  dump(prefix?: string): Promise<PcDump>;
}

let current: Box | null = null;

/**
 * A private fake pCloud for this test, reached through a spy on fetch (restored in afterEach). One
 * per test: a second spy would call the first.
 */
function usePcloud(opts: FakePcloudOptions = {}): Box {
  if (vi.isMockFunction(globalThis.fetch)) throw new Error("one private pCloud per test");
  const region = opts.region ?? "us";
  const userid = newPcloudUserid();
  const clock = { offset: 0 };
  const fake = createFakePcloud({ ...opts, region, account: { userid }, now: () => Date.now() + clock.offset });
  const sent: Sent[] = [];
  const foreign: string[] = [];
  const tokens = new Set<string>();
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    if (!API_HOSTS.has(url.hostname)) {
      if (/(^|\.)pcloud\.(com|link)$/i.test(url.hostname)) {
        // Never sent on: recorded for the after-test check, answered here.
        foreign.push(url.hostname);
        return new Response("not a pCloud API host", { status: 599 });
      }
      return real(req);
    }
    if (url.pathname === "/oauth2_token") return real(req);
    const params: Record<string, string> = {};
    let tokenParam = false;
    for (const [k, v] of url.searchParams) {
      params[k] = v;
      if (k === "access_token" || k === "auth") tokenParam = true;
    }
    if (req.method === "POST" && (req.headers.get("content-type") ?? "").startsWith(FORM_TYPE)) {
      for (const [k, v] of new URLSearchParams(await req.clone().text())) {
        params[k] = v;
        if (k === "access_token" || k === "auth") tokenParam = true;
      }
    }
    const bearer = /^Bearer (\S+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
    if (bearer !== undefined) tokens.add(bearer);
    const entry: Sent = {
      route: url.pathname.slice(1),
      url: req.url,
      host: url.hostname,
      verb: req.method,
      params,
      cache: init?.cache ?? (input instanceof Request ? input.cache : undefined),
      bytes: req.method === "PUT" ? Number(req.headers.get("content-length")) : 0,
      tokenParam,
      status: 0,
      xError: null,
    };
    sent.push(entry);
    const res = await fake.handle(req);
    entry.status = res.status;
    entry.xError = res.headers.get("x-error");
    return res;
  });
  const host = region === "eu" ? "https://eapi.pcloud.com" : "https://api.pcloud.com";
  const box: Box = {
    fake,
    region,
    userid,
    clock,
    sent,
    foreign,
    tokens,
    control: async (name, body) => {
      const r = await fake.handle(new Request(`${host}/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      const text = await r.text();
      expect(r.status, `${name}: ${text}`).toBe(204);
    },
    dump: async (prefix = "") => {
      const q = prefix === "" ? "" : `?prefix=${encodeURIComponent(prefix)}`;
      const r = await fake.handle(new Request(`${host}/__dump${q}`));
      expect(r.status).toBe(200);
      return (await r.json()) as PcDump;
    },
  };
  current = box;
  return box;
}

/**
 * What every run of this file must hold (the plan's Task 9, last bullet): only the adapter's
 * methods (no link method, no `logout`), only the two API hosts, never a token parameter, every
 * `readfile` a GET of exactly `fileid`, `offset` and `count` with `cache: "no-store"`, every
 * `uploadfile` under a temp name, and no temp name left at the fake.
 */
async function expectCleanTraffic(box: Box): Promise<void> {
  expect(box.foreign, "pCloud hosts other than the API hosts").toEqual([]);
  for (const s of box.sent) {
    const label = `${s.verb} ${s.host}/${s.route}`;
    expect(USED_METHODS.has(s.route), label).toBe(true);
    expect(s.tokenParam, label).toBe(false);
    for (const t of box.tokens) {
      expect(s.url.includes(t), `${label}: a token in the URL`).toBe(false);
      for (const v of Object.values(s.params)) expect(v.includes(t), `${label}: a token in a parameter`).toBe(false);
    }
    if (s.route === "readfile") {
      expect(s.verb, label).toBe("GET");
      expect(s.cache, label).toBe("no-store");
      expect(Object.keys(s.params).sort(), label).toEqual(["count", "fileid", "offset"]);
    } else {
      expect(s.cache, label).toBeUndefined();
    }
    if (s.route === "uploadfile") expect(isTempName(s.params.filename ?? ""), `${label}: ${s.params.filename}`).toBe(true);
  }
  const temps = (await box.dump()).items.filter((i) => isTempName(i.path.slice(i.path.lastIndexOf("/") + 1)));
  expect(temps.map((i) => i.path), "temp names left at pCloud").toEqual([]);
}

const routes = (box: Box, route: string, from = 0) => box.sent.slice(from).filter((s) => s.route === route);

// ------------------------------------------------------------------------------------ sides

interface S3Side {
  id: string;
  provider: Provider;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Files under `<dir>/` (default "out"), relative to it, sorted. */
  names(dir?: string): Promise<string[]>;
  /** Multipart uploads the fake still holds under this side. */
  uploads(): Promise<unknown[]>;
}

async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t9p-AK",
    secretAccessKey: "t9p-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: false,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: `t9p s3 ${unique(label)}`, type: "s3", config });
  expect(res.status, res.text).toBe(201);
  const provider = createS3Provider(config, { retry: noSleep });
  const dump = async () => {
    const r = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(`/${BUCKET}/${prefix}/`)}`);
    return (await r.json()) as { objects: { path: string; isDir?: boolean }[]; uploads: unknown[] };
  };
  return {
    id: res.json.id,
    provider,
    put: (rel, bytes) => provider.write(rel, streamOf(bytes), bytes.length),
    names: async (dir = "out") => {
      const under = `/${BUCKET}/${prefix}/${dir}/`;
      return (await dump()).objects
        .filter((o) => o.isDir !== true && o.path.startsWith(under))
        .map((o) => o.path.slice(under.length))
        .sort();
    },
    uploads: async () => (await dump()).uploads,
  };
}

interface PcloudSide {
  id: string;
  name: string;
  clientSecret: string;
  /** The remote-relative folder of this side: jobs use `<base>/in`, `<base>/out`, … */
  base: string;
  /** A provider of the remote, built as the Workflow builds it (its own token, through the spy). */
  reader(): Promise<Provider>;
  /** Creates or replaces the file `<base>/<rel>` out of band. */
  seed(rel: string, bytes: Uint8Array): Promise<void>;
  /** Files under `<base>/<dir>/` (relative to it), sorted, with their sizes and hashes. */
  files(dir: string): Promise<{ path: string; size: number | null; hash: string | null }[]>;
  /** The item at `<base>/<rel>` of `kind`, or undefined. */
  item(rel: string, kind: "file" | "folder"): Promise<PcItem | undefined>;
}

async function pcloudSide(box: Box, label: string): Promise<PcloudSide> {
  const remote = await connectPcloud(`t9p-${label}`, { region: box.region, userid: box.userid });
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
        .map((i) => ({ path: i.path.slice(prefix.length), size: i.size, hash: i.hash }))
        .sort((a, b) => (a.path < b.path ? -1 : 1));
    },
    item: async (rel, kind) => (await box.dump(`/${base}/`)).items.find((i) => i.path === `/${base}/${rel}` && i.kind === kind),
  };
}

/** The user removes the app in pCloud's Linked Apps: the token the store holds answers 2095 from now on. */
async function revoke(box: Box, side: PcloudSide): Promise<void> {
  const t = await storedTokens(side.id);
  expect(t).not.toBeNull();
  await box.control("__revoke", { accessToken: t!.accessToken });
}

/** A reconnect of `side` through the whole flow, with the same account, region and app (its saved secret). */
async function reconnect(box: Box, side: PcloudSide): Promise<void> {
  const a = await start({ remoteId: side.id });
  const r = await finishPcloud(a, { clientSecret: side.clientSecret }, { region: box.region, userid: box.userid });
  expect(r.error, r.location ?? "").toBeNull();
  expect(r.connected).toBe(side.id);
}

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", {
    name: `t9p job ${unique("job")}`,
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

/** A verify run's findings as the API shows them (`GET /api/runs/:id/items`, every page by its cursor). */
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

/** A clean run: no error, succeeded, `filesDone` copied and nothing failed. */
function expectClean(f: Finished, filesDone: number): void {
  // First, so a failed run shows its own error text.
  expect(f.run.error, "the run's error").toBeNull();
  expect(f.outputs.at(-1)).toEqual({ status: "succeeded" });
  expect(f.run).toMatchObject({ status: "succeeded", filesDone, filesFailed: 0, error: null });
}

function expectSucceeded(f: Finished, filesDone: number, bytesDone: number): void {
  expectClean(f, filesDone);
  expect(f.run).toMatchObject({ filesTotal: filesDone, bytesDone });
}

/** Versions of `path` not yet pruned. */
async function liveVersions(jobId: string, path: string): Promise<FileVersion[]> {
  return (await listVersions(env.DB, jobId, path)).filter((v) => !v.expired);
}

/** Whether the remote is flagged "Reconnect needed". */
async function flagged(remoteId: string): Promise<boolean> {
  const listed = await api<{ id: string; auth?: string }[]>("GET", "/api/remotes");
  expect(listed.status, listed.text).toBe(200);
  return listed.json.find((r) => r.id === remoteId)?.auth === "reconnect";
}

/** Records every outcome `transferPart` answers in this test (restored by `__testing.reset`). */
function partOutcomes(): string[] {
  const outcomes: string[] = [];
  __testing.transferPart = async (ctx, item, k, opts) => {
    const r = await transferPart(ctx, item, k, opts);
    outcomes.push(String(r));
    return r;
  };
  return outcomes;
}

afterEach(async () => {
  const box = current;
  current = null;
  try {
    if (box !== null) await expectCleanTraffic(box);
  } finally {
    __testing.reset();
    vi.restoreAllMocks();
  }
});

afterAll(async () => {
  await controlPost(S3, "/__reset", { pathPrefix: `/${BUCKET}/` }).catch(() => undefined);
  await resetClients();
});

// ================================================================================== pCloud as the destination

describe("pCloud as the destination", LONG, () => {
  for (const region of ["us", "eu"] as const) {
    it(`(${region}) encrypt S3 → pCloud with encrypted names: small files, a file in parts, an empty file and an empty folder arrive at their sizes; the second run copies nothing; browse, download, quick and full verify are clean; a flipped byte is found by full verify`, async () => {
      const box = usePcloud({ region });
      const src = await s3Side(`enc-${region}`);
      const big = testBytes(BIG, region === "us" ? 9001 : 9002);
      await src.put("in/big.bin", big);
      let small = 0;
      for (let i = 0; i < 4; i++) {
        await src.put(`in/s/f-${i}.txt`, testBytes(100 + i, 9010 + i));
        small += 100 + i;
      }
      await src.put("in/empty.txt", new Uint8Array(0));
      // An empty folder: on S3 an empty "in/hollow/" key, the folder marker (src/providers/s3.ts).
      await src.put("in/hollow/", new Uint8Array(0));
      const dst = await pcloudSide(box, `enc-${region}`);
      const job = await createJob({
        srcRemoteId: src.id,
        dstRemoteId: dst.id,
        dstPath: `${dst.base}/out`,
        transform: "encrypt",
        encryptNames: true,
        partSizeMib: PART_MIB,
      });

      const first = await runJob(job);
      expectSucceeded(first, 6, BIG + small);
      // The empty folder is counted, not recreated (the app copies files only).
      expect(first.run.warning ?? "").toContain(emptyFoldersWarning(1));
      const out = `/${dst.base}/out/`;
      const outItems = (await box.dump(out)).items.filter((i) => i.path.startsWith(out));
      const files = outItems.filter((i) => i.kind === "file");
      const rels = ["big.bin", "empty.txt", "s/f-0.txt", "s/f-1.txt", "s/f-2.txt", "s/f-3.txt"];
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
      for (const f of files) for (const seg of f.path.slice(out.length).split("/")) expect(plainNames.has(seg), f.path).toBe(false);
      // The large file went up through one session in parts, saved once; no session is left open.
      expect(routes(box, "upload_create")).toHaveLength(1);
      expect(routes(box, "upload_write").length).toBeGreaterThanOrEqual(3);
      expect(routes(box, "upload_save").filter((s) => s.status === 200 && s.xError === null)).toHaveLength(1);
      expect(box.fake.pendingSessions()).toBe(0);
      // Only the region's host was asked (the other host answers 2094 to this token).
      expect(new Set(box.sent.map((s) => s.host))).toEqual(new Set([region === "eu" ? "eapi.pcloud.com" : "api.pcloud.com"]));
      const reader = await dst.reader();
      const bigEntry = (await getEntry(env.DB, job, "big.bin"))!;
      expect(await sha256Hex(await decryptAll(reader, bigEntry.dstPath))).toBe(await sha256Hex(big));
      const emptyEntry = (await getEntry(env.DB, job, "empty.txt"))!;
      expect(await decryptAll(reader, emptyEntry.dstPath)).toEqual(new Uint8Array(0));

      const second = await runJob(job);
      expect(second.outputs).toEqual([{ status: "succeeded" }]);
      expect(second.run).toMatchObject({ status: "succeeded", filesTotal: 6, filesDone: 0, filesSkipped: 6, filesFailed: 0 });

      // Browse lists the decrypted names; the file in parts downloads byte-identical.
      const listed = await api<{ entries: { name: string; isDir: boolean }[] }>("POST", "/api/browse/list", { jobId: job, path: `${dst.base}/out` });
      expect(listed.status, listed.text).toBe(200);
      expect(listed.json.entries.map((e) => [e.name, e.isDir]).sort()).toEqual([
        ["big.bin", false],
        ["empty.txt", false],
        ["s", true],
      ]);
      const asked = await api<{ ticket: string; size: number; decrypted: boolean }>("POST", "/api/browse/download", { jobId: job, path: bigEntry.dstPath });
      expect(asked.status, asked.text).toBe(200);
      expect(asked.json).toMatchObject({ size: BIG, decrypted: true });
      const got = await exports.default.fetch(
        new Request(`${APP}/api/browse/download/${asked.json.ticket}`, { method: "GET", headers: { "Cf-Access-Jwt-Assertion": await accessToken() } }),
      );
      expect(got.status).toBe(200);
      expect(await sha256Hex(new Uint8Array(await got.arrayBuffer()))).toBe(await sha256Hex(big));
      // A browser's ranged request (a resumed download): the download route does not serve ranges
      // (src/api/browse.ts has no Range handling), so it answers the whole file, decrypted, 200.
      const again = await api<{ ticket: string }>("POST", "/api/browse/download", { jobId: job, path: bigEntry.dstPath });
      expect(again.status, again.text).toBe(200);
      const ranged = await exports.default.fetch(
        new Request(`${APP}/api/browse/download/${again.json.ticket}`, {
          method: "GET",
          headers: { "Cf-Access-Jwt-Assertion": await accessToken(), Range: "bytes=0-99" },
        }),
      );
      expect(ranged.status).toBe(200);
      expect(await sha256Hex(new Uint8Array(await ranged.arrayBuffer()))).toBe(await sha256Hex(big));

      for (const mode of ["quick", "full"] as const) {
        const clean = await verifyRun(job, mode);
        expect(clean.outputs.at(-1), mode).toEqual({ status: "succeeded" });
        expect(clean.run, mode).toMatchObject({ kind: "verify", verifyMode: mode, status: "succeeded", filesFailed: 0, error: null });
      }

      // One byte of the file in parts flipped at pCloud (its header intact): full verify finds it.
      const original = await readAll(reader, bigEntry.dstPath);
      const flipped = original.slice();
      flipped[HEADER_LENGTH + 10] = flipped[HEADER_LENGTH + 10]! ^ 0x01;
      await box.control("__seed", { path: `/${bigEntry.dstPath}`, bytes: b64(flipped) });
      const bad = await verifyRun(job, "full");
      expect(bad.outputs.at(-1)).toEqual({ status: "succeeded_with_errors" });
      expect(bad.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1, error: null });
      expect(await findingsOf(bad.runId)).toEqual([{ path: "big.bin", action: "verify", status: "failed", error: FINDING_TEXT.corrupt }]);
    });
  }

  it("mirror + keepVersions 2, plain S3 → pCloud: a changed file's old copy is kept under .ecs-versions; a deleted one leaves the live folder for .ecs-versions; the run after a third change prunes the oldest version, which goes to pCloud's trash", async () => {
    const box = usePcloud();
    const src = await s3Side("mv");
    const v = [100, 110, 120, 130].map((n, i) => testBytes(n, 9100 + i));
    const bBytes = testBytes(200, 9110);
    await src.put("in/a.txt", v[0]!);
    await src.put("in/b.txt", bBytes);
    await src.put("in/c.txt", testBytes(300, 9111));
    await src.put("in/d.txt", testBytes(400, 9112));
    const dst = await pcloudSide(box, "mv");
    // pCloud tells case apart (measured), so mirror with plain names is accepted.
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", mirror: true, keepVersions: 2 });
    expectSucceeded(await runJob(job), 4, 1000);
    const versionFiles = async () =>
      (await dst.files("out")).filter((f) => f.path.startsWith(".ecs-versions/")).map((f) => `${dst.base}/out/${f.path}`).sort();
    const reader = await dst.reader();

    // Run 2: a.txt changes; its first copy becomes a version.
    await src.put("in/a.txt", v[1]!);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 3, filesFailed: 0 });
    const afterSecond = await liveVersions(job, "a.txt");
    expect(afterSecond).toMatchObject([{ reason: "replaced" }]);
    const firstVersion = afterSecond[0]!.versionPath;
    expect(firstVersion).toContain("/.ecs-versions/");
    expect(await versionFiles()).toEqual([firstVersion]);
    expect(await readAll(reader, firstVersion)).toEqual(v[0]);

    // Run 3: a.txt changes again (two versions kept) and b.txt is removed (kept as a version).
    await src.put("in/a.txt", v[2]!);
    await src.provider.delete("in/b.txt");
    const third = await runJob(job);
    expect(third.outputs).toEqual([{ status: "succeeded" }]);
    expect(third.run).toMatchObject({ status: "succeeded", filesDone: 1, filesDeleted: 1, filesFailed: 0, mirrorState: "go", error: null });
    expect(await liveVersions(job, "a.txt")).toHaveLength(2);
    const bVersions = await liveVersions(job, "b.txt");
    expect(bVersions).toMatchObject([{ reason: "deleted", runId: third.runId }]);
    expect(await readAll(reader, bVersions[0]!.versionPath)).toEqual(bBytes);
    expect((await dst.files("out")).map((f) => f.path).filter((p) => !p.startsWith(".ecs-versions/"))).toEqual(["a.txt", "c.txt", "d.txt"]);

    // Run 4: a third change: keep 2, so the oldest version (run 2's) is pruned: deleted at pCloud,
    // so it is in the fake's trash (only what a call deleted is there).
    await src.put("in/a.txt", v[3]!);
    const fourth = await runJob(job);
    expect(fourth.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    const aVersions = await liveVersions(job, "a.txt");
    expect(aVersions).toHaveLength(2);
    expect(aVersions.map((x) => x.versionPath)).not.toContain(firstVersion);
    expect(await versionFiles()).not.toContain(firstVersion);
    expect((await box.dump(`/${dst.base}/out/`)).trash.map((t) => t.path)).toContain(`/${firstVersion}`);
    const kept = await Promise.all(aVersions.map(async (x) => sha256Hex(await readAll(reader, x.versionPath))));
    expect(kept.sort()).toEqual([await sha256Hex(v[1]!), await sha256Hex(v[2]!)].sort());
    expect(await readAll(reader, `${dst.base}/out/a.txt`)).toEqual(v[3]);
  });

  it("plain S3 → pCloud: Report.txt and report.txt are both copied (pCloud tells case apart, measured); a mirror job with plain names is accepted when saved, and a source file deleted later is deleted at pCloud (it is in the fake's trash)", async () => {
    const box = usePcloud();
    const src = await s3Side("case");
    const upper = testBytes(1500, 9201);
    const lower = testBytes(1700, 9202);
    const other = testBytes(30, 9204);
    await src.put("in/Report.txt", upper);
    await src.put("in/report.txt", lower);
    await src.put("in/other.txt", other);
    const dst = await pcloudSide(box, "case");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 3 });

    expectSucceeded(await runJob(job), 3, 3230);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["Report.txt", "other.txt", "report.txt"]);
    const reader = await dst.reader();
    expect(await readAll(reader, `${dst.base}/out/Report.txt`)).toEqual(upper);
    expect(await readAll(reader, `${dst.base}/out/report.txt`)).toEqual(lower);

    // Mirror with plaintext names is accepted (no "mirror_unsupported", as on Dropbox).
    const mirror = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/mirror`, transform: "plain", mirror: true });
    expectSucceeded(await runJob(mirror), 3, 3230);
    await src.provider.delete("in/other.txt");
    const pruned = await runJob(mirror);
    expect(pruned.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesFailed: 0, mirrorState: "go", error: null });
    expect((await dst.files("mirror")).map((f) => f.path)).toEqual(["Report.txt", "report.txt"]);
    expect((await box.dump(`/${dst.base}/mirror/`)).trash).toMatchObject([{ path: `/${dst.base}/mirror/other.txt`, kind: "file", size: 30 }]);
  });

  it("(G7) an upload that breaks after a part of its body arrived (the fake's `kept` on uploadfile): during and after the failed attempt the destination path holds the old file, whole; the retry copies the new one; no temp name is left and no uploadfile named anything but a temp name", async () => {
    const box = usePcloud();
    const src = await s3Side("g7");
    const old = testBytes(5000, 9301);
    const now = testBytes(6000, 9302);
    await src.put("in/a.txt", old);
    await src.put("in/b.txt", testBytes(300, 9303));
    const dst = await pcloudSide(box, "g7");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 2, 5300);
    const before = await dst.item("out/a.txt", "file");
    expect(before).toMatchObject({ size: 5000 });

    await src.put("in/a.txt", now);
    // The first upload into out/ keeps 1,000 bytes of its body under its (temp) name and breaks.
    await box.control("__fault", { method: "PUT", pathPrefix: `/uploadfile:/${dst.base}/out/`, kept: 1000, count: 1 });
    const during: (PcItem | undefined)[] = [];
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        write: async (...args: Parameters<Provider["write"]>) => {
          try {
            return await p.dst.write(...args);
          } catch (e) {
            during.push(await dst.item("out/a.txt", "file"));
            throw e;
          }
        },
      }),
    });
    const from = box.sent.length;
    const second = await runJob(job);
    expect(second.run.error).toBeNull();
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 1, filesSkipped: 1, filesFailed: 0 });
    // The broken upload got no answer; at that moment out/a.txt was the old file, whole.
    expect(routes(box, "uploadfile", from).filter((s) => s.status === 0)).toHaveLength(1);
    expect(during).toHaveLength(1);
    expect(during[0]).toEqual(before);
    expect(await readAll(await dst.reader(), `${dst.base}/out/a.txt`)).toEqual(now);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["a.txt", "b.txt"]);
  });

  it("(R14) a part whose upload_write broke after some of its bytes arrived (the fake's `kept`), plain S3 → pCloud: the retry probes the session and sends the rest from where the kept bytes end; one session; nothing restarted; the file is whole", async () => {
    const box = usePcloud();
    const src = await s3Side("kept");
    const big = testBytes(BIG, 9401);
    await src.put("in/big.bin", big);
    const dst = await pcloudSide(box, "kept");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB });
    const KEPT = 300_000;
    // The second upload_write (part 2) appends 300,000 bytes, then the connection breaks.
    await box.control("__fault", { method: "PUT", pathPrefix: "/upload_write:", kept: KEPT, count: 1, nth: 2 });
    const outcomes = partOutcomes();

    expectSucceeded(await runJob(job), 1, BIG);
    expect(outcomes).not.toContain("restarted");
    expect(routes(box, "upload_create")).toHaveLength(1);
    const PART = PART_MIB * MiB;
    expect(routes(box, "upload_write").map((s) => [s.bytes, s.status])).toEqual([
      [PART, 200],
      [PART, 0],
      [PART - KEPT, 200],
      [BIG - 2 * PART, 200],
    ]);
    expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(box.fake.pendingSessions()).toBe(0);
  });

  it("an encrypt job from a source without atomic conditional reads (pCloud → pCloud) restarts the whole file on a Transient at a part (restartCap: 10 restarts for a pc: hash, pinned in transfer-run.test.ts); the run is clean and the stored file decrypts to the source", async () => {
    const box = usePcloud();
    const src = await pcloudSide(box, "rs-src");
    const dst = await pcloudSide(box, "rs-dst");
    const big = testBytes(BIG, 9451);
    await src.seed("in/big.bin", big);
    const job = await createJob({
      srcRemoteId: src.id,
      srcPath: `${src.base}/in`,
      dstRemoteId: dst.id,
      dstPath: `${dst.base}/out`,
      transform: "encrypt",
      encryptNames: false,
      partSizeMib: PART_MIB,
    });
    await box.control("__fault", { method: "PUT", pathPrefix: "/upload_write:", kept: 1000, count: 1, nth: 2 });
    const outcomes = partOutcomes();

    expectSucceeded(await runJob(job), 1, BIG);
    expect(outcomes).toContain("restarted");
    // The file started over in a new session (the first one aborted).
    expect(routes(box, "upload_create")).toHaveLength(2);
    expect(box.fake.pendingSessions()).toBe(0);
    expect(await sha256Hex(await decryptAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
  });

  it("a 4000 storm (the fake's rateLimit: every 7th call) on whole-file writes and on a file in parts: the run finishes and no item fails", async () => {
    const box = usePcloud({ rateLimit: 7 });
    const src = await s3Side("storm");
    let total = 0;
    for (let i = 0; i < 4; i++) {
      await src.put(`in/f-${i}.txt`, testBytes(50 + i, 9501 + i));
      total += 50 + i;
    }
    const big = testBytes(BIG, 9510);
    await src.put("in/big.bin", big);
    const dst = await pcloudSide(box, "storm");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB });

    expectSucceeded(await runJob(job), 5, total + BIG);
    expect(box.sent.filter((s) => s.xError === "4000").length).toBeGreaterThan(0);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["big.bin", "f-0.txt", "f-1.txt", "f-2.txt", "f-3.txt"]);
    expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
  });

  it('(R15) a save whose answer was lost after it landed, saveRepeat "again" (as measured): the save is sent again, answers 0 with the same file; the run is clean; one file, one session', async () => {
    const box = usePcloud({ saveRepeat: "again" });
    const src = await s3Side("lost-again");
    const big = testBytes(BIG, 9601);
    await src.put("in/big.bin", big);
    const dst = await pcloudSide(box, "lost-again");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB });
    await box.control("__fault", { method: "POST", pathPrefix: `/upload_save:/${dst.base}/out/`, lost: true, count: 1 });

    expectSucceeded(await runJob(job), 1, BIG);
    expect(routes(box, "upload_create")).toHaveLength(1);
    // The lost one, then the one sent again.
    expect(routes(box, "upload_save").map((s) => s.status)).toEqual([0, 200]);
    expect(await dst.files("out")).toMatchObject([{ path: "big.bin", size: BIG }]);
    expect(await sha256Hex(await readAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(box.fake.pendingSessions()).toBe(0);
  });

  it("(R14) a save whose answer carries a stale size, and so do the next two stats (staleSizeAfterSave 2, rclone's report): the adapter looks again and the run is clean", async () => {
    const box = usePcloud({ staleSizeAfterSave: 2 });
    const src = await s3Side("stale");
    const big = testBytes(BIG, 9611);
    await src.put("in/big.bin", big);
    const dst = await pcloudSide(box, "stale");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB });
    const from = box.sent.length;
    expectSucceeded(await runJob(job), 1, BIG);
    expect(routes(box, "stat", from).filter((s) => s.params.path === `/${dst.base}/out/big.bin`).length).toBeGreaterThanOrEqual(3);
    expect(await dst.files("out")).toMatchObject([{ path: "big.bin", size: BIG }]);
  });

  it('(known limit, for Task 11\'s docs) saveRepeat "gone" (hypothetical: pCloud was measured "again"): a save that landed with its answer lost fails the item UPLOAD_GONE with our bytes in place; the next run copies the file again and keeps that copy as a version, which at keepVersions 1 displaces the real old version', async () => {
    const box = usePcloud({ saveRepeat: "gone" });
    const src = await s3Side("lost-gone");
    const v1 = testBytes(BIG, 9621);
    const v2 = testBytes(BIG, 9622);
    await src.put("in/big.bin", v1);
    // A second file, so that the job has index entries and run 3 is not adopting (a job whose only
    // file is this one would adopt the copy already at pCloud: same size, newer).
    await src.put("in/small.txt", testBytes(40, 9623));
    const dst = await pcloudSide(box, "lost-gone");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB, keepVersions: 1 });
    expectSucceeded(await runJob(job), 2, BIG + 40);
    const reader = await dst.reader();

    // Run 2: big.bin changed; v1 is kept as a version, then the save of v2 lands and its answer is
    // lost; the save sent again meets a session pCloud ended (2067).
    await src.put("in/big.bin", v2);
    await box.control("__fault", { method: "POST", pathPrefix: `/upload_save:/${dst.base}/out/`, lost: true, count: 1 });
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesFailed: 1 });
    expect(itemAt(await itemsOf(second.runId), "big.bin")).toMatchObject({ status: "failed", error: UPLOAD_GONE });
    expect(await sha256Hex(await readAll(reader, `${dst.base}/out/big.bin`))).toBe(await sha256Hex(v2));
    const realOld = await liveVersions(job, "big.bin");
    expect(realOld).toHaveLength(1);
    expect(await sha256Hex(await readAll(reader, realOld[0]!.versionPath))).toBe(await sha256Hex(v1));

    // Run 3: copied again (no index entry); the copy already there (v2, ours) becomes the version and
    // keepVersions 1 prunes v1's: the real old version is gone, the one kept equals the file.
    const third = await runJob(job);
    expect(third.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    const kept = await liveVersions(job, "big.bin");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.versionPath).not.toBe(realOld[0]!.versionPath);
    expect(await sha256Hex(await readAll(reader, kept[0]!.versionPath))).toBe(await sha256Hex(v2));
    expect((await box.dump(`/${dst.base}/out/`)).trash.map((t) => t.path)).toContain(`/${realOld[0]!.versionPath}`);
    expect(await sha256Hex(await readAll(reader, `${dst.base}/out/big.bin`))).toBe(await sha256Hex(v2));
  });

  it("(R17) a long encrypted name: a 598-byte source name (its encrypted form over 1,000 bytes) is stored as nested piece folders, a 597-byte one as one name of 1,000 bytes; the fake refused nothing; a second run copies nothing; browse shows each as one name; a decrypt job gives both back; with mirror on, deleting the long one at the source removes its file", async () => {
    const box = usePcloud();
    const src = await s3Side("ln");
    const nameOf = (fill: string, n: number) => `${fill.repeat(n - 4)}.txt`;
    const LONG_NAME = nameOf("L", 598);
    const EDGE_NAME = nameOf("E", 597);
    const bytes: Record<string, Uint8Array> = { "a.txt": testBytes(120, 9701), [LONG_NAME]: testBytes(130, 9702), [EDGE_NAME]: testBytes(140, 9703) };
    for (const [rel, b] of Object.entries(bytes)) await src.put(`in/${rel}`, b);
    const dst = await pcloudSide(box, "ln");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: true, mirror: true });

    expectClean(await runJob(job), 3);
    const stored = async (rel: string) => (await getEntry(env.DB, job, rel))!.dstPath.slice(`${dst.base}/out/`.length);
    const longStored = (await stored(LONG_NAME)).split("/");
    const edgeStored = (await stored(EDGE_NAME)).split("/");
    expect(longStored).toHaveLength(8);
    for (const seg of longStored) expect(bytesOf(seg)).toBeLessThanOrEqual(1000);
    expect(edgeStored).toHaveLength(1);
    expect(bytesOf(edgeStored[0]!)).toBe(1000);
    // pCloud's own limit (maxNameBytes 1,024 at the fake) refused nothing.
    expect(box.sent.filter((s) => s.xError === "2001")).toEqual([]);

    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded", filesDone: 0, filesSkipped: 3, filesFailed: 0 });
    const listed = await api<{ entries: { name: string }[] }>("POST", "/api/browse/list", { jobId: job, path: `${dst.base}/out` });
    expect(listed.status, listed.text).toBe(200);
    expect(listed.json.entries.map((e) => e.name).sort()).toEqual(Object.keys(bytes).sort());

    const back = await s3Side("ln-back");
    const restore = await createJob({ srcRemoteId: dst.id, srcPath: `${dst.base}/out`, dstRemoteId: back.id, transform: "decrypt", encryptNames: true });
    expectClean(await runJob(restore), 3);
    expect(await back.names()).toEqual(Object.keys(bytes).sort());
    for (const [rel, b] of Object.entries(bytes)) expect(await readAll(back.provider, `out/${rel}`), rel.slice(0, 8)).toEqual(b);

    const longPath = `/${dst.base}/out/${longStored.join("/")}`;
    await src.provider.delete(`in/${LONG_NAME}`);
    const pruned = await runJob(job);
    expect(pruned.run).toMatchObject({ status: "succeeded", filesDeleted: 1, filesFailed: 0, error: null });
    const left = (await box.dump(`/${dst.base}/out/`)).items.filter((i) => i.kind === "file").map((i) => i.path);
    expect(left).not.toContain(longPath);
    expect(left).toContain(`/${dst.base}/out/${edgeStored[0]}`);
    expect(left).toHaveLength(2);
  });

  it("(R16) a version kept under a path of about 3,000 bytes of two-byte letters, plain S3 → pCloud with keepVersions 2: the old copy is kept under .ecs-versions by ids (the move's two paths, about 8,700 bytes each as sent, do not fit one form of 12,288), and the run is clean", async () => {
    const box = usePcloud();
    const src = await s3Side("deep");
    const v0 = testBytes(300, 9751);
    const v1 = testBytes(310, 9752);
    await src.put("in/f.txt", v0);
    const dst = await pcloudSide(box, "deep");
    // Two-byte letters: with MAX_FORM_BYTES at 12,288 (E1) two ASCII paths of 3,000 bytes fit one form.
    const deep = Array.from({ length: 12 }, (_, i) => `${String.fromCharCode(65 + i)}${"é".repeat(119)}`).join("/");
    const dstPath = `${dst.base}/out/${deep}`;
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath, transform: "plain", keepVersions: 2 });
    expectSucceeded(await runJob(job), 1, 300);
    const filePath = `${dstPath}/f.txt`;
    expect(bytesOf(filePath)).toBeGreaterThan(2900);
    expect(bytesOf(filePath)).toBeLessThan(3100);

    await src.put("in/f.txt", v1);
    const from = box.sent.length;
    expectClean(await runJob(job), 1);
    const versions = await liveVersions(job, "f.txt");
    expect(versions).toMatchObject([{ reason: "replaced" }]);
    const reader = await dst.reader();
    expect(await readAll(reader, versions[0]!.versionPath)).toEqual(v0);
    expect(await readAll(reader, filePath)).toEqual(v1);
    // Every move of this run went by ids: the temp onto f.txt, and f.txt into .ecs-versions.
    const moves = routes(box, "renamefile", from);
    expect(moves.length).toBeGreaterThanOrEqual(2);
    for (const m of moves) {
      expect(m.params, "a move by ids").toMatchObject({ fileid: expect.stringMatching(/^\d+$/), tofolderid: expect.stringMatching(/^\d+$/) });
      expect(m.params.topath).toBeUndefined();
      expect(m.params.path).toBeUndefined();
    }
  });

  it("(10.5, R24) one new small file, plain S3 → pCloud: 1 PUT and 2 POSTs for the file after its upload, the target's stat (no folder at its name) and the rename by ids, whose answer proves the placed file; the engine's own stat after the move, which made it 3 POSTs, is no longer asked; the copy is recorded at its size", async () => {
    const box = usePcloud();
    const src = await s3Side("calls");
    const dst = await pcloudSide(box, "calls");
    await src.put("in/a.bin", testBytes(1000, 9781));
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    const from = box.sent.length;
    expectSucceeded(await runJob(job), 1, 1000);
    const target = `/${dst.base}/out/a.bin`;
    const sent = box.sent.slice(from);
    expect(sent.filter((s) => s.route === "uploadfile")).toHaveLength(1);
    const put = sent.findIndex((s) => s.route === "uploadfile");
    const forFile = sent.slice(put + 1).filter((s) => s.params.path === target || s.params.topath === target || s.params.toname === "a.bin");
    expect(forFile.map((s) => `${s.verb} ${s.route}`)).toEqual(["POST stat", "POST renamefile"]);
    expect(forFile[1]!.params.fileid).toMatch(/^\d+$/);
    expect((await getEntry(env.DB, job, "a.bin"))?.dstSize).toBe(1000);
  });

  it("(10.1, R21) Gate A step 7's long paths, plain S3 → pCloud, previous versions 1: 3,966 ASCII bytes and the non-ASCII paths of 1,508 and 2,954 bytes are copied (E1: 12,288); 4,000 bytes fails VERSION_PATH_TOO_LONG, 4,001 the path text, a 5-byte name whose temp path is 4,025 bytes the temp text; none reads (Fatal) or no advice for, and pCloud saw no request for those", async () => {
    const box = usePcloud();
    const src = await s3Side("step7");
    const dst = await pcloudSide(box, "step7");
    /** `<base>/out/` and `folders` folders of `unit` (padded with "x"): exactly `total` bytes. */
    const folderOf = (total: number, folders: number, unit: string) => {
      const head = `${dst.base}/out`;
      let room = total - bytesOf(head) - folders;
      const segs: string[] = [];
      for (let i = 0; i < folders; i++) {
        const b = Math.floor(room / (folders - i));
        segs.push(unit.repeat(Math.floor(b / bytesOf(unit))) + "x".repeat(b % bytesOf(unit)));
        room -= b;
      }
      const folder = [head, ...segs].join("/");
      expect(bytesOf(folder)).toBe(total);
      return folder;
    };
    const one = testBytes(10, 9771);
    // ASCII: a destination folder of 3,900 bytes in 16 folders below out/.
    const ascii = folderOf(3900, 16, "d");
    const names = {
      fits: `${"a".repeat(61)}.txt`, // 3,966 bytes; its version path 4,000
      version: `${"b".repeat(95)}.txt`, // 4,000 bytes; its version path 4,034
      over: `${"c".repeat(96)}.txt`, // 4,001 bytes
      temp: `${"s".repeat(89)}/a.bin`, // 3,996 bytes; the temp beside it 4,025
    };
    for (const n of Object.values(names)) await src.put(`in/${n}`, one);
    expect(bytesOf(`${ascii}/${names.fits}`)).toBe(3966);
    expect(bytesOf(`${ascii}/${names.over}`)).toBe(4001);
    const jobA = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: ascii, transform: "plain", keepVersions: 1 });
    const runA = await runJob(jobA);
    const itemsA = await itemsOf(runA.runId);
    const errorOf = (items: RunItem[], path: string) => itemAt(items, path).error;
    expect(itemAt(itemsA, names.fits).status).toBe("done");
    expect(errorOf(itemsA, names.version)).toBe(VERSION_PATH_TOO_LONG);
    expect(errorOf(itemsA, names.over)).toBe(pathTooLong(4001, 4000, false));
    expect(errorOf(itemsA, names.temp)).toBe(pathTooLongForTemp(4025, 4000, false));

    // Two-byte letters: destination folders of 1,400 and 2,850 bytes, a name each.
    const wide1 = folderOf(1400, 4, "é");
    const wide2 = folderOf(2850, 6, "ü");
    await src.put(`w1/${"é".repeat(51)}x.txt`, one);
    await src.put(`w2/${"ü".repeat(49)}y.txt`, one);
    const jobB = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, srcPath: "w1", dstPath: wide1, transform: "plain", keepVersions: 1 });
    const jobC = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, srcPath: "w2", dstPath: wide2, transform: "plain", keepVersions: 1 });
    expect(bytesOf(`${wide1}/${"é".repeat(51)}x.txt`)).toBe(1508);
    expect(bytesOf(`${wide2}/${"ü".repeat(49)}y.txt`)).toBe(2954);
    const itemsB = await itemsOf((await runJob(jobB)).runId);
    const itemsC = await itemsOf((await runJob(jobC)).runId);
    expect(itemAt(itemsC, `${"ü".repeat(49)}y.txt`).status).toBe("done");
    expect(itemAt(itemsB, `${"é".repeat(51)}x.txt`).status).toBe("done");

    for (const item of [...itemsA, ...itemsB, ...itemsC]) {
      expect(item.error ?? "", item.path).not.toContain("(Fatal)");
      expect(item.error ?? "", item.path).not.toContain("no advice for");
    }
    // The copies are at pCloud under their paths; nothing was asked of pCloud for the three refused.
    expect((await box.dump(`/${ascii}/`)).items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual([`/${ascii}/${names.fits}`]);
    for (const n of [names.version, names.over, names.temp]) {
      const target = `/${ascii}/${n}`;
      expect(box.sent.filter((s) => s.params.path === target || s.params.topath === target), n).toEqual([]);
    }
  });

  it("(Task 5 I1) a version's .ecs-versions folder deleted after its id was cached, before the move: the move makes it again and lands; the run is clean and the version is kept", async () => {
    const box = usePcloud();
    const src = await s3Side("vgone");
    const v0 = testBytes(500, 9761);
    const v1 = testBytes(510, 9762);
    await src.put("in/a.txt", v0);
    const dst = await pcloudSide(box, "vgone");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", keepVersions: 1, concurrency: 1 });
    expectSucceeded(await runJob(job), 1, 500);

    await src.put("in/a.txt", v1);
    let removed: string | null = null;
    __testing.wrapProviders = (p) => ({
      src: p.src,
      dst: wrap(p.dst, {
        move: async (...args: Parameters<Provider["move"]>) => {
          const to = args[1];
          if (removed === null && to.includes("/.ecs-versions/")) {
            // keepVersion made the folder (mkdirs) and cached its id; it goes before the move.
            removed = to.slice(0, to.lastIndexOf("/"));
            await box.control("__delete", { path: `/${removed}`, kind: "folder" });
          }
          return p.dst.move(...args);
        },
      }),
    });
    const from = box.sent.length;
    expectClean(await runJob(job), 1);
    expect(removed).not.toBeNull();
    const versions = await liveVersions(job, "a.txt");
    expect(versions).toHaveLength(1);
    const reader = await dst.reader();
    expect(await readAll(reader, versions[0]!.versionPath)).toEqual(v0);
    expect(await readAll(reader, `${dst.base}/out/a.txt`)).toEqual(v1);
    // The folder was made again after the move found it missing.
    const made = routes(box, "createfolderifnotexists", from).filter((s) => s.params.path === `/${removed}` && s.xError === null);
    expect(made.length).toBeGreaterThanOrEqual(2);
  });
});

// ================================================================================== R7: a file and a folder of one name

describe("pCloud: a name that changes kind (R7)", LONG, () => {
  /** The duplicates a listing of `<base>/<dir>` reports (a file and a folder of one name). */
  async function duplicates(dst: PcloudSide, dir: string): Promise<string[]> {
    const page = await (await dst.reader()).list(`${dst.base}/${dir}`);
    return (page.unsupported ?? []).filter((u) => u.reason === "duplicate").map((u) => `${u.path}:${u.isDir ? "dir" : "file"}`).sort();
  }

  it("a file x, then a folder x holding x/y at the source: x/y fails IN_THE_WAY (the new folder found beside the file and removed again), pCloud holds the file x and no folder x; after the user deletes the file x at pCloud the next run is clean; no listing reports a duplicate", async () => {
    const box = usePcloud();
    const src = await s3Side("kind-fwd");
    await src.put("in/x", testBytes(100, 9801));
    const dst = await pcloudSide(box, "kind-fwd");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 1, 100);

    await src.provider.delete("in/x");
    const y = testBytes(60, 9802);
    await src.put("in/x/y", y);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(second.runId), "x/y")).toMatchObject({ status: "failed", error: IN_THE_WAY });
    expect(await dst.item("out/x", "file")).toMatchObject({ size: 100 });
    expect(await dst.item("out/x", "folder")).toBeUndefined();
    expect(await duplicates(dst, "out")).toEqual([]);

    // The user's fix: the file x deleted at pCloud.
    await box.control("__delete", { path: `/${dst.base}/out/x`, kind: "file" });
    const third = await runJob(job);
    expectClean(third, 1);
    expect(await readAll(await dst.reader(), `${dst.base}/out/x/y`)).toEqual(y);
    expect(await duplicates(dst, "out")).toEqual([]);
  });

  it("a folder x already at pCloud on a job's first run, and a file x at the source: the item fails FOLDER_IN_THE_WAY and no file x is written; after the user removes the folder the next run is clean; no listing reports a duplicate", async () => {
    const box = usePcloud();
    const src = await s3Side("kind-rev");
    const x = testBytes(70, 9811);
    await src.put("in/x", x);
    await src.put("in/k.txt", testBytes(80, 9812));
    const dst = await pcloudSide(box, "kind-rev");
    await box.control("__seed", { path: `/${dst.base}/out/x/held.txt`, bytes: b64(testBytes(5, 9813)) });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });

    const first = await runJob(job);
    expect(first.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(first.runId), "x")).toMatchObject({ status: "failed", error: FOLDER_IN_THE_WAY });
    expect(await dst.item("out/x", "file")).toBeUndefined();
    expect(await duplicates(dst, "out")).toEqual([]);

    await box.control("__delete", { path: `/${dst.base}/out/x`, kind: "folder" });
    const second = await runJob(job);
    expectClean(second, 1);
    expect(await readAll(await dst.reader(), `${dst.base}/out/x`)).toEqual(x);
    expect(await duplicates(dst, "out")).toEqual([]);
  });

  it("a folder x the app made in an earlier run, and now a file x at the source (not a first run, so the plan does not look): the adapter finds the folder before the move (one stat of the name) and the item fails IN_THE_WAY; no file x, no pair, no temp left; after the user removes the folder the next run is clean", async () => {
    const box = usePcloud();
    const src = await s3Side("kind-later");
    await src.put("in/x/y", testBytes(60, 9821));
    const dst = await pcloudSide(box, "kind-later");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 1, 60);

    await src.provider.delete("in/x/y");
    const x = testBytes(70, 9822);
    await src.put("in/x", x);
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(second.runId), "x")).toMatchObject({ status: "failed", error: IN_THE_WAY });
    expect(await dst.item("out/x", "file")).toBeUndefined();
    expect(await dst.item("out/x", "folder")).toBeDefined();
    expect(await duplicates(dst, "out")).toEqual([]);

    // The user's fix: the folder x removed at pCloud.
    await box.control("__delete", { path: `/${dst.base}/out/x`, kind: "folder" });
    expectClean(await runJob(job), 1);
    expect(await readAll(await dst.reader(), `${dst.base}/out/x`)).toEqual(x);
    expect(await duplicates(dst, "out")).toEqual([]);
  });

  it("a first run whose S3 source holds both a file x and x/y (concurrency 1): whichever comes second fails IN_THE_WAY, the other is copied; pCloud holds no pair", async () => {
    const box = usePcloud();
    const src = await s3Side("kind-both");
    await src.put("in/x", testBytes(70, 9825));
    await src.put("in/x/y", testBytes(60, 9826));
    const dst = await pcloudSide(box, "kind-both");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", concurrency: 1 });
    const done = await runJob(job);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1, error: null });
    const items = await itemsOf(done.runId);
    const failed = items.filter((i) => i.status === "failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.error).toBe(IN_THE_WAY);
    expect(["x", "x/y"]).toContain(failed[0]!.path);
    const file = await dst.item("out/x", "file");
    const folder = await dst.item("out/x", "folder");
    expect([file, folder].filter((i) => i !== undefined)).toHaveLength(1);
    expect(await duplicates(dst, "out")).toEqual([]);
  });

  it("the pair check's stat fails in the step that made the folder x (beside a file x): the adapter removes that empty folder before it throws; the step's retry makes it anew, looks, and x/y fails IN_THE_WAY; no folder x is left", async () => {
    // Task 5's m3 and the Task 9 review's I-2: a retried Workflow step is another provider
    // instance; it gets created: true again (the folder was removed) and so it looks.
    const box = usePcloud();
    const src = await s3Side("kind-inst");
    await src.put("in/x", testBytes(100, 9831));
    const dst = await pcloudSide(box, "kind-inst");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 1, 100);

    await src.provider.delete("in/x");
    await src.put("in/x/y", testBytes(60, 9832));
    // The four tries of the pair check's stat of out/x (the adapter's withRetry) answer 503.
    await box.control("__fault", { method: "*", pathPrefix: `/stat:/${dst.base}/out/x/`, status: 503, count: 4 });
    const from = box.sent.length;
    const second = await runJob(job);
    expect(second.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(second.runId), "x/y")).toMatchObject({ status: "failed", error: IN_THE_WAY });
    expect(routes(box, "stat", from).filter((s) => s.status === 503)).toHaveLength(4);
    // The folder made twice and removed twice: after the failed look, and after the look that found the file.
    expect(routes(box, "deletefolder", from).filter((s) => s.xError === null)).toHaveLength(2);
    expect(await dst.item("out/x", "file")).toMatchObject({ size: 100 });
    expect(await dst.item("out/x", "folder")).toBeUndefined();
    expect(await duplicates(dst, "out")).toEqual([]);
  });
});

// ================================================================================== pCloud as the source

describe("pCloud as the source", LONG, () => {
  it("(R10) decrypt pCloud → S3, a 20 MiB file among small ones: three readfile calls of at most 8 MiB between two stats, never two in flight; then, each in a job of its own: a 5000 at its second call (asked again; clean), a cut second call (the step is retried; clean), the file replaced in place after its first call (a plain job: source_changed, nothing at the destination path; the next run copies the new file) a 2009 at its second call through a rename (decrypt: the same), and the in-place replace under decrypt (the item reads integrity: …; the next run copies)", async () => {
    const box = usePcloud();
    const plain = await s3Side("r10-src");
    const big = testBytes(20 * MiB, 9901);
    const other = testBytes(20 * MiB, 9902);
    const s1 = testBytes(500, 9903);
    const s2 = testBytes(600, 9904);
    await plain.put("in/big.bin", big);
    await plain.put("in/s1.txt", s1);
    await plain.put("in/s2.txt", s2);
    await plain.put("in2/other.bin", other);
    const vault = await pcloudSide(box, "r10");
    for (const [from, to] of [
      ["in", "vault"],
      ["in2", "vault2"],
    ] as const) {
      const enc = await createJob({ srcRemoteId: plain.id, srcPath: from, dstRemoteId: vault.id, dstPath: `${vault.base}/${to}`, transform: "encrypt", encryptNames: false, partSizeMib: PART_MIB });
      expectClean(await runJob(enc), from === "in" ? 3 : 1);
    }
    const reader = await vault.reader();
    const bigPath = `${vault.base}/vault/big.bin`;
    const stored = await readAll(reader, bigPath);
    const otherStored = await readAll(reader, `${vault.base}/vault2/other.bin`);
    // 20 chunks of 1 MiB + 16, and the header: three calls of at most 8 MiB.
    expect(stored.length).toBe(HEADER_LENGTH + 20 * (MiB + 16));
    expect(otherStored.length).toBe(stored.length);
    const back = await s3Side("r10-dst");
    // One file at a time (concurrency 1), whole (under a part of 32 MiB at S3).
    const decryptJob = (v: string) =>
      createJob({ srcRemoteId: vault.id, srcPath: `${vault.base}/vault`, dstRemoteId: back.id, dstPath: `out-${v}`, transform: "decrypt", encryptNames: false, partSizeMib: 32, concurrency: 1 });
    const idOfBig = async () => (await box.dump(`/${vault.base}/vault/`)).items.find((i) => i.path === `/${bigPath}` && i.kind === "file")!.id;
    /** The calls of the whole read (the header alone, if read apart, is 96 bytes). */
    const bigReads = (id: string, from: number) =>
      routes(box, "readfile", from).filter((s) => s.params.fileid === id && Number(s.params.count) > HEADER_LENGTH);
    const digestAt = async (rel: string) => sha256Hex(await readAll(back.provider, rel));

    // (a) Clean.
    const id = await idOfBig();
    let from = box.sent.length;
    expectClean(await runJob(await decryptJob("a")), 3);
    expect(await digestAt("out-a/big.bin")).toBe(await sha256Hex(big));
    expect(await readAll(back.provider, "out-a/s1.txt")).toEqual(s1);
    const calls = bigReads(id, from);
    expect(calls.map((c) => [c.params.offset, c.params.count])).toEqual([
      ["0", String(8 * MiB)],
      [String(8 * MiB), String(8 * MiB)],
      [String(16 * MiB), String(stored.length - 16 * MiB)],
    ]);
    // A stat of the file before the first call and one after the last (the closing look, R10).
    const at = (s: Sent) => box.sent.indexOf(s);
    const stats = routes(box, "stat", from).filter((s) => s.params.path === `/${bigPath}`).map(at);
    expect(stats.some((i) => i < at(calls[0]!))).toBe(true);
    expect(stats.some((i) => i > at(calls[2]!))).toBe(true);

    // (b) A 5000 at the file's second call: asked again at the same offset inside the adapter.
    from = box.sent.length;
    await box.control("__fault", { method: "GET", pathPrefix: `/readfile:/${bigPath}/`, result: 5000, count: 1, nth: 2 });
    expectClean(await runJob(await decryptJob("b")), 3);
    expect(await digestAt("out-b/big.bin")).toBe(await sha256Hex(big));
    const withRefusal = bigReads(id, from);
    const refused = withRefusal.findIndex((c) => c.xError === "5000");
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(withRefusal[refused + 1]?.params.offset).toBe(withRefusal[refused]!.params.offset);

    // (c) The second call's body broken after 1,000,000 bytes: the step is retried; the run is clean.
    from = box.sent.length;
    await box.control("__fault", { method: "GET", pathPrefix: `/readfile:/${bigPath}/`, cut: 1_000_000, count: 1, nth: 2 });
    expectClean(await runJob(await decryptJob("c")), 3);
    expect(await digestAt("out-c/big.bin")).toBe(await sha256Hex(big));
    expect(bigReads(id, from).length).toBeGreaterThan(3);

    // (d) The file replaced in place (same fileid, another hash) after its first call. A PLAIN job of
    // the same folder (the stored bytes copied as they are): under decrypt, the second call's bytes
    // (the other file's) would fail their chunk's authentication before the closing stat could
    // tell, and the item would read "integrity: …" (reported); here the closing stat tells.
    await box.control("__replace", { path: `/${bigPath}`, bytes: b64(otherStored), afterReads: 1 });
    const jd = await createJob({ srcRemoteId: vault.id, srcPath: `${vault.base}/vault`, dstRemoteId: back.id, dstPath: "out-d", transform: "plain", partSizeMib: 32, concurrency: 1 });
    const d = await runJob(jd);
    expect(d.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 2, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(d.runId), "big.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(await back.names("out-d")).toEqual(["s1.txt", "s2.txt"]);
    expect(await back.uploads()).toEqual([]);
    const d2 = await runJob(jd);
    expect(d2.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    expect(await digestAt("out-d/big.bin")).toBe(await sha256Hex(otherStored));

    // (e) The original back in place (the same fileid), then replaced through a rename after its
    // first call: the second call's fileid is gone (2009).
    await box.control("__seed", { path: `/${bigPath}`, bytes: b64(stored) });
    expect(await idOfBig()).toBe(id);
    await box.control("__rename-over", { path: `/${bigPath}`, bytes: b64(otherStored), afterReads: 1 });
    const je = await decryptJob("e");
    from = box.sent.length;
    const e = await runJob(je);
    expect(e.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 2, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(e.runId), "big.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(routes(box, "readfile", from).some((s) => s.params.fileid === id && s.xError === "2009")).toBe(true);
    expect(await back.names("out-e")).toEqual(["s1.txt", "s2.txt"]);
    const e2 = await runJob(je);
    expect(e2.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    expect(await digestAt("out-e/big.bin")).toBe(await sha256Hex(other));

    // (f) The same in-place replace as (d), under DECRYPT: the second call's bytes (the other file's
    // ciphertext) fail their chunk's authentication before the closing stat can tell, so the item
    // reads "integrity: …", not source_changed (transfer-whole.ts `classify` reads the decrypt
    // error first). Nothing is written, no upload is left, and the next run copies the new file.
    await box.control("__seed", { path: `/${bigPath}`, bytes: b64(stored) });
    await box.control("__replace", { path: `/${bigPath}`, bytes: b64(otherStored), afterReads: 1 });
    const jf = await decryptJob("f");
    const f = await runJob(jf);
    expect(f.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 2, filesFailed: 1, error: null });
    expect(itemAt(await itemsOf(f.runId), "big.bin")).toMatchObject({ status: "failed", error: expect.stringMatching(/^integrity: /) });
    expect(await back.names("out-f")).toEqual(["s1.txt", "s2.txt"]);
    expect(await back.uploads()).toEqual([]);
    const f2 = await runJob(jf);
    expect(f2.run).toMatchObject({ status: "succeeded", filesDone: 1, filesFailed: 0, error: null });
    expect(await digestAt("out-f/big.bin")).toBe(await sha256Hex(other));

    // One file at a time, and never two calls of it in flight (the fake counts per token).
    for (const n of Object.values((await box.dump()).maxReadsInFlight)) expect(n, "readfile calls in flight at once").toBeLessThanOrEqual(1);
  });

  it("plain pCloud → S3: a Crypto folder is not followed (PCLOUD_CRYPTO_FOLDER, its own reason, not the name text), a file and a folder of one name are both left out (DUPLICATE_NAME, DUPLICATE_FOLDER), a file changed during the scan fails source_changed; the rest is copied", async () => {
    const box = usePcloud();
    const src = await pcloudSide(box, "special");
    const keep = testBytes(300, 9951);
    await src.seed("in/keep.txt", keep);
    await box.control("__seed", { path: `/${src.base}/in/vault`, kind: "folder", encrypted: true });
    await src.seed("in/dup", testBytes(20, 9952));
    await src.seed("in/dup/z.txt", testBytes(10, 9953));
    await src.seed("in/changed.txt", testBytes(400, 9954));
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
            await src.seed("in/changed.txt", testBytes(450, 9955));
          }
          return page;
        },
      }),
      dst: p.dst,
    });
    const done = await runJob(job);
    expect(changed).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, error: null });
    const items = await itemsOf(done.runId);
    expect(itemAt(items, "keep.txt")).toMatchObject({ status: "done" });
    expect(itemAt(items, "vault/")).toMatchObject({ status: "failed", error: PCLOUD_CRYPTO_FOLDER });
    expect(itemAt(items, "dup")).toMatchObject({ status: "failed", error: DUPLICATE_NAME });
    expect(itemAt(items, "dup/")).toMatchObject({ status: "failed", error: DUPLICATE_FOLDER });
    expect(itemAt(items, "changed.txt")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(await dst.names()).toEqual(["keep.txt"]);
    expect(await readAll(dst.provider, "out/keep.txt")).toEqual(keep);
  });

  it("(R10) the source file changed between two parts (same size, other bytes): the next part's opening stat refuses it (PreconditionFailed), the item ends source_changed, the destination's upload is abandoned, nothing is at its path", async () => {
    const box = usePcloud();
    const src = await pcloudSide(box, "between");
    const two = testBytes(BIG, 9961);
    await src.seed("in/two.bin", two);
    await src.seed("in/keep.txt", testBytes(500, 9962));
    const dst = await s3Side("between");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain", partSizeMib: PART_MIB });

    let replaced = false;
    __testing.transferPart = async (ctx, item, k, opts) => {
      const r = await transferPart(ctx, item, k, opts);
      if (item.path === "two.bin" && k === 0 && r === "ok" && !replaced) {
        replaced = true;
        // The same size: only pCloud's hash (the validator) tells the two apart.
        await src.seed("in/two.bin", testBytes(BIG, 9963));
      }
      return r;
    };
    const done = await runJob(job);
    expect(replaced).toBe(true);
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    const items = await itemsOf(done.runId);
    expect(itemAt(items, "two.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED });
    expect(itemAt(items, "keep.txt")).toMatchObject({ status: "done" });
    expect(await dst.names()).toEqual(["keep.txt"]);
    expect(await dst.uploads()).toEqual([]);
  });

  it("(R8, ruling D3) a folder whose listing is over pCloud's cap (PCLOUD_MAX_LISTING_BYTES, 8 MiB since 10.16): the scan fails the run, which says so; mirror deletes nothing", async () => {
    const box = usePcloud();
    const src = await pcloudSide(box, "toolarge");
    await src.seed("in/a.txt", testBytes(100, 9971));
    await src.seed("in/sub/b.txt", testBytes(200, 9972));
    const dst = await s3Side("toolarge");
    const job = await createJob({ srcRemoteId: src.id, srcPath: `${src.base}/in`, dstRemoteId: dst.id, transform: "plain", mirror: true });
    expectSucceeded(await runJob(job), 2, 300);

    // Every answer of the listing of in/sub grows past PCLOUD_MAX_LISTING_BYTES (8 MiB).
    await box.control("__mutate", { pathPrefix: `/listfolder:/${src.base}/in/sub/`, add: { pad: "x".repeat(9 * MiB) } });
    const second = await runJob(job);
    expect(second.outputs.at(-1)).toEqual({ status: "failed" });
    // The owner's text (10.16, audit L6): the scan comes before anything is copied or deleted.
    expect(second.run).toMatchObject({ status: "failed", error: PCLOUD_FOLDER_TOO_LARGE, filesDone: 0, filesDeleted: 0 });
    expect(await dst.names()).toEqual(["a.txt", "sub/b.txt"]);
  });

  it("(10.16) a pCloud destination folder over the cap does not stop the run: the plan takes an unlistable folder file by file, and the files are copied", async () => {
    const box = usePcloud();
    const src = await s3Side("dsttoolarge");
    await src.put("in/a.txt", testBytes(100, 9973));
    await src.put("in/b.txt", testBytes(200, 9974));
    const dst = await pcloudSide(box, "dsttoolarge");
    await dst.seed("out/old.txt", testBytes(10, 9975));
    // Every listing of the destination folder grows past PCLOUD_MAX_LISTING_BYTES (8 MiB).
    await box.control("__mutate", { pathPrefix: `/listfolder:/${dst.base}/out/`, add: { pad: "x".repeat(9 * MiB) } });
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });
    expectSucceeded(await runJob(job), 2, 300);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["a.txt", "b.txt", "old.txt"]);
  });
});

// ================================================================================== access, write access and sessions

describe("pCloud: a refused token, no write access, and sessions", LONG, () => {
  it("the app removed in Linked Apps mid-run (the token answers 2095): the run ends 'refused access — reconnect the remote', the remote is flagged, Run now is refused until a reconnect; after it the next run is clean; nothing was sent to logout", async () => {
    const box = usePcloud();
    const src = await s3Side("revoked");
    for (let i = 0; i < 3; i++) await src.put(`in/r-${i}.txt`, testBytes(500 + i, 10_001 + i));
    const dst = await pcloudSide(box, "revoked");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false });
    const token = (await storedTokens(dst.id))!.accessToken;

    // After the scan (its step is the first that builds providers; the second is the plan's).
    let calls = 0;
    __testing.wrapProviders = async (p) => {
      if (++calls === 2) await revoke(box, dst);
      return p;
    };
    const done = await runJob(job);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(done.outputs.at(-1)).toEqual({ status: "failed" });
    expect(done.run).toMatchObject({ status: "failed", error: DST_REFUSED });
    expect(box.sent.some((s) => s.xError === "2095")).toBe(true);
    const listed = await api<{ id: string; auth?: string; reconnectReason?: string }[]>("GET", "/api/remotes");
    expect(listed.json.find((r) => r.id === dst.id)).toMatchObject({ auth: "reconnect", reconnectReason: "revoked" });
    for (const item of await itemsOf(done.runId)) expect(item.error ?? "").not.toContain(token);

    const refused = await api<{ error: { code: string; message: string } }>("POST", `/api/jobs/${job}/run`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.json.error).toEqual({ code: "reconnect_needed", message: `Reconnect ${dst.name} first` });

    __testing.reset();
    await reconnect(box, dst);
    const again = await runJob(job);
    expect(again.run.error).toBeNull();
    expect(again.run).toMatchObject({ status: "succeeded", filesFailed: 0 });
    expect(again.run.filesDone + again.run.filesSkipped).toBe(3);
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["r-0.txt", "r-1.txt", "r-2.txt"]);
    expect(await decryptAll(await dst.reader(), `${dst.base}/out/r-1.txt`)).toEqual(testBytes(501, 10_002));
    expect(await flagged(dst.id)).toBe(false);
    // (The afterEach check holds every request to the methods the adapter uses: no logout.)
  });

  it("the app removed while a file is in parts (after part 2): the run ends with the reconnect message; after a reconnect the next run uploads the file again in a new session and is clean; the first session stays at pCloud (another token's) until 10 idle days remove it", async () => {
    const box = usePcloud();
    const src = await s3Side("revoked-parts");
    const big = testBytes(BIG, 10_101);
    await src.put("in/big.bin", big);
    const dst = await pcloudSide(box, "revoked-parts");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "encrypt", encryptNames: false, partSizeMib: PART_MIB });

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
    expect(routes(box, "upload_create")).toHaveLength(1);
    expect(await dst.files("out")).toEqual([]);

    __testing.reset();
    await reconnect(box, dst);
    const from = box.sent.length;
    const again = await runJob(job);
    expectSucceeded(again, 1, BIG);
    // A new session for the file: the first run's belongs to the old token (2067 for any other).
    expect(routes(box, "upload_create", from)).toHaveLength(1);
    expect(await sha256Hex(await decryptAll(await dst.reader(), `${dst.base}/out/big.bin`))).toBe(await sha256Hex(big));
    expect(box.fake.pendingSessions()).toBe(1);
    // pCloud removes a session 10 days after its last use (support, 2026-12-08).
    box.clock.offset += 10 * DAY + 60_000;
    expect(box.fake.pendingSessions()).toBe(0);
  });

  it("an app without write access (the fake's writeAccess: false), S3 → pCloud: every item fails PCLOUD_WRITE_REFUSED once, nothing is retried into a storm, the remote is not flagged (2003 is not a refused token); the same remote as a source copies cleanly", async () => {
    const box = usePcloud({ writeAccess: false });
    const src = await s3Side("ro");
    for (let i = 0; i < 3; i++) await src.put(`in/w-${i}.txt`, testBytes(70 + i, 10_201 + i));
    const dst = await pcloudSide(box, "ro");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain" });

    const done = await runJob(job);
    expect(done.run.error).toBeNull();
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 0, filesFailed: 3 });
    const items = await itemsOf(done.runId);
    expect(items.map((i) => [i.path, i.status, i.error])).toEqual(
      ["w-0.txt", "w-1.txt", "w-2.txt"].map((p) => [p, "failed", PCLOUD_WRITE_REFUSED]),
    );
    // A few refused writes (the folder each item asked for, the sweep's best-effort temp deletes), no
    // storm: a 2003 is Fatal, never retried by the adapter or by a step.
    const refused = box.sent.filter((s) => s.xError === "2003");
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.length).toBeLessThanOrEqual(12);
    for (const s of refused) expect(["createfolderifnotexists", "deletefile"], s.route).toContain(s.route);
    expect(await flagged(dst.id)).toBe(false);
    expect(await dst.files("out")).toEqual([]);

    // Reads work: the same remote as a source.
    await dst.seed("src/a.txt", testBytes(90, 10_211));
    await dst.seed("src/sub/b.txt", testBytes(95, 10_212));
    const back = await s3Side("ro-back");
    const read = await createJob({ srcRemoteId: dst.id, srcPath: `${dst.base}/src`, dstRemoteId: back.id, transform: "plain" });
    expectSucceeded(await runJob(read), 2, 185);
    expect(await back.names()).toEqual(["a.txt", "sub/b.txt"]);
    expect(await readAll(back.provider, "out/sub/b.txt")).toEqual(testBytes(95, 10_212));
  });

  it("write access refused at a part (2003 on upload_write, and on the abort's upload_delete): the item fails PCLOUD_WRITE_REFUSED, the run goes on, the remote is not flagged, and the session stays at pCloud (pendingSessions 1) until 10 idle days remove it", async () => {
    const box = usePcloud();
    const src = await s3Side("ro-part");
    await src.put("in/big.bin", testBytes(BIG, 10_301));
    await src.put("in/small.txt", testBytes(40, 10_302));
    const dst = await pcloudSide(box, "ro-part");
    const job = await createJob({ srcRemoteId: src.id, dstRemoteId: dst.id, dstPath: `${dst.base}/out`, transform: "plain", partSizeMib: PART_MIB });
    await box.control("__fault", { method: "*", pathPrefix: "/upload_write:", result: 2003, count: 100 });
    await box.control("__fault", { method: "*", pathPrefix: "/upload_delete:", result: 2003, count: 100 });

    const done = await runJob(job);
    expect(done.run.error).toBeNull();
    expect(done.run).toMatchObject({ status: "succeeded_with_errors", filesDone: 1, filesFailed: 1 });
    expect(itemAt(await itemsOf(done.runId), "big.bin")).toMatchObject({ status: "failed", error: PCLOUD_WRITE_REFUSED });
    expect((await dst.files("out")).map((f) => f.path)).toEqual(["small.txt"]);
    expect(await flagged(dst.id)).toBe(false);
    expect(box.fake.pendingSessions()).toBe(1);
    box.clock.offset += 10 * DAY + 60_000;
    expect(box.fake.pendingSessions()).toBe(0);
  });
});
