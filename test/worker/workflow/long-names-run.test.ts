// Whole runs with long encrypted names (plan 2026-12-04, Task 7): the TransferRun Workflow end to
// end over the fakes, as transfer-run.test.ts and dropbox-run.test.ts drive it. Remotes and jobs
// are created through the API, runs started with "Run now" or "Verify" and every instance driven
// to its end with `introspectWorkflow` (sleeps and retry delays disabled).
//
// - Step 1: an encrypt job with encrypted names to WebDAV and to Dropbox (S3 as the control)
//   writes names over 255 characters in the split form of FORMAT.md 6.6; a second run settles
//   them; a changed one is kept as a version; mirror deletes one and leaves its piece folders;
//   a restore run reads every one back; a verify run finds them. A 400-byte path limit
//   (OneDrive-like capabilities on the WebDAV fake) fails the names it must, and only those.
// - Step 2: a decrypt source holding one name in both stored forms (Task 3b, Ruling 17).
// - Step 2b: the D1 rows Task 3b adds, counted with the run's meter (d1.written).
// - Step 3: a short last piece near the path limit (Ruling 19).
//
// The routed fakes are singletons shared by every test file: this file only uses the S3 bucket
// BUCKET and the WebDAV folder "/dav/<DAV_DIR>/" (both reset in afterAll). Dropbox is a PRIVATE
// fake per test reached through a spy on fetch, as in dropbox-run.test.ts. Test seams are reset
// and spies restored after every test.
import { createDecryptStream, encryptPath, isPieceSegment } from "@storagerelay/crypto";
import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DUPLICATE_STORED_NAME,
  NONE_ENCRYPTED_BY_THIS_KEY,
  NOT_ENCRYPTED_BY_APP,
  longNameOverPath,
  notEncryptedWarning,
  pathTooLong,
  providerError,
} from "../../../shared/item-messages.js";
import { getEntry } from "../../../src/db/index-entries.js";
import { listItems, type RunItem } from "../../../src/db/items.js";
import { providerFor } from "../../../src/db/remotes.js";
import { getRun, type Run, type VerifyMode } from "../../../src/db/runs.js";
import { listFindings, type Finding } from "../../../src/db/verify.js";
import { listVersions } from "../../../src/db/versions.js";
import { MIRROR_WARNINGS, NOT_DELETED_SHARED } from "../../../src/engine/mirror.js";
import { clashKey } from "../../../src/engine/paths.js";
import { SKIPPED_VERSIONS_FOLDER } from "../../../src/engine/scan.js";
import { TIMED_STEP } from "../../../src/engine/timing.js";
import { versionStamp } from "../../../src/engine/versions.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import type { Provider } from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { __testing } from "../../../src/workflows/transfer-run.js";
import { createFakeDropbox, type FakeDropboxServer } from "../../fakes/fake-dropbox.js";
import { DROPBOX_ACCOUNT_ID, DROPBOX_EMAIL, api, connect, resetClients } from "../api/oauth-flow.js";
import { b64, controlPost, readAll, sha256Hex, streamOf, testBytes, wrap } from "../provider-helpers.js";

const LONG = { timeout: 300_000 };
const noSleep = { sleep: async () => {} };
const BUCKET = "t7-ln";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const DAV_DIR = "t7-ln";
const RUN = crypto.randomUUID().slice(0, 8);
/** Every Dropbox path of this file is under this top-level folder (each test's fake is its own). */
const TOP = `t7ln-${RUN}`;

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;
const utf8 = new TextEncoder();
const bytesOf = (s: string) => utf8.encode(s).length;

afterEach(() => {
  __testing.reset();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await controlPost(S3, "/__reset", { pathPrefix: `/${BUCKET}/` }).catch(() => undefined);
  await controlPost(DAV, "/__reset", { pathPrefix: `/dav/${DAV_DIR}/` }).catch(() => undefined);
  await resetClients();
});

// ------------------------------------------------------------------------------------ names

/** A name of exactly `n` UTF-8 bytes: `fill` repeated, then ".txt". */
const nameOf = (fill: string, n: number) => `${fill.repeat(n - 4)}.txt`;
/** 131 bytes: an encrypted name of 255 characters, the longest whole name on a 255 storage. */
const N131 = nameOf("k", 131);
/** 132 bytes: 256 characters, the shortest split one (a piece and a last piece of 114). */
const N132 = nameOf("m", 132);
/** 149 bytes: 284 characters, two segments, the last piece full (143). */
const N149 = nameOf("p", 149);
/** 150 bytes: 285 characters, three segments, a last piece of one character (Ruling 19). */
const N150 = nameOf("q", 150);
/** 255 bytes: 453 characters, four segments (460 bytes of path). */
const N255 = nameOf("r", 255);
/** 85 CJK characters: 255 bytes. */
const CJK = "漢".repeat(85);
/** A folder of 180 bytes: 333 characters, three segments (338 bytes of path), under 219. */
const DIR180 = "F".repeat(180);
/** A long name inside the long folder (200 bytes). */
const LONG_IN = `${DIR180}/${nameOf("s", 200)}`;
/** Names within the limit: written as `main`'s mapper writes them. */
const NORMAL = ["a.txt", "docs/b.txt", N131];
/** Files with a split name in their path. */
const LONG_FILES = [N132, N149, N150, N255, CJK, `${DIR180}/one.txt`, `${DIR180}/two.txt`, `${DIR180}/three.txt`, LONG_IN];
const FILES = [...NORMAL, ...LONG_FILES];
/** A piece folder (the exact piece shape) that holds no last piece: a stray. */
const STRAY = `0${"a".repeat(142)}`;

async function subkeys() {
  return (await getAppKeys(env)).subkeys;
}

/** The decrypted bytes of a stored ECS1 file. */
async function decrypted(stored: Uint8Array): Promise<Uint8Array> {
  const d = createDecryptStream(await subkeys());
  const out = new Uint8Array(await new Response(streamOf(stored).pipeThrough(d)).arrayBuffer());
  await d.done;
  return out;
}

/** `stored` with one bit flipped inside its first chunk (its size kept). */
function flipped(stored: Uint8Array): Uint8Array {
  const out = stored.slice();
  out[500] = out[500]! ^ 0x01;
  return out;
}

/**
 * Plan rev 3 M7, read from the fake's own store (the WebDAV fake enforces no name limit): every
 * stored segment is at most 255 bytes and every segment starting with "0" or "1" at most 143.
 * Answers how many piece segments ("0" + 142) the paths hold.
 */
function expectStoredSegments(paths: readonly string[]): number {
  let pieces = 0;
  for (const p of paths) {
    for (const s of p.split("/")) {
      expect(bytesOf(s), p).toBeLessThanOrEqual(255);
      if (s.startsWith("0") || s.startsWith("1")) expect(s.length, p).toBeLessThanOrEqual(143);
      if (isPieceSegment(s)) pieces++;
    }
  }
  return pieces;
}

// ------------------------------------------------------------------------------------ S3 sides

interface S3Side {
  id: string;
  provider: Provider;
  /** "/<BUCKET>/<prefix>/<rel>", as the control endpoints and a path-style request name it. */
  controlPath(rel: string): string;
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** The files under `dir/`, relative to it, sorted. */
  files(dir: string): Promise<string[]>;
}

async function s3Side(label: string): Promise<S3Side> {
  const prefix = unique(label);
  const config = {
    endpoint: S3,
    region: "us-east-1",
    bucket: BUCKET,
    accessKeyId: "t7ln-AK",
    secretAccessKey: "t7ln-SK",
    pathStyle: true,
    prefix,
    fixedPartSize: true,
  };
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique("t7ln s3"), type: "s3", config });
  expect(res.status, res.text).toBe(201);
  const provider = createS3Provider(config, { retry: noSleep });
  const controlPath = (rel: string) => `/${BUCKET}/${prefix}/${rel}`;
  return {
    id: res.json.id,
    provider,
    controlPath,
    put: (rel, bytes) => provider.write(rel, streamOf(bytes), bytes.length),
    files: async (dir) => {
      const r = await fetch(`${S3}/__dump?prefix=${encodeURIComponent(controlPath(`${dir}/`))}`);
      const d = (await r.json()) as { objects: { path: string; isDir?: boolean }[] };
      const base = controlPath(`${dir}/`);
      return d.objects
        .filter((o) => o.isDir !== true && o.path.startsWith(base))
        .map((o) => o.path.slice(base.length))
        .sort();
    },
  };
}

// ------------------------------------------------------------------------------------ destinations

/** One request a run's destination provider sent: its method, decoded path and Destination header. */
interface Sent {
  method: string;
  path: string;
  destination: string;
}

const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * From now on, every request the run's destination providers send (S3 and WebDAV send each one
 * through the adapter's own `send`; transfer-run.test.ts `recordSends`). Replaces
 * `__testing.wrapProviders`; `caps` also replaces the destination's capabilities.
 */
function watchDst(caps?: Partial<Provider["capabilities"]>): () => Sent[] {
  const seen: Sent[] = [];
  __testing.wrapProviders = (p) => {
    const q = p.dst as unknown as { send: unknown };
    const send = q.send;
    if (typeof send !== "function") throw new Error("watchDst: the adapter has no send");
    q.send = (r: Request): Promise<Response> => {
      const destination = r.headers.get("destination");
      seen.push({ method: r.method, path: decoded(new URL(r.url).pathname), destination: destination === null ? "" : decoded(destination) });
      return (send as (r: Request) => Promise<Response>)(r);
    };
    return caps === undefined ? p : { src: p.src, dst: wrap(p.dst, { capabilities: { ...p.dst.capabilities, ...caps } }) };
  };
  return () => seen;
}

/** A job's destination on one of the fakes, read from the fake's own store. */
interface Dest {
  id: string;
  /** The job's destination folder. */
  out: string;
  /** Every file and folder stored under `out`, relative to it, sorted. */
  store(): Promise<{ files: string[]; dirs: string[] }>;
  /** The stored bytes of `out/<rel>`. */
  read(rel: string): Promise<Uint8Array>;
  /** Creates or replaces the file `out/<rel>` out of band (parents created). */
  seed(rel: string, bytes: Uint8Array): Promise<void>;
  /** From now on, what each destination request names (call before the run). */
  watch(): () => string[];
  /** How a `watch` entry of a file upload starts (WebDAV "PUT ", Dropbox "/2/files/upload "). */
  uploadMarker: string;
}

async function davDest(label: string, out = "out"): Promise<Dest> {
  const root = unique(label);
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`${DAV_DIR}/${root}`);
  const baseUrl = `${DAV}/dav/${DAV_DIR}/${root}/`;
  const res = await api<{ id: string }>("POST", "/api/remotes", { name: unique("t7ln dav"), type: "webdav", config: { baseUrl, ...creds } });
  expect(res.status, res.text).toBe(201);
  const provider = createWebdavProvider({ baseUrl, ...creds }, { retry: noSleep });
  const control = (rel: string) => `/dav/${DAV_DIR}/${root}/${rel}`;
  return {
    id: res.json.id,
    out,
    store: async () => {
      const base = control(`${out}/`);
      const r = await fetch(`${DAV}/__dump?prefix=${encodeURIComponent(base)}`);
      const d = (await r.json()) as { objects: { path: string; isDir?: boolean }[] };
      const under = d.objects.filter((o) => o.path.startsWith(base));
      const rel = (o: { path: string }) => o.path.slice(base.length);
      return {
        files: under.filter((o) => o.isDir !== true).map(rel).sort(),
        dirs: under.filter((o) => o.isDir === true).map(rel).sort(),
      };
    },
    read: (rel) => readAll(provider, `${out}/${rel}`),
    seed: async (rel, bytes) => {
      await controlPost(DAV, "/__mutate", { path: control(`${out}/${rel}`), bytes: b64(bytes) });
    },
    watch: () => {
      const seen = watchDst();
      return () => seen().map((s) => `${s.method} ${s.path} ${s.destination}`);
    },
    uploadMarker: "PUT ",
  };
}

interface Box {
  fake: FakeDropboxServer;
  /** Per request to Dropbox's two hosts (not the token endpoint): route, argument header, JSON body. */
  targets: string[];
  control(name: string, body: Record<string, unknown>): Promise<void>;
  dump(prefix: string): Promise<{ items: { path: string; kind: string }[] }>;
}

/** A private fake Dropbox for this test, reached through a spy on fetch (restored in afterEach). */
function useDropbox(): Box {
  if (vi.isMockFunction(globalThis.fetch)) throw new Error("one private Dropbox per test");
  const fake = createFakeDropbox({
    finishRepeat: "remembered",
    account: { accountId: DROPBOX_ACCOUNT_ID, email: DROPBOX_EMAIL },
    isLive: (token) => token !== "",
  });
  const targets: string[] = [];
  const real = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const ours = url.hostname === "content.dropboxapi.com" || (url.hostname === "api.dropboxapi.com" && url.pathname !== "/oauth2/token");
    if (!ours) return real(req);
    const body = url.hostname === "api.dropboxapi.com" ? await req.clone().text() : "";
    targets.push(`${url.pathname} ${req.headers.get("dropbox-api-arg") ?? ""} ${body}`);
    return fake.handle(req);
  });
  return {
    fake,
    targets,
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
    dump: async (prefix) => {
      const r = await fake.handle(new Request(`https://api.dropboxapi.com/__dump?prefix=${encodeURIComponent(prefix)}`));
      expect(r.status).toBe(200);
      return (await r.json()) as { items: { path: string; kind: string }[] };
    },
  };
}

async function dropboxDest(box: Box, label: string): Promise<Dest> {
  const remote = await connect("dropbox", label);
  const out = `${TOP}/${unique(label)}/out`;
  const keys = await getAppKeys(env);
  return {
    id: remote.id,
    out,
    store: async () => {
      const base = `/${out}/`;
      const items = (await box.dump(base)).items.filter((i) => i.path.startsWith(base));
      const rel = (i: { path: string }) => i.path.slice(base.length);
      return {
        files: items.filter((i) => i.kind === "file").map(rel).sort(),
        dirs: items.filter((i) => i.kind === "folder").map(rel).sort(),
      };
    },
    read: async (rel) => readAll(await providerFor(env.DB, keys, remote.id), `${out}/${rel}`),
    seed: (rel, bytes) => box.control("__seed", { path: `/${out}/${rel}`, bytes: b64(bytes) }),
    watch: () => {
      const from = box.targets.length;
      return () => box.targets.slice(from);
    },
    uploadMarker: "/2/files/upload ",
  };
}

// ------------------------------------------------------------------------------------ jobs, runs

async function createJob(fields: Record<string, unknown>): Promise<string> {
  const res = await api<{ id: string }>("POST", "/api/jobs", { name: unique("t7ln job"), kind: "backup", concurrency: 2, ...fields });
  expect(res.status, res.text).toBe(201);
  return res.json.id;
}

async function updateJob(jobId: string, fields: Record<string, unknown>): Promise<void> {
  const res = await api("PUT", `/api/jobs/${jobId}`, fields);
  expect(res.status, res.text).toBe(200);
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
const verifyRun = (jobId: string, body: { mode: VerifyMode; versions?: boolean }) =>
  drive(async () => {
    const res = await api<{ runId: string }>("POST", `/api/jobs/${jobId}/verify`, body);
    expect(res.status, res.text).toBe(202);
    return res.json.runId;
  });

async function itemsOf(runId: string): Promise<RunItem[]> {
  return (await listItems(env.DB, runId, { limit: 500 })).items;
}

const findingsOf = async (runId: string): Promise<Finding[]> => (await listFindings(env.DB, runId, { limit: 100 })).items;

/** The run's figures, after its error (first, so a failed run shows its own text). */
function expectRun(f: Finished, fields: Partial<Run>): void {
  if (fields.status === "succeeded" || fields.status === "succeeded_with_errors") expect(f.run.error, "the run's error").toBeNull();
  expect(f.outputs.at(-1)).toEqual({ status: fields.status });
  expect(f.run).toMatchObject(fields);
}

/** No run asks for a large-deletion approval (plan rev 4 M1). */
function expectNoApproval(f: Finished): void {
  expect(f.run.mirrorPending, "mirror_pending").toBeNull();
  expect(f.run.mirrorState ?? "", "mirror_state").not.toBe("skipped:too_many");
}

// ================================================================================== Step 1

/** Seeds FILES under the source's "in/" (sizes 1000, 1007, …); answers their bytes by path. */
async function seedSource(src: S3Side, files: readonly string[] = FILES): Promise<Map<string, Uint8Array>> {
  const bytes = new Map<string, Uint8Array>();
  for (const [i, rel] of files.entries()) {
    const b = testBytes(1000 + 7 * i, 7100 + i);
    bytes.set(rel, b);
    await src.put(`in/${rel}`, b);
  }
  return bytes;
}

const total = (bytes: Map<string, Uint8Array>) => [...bytes.values()].reduce((n, b) => n + b.length, 0);

/**
 * Step 1 on one destination: copy, settle, a changed file kept as a version, a mirror deletion,
 * the restore run and a verify run (the brief's bullets, in an order that keeps the restore clean:
 * the verify run damages one copy last).
 */
async function longNamesEndToEnd(dest: Dest, label: string): Promise<void> {
  const keys = await subkeys();
  const src = await s3Side(`${label}-src`);
  const bytes = await seedSource(src);
  const N = FILES.length;
  /** Every file's stored path below the job's folder, as a 255 storage holds it. */
  const split = new Map<string, string>();
  for (const rel of FILES) split.set(rel, await encryptPath(keys, rel, { splitOver: 255 }));
  const at = (rel: string) => `${dest.out}/${split.get(rel)!}`;
  const job = await createJob({
    srcRemoteId: src.id,
    srcPath: "in",
    dstRemoteId: dest.id,
    dstPath: dest.out,
    transform: "encrypt",
    encryptNames: true,
    mirror: true,
    keepVersions: 1,
  });

  // ---- run 1: every file copied, at its split path; nothing fails.
  const first = await runJob(job);
  expectRun(first, { status: "succeeded", filesTotal: N, filesDone: N, filesFailed: 0, filesSkipped: 0, bytesDone: total(bytes) });
  const s1 = await dest.store();
  expect(s1.files).toEqual([...split.values()].sort());
  expect(expectStoredSegments([...s1.files, ...s1.dirs])).toBeGreaterThan(0);
  // The forms the plan's Facts give (fact 4).
  const segments = (rel: string) => split.get(rel)!.split("/");
  expect(segments(N131)).toHaveLength(1);
  expect(segments(N132)).toHaveLength(2);
  expect(segments(N149)).toHaveLength(2);
  expect(segments(N149).at(-1)).toHaveLength(143);
  expect(segments(N150)).toHaveLength(3);
  expect(segments(N150).at(-1)).toHaveLength(2);
  expect(segments(N255)).toHaveLength(4);
  expect(segments(CJK)).toHaveLength(4);
  expect(segments(LONG_IN)).toHaveLength(6);
  expect(bytesOf(split.get(N255)!)).toBe(460);
  // A name within the limit: the path `main`'s mapper gives (no limit).
  for (const rel of NORMAL) expect(split.get(rel), rel).toBe(await encryptPath(keys, rel));
  for (const rel of FILES) expect((await getEntry(env.DB, job, rel))?.dstPath, rel).toBe(at(rel));
  expect(await decrypted(await dest.read(split.get(N255)!))).toEqual(bytes.get(N255));

  // ---- run 2: no run item for any file; no destination request names any stored segment of any
  // file (every encrypted segment has at least 47 characters, so none matches by accident).
  const seen = dest.watch();
  const second = await runJob(job);
  expectRun(second, { status: "succeeded", filesTotal: N, filesDone: 0, filesSkipped: N, filesUnchanged: N, filesFailed: 0, filesDeleted: 0 });
  expect(await itemsOf(second.runId)).toEqual([]);
  const storedSegments = new Set(FILES.flatMap((rel) => segments(rel)));
  for (const target of seen()) for (const s of storedSegments) expect(target.includes(s), target).toBe(false);
  __testing.reset();

  // ---- run 3: a changed long-name file is copied again to the same path; its old copy is kept.
  const changed = testBytes(1500, 7199);
  await src.put(`in/${N255}`, changed);
  bytes.set(N255, changed);
  const seen3 = dest.watch();
  const third = await runJob(job);
  // The positive control of run 2's check: this run's upload names the file's piece folders.
  const parent255 = segments(N255).slice(0, -1).join("/");
  expect(seen3().filter((t) => t.startsWith(dest.uploadMarker) && t.includes(`${parent255}/`)).length).toBeGreaterThan(0);
  __testing.reset();
  expectRun(third, { status: "succeeded", filesTotal: N, filesDone: 1, filesUnchanged: N - 1, filesFailed: 0 });
  expect((await itemsOf(third.runId)).map((i) => [i.path, i.action, i.status, i.dstPath])).toEqual([[N255, "copy", "done", at(N255)]]);
  const replaced = await listVersions(env.DB, job, N255);
  expect(replaced).toHaveLength(1);
  const versionRel = `.ecs-versions/${split.get(N255)!}/${versionStamp(replaced[0]!.createdAt)}`;
  expect(replaced[0]).toMatchObject({ reason: "replaced", runId: third.runId, dstPath: at(N255), versionPath: `${dest.out}/${versionRel}` });
  const s3 = await dest.store();
  expect(s3.files).toContain(versionRel);
  expect(s3.files).toContain(split.get(N255)!);
  expectStoredSegments([...s3.files, ...s3.dirs]);
  expect(await decrypted(await dest.read(split.get(N255)!))).toEqual(changed);

  // ---- run 4: mirror deletes a long-name file removed from the source; its piece folders stay, empty.
  await src.provider.delete(`in/${N150}`);
  bytes.delete(N150);
  const fourth = await runJob(job);
  expectRun(fourth, { status: "succeeded", filesTotal: N - 1, filesDeleted: 1, filesUnchanged: N - 1, filesFailed: 0 });
  expectNoApproval(fourth);
  expect((await itemsOf(fourth.runId)).map((i) => [i.path, i.action, i.status, i.dstPath])).toEqual([[N150, "delete", "done", at(N150)]]);
  expect(await getEntry(env.DB, job, N150)).toBeNull();
  const deleted = await listVersions(env.DB, job, N150);
  expect(deleted).toMatchObject([{ reason: "deleted", runId: fourth.runId }]);
  const s4 = await dest.store();
  const [p0, p1] = segments(N150);
  expect(s4.files).not.toContain(split.get(N150)!);
  expect(s4.dirs).toContain(p0!);
  expect(s4.dirs).toContain(`${p0!}/${p1!}`);
  expect([...s4.files, ...s4.dirs].filter((p) => p.startsWith(`${p0!}/${p1!}/`))).toEqual([]);
  expect(s4.files).toContain(`.ecs-versions/${split.get(N150)!}/${versionStamp(deleted[0]!.createdAt)}`);

  // ---- run 5 (review I1): with versions off, mirror deletes a long-name copy outright; no version
  // is kept; its piece folder stays, empty.
  await updateJob(job, { keepVersions: 0 });
  const versionRows = async () =>
    (await env.DB.prepare("SELECT COUNT(*) AS n FROM file_versions WHERE job_id = ?").bind(job).first<{ n: number }>())?.n;
  const rowsBefore = await versionRows();
  await src.provider.delete(`in/${N149}`);
  bytes.delete(N149);
  const fifth = await runJob(job);
  expectRun(fifth, { status: "succeeded", filesTotal: N - 2, filesDeleted: 1, filesUnchanged: N - 2, filesFailed: 0 });
  expectNoApproval(fifth);
  expect((await itemsOf(fifth.runId)).map((i) => [i.path, i.action, i.status, i.dstPath])).toEqual([[N149, "delete", "done", at(N149)]]);
  expect(await getEntry(env.DB, job, N149)).toBeNull();
  expect(await listVersions(env.DB, job, N149)).toEqual([]);
  expect(await versionRows()).toBe(rowsBefore);
  const s5 = await dest.store();
  const [q0] = segments(N149);
  expect(segments(N149)).toHaveLength(2);
  expect(s5.files).not.toContain(split.get(N149)!);
  expect(s5.dirs).toContain(q0!);
  expect([...s5.files, ...s5.dirs].filter((p) => p.startsWith(`${q0!}/`))).toEqual([]);
  expect(s5.files.filter((p) => p.startsWith(".ecs-versions/") && p.includes(q0!))).toEqual([]);

  // ---- the restore run: every file under its real name; the emptied piece folders (two names'
  // worth) are not counted (Ruling 18); a stray piece folder holding a file is skipped with the run's warning.
  expect(isPieceSegment(STRAY)).toBe(true);
  await dest.seed(`${STRAY}/x.bin`, testBytes(64, 7300));
  const restore = await s3Side(`${label}-restore`);
  const dec = await createJob({ srcRemoteId: dest.id, srcPath: dest.out, dstRemoteId: restore.id, dstPath: "restored", transform: "decrypt", encryptNames: true });
  const back = await runJob(dec);
  expectRun(back, { status: "succeeded", filesTotal: N - 1, filesDone: N - 2, filesSkipped: 1, filesFailed: 0 });
  expect(back.run.warning ?? "").toContain(notEncryptedWarning(1));
  expect(back.run.warning ?? "").toContain(SKIPPED_VERSIONS_FOLDER);
  expect(back.run.warning ?? "").not.toMatch(/empty folders were not recreated/);
  const counted = await env.DB.prepare("SELECT scan_empty_folders AS n FROM runs WHERE id = ?").bind(back.runId).first<{ n: number }>();
  expect(counted?.n).toBe(0);
  const backItems = await itemsOf(back.runId);
  expect(backItems.find((i) => i.path === `${STRAY}/x.bin`)).toMatchObject({ action: "skip", status: "skipped", dstPath: null, error: NOT_ENCRYPTED_BY_APP });
  expect(await restore.files("restored")).toEqual([...bytes.keys()].sort());
  for (const [rel, b] of bytes) expect(await sha256Hex(await readAll(restore.provider, `restored/${rel}`)), rel).toBe(await sha256Hex(b));

  // ---- a verify run finds every long-name copy and reports a damaged one.
  const damaged = flipped(await dest.read(split.get(LONG_IN)!));
  await dest.seed(split.get(LONG_IN)!, damaged);
  const check = await verifyRun(job, { mode: "full", versions: false });
  expectRun(check, { status: "succeeded_with_errors", filesTotal: N - 2, filesDone: N - 3, filesFailed: 1, filesSkipped: 0 });
  expect(await findingsOf(check.runId)).toEqual([{ path: LONG_IN, versionAt: 0, size: damaged.length, code: "corrupt" }]);
}

describe("Step 1: long encrypted names end to end", LONG, () => {
  it("WebDAV: split paths within 255 / 143, settled, versioned, mirror-deleted (piece folders stay), restored, verified", async () => {
    await longNamesEndToEnd(await davDest("ln-dav"), "ln-dav");
  });

  it("Dropbox (the fake refuses a name over 255 bytes): the same", async () => {
    const box = useDropbox();
    await longNamesEndToEnd(await dropboxDest(box, "ln-box"), "ln-box");
  });

  it("the S3 control: S3 never splits, every name is stored whole", async () => {
    const keys = await subkeys();
    const src = await s3Side("ln-ctl-src");
    const bytes = await seedSource(src);
    const dst = await s3Side("ln-ctl-dst");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dst.id, dstPath: "out", transform: "encrypt", encryptNames: true });
    const done = await runJob(job);
    expectRun(done, { status: "succeeded", filesTotal: FILES.length, filesDone: FILES.length, filesFailed: 0, bytesDone: total(bytes) });
    const whole = await Promise.all(FILES.map((rel) => encryptPath(keys, rel)));
    expect(await dst.files("out")).toEqual([...whole].sort());
    // Whole names over 255 characters are there, and no segment has a marker.
    expect(Math.max(...whole.flatMap((p) => p.split("/").map((s) => s.length)))).toBe(453);
    for (const p of whole) for (const s of p.split("/")) expect(/^[01]/.test(s), p).toBe(false);
  });

  it("a stray piece folder is never counted as ours: a decrypt job whose source holds only one fails NONE_ENCRYPTED_BY_THIS_KEY", async () => {
    const dav = await davDest("ln-stray", "stray-only");
    await dav.seed(`${STRAY}/x.bin`, testBytes(64, 7301));
    const restore = await s3Side("ln-stray-restore");
    const job = await createJob({ srcRemoteId: dav.id, srcPath: "stray-only", dstRemoteId: restore.id, dstPath: "restored", transform: "decrypt", encryptNames: true });
    const done = await runJob(job);
    expectRun(done, { status: "failed", error: NONE_ENCRYPTED_BY_THIS_KEY, filesDone: 0, filesSkipped: 1, filesFailed: 0, warning: notEncryptedWarning(1) });
    expect(await restore.files("restored")).toEqual([]);
  });

  it("a 400-byte path limit (OneDrive-like capabilities): the 255-byte name fails longNameOverPath, a 132-byte name four 180-byte folders deep fails pathTooLong, the rest is copied", async () => {
    const keys = await subkeys();
    const src = await s3Side("ln-400-src");
    const deep = `${DIR180}/${DIR180}/${DIR180}/${DIR180}/${N132}`;
    // 4 + 338 + 1 + 53 = 396 bytes: one long folder and a short name fit under 400.
    const files = ["a.txt", N132, N149, `${DIR180}/x.txt`, N255, deep];
    await seedSource(src, files);
    const dav = await davDest("ln-400");
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dav.id, dstPath: "out", transform: "encrypt", encryptNames: true });
    watchDst({ maxPathBytes: 400 });
    const done = await runJob(job);
    expectRun(done, { status: "succeeded_with_errors", filesTotal: 6, filesDone: 4, filesFailed: 2 });
    const split = new Map<string, string>();
    for (const rel of files) split.set(rel, await encryptPath(keys, rel, { splitOver: 255 }));
    // The 255-byte name alone takes 460 bytes stored as nested folders: no folder choice helps.
    expect(bytesOf(split.get(N255)!)).toBe(460);
    // Every name of the deep path is under 219 bytes, so none alone is over 400: the path message.
    for (const name of deep.split("/")) expect(bytesOf(name)).toBeLessThan(219);
    const deepBytes = bytesOf(`out/${split.get(deep)!}`);
    expect(deepBytes).toBeGreaterThan(400);
    expect(bytesOf(`out/${split.get(`${DIR180}/x.txt`)!}`)).toBe(396);
    const items = await itemsOf(done.runId);
    const row = (rel: string) => items.find((i) => i.path === rel);
    expect(row(N255)).toMatchObject({ status: "failed", error: longNameOverPath(460, 400) });
    expect(row(deep)).toMatchObject({ status: "failed", error: pathTooLong(deepBytes, 400, true) });
    const copied = ["a.txt", N132, N149, `${DIR180}/x.txt`];
    for (const rel of copied) expect(row(rel), rel).toMatchObject({ status: "done", dstPath: `out/${split.get(rel)!}` });
    expect((await dav.store()).files).toEqual(copied.map((rel) => split.get(rel)!).sort());
  });
});

// ================================================================================== Step 3

describe("Step 3: a short last piece near the path limit (Ruling 19)", LONG, () => {
  it("a 150-byte name whose final path is 10 bytes under WebDAV's 4,096 fails as an item with the mapped provider error (the adapter refuses its temp path, 32 bytes longer, before sending it); the run goes on; only its piece folders are left", async () => {
    const keys = await subkeys();
    // A plain destination folder of 3,795 bytes: 15 segments of 250, one of 30.
    const out = [...Array.from({ length: 15 }, () => "d".repeat(250)), "e".repeat(30)].join("/");
    expect(bytesOf(out)).toBe(3795);
    const src = await s3Side("ln-r19-src");
    const bytes = await seedSource(src, ["a.txt", N150]);
    const dav = await davDest("ln-r19", out);
    const job = await createJob({ srcRemoteId: src.id, srcPath: "in", dstRemoteId: dav.id, dstPath: out, transform: "encrypt", encryptNames: true });
    const rel150 = await encryptPath(keys, N150, { splitOver: 255 });
    // The final path passes checkLimits; the temp upload in the last piece folder is 32 bytes longer.
    expect(bytesOf(`${out}/${rel150}`)).toBe(4096 - 10);
    const sent = watchDst();
    const done = await runJob(job);
    expectRun(done, { status: "succeeded_with_errors", filesTotal: 2, filesDone: 1, filesFailed: 1, bytesDone: bytes.get("a.txt")!.length });
    const items = await itemsOf(done.runId);
    // The adapter's Fatal (no status, no code) as `classify` maps it: the catalogue's provider error.
    expect(items.find((i) => i.path === N150)).toMatchObject({ status: "failed", error: providerError("destination", "no HTTP status") });
    expect(items.find((i) => i.path === "a.txt")).toMatchObject({ status: "done" });
    const [p0, p1] = rel150.split("/");
    // Its piece folders were made (MKCOL), and no PUT was sent for it: the adapter refused the temp path itself.
    expect(sent().filter((r) => r.method === "MKCOL" && r.path.includes(`/${p0!}/${p1!}`)).length).toBeGreaterThan(0);
    expect(sent().filter((r) => r.method === "PUT" && r.path.includes(`/${p0!}/`))).toEqual([]);
    expect(await dav.store()).toEqual({ files: [await encryptPath(keys, "a.txt")], dirs: [p0!, `${p0!}/${p1!}`].sort() });
  });
});

// ================================================================================== Step 2

/** A 200-byte name (mixed case, so the exact path and `clashKey` differ). */
const NAME = `${"N".repeat(100)}${"n".repeat(100)}`;
const NAME_BYTES = testBytes(900, 7400);
/** Three or more other files that stay at the source unchanged (plan rev 4 M1). */
const OTHERS = ["Docs/ReadMe.TXT", "o1.txt", "o2.txt", "o3.txt"];
const P = `restored/${NAME}`;

type Form = "whole" | "split";

/** A decrypt source on S3 (folder "vault"): NAME in the forms asked for, and OTHERS. */
interface Vault {
  side: S3Side;
  /** The source paths (below "vault") of NAME's two stored forms; `split` sorts first. */
  whole: string;
  split: string;
  /** The source paths of OTHERS. */
  others: string[];
  add(form: Form): Promise<void>;
  remove(form: Form): Promise<void>;
}

async function vaultOf(label: string, forms: readonly Form[]): Promise<Vault> {
  const keys = await subkeys();
  const plain = await s3Side(`${label}-plain`);
  await plain.put(`in/${NAME}`, NAME_BYTES);
  for (const [i, rel] of OTHERS.entries()) await plain.put(`in/${rel}`, testBytes(300 + i, 7410 + i));
  const side = await s3Side(`${label}-vault`);
  // S3 never splits: the encrypt job writes the whole form.
  const enc = await createJob({ srcRemoteId: plain.id, srcPath: "in", dstRemoteId: side.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
  expectRun(await runJob(enc), { status: "succeeded", filesDone: 1 + OTHERS.length, filesFailed: 0 });
  const whole = await encryptPath(keys, NAME);
  const split = await encryptPath(keys, NAME, { splitOver: 255 });
  expect(split.split("/")).toHaveLength(3);
  expect(split < whole).toBe(true);
  const cipher = await readAll(side.provider, `vault/${whole}`);
  const pathOf = { whole, split };
  const v: Vault = {
    side,
    whole,
    split,
    others: await Promise.all(OTHERS.map((rel) => encryptPath(keys, rel))),
    add: (form) => side.provider.write(`vault/${pathOf[form]}`, streamOf(cipher), cipher.length),
    remove: (form) => side.provider.delete(`vault/${pathOf[form]}`),
  };
  if (!forms.includes("whole")) await v.remove("whole");
  if (forms.includes("split")) await v.add("split");
  return v;
}

const decryptJob = (v: Vault, dstId: string, fields: Record<string, unknown> = {}) =>
  createJob({ srcRemoteId: v.side.id, srcPath: "vault", dstRemoteId: dstId, dstPath: "restored", transform: "decrypt", encryptNames: true, ...fields });

/** The job's index entries that name `dstPath`, by path. */
async function entriesAt(jobId: string, dstPath: string, order: "path" | "rowid" = "path"): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT path FROM index_entries WHERE job_id = ? AND dst_path = ? ORDER BY ${order}`)
    .bind(jobId, dstPath)
    .all<{ path: string }>();
  return results.map((r) => r.path);
}

/** Of the run's items for NAME's two forms: exactly one copied to P, the other DUPLICATE_STORED_NAME. Answers the copied form. */
async function expectOneOfTwo(f: Finished, v: Vault): Promise<Form> {
  const items = await itemsOf(f.runId);
  const of = (path: string) => items.find((i) => i.path === path);
  const statuses = [of(v.whole)?.status, of(v.split)?.status].sort();
  expect(statuses).toEqual(["done", "failed"]);
  const won: Form = of(v.whole)!.status === "done" ? "whole" : "split";
  const [winner, loser] = won === "whole" ? [of(v.whole)!, of(v.split)!] : [of(v.split)!, of(v.whole)!];
  expect(winner).toMatchObject({ action: "copy", status: "done", dstPath: P });
  expect(loser).toMatchObject({ status: "failed", error: DUPLICATE_STORED_NAME });
  return won;
}

/** Run 2's items: only the form that lost, failed again (the copied one settled at the scan, no item). */
async function expectSettledWinner(f: Finished, v: Vault, won: Form): Promise<void> {
  const lost = won === "whole" ? v.split : v.whole;
  expect((await itemsOf(f.runId)).map((i) => [i.path, i.status, i.error])).toEqual([[lost, "failed", DUPLICATE_STORED_NAME]]);
  expect(f.run).toMatchObject({ filesUnchanged: 1 + OTHERS.length, filesFailed: 1, filesDone: 0 });
}

/** The requests that change the destination (S3 PUT, POST and DELETE; WebDAV PUT, MKCOL, MOVE, COPY and DELETE). */
const writes = (sent: Sent[]) => sent.filter((s) => ["PUT", "POST", "DELETE", "MKCOL", "MOVE", "COPY"].includes(s.method));

async function bytesAtP(dst: S3Side): Promise<Uint8Array | null> {
  if ((await dst.provider.stat(P)) === null) return null;
  return readAll(dst.provider, P);
}

describe("Step 2: one name in both stored forms at a decrypt job's source (Task 3b)", LONG, () => {
  it("(a) S3, which keeps names apart: run 1 copies one form and fails the other; run 2 settles the copied one, fails the other again, overwrites nothing; the stored key is the exact destination path (foldsFor)", async () => {
    const v = await vaultOf("f-s3", ["whole", "split"]);
    const dst = await s3Side("f-s3-dst");
    const job = await decryptJob(v, dst.id);
    const first = await runJob(job);
    expectRun(first, { status: "succeeded_with_errors", filesTotal: 2 + OTHERS.length, filesDone: 1 + OTHERS.length, filesFailed: 1 });
    const won = await expectOneOfTwo(first, v);
    expect(await dst.files("restored")).toEqual([NAME, ...OTHERS].sort());
    expect(await entriesAt(job, P)).toEqual([v[won]]);
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);
    // Task 3b review m4: the scan's real `foldsFor` stores the exact destination path below the
    // job's folder on a destination that keeps names apart (`clashKey` would fold the case).
    const folds = async (table: "run_items" | "index_entries", where: string, id: string) =>
      new Map(
        (await env.DB.prepare(`SELECT path, fold FROM ${table} WHERE ${where} = ?`).bind(id).all<{ path: string; fold: string | null }>()).results.map(
          (r) => [r.path, r.fold],
        ),
      );
    const itemFolds = await folds("run_items", "run_id", first.runId);
    const entryFolds = await folds("index_entries", "job_id", job);
    expect(itemFolds.get(v.whole)).toBe(NAME);
    expect(itemFolds.get(v.split)).toBe(NAME);
    expect(entryFolds.get(v[won])).toBe(NAME);
    for (const [i, rel] of OTHERS.entries()) {
      expect(itemFolds.get(v.others[i]!), rel).toBe(rel);
      expect(entryFolds.get(v.others[i]!), rel).toBe(rel);
    }
    expect(clashKey(OTHERS[0]!)).not.toBe(OTHERS[0]);
    expect(clashKey(NAME)).not.toBe(NAME);

    const sent = watchDst();
    const second = await runJob(job);
    expectRun(second, { status: "succeeded_with_errors", filesTotal: 2 + OTHERS.length });
    await expectSettledWinner(second, v, won);
    expect(writes(sent())).toEqual([]);
    expect(await entriesAt(job, P)).toEqual([v[won]]);
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);
  });

  it("(b) WebDAV, a plain destination that may merge names: the same outcome on both runs; the key is clashKey; with mirror on, deletions are skipped with plain_names", async () => {
    const v = await vaultOf("f-dav", ["whole", "split"]);
    const dav = await davDest("f-dav", "restored");
    const job = await decryptJob(v, dav.id);
    const first = await runJob(job);
    expectRun(first, { status: "succeeded_with_errors", filesDone: 1 + OTHERS.length, filesFailed: 1 });
    const won = await expectOneOfTwo(first, v);
    expect((await dav.store()).files).toEqual([NAME, ...OTHERS].sort());
    expect(await entriesAt(job, P)).toEqual([v[won]]);
    const fold = await env.DB.prepare("SELECT fold FROM index_entries WHERE job_id = ? AND path = ?").bind(job, v[won]).first<{ fold: string }>();
    expect(fold?.fold).toBe(clashKey(NAME));

    const sent = watchDst();
    const second = await runJob(job);
    expectRun(second, { status: "succeeded_with_errors" });
    await expectSettledWinner(second, v, won);
    // The one write allowed: finalize's sweep deletes the temp name of every failed copy item on a
    // destination with atomic moves (src/workflows/transfer-run.ts `sweep`), the losing form's
    // included: a DELETE of "restored/.ecs-tmp-…", never of P. Nothing is written at P.
    const isTempDelete = (r: Sent) => r.method === "DELETE" && /\/restored\/\.ecs-tmp-[^/]+$/.test(r.path);
    expect(writes(sent()).filter((r) => !isTempDelete(r))).toEqual([]);
    expect(sent().filter((r) => r.path.endsWith(`/${P}`) && r.method !== "PROPFIND" && r.method !== "GET" && r.method !== "HEAD")).toEqual([]);
    expect(sent().filter((r) => r.destination.endsWith(`/${P}`))).toEqual([]);
    expect(await dav.read(NAME)).toEqual(NAME_BYTES);
    __testing.reset();

    // Mirror on, which the API refuses for this job (validateJob, src/api/jobs.ts: plain names on a
    // destination that may merge names, `mirror_unsupported`, on create and update); set around
    // the API here so the run reaches the engine's own fail-closed guard (`plain_names`,
    // src/engine/mirror.ts `guard`), the last line. The copied form removed, the other copied to P.
    await env.DB.prepare("UPDATE jobs SET mirror = 1 WHERE id = ?").bind(job).run();
    await v.remove(won);
    const sent3 = watchDst();
    const third = await runJob(job);
    expect(third.run).toMatchObject({ mirrorState: "skipped:plain_names", filesDeleted: 0, filesFailed: 0 });
    expect(third.run.warning ?? "").toContain(MIRROR_WARNINGS.plain_names);
    const other = won === "whole" ? v.split : v.whole;
    // No delete item for the removed form's entry, no DELETE of P; P holds the other form's copy.
    expect((await itemsOf(third.runId)).map((i) => [i.path, i.action, i.status])).toEqual([[other, "copy", "done"]]);
    expect(sent3().filter((r) => r.method === "DELETE" && r.path.endsWith(`/${P}`))).toEqual([]);
    expect(await entriesAt(job, P)).toEqual([v[won], other].sort());
    expect(await dav.read(NAME)).toEqual(NAME_BYTES);
  });

  /** A fresh source with both forms, a job to S3 with `fields`, and its first run (one form copied). */
  async function copiedOnce(label: string, fields: Record<string, unknown>) {
    const v = await vaultOf(label, ["whole", "split"]);
    const dst = await s3Side(`${label}-dst`);
    const job = await decryptJob(v, dst.id, fields);
    const first = await runJob(job);
    expectNoApproval(first);
    const won = await expectOneOfTwo(first, v);
    return { v, dst, job, won, other: (won === "whole" ? "split" : "whole") as Form };
  }

  it("(a) mirror on: the failed form removed from the source leaves nothing to delete", async () => {
    const { v, dst, job, won, other } = await copiedOnce("f-m1", { mirror: true });
    await v.remove(other);
    const second = await runJob(job);
    expectRun(second, { status: "succeeded", filesDeleted: 0, filesFailed: 0, filesUnchanged: 1 + OTHERS.length });
    expectNoApproval(second);
    expect(await itemsOf(second.runId)).toEqual([]);
    expect(await entriesAt(job, P)).toEqual([v[won]]);
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);
  });

  /**
   * The copied form removed from the source, mirror on: the other form is copied to P (never
   * adopted: the job has entries), exactly one PUT at P; the old entry's delete item is skipped
   * NOT_DELETED_SHARED and its entry removed; no approval is asked; the run after it has nothing to do.
   */
  async function copiedFormRemoved(label: string, fields: Record<string, unknown>, before?: (job: string, won: Form, v: Vault) => Promise<void>) {
    const { v, dst, job, won, other } = await copiedOnce(label, { mirror: true, ...fields });
    await before?.(job, won, v);
    await v.remove(won);
    const sent = watchDst();
    const second = await runJob(job);
    expectRun(second, { status: "succeeded", filesFailed: 0, filesDeleted: 0, filesDone: 1, filesUnchanged: OTHERS.length });
    expectNoApproval(second);
    expect(second.run.mirrorState ?? "").not.toMatch(/^skipped:/);
    expect(sent().filter((s) => s.method === "PUT" && s.path === dst.controlPath(P))).toHaveLength(1);
    expect((await itemsOf(second.runId)).map((i) => [i.path, i.action, i.status, i.error]).sort()).toEqual(
      [
        [v[other], "copy", "done", null],
        [v[won], "delete", "skipped", NOT_DELETED_SHARED],
      ].sort(),
    );
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);
    expect(await getEntry(env.DB, job, v[won])).toBeNull();
    expect(await getEntry(env.DB, job, v[other])).toMatchObject({ dstPath: P });
    __testing.reset();

    const third = await runJob(job);
    expectRun(third, { status: "succeeded", filesDeleted: 0, filesFailed: 0, filesDone: 0, filesUnchanged: 1 + OTHERS.length });
    expect(await itemsOf(third.runId)).toEqual([]);
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);
    return { v, dst, job, won, other, second };
  }

  it("(a) mirror on: the copied form removed from the source — the other form is copied (one PUT at P), the old entry's delete item is skipped NOT_DELETED_SHARED, no approval; the next run has nothing to do", async () => {
    await copiedFormRemoved("f-m2", {});
  });

  it("(a) the same with Keep versions 1: P has exactly one version, reason replaced, none deleted; .ecs-versions holds one object", async () => {
    const { job, dst } = await copiedFormRemoved("f-m3", { keepVersions: 1 });
    const { results } = await env.DB.prepare("SELECT reason FROM file_versions WHERE job_id = ? AND dst_path = ?").bind(job, P).all<{ reason: string }>();
    expect(results.map((r) => r.reason)).toEqual(["replaced"]);
    expect((await dst.files("restored")).filter((f) => f.startsWith(".ecs-versions/"))).toHaveLength(1);
  });

  it("(a) review I2: the copied form's entry from before this plan (no key): the same outcome; the run after it settles the other form and a quick verify finds its copy", async () => {
    const { job } = await copiedFormRemoved("f-i2", {}, async (jobId, won, v) => {
      await env.DB.prepare("UPDATE index_entries SET fold = NULL WHERE job_id = ? AND path = ?").bind(jobId, v[won]).run();
    });
    const check = await verifyRun(job, { mode: "quick" });
    expectRun(check, { status: "succeeded", filesTotal: 1 + OTHERS.length, filesDone: 1 + OTHERS.length, filesFailed: 0, filesSkipped: 0 });
    expect(await findingsOf(check.runId)).toEqual([]);
  });

  /**
   * Both forms removed from the source in one run, mirror on, while two entries name P (made with
   * mirror off: the copied form removed, the other copied, the first put back), OTHERS unchanged.
   * "natural": the smaller path (split) has the lower row id, default plan page. "reversed"
   * (Task 3b review m3): the larger path (whole) has the lower row id, a plan page of 1.
   * After the first run either all is gone or P and one entry remain (never a file without an
   * entry); after at most two runs P and both entries are gone; no run asks for an approval.
   */
  async function bothGone(order: "natural" | "reversed", page?: number): Promise<void> {
    const label = `f-gone-${order}-${page ?? "default"}`;
    const v = await vaultOf(label, order === "natural" ? ["whole", "split"] : ["whole"]);
    const dst = await s3Side(`${label}-dst`);
    const job = await decryptJob(v, dst.id);
    const outcome = async (f: Finished) => (await itemsOf(f.runId)).filter((i) => i.path === v.whole || i.path === v.split).map((i) => [i.path, i.status]);
    if (order === "natural") {
      expect(await expectOneOfTwo(await runJob(job), v)).toBe("split");
      await v.remove("split");
      expect(await outcome(await runJob(job))).toEqual([[v.whole, "done"]]);
      await v.add("split");
      const third = await runJob(job);
      expect((await outcome(third)).find(([p]) => p === v.whole)).toEqual([v.whole, "failed"]);
    } else {
      expect(await outcome(await runJob(job))).toEqual([[v.whole, "done"]]);
      await v.add("split");
      // The whole form's entry stores its key alone: it is settled and wins; the split one fails.
      expect(await outcome(await runJob(job))).toEqual([[v.split, "failed"]]);
      await v.remove("whole");
      expect(await outcome(await runJob(job))).toEqual([[v.split, "done"]]);
      await v.add("whole");
      const fourth = await runJob(job);
      expect((await outcome(fourth)).find(([p]) => p === v.whole)).toEqual([v.whole, "failed"]);
    }
    // Two entries name P: by path split < whole; by row id as the order says.
    expect(await entriesAt(job, P)).toEqual([v.split, v.whole]);
    expect(await entriesAt(job, P, "rowid")).toEqual(order === "natural" ? [v.split, v.whole] : [v.whole, v.split]);
    expect(await bytesAtP(dst)).toEqual(NAME_BYTES);

    await updateJob(job, { mirror: true });
    await v.remove("whole");
    await v.remove("split");
    if (page !== undefined) __testing.mirrorPlanPage = page;
    const consistent = async () => {
      const there = (await bytesAtP(dst)) !== null;
      const entries = await entriesAt(job, P);
      expect(entries, "never a file without an entry, nor an entry without its file").toHaveLength(there ? 1 : 0);
      return there;
    };

    const d1 = await runJob(job);
    expectNoApproval(d1);
    const there = await consistent();
    if (order === "natural" && page === 1) {
      // All gone in the first run (review m4): split's page first, skipped and its entry removed
      // (whole sorts after it); then whole's page, no other entry names P any more: deleted.
      expectRun(d1, { status: "succeeded", filesFailed: 0, filesDeleted: 1, filesUnchanged: OTHERS.length });
      expect((await itemsOf(d1.runId)).map((i) => [i.path, i.action, i.status, i.error]).sort()).toEqual(
        [
          [v.split, "delete", "skipped", NOT_DELETED_SHARED],
          [v.whole, "delete", "done", null],
        ].sort(),
      );
      expect(there).toBe(false);
      expect(await bytesAtP(dst)).toBeNull();
      expect(await entriesAt(job, P)).toEqual([]);
      expect(await dst.files("restored")).toEqual([...OTHERS].sort());
      return;
    }
    expectRun(d1, { status: "succeeded", filesFailed: 0, filesDeleted: 0, filesUnchanged: OTHERS.length });
    // Read from the rule: both delete items skipped; the entry that sorts last (whole) stays with P.
    expect((await itemsOf(d1.runId)).map((i) => [i.path, i.action, i.status, i.error]).sort()).toEqual(
      [
        [v.split, "delete", "skipped", NOT_DELETED_SHARED],
        [v.whole, "delete", "skipped", NOT_DELETED_SHARED],
      ].sort(),
    );
    expect(there).toBe(true);
    expect(await entriesAt(job, P)).toEqual([v.whole]);

    const d2 = await runJob(job);
    expectRun(d2, { status: "succeeded", filesFailed: 0, filesDeleted: 1, filesUnchanged: OTHERS.length });
    expectNoApproval(d2);
    expect((await itemsOf(d2.runId)).map((i) => [i.path, i.action, i.status])).toEqual([[v.whole, "delete", "done"]]);
    expect(await consistent()).toBe(false);
    expect(await bytesAtP(dst)).toBeNull();
    expect(await entriesAt(job, P)).toEqual([]);
    // The other files are untouched.
    expect(await dst.files("restored")).toEqual([...OTHERS].sort());
  }

  it("(a) both forms removed in one run, mirror on, two entries naming P (the smaller path with the lower row id): within two runs P and both entries are gone, never a file without an entry, no approval", async () => {
    await bothGone("natural");
  });

  it("(a) Task 3b review m3: the same with the larger path holding the lower row id, at a plan page of 1", async () => {
    await bothGone("reversed", 1);
  });

  it("(a) review m4: the smaller path with the lower row id at a plan page of 1: all gone in the first run (filesDeleted 1, P and both entries gone), no approval", async () => {
    await bothGone("natural", 1);
  });
});

// ================================================================================== Step 2b

describe("Step 2b: the D1 rows Task 3b adds", LONG, () => {
  const written = (t: unknown): number => {
    const m = typeof t === "string" ? /(?:^|;)d1\.written=(\d+)(?:;|$)/.exec(t) : null;
    return m === null ? 0 : Number(m[1]);
  };

  /** Runs the job; answers the run and the rows its timed steps wrote (the meter: d1.written). */
  async function metered(jobId: string): Promise<{ f: Finished; rows: number }> {
    const byName = new Map<string, unknown>();
    __testing.onStepCost = (name, _cost, result) => {
      byName.set(name, result.t);
    };
    const f = await runJob(jobId);
    __testing.onStepCost = null;
    // A retried step (its name ends "~<n>") would make the delta wrong: fail with that reason instead.
    expect([...byName.keys()].filter((name) => name.includes("~")), "retried steps").toEqual([]);
    const rows = [...byName].filter(([name]) => TIMED_STEP.test(name)).reduce((n, [, t]) => n + written(t), 0);
    return { f, rows };
  }

  it("a first run of 10 new files with encrypted names to S3 writes 20 rows more than the same files with plain names (one key per item and per entry); a second run writes the mark alone per file", async () => {
    const plain = await s3Side("rows-plain");
    const ten = Array.from({ length: 10 }, (_, i) => `f-${i}.txt`);
    for (const [i, rel] of ten.entries()) await plain.put(`in/${rel}`, testBytes(200 + i, 7500 + i));
    const vault = await s3Side("rows-vault");
    const enc = await createJob({ srcRemoteId: plain.id, srcPath: "in", dstRemoteId: vault.id, dstPath: "vault", transform: "encrypt", encryptNames: true });
    expectRun(await runJob(enc), { status: "succeeded", filesDone: 10 });
    const names = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: (await s3Side("rows-names")).id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: true,
    });
    const plainNames = await createJob({
      srcRemoteId: vault.id,
      srcPath: "vault",
      dstRemoteId: (await s3Side("rows-plain-names")).id,
      dstPath: "restored",
      transform: "decrypt",
      encryptNames: false,
    });

    const a1 = await metered(names);
    const b1 = await metered(plainNames);
    expectRun(a1.f, { status: "succeeded", filesDone: 10, filesFailed: 0 });
    expectRun(b1.f, { status: "succeeded", filesDone: 10, filesFailed: 0 });
    const keyed = async (table: "run_items" | "index_entries", where: string, id: string) =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where} = ? AND fold IS NOT NULL`).bind(id).first<{ n: number }>())?.n;
    expect(await keyed("run_items", "run_id", a1.f.runId)).toBe(10);
    expect(await keyed("index_entries", "job_id", names)).toBe(10);
    expect(await keyed("run_items", "run_id", b1.f.runId)).toBe(0);
    expect(await keyed("index_entries", "job_id", plainNames)).toBe(0);
    expect(b1.rows).toBeGreaterThan(0);
    expect(a1.rows - b1.rows).toBe(20);

    const a2 = await metered(names);
    const b2 = await metered(plainNames);
    for (const r of [a2, b2]) {
      expectRun(r.f, { status: "succeeded", filesUnchanged: 10, filesDone: 0, filesFailed: 0 });
      expect(await itemsOf(r.f.runId)).toEqual([]);
    }
    expect(a2.rows).toBe(b2.rows);
  });
});
