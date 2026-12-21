// Whole-file transfers between the routed fakes over the Worker's real outbound fetch (the only
// path that proves streamed bodies get a Content-Length): encrypt S3 → WebDAV through a temp
// name and MOVE, decrypt back to plain S3 (written directly), plain copies, and the failure
// modes. The fakes are singletons shared by every test file, so this file only uses the bucket
// "t11-xfer" and the folder "/dav/t11-xfer/", each test under its own fresh prefix.
//
// Cases where the request body itself fails mid-upload (tampered ciphertext, a source that
// grows) write to private fake instances in this isolate instead: workerd logs an "uncaught"
// Network connection lost for an errored outbound request body even when the fetch rejection
// is handled, which would only add noise. The fake still proves that no object is stored.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  ciphertextSize,
  createDecryptStream,
  deriveSubkeys,
  encryptFile,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  DESTINATION_FULL,
  DESTINATION_GONE,
  DESTINATION_TWINS,
  DOCUMENTED_MESSAGES,
  IN_THE_WAY,
  NAME_CHARACTER_REFUSED,
  OVER_REQUEST_LIMIT,
  SIZE_DIFFERS_AFTER_UPLOAD,
  SOURCE_NAME_NOT_UTF8,
  TOO_LARGE_FOR_DESTINATION,
  TOO_LARGE_FOR_SERVER,
  accessDenied,
  providerError,
  stillFailing,
  wholeFileTooSlow,
} from "../../../shared/item-messages.js";
import { getEntry, upsertEntry, upsertEntryStmt } from "../../../src/db/index-entries.js";
import { listItems, updateItem, upsertScanned, type RunItem } from "../../../src/db/items.js";
import type { Transform } from "../../../src/db/jobs.js";
import { setStatus, type Run } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { DbError } from "../../../src/engine/errors.js";
import { joinRel, pathMapper } from "../../../src/engine/paths.js";
import { planStep } from "../../../src/engine/plan.js";
import { scanStep } from "../../../src/engine/scan.js";
import { STEP_TOO_SLOW_CODE, tempPathFor } from "../../../src/engine/streams.js";
import { withStepTiming } from "../../../src/engine/timing.js";
import { failItem, partThresholdBytes } from "../../../src/engine/transfer-parts.js";
import {
  ItemFailure,
  PLACED_SIZE_DIFFERS,
  SLOW_TRIES,
  SOURCE_MISSING,
  adoptsSize,
  claimedEntryStmt,
  classify,
  recordedOutcome,
  transferWhole,
  type State,
  type TransferCtx,
} from "../../../src/engine/transfer-whole.js";
import { MAX_VERSION_COPY_BYTES, VERSION_KEEP_FAILED, VERSION_TOO_LARGE, versionPathFor } from "../../../src/engine/versions.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";
import { createFakeWebdav } from "../../fakes/fake-webdav.js";
import type { FakeServer } from "../../fakes/common.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { markSide, sideOf, sided } from "../../../src/providers/side.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import {
  AuthExpired,
  CONNECT_FATAL_CODES,
  Fatal,
  connectFatal,
  isConnectFatal,
  NotFound,
  RateLimited,
  Transient,
  type Capabilities,
  type Entry,
  type Provider,
} from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { MIN_PART_SIZE_MIB } from "../../../src/api/jobs.js";
import {
  adapterCapabilities,
  cleanUpSftp,
  closeSftpProviders,
  jobFixture,
  newRun,
  privateDropbox,
  privatePcloud,
  privateSftp,
  reload,
  storedJob,
} from "./helpers.js";

const MiB = 1024 * 1024;
const BUCKET = "t11-xfer";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const DAV_ROOT = "/dav/t11-xfer/";
const noSleep = { sleep: async () => {} };
const RECONNECT_DST = "authentication failed on destination — reconnect the remote";
const RECONNECT_SRC = "authentication failed on source — reconnect the remote";

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

type Send = (r: Request) => Promise<Response>;
/** Over the Worker's outbound fetch, to the routed singletons. */
const outbound: Send = (r) => fetch(r);

async function control(origin: string, name: string, body: unknown, send: Send = outbound): Promise<void> {
  const r = await send(
    new Request(`${origin}/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
  const status = r.status;
  await r.body?.cancel();
  expect(status).toBe(204);
}

/** A private fake's `handle` as the adapter's fetch. */
const fetchOf = (fake: FakeServer) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;

afterEach(async () => {
  vi.restoreAllMocks();
  await closeSftpProviders();
});

afterAll(async () => {
  await control(S3, "__reset", { pathPrefix: `/${BUCKET}/` });
  await control(DAV, "__reset", { pathPrefix: DAV_ROOT });
  await cleanUpSftp();
});

function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Deterministic pseudo-random bytes (xorshift32). */
function testBytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

function streamOfPieces(...pieces: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(p.slice());
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** SHA-256 hex: comparing megabytes with toEqual is slow, and a digest is a readable diff. */
async function digest(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${bytes.length}:${[...d].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function encrypted(subkeys: Subkeys, plain: Uint8Array): Promise<Uint8Array> {
  const plan = await prepareFile(subkeys, { plaintextSize: plain.length });
  return collect(streamOf(plain).pipeThrough(encryptFile(plan)));
}

async function decrypted(subkeys: Subkeys, ciphertext: Uint8Array): Promise<Uint8Array> {
  const d = createDecryptStream(subkeys);
  const out = await collect(streamOf(ciphertext).pipeThrough(d));
  await d.done;
  return out;
}

interface Side {
  provider: Provider;
  /** The remote's type (TransferCtx `dstType` when it is the destination). */
  type: RemoteType;
  /** Creates or replaces `rel` (relative to the remote root) out of band. */
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Arms `count` faults for `method` requests at or under `rel`. */
  fault(method: string, rel: string, status: number, count?: number): Promise<void>;
  /** Names (relative to the remote root) directly in `dir`; [] when `dir` does not exist. */
  names(dir: string): Promise<string[]>;
}

function side(provider: Provider, origin: string, controlPath: (rel: string) => string, send: Send): Side {
  return {
    provider,
    type: origin === DAV ? "webdav" : "s3",
    put: (rel, bytes) => control(origin, "__mutate", { path: controlPath(rel), bytes: b64(bytes) }, send),
    fault: (method, rel, status, count = 1) =>
      control(origin, "__fault", { method, pathPrefix: controlPath(rel), status, count }, send),
    names: async (dir) => {
      try {
        return (await provider.list(dir)).entries.map((e) => e.path);
      } catch (e) {
        if (e instanceof NotFound) return [];
        throw e;
      }
    },
  };
}

/** An S3 remote under a fresh prefix of the routed fake, or of a private fake. */
function s3Side(opts: { private?: boolean } = {}): Side {
  const prefix = unique("s3");
  const fake = opts.private ? createFakeS3() : null;
  const provider = createS3Provider(
    {
      endpoint: S3,
      region: "us-east-1",
      bucket: BUCKET,
      accessKeyId: "t11-AK",
      secretAccessKey: "t11-SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
    },
    fake ? { fetch: fetchOf(fake), retry: noSleep } : { retry: noSleep },
  );
  return side(provider, S3, (rel) => `/${BUCKET}/${prefix}/${rel}`, fake ? (r) => fake.handle(r) : outbound);
}

/** A WebDAV remote in a fresh folder of the routed fake, or of a private fake. */
async function davSide(opts: { private?: boolean } = {}): Promise<Side> {
  const root = unique("dav");
  const creds = { username: "user", password: "pass" };
  const fake = opts.private ? createFakeWebdav() : null;
  const deps = fake ? { fetch: fetchOf(fake), retry: noSleep } : { retry: noSleep };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, deps).mkdirs(`t11-xfer/${root}`);
  const provider = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, deps);
  return side(provider, DAV, (rel) => `${DAV_ROOT}${root}/${rel}`, fake ? (r) => fake.handle(r) : outbound);
}

/** A destination of `kind`, on a private fake when the request body is expected to fail. */
const dstOf = (kind: "s3" | "dav", opts: { private?: boolean } = {}) => (kind === "dav" ? davSide(opts) : s3Side(opts));

/**
 * `p` with some methods replaced; every other member is `p`'s own, bound to it. A wrapper that
 * replaces `read` or `stat` and not `readWithEntry` has no `readWithEntry` (plan 2026-11-23 Task
 * 5): the engine would otherwise read through it past the replaced methods.
 */
function wrap(p: Provider, overrides: Partial<Record<keyof Provider, unknown>>): Provider {
  const hides = (Object.hasOwn(overrides, "read") || Object.hasOwn(overrides, "stat")) && !Object.hasOwn(overrides, "readWithEntry");
  return new Proxy(p, {
    get(target, key) {
      if (key === "readWithEntry" && hides) return undefined;
      if (Object.hasOwn(overrides, key)) return overrides[key as keyof Provider];
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

/** `p`, recording the name of every method called on it. */
function recording(p: Provider): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, calls };
}

/** A source that stats as scanned but whose read yields the scanned 4096 bytes, then one more. */
function growingSource(src: Provider): Provider {
  const longer = testBytes(4097, 25);
  return wrap(src, { read: async () => streamOfPieces(longer.subarray(0, 4096), longer.subarray(4096)) });
}

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

async function itemOf(runId: string, path: string): Promise<RunItem> {
  const { items } = await listItems(env.DB, runId, { limit: 1000 });
  const item = items.find((i) => i.path === path);
  expect(item).toBeDefined();
  return item!;
}

async function setup(opts: {
  transform: Transform;
  src: Pick<Side, "provider">;
  dst: Pick<Side, "provider" | "type">;
  encryptNames?: boolean;
  subkeys?: Subkeys;
}) {
  const job = await storedJob({
    transform: opts.transform,
    srcPath: "in",
    dstPath: "out",
    encryptNames: opts.encryptNames ?? false,
  });
  const run = await newRun(job.id);
  const keys = await getAppKeys(env);
  const subkeys = opts.subkeys ?? keys.subkeys;
  const mapper = await pathMapper(job, subkeys);
  const ctx: TransferCtx = {
    db: env.DB,
    run,
    job,
    src: opts.src.provider,
    dst: opts.dst.provider,
    subkeys,
    sessionKey: keys.sessionKey,
    mapper,
    dstType: opts.dst.type,
  };
  /** Records `rel` (relative to the job's source folder) as the scan would, planned as a copy. */
  const scanned = async (rel: string): Promise<RunItem> => {
    const full = joinRel(job.srcPath, rel);
    const listed = (await opts.src.provider.list(parentOf(full))).entries.find((e) => e.path === full);
    expect(listed).toBeDefined();
    await upsertScanned(env.DB, run.id, [{ ...listed!, path: rel }]);
    const dstPath = joinRel(job.dstPath, await mapper.toDst(rel));
    expect(await updateItem(env.DB, run.id, rel, { action: "copy", dstPath })).toBe(true);
    return itemOf(run.id, rel);
  };
  return { job, run, ctx, subkeys, scanned };
}

describe("transferWhole: encrypt, decrypt and plain copies", () => {
  it("encrypts a 3 MiB+5 file from S3 to WebDAV through a temp name, recording the scan snapshot", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst, encryptNames: true });
    const plain = testBytes(3 * MiB + 5, 11);
    await src.put("in/docs/report.pdf", plain);
    const item = await scanned("docs/report.pdf");
    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);

    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });

    const dstPath = item.dstPath!;
    expect(dstPath).not.toContain("report.pdf");
    expect((await dst.provider.stat(dstPath))?.size).toBe(size);
    const ciphertext = await collect(await dst.provider.read(dstPath));
    expect(await digest(await decrypted(subkeys, ciphertext))).toBe(await digest(plain));
    expect(await dst.names(parentOf(dstPath))).toEqual([dstPath]); // no .ecs-tmp- left behind

    const after = await itemOf(run.id, item.path);
    expect(after).toMatchObject({ status: "done", error: null });
    expect(await getEntry(env.DB, job.id, item.path)).toEqual({
      jobId: job.id,
      path: item.path,
      size: item.size,
      mtime: item.mtime,
      validator: item.validator,
      dstPath,
      dstSize: size,
      lastRunId: run.id,
      keyId: subkeys.fingerprint,
      // Migration 0019: a copied entry is not marked by any run.
      seenRunId: null,
    });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length, filesFailed: 0 });

    // A retried step that runs the item again gets the recorded outcome, with no I/O at all.
    const s = recording(src.provider);
    const d = recording(dst.provider);
    expect(await transferWhole({ ...ctx, src: s.provider, dst: d.provider }, item)).toEqual({
      status: "done",
      bytes: plain.length,
      dstSize: size,
    });
    expect([...s.calls, ...d.calls]).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
  });

  it("decrypts back from WebDAV to a plain S3 prefix, byte for byte", async () => {
    const s3 = s3Side();
    const dav = await davSide();
    const plain = testBytes(3 * MiB + 5, 12);
    await s3.put("in/a b/photo.jpg", plain);

    const enc = await setup({ transform: "encrypt", src: s3, dst: dav, encryptNames: true });
    const encItem = await enc.scanned("a b/photo.jpg");
    expect(await transferWhole(enc.ctx, encItem)).toMatchObject({ status: "done" });

    // The decrypt job reads the encrypted tree (now under "out") and writes plaintext to "back".
    const job = await storedJob({ transform: "decrypt", srcPath: "out", dstPath: "back", encryptNames: true });
    const run = await newRun(job.id);
    const mapper = await pathMapper(job, enc.subkeys);
    const ctx: TransferCtx = { ...enc.ctx, run, job, src: dav.provider, dst: s3.provider, mapper };
    const rel = encItem.dstPath!.slice("out/".length);
    const listed = (await dav.provider.list(parentOf(encItem.dstPath!))).entries[0]!;
    await upsertScanned(env.DB, run.id, [{ ...listed, path: rel }]);
    expect(await updateItem(env.DB, run.id, rel, { action: "copy", dstPath: joinRel("back", await mapper.toDst(rel)) })).toBe(true);
    const item = await itemOf(run.id, rel);
    expect(item.dstPath).toBe("back/a b/photo.jpg");

    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: item.size, dstSize: plain.length });
    expect(await digest(await collect(await s3.provider.read("back/a b/photo.jpg")))).toBe(await digest(plain));
    expect(await s3.names("back/a b")).toEqual(["back/a b/photo.jpg"]);
    expect(await getEntry(env.DB, job.id, rel)).toMatchObject({ size: item.size, mtime: item.mtime, dstSize: plain.length });
  });

  it("copies a 0-byte file as is", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/empty.txt", new Uint8Array(0));
    const item = await scanned("empty.txt");
    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: 0, dstSize: 0 });
    expect(await dst.provider.stat("out/empty.txt")).toMatchObject({ size: 0, isDir: false });
    expect(await dst.names("out")).toEqual(["out/empty.txt"]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: 0 });
  });

  it("copies a file as is from S3 to S3, writing the destination directly", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(70_001, 13);
    await src.put("in/x/data.bin", bytes);
    const item = await scanned("x/data.bin");
    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: bytes.length, dstSize: bytes.length });
    expect(await digest(await collect(await dst.provider.read("out/x/data.bin")))).toBe(await digest(bytes));
    expect(await dst.names("out/x")).toEqual(["out/x/data.bin"]);
  });
});

describe("transferWhole: concurrent attempts on one item (exactly-once counting)", () => {
  it("two attempts that both copied the item count it once: files_done 1, its bytes once", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(4321, 14);
    await src.put("in/twice.bin", bytes);
    const item = await scanned("twice.bin");
    // Both attempts get past their "already recorded?" check before either records anything:
    // each holds its destination write until the other has reached its own.
    let arrived = 0;
    let release!: () => void;
    const bothWriting = new Promise<void>((resolve) => (release = resolve));
    const held = wrap(dst.provider, {
      write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
        if (++arrived === 2) release();
        await bothWriting;
        return dst.provider.write(path, body, size);
      },
    });
    const outcomes = await Promise.all([transferWhole({ ...ctx, dst: held }, item), transferWhole({ ...ctx, dst: held }, item)]);
    expect(arrived).toBe(2);
    expect(outcomes.map((o) => o.status)).toEqual(["done", "done"]);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "done" });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: bytes.length, filesFailed: 0 });
  });

  it("a failure recorded by one attempt after the other finished the item is not counted", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/late.bin", testBytes(100, 15));
    const item = await scanned("late.bin");
    // Both attempts reach their write before either records anything. Which attempt fails is
    // fixed by its own provider, not by the order the writes arrive in: under load the second
    // attempt's stat and read can finish first, and a role picked by arrival order then made the
    // first attempt wait for its own outcome (the test hung until its timeout).
    let arrived = 0;
    let release!: () => void;
    const bothWriting = new Promise<void>((resolve) => (release = resolve));
    let firstDone!: Promise<unknown>;
    const held = (fails: boolean) =>
      wrap(dst.provider, {
        write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
          if (++arrived === 2) release();
          await bothWriting;
          if (fails) {
            await firstDone; // fails only once the other attempt recorded the item done
            await body.cancel();
            throw new NotFound("S3 PutObject: 404");
          }
          return dst.provider.write(path, body, size);
        },
      });
    const first = transferWhole({ ...ctx, dst: held(false) }, item);
    firstDone = first;
    const second = transferWhole({ ...ctx, dst: held(true) }, item);
    expect((await first).status).toBe("done");
    expect((await second).status).toBe("failed"); // its own outcome; the row is authoritative
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "done", error: null });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
  });
});

describe("transferWhole: the source changed after the scan (Review Focus 1)", () => {
  for (const [label, dstKind] of [
    ["WebDAV", "dav"],
    ["S3", "s3"],
  ] as const) {
    it(`fails source_changed and writes nothing to ${label} when the bytes changed (same size)`, async () => {
      const src = s3Side();
      const dst = await dstOf(dstKind);
      const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
      await src.put("in/f.bin", testBytes(5000, 21));
      const item = await scanned("f.bin");
      await src.put("in/f.bin", testBytes(5000, 22)); // same size, new content, new ETag and mtime

      expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: "source_changed" });
      expect(await dst.provider.stat("out/f.bin")).toBeNull();
      expect(await dst.names("out")).toEqual([]);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "source_changed" });
      expect(await getEntry(env.DB, job.id, item.path)).toBeNull(); // the next run copies it again
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });
    });
  }

  it("fails source_changed when the size changed", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/g.bin", testBytes(100, 23));
    const item = await scanned("g.bin");
    await src.put("in/g.bin", testBytes(101, 23));
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: "source_changed" });
    expect(await dst.names("out")).toEqual([]);
  });

  it("fails source_changed when only the modification time moved (WebDAV source, no validator)", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/h.bin", testBytes(64, 24));
    const item = await scanned("h.bin");
    expect(item.validator).toBeNull();
    await src.put("in/h.bin", testBytes(64, 24)); // identical bytes, Last-Modified moves on
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: "source_changed" });
    expect(await dst.provider.stat("out/h.bin")).toBeNull();
  });

  for (const [label, dstKind] of [
    ["WebDAV", "dav"],
    ["S3", "s3"],
  ] as const) {
    it(`fails source_changed and writes nothing to ${label} when the source yields more bytes than scanned`, async () => {
      const src = s3Side();
      const dst = await dstOf(dstKind, { private: true });
      const { ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put("in/grow.bin", testBytes(4096, 25));
      const item = await scanned("grow.bin");
      // Stat still matches, but the read returns a longer file (it grew between HEAD and GET).
      const growing = growingSource(src.provider);
      expect(await transferWhole({ ...ctx, src: growing }, item)).toEqual({ status: "failed", error: "source_changed" });
      expect(await dst.provider.stat("out/grow.bin")).toBeNull();
      expect(await dst.names("out")).toEqual([]);
    });
  }

  it("never lets a destination that commits on Content-Length store a source that then grows", async () => {
    // Like a real S3: the object is stored once Content-Length bytes arrived, without waiting for
    // the body to close. Only holdBack (withholding the last piece until the source ended at
    // exactly its scanned size) keeps the overflow from being noticed too late.
    const committed = new Map<string, number>();
    const eager = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method !== "PUT" || req.body === null) return new Response(null, { status: 501 });
      const want = Number(req.headers.get("content-length"));
      const reader = req.body.getReader();
      let got = 0;
      while (got < want) {
        const { done, value } = await reader.read();
        if (done) break;
        got += value.length;
      }
      reader.releaseLock();
      if (got < want) throw new TypeError("connection lost mid-body");
      committed.set(new URL(req.url).pathname, got);
      return new Response(null, { status: 200, headers: { etag: '"stored"' } });
    }) as typeof fetch;
    const dstProvider = createS3Provider(
      {
        endpoint: S3,
        region: "us-east-1",
        bucket: BUCKET,
        accessKeyId: "t11-AK",
        secretAccessKey: "t11-SK",
        pathStyle: true,
        prefix: unique("eager"),
        fixedPartSize: true,
      },
      { fetch: eager, retry: noSleep },
    );
    const src = s3Side();
    const dst: Side = { ...s3Side(), provider: dstProvider };
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/grow.bin", testBytes(4096, 25));
    const item = await scanned("grow.bin");
    expect(await transferWhole({ ...ctx, src: growingSource(src.provider) }, item)).toEqual({
      status: "failed",
      error: "source_changed",
    });
    expect([...committed.keys()]).toEqual([]);
  });

  describe("modification times are compared to the second (listings may carry milliseconds, HEAD does not)", () => {
    for (const [label, offset, expected] of [
      ["123 ms later in the snapshot → still the same file", 123, { status: "done" }],
      ["a whole second later in the snapshot → changed", 1000, { status: "failed", error: "source_changed" }],
      ["no snapshot mtime → only size and validator count", null, { status: "done" }],
    ] as const) {
      it(label, async () => {
        const src = s3Side();
        const dst = s3Side();
        const { ctx, scanned } = await setup({ transform: "plain", src, dst });
        await src.put("in/t.bin", testBytes(300, 27));
        const listed = await scanned("t.bin");
        expect(listed.mtime! % 1000).toBe(0); // the fake lists whole seconds, like HEAD
        const mtime = offset === null ? null : listed.mtime! + offset;
        expect(await updateItem(env.DB, listed.runId, listed.path, { mtime })).toBe(true);
        const item = { ...listed, mtime };
        expect(await transferWhole(ctx, item)).toMatchObject(expected);
      });
    }
  });

  it("fails source_missing when the source is gone", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/gone.bin", testBytes(10, 26));
    const item = await scanned("gone.bin");
    await src.provider.delete("in/gone.bin");
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: "source_missing" });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "source_missing" });
  });
});

/**
 * `p` as a source whose sizes are settled at transfer time (an exported Google document, D19):
 * with `flag`, every file it lists and stats carries `sizeMayDiffer`; `listed()` (when given) is
 * the size its listing reports instead of the real one, which only `stat` returns.
 */
function settling(p: Provider, opts: { flag: boolean; listed?: () => number }): Provider {
  const mark = (e: Entry): Entry => (e.isDir || !opts.flag ? e : { ...e, sizeMayDiffer: true });
  return wrap(p, {
    list: async (dir: string, cursor?: string) => {
      const page = await p.list(dir, cursor);
      const entries = page.entries.map((e) => mark(e.isDir || opts.listed === undefined ? e : { ...e, size: opts.listed() }));
      return { ...page, entries };
    },
    stat: async (path: string) => {
      const e = await p.stat(path);
      return e === null ? null : mark(e);
    },
  });
}

describe("transferWhole: a size settled at transfer time (Plan 3C D19)", () => {
  it("transferWhole adopts the stat's size for a sizeMayDiffer entry without validators; the index entry holds the new size and the next run skips", async () => {
    const src = await davSide();
    const dst = s3Side();
    const bytes = testBytes(5000, 61);
    await src.put("in/Report.docx", bytes);
    // The listing has an estimate of 4000 bytes (a cached export size); the stat settles it at 5000.
    let listed = 4000;
    const source = settling(src.provider, { flag: true, listed: () => listed });
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src: { ...src, provider: source }, dst });
    const item = await scanned("Report.docx");
    expect(item).toMatchObject({ size: 4000, validator: null });
    expect(item.mtime).not.toBeNull();
    // As the scan counted it.
    await env.DB.prepare("UPDATE runs SET files_total = 1, bytes_total = 4000 WHERE id = ?").bind(run.id).run();

    const dstSize = ciphertextSize(5000, DEFAULT_CHUNK_SIZE);
    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: 5000, dstSize });
    expect(await decrypted(subkeys, await collect(await dst.provider.read("out/Report.docx")))).toEqual(bytes);
    expect(await getEntry(env.DB, job.id, "Report.docx")).toMatchObject({ size: 5000, dstSize, validator: null, mtime: item.mtime });
    expect(await itemOf(run.id, "Report.docx")).toMatchObject({ status: "done", size: 5000, error: null });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0, bytesDone: 5000, bytesTotal: 5000 });

    // The next run lists the settled size (the cache holds it now): the plan skips the file.
    listed = 5000;
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
    const next = await newRun(job.id);
    for (let i = 0; !(await scanStep(env.DB, next, job, source, { maxEntries: 100 })).done; i++) expect(i).toBeLessThan(10);
    for (let i = 0; !(await planStep(env.DB, next, job, ctx.mapper, dst.provider, { maxItems: 100 }, subkeys, ctx.dstType)).done; i++) {
      expect(i).toBeLessThan(10);
    }
    expect(await itemOf(next.id, "Report.docx")).toMatchObject({ action: "skip", status: "skipped" });
  });

  it("a size difference on an entry without the flag, or with a validator, is still source_changed", async () => {
    const cases = [
      // No flag (WebDAV: no validator either).
      { label: "no flag", side: async () => davSide(), flag: false },
      // Flagged, but the source has a strong validator (S3 ETag).
      { label: "a validator", side: async () => s3Side(), flag: true },
    ];
    for (const c of cases) {
      const src = await c.side();
      const dst = s3Side();
      await src.put("in/f.docx", testBytes(5000, 62));
      const source = settling(src.provider, { flag: c.flag, listed: () => 4000 });
      const { run, ctx, scanned } = await setup({ transform: "plain", src: { ...src, provider: source }, dst });
      const item = await scanned("f.docx");
      expect(item.size, c.label).toBe(4000);
      expect(await transferWhole(ctx, item), c.label).toEqual({ status: "failed", error: "source_changed" });
      expect(await dst.names("out"), c.label).toEqual([]);
      expect(await reload(run), c.label).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });
    }
  });

  it("a flagged entry whose modification time moved is still source_changed, whatever its size", async () => {
    const src = await davSide();
    const dst = s3Side();
    await src.put("in/g.docx", testBytes(300, 63));
    const source = settling(src.provider, { flag: true, listed: () => 200 });
    const { ctx, scanned } = await setup({ transform: "plain", src: { ...src, provider: source }, dst });
    const item = await scanned("g.docx");
    await src.put("in/g.docx", testBytes(300, 63)); // identical bytes, Last-Modified moves on
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: "source_changed" });
    expect(await dst.names("out")).toEqual([]);
  });

  it("adoptsSize: only the flag, no validator on either side, a known and matching mtime, and a different size", () => {
    const item = { size: 10, mtime: 5_000, validator: null } as RunItem;
    const now: Entry = { path: "p", size: 12, mtime: 5_400, isDir: false, validator: null, sizeMayDiffer: true };
    expect(adoptsSize(item, now)).toBe(true);
    expect(adoptsSize(item, { ...now, size: 10 })).toBe(false); // nothing to adopt
    const unflagged: Entry = { path: "p", size: 12, mtime: 5_400, isDir: false, validator: null };
    expect(adoptsSize(item, unflagged)).toBe(false);
    expect(adoptsSize(item, { ...now, validator: "v" })).toBe(false);
    expect(adoptsSize({ ...item, validator: "v" }, now)).toBe(false);
    expect(adoptsSize({ ...item, mtime: null }, now)).toBe(false);
    expect(adoptsSize(item, { ...now, mtime: 6_000 })).toBe(false);
    expect(adoptsSize(item, { ...now, mtime: null })).toBe(false);
  });
});

describe("transferWhole: a destination whose move answers the placed file (the pCloud plan of 2026-11-29, 10.5, R24)", { timeout: 60_000 }, () => {
  /** `dst` with `moveWithEntry`: the move itself, then `answer(to)` as what it proved. */
  const withEntry = (dst: Provider, answer: (to: string) => Entry | null) =>
    wrap(dst, {
      moveWithEntry: async (from: string, to: string) => {
        await dst.move(from, to);
        return answer(to);
      },
    });
  const fileEntry = (path: string, size: number): Entry => ({ path, size, mtime: 1_700_000_000_000, isDir: false, validator: "pc:1" });
  /** The calls from the move on: what placing the file asked of the destination after the upload. */
  const afterMove = (calls: string[]) => calls.slice(calls.findIndex((c) => c === "move" || c === "moveWithEntry"));

  it("an entry of the body's size: the item is done and no stat of the placed file is asked", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/e.bin", testBytes(3000, 61));
    const item = await scanned("e.bin");
    const { provider, calls } = recording(withEntry(dst.provider, (to) => fileEntry(to, 3000)));
    expect(await transferWhole({ ...ctx, dst: provider }, item)).toEqual({ status: "done", bytes: 3000, dstSize: 3000 });
    expect(afterMove(calls)).toEqual(["moveWithEntry"]);
    expect(await digest(await collect(await dst.provider.read("out/e.bin")))).toBe(await digest(testBytes(3000, 61)));
  });

  it("null: one stat, as without the method; the item is done", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/n.bin", testBytes(3000, 62));
    const item = await scanned("n.bin");
    const { provider, calls } = recording(withEntry(dst.provider, () => null));
    expect(await transferWhole({ ...ctx, dst: provider }, item)).toMatchObject({ status: "done" });
    expect(afterMove(calls)).toEqual(["moveWithEntry", "stat"]);
  });

  it("an entry of another size, or a folder: the item fails SIZE_DIFFERS_AFTER_UPLOAD and no stat is asked", async () => {
    for (const [label, answer] of [
      ["size", (to: string) => fileEntry(to, 2999)],
      ["folder", (to: string): Entry => ({ path: to, size: 3000, mtime: null, isDir: true, validator: null })],
    ] as const) {
      const src = s3Side();
      const dst = await davSide();
      const { ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put(`in/${label}.bin`, testBytes(3000, 63));
      const item = await scanned(`${label}.bin`);
      const { provider, calls } = recording(withEntry(dst.provider, answer));
      expect(await transferWhole({ ...ctx, dst: provider }, item), label).toEqual({ status: "failed", error: SIZE_DIFFERS_AFTER_UPLOAD });
      expect(afterMove(calls), label).toEqual(["moveWithEntry"]);
    }
  });

  it("a destination without the method: the calls of today, a move and then a stat", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/t.bin", testBytes(3000, 64));
    const item = await scanned("t.bin");
    const { provider, calls } = recording(dst.provider);
    expect(provider.moveWithEntry).toBeUndefined();
    expect(await transferWhole({ ...ctx, dst: provider }, item)).toMatchObject({ status: "done" });
    expect(afterMove(calls)).toEqual(["move", "stat"]);
  });
});

describe("transferWhole: decrypt failures leave nothing at dst_path", () => {
  for (const [label, dstKind] of [
    ["S3 (written directly)", "s3"],
    ["WebDAV (temp + MOVE)", "dav"],
  ] as const) {
    it(`fails integrity on tampered ciphertext, with no object at dst_path on ${label}`, async () => {
      const src = s3Side();
      const dst = await dstOf(dstKind, { private: true });
      const { run, ctx, subkeys, scanned } = await setup({ transform: "decrypt", src, dst });
      const ciphertext = await encrypted(subkeys, testBytes(3 * MiB + 5, 31));
      ciphertext[96 + DEFAULT_CHUNK_SIZE + 16 + 1000]! ^= 0x01; // inside chunk 1 of 4
      await src.put("in/t.bin", ciphertext);
      const item = await scanned("t.bin");

      const outcome = await transferWhole(ctx, item);
      expect(outcome.status).toBe("failed");
      expect(outcome.status === "failed" && outcome.error).toMatch(/^integrity: /);
      expect(await dst.provider.stat("out/t.bin")).toBeNull();
      expect(await dst.names("out")).toEqual([]);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed" });
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
    });
  }

  it("fails integrity before writing when the ciphertext is longer than its header says", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, subkeys, scanned } = await setup({ transform: "decrypt", src, dst });
    const ciphertext = await encrypted(subkeys, testBytes(2000, 32));
    const longer = new Uint8Array(ciphertext.length + 1);
    longer.set(ciphertext);
    await src.put("in/long.bin", longer);
    const item = await scanned("long.bin");
    const outcome = await transferWhole(ctx, item);
    expect(outcome.status === "failed" && outcome.error).toMatch(/^integrity: /);
    expect(await dst.provider.stat("out/long.bin")).toBeNull();
  });

  it("fails with the wrong-key message for a file encrypted under another master key", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "decrypt", src, dst });
    const other = await deriveSubkeys(new Uint8Array(32).fill(0x7e));
    await src.put("in/k.bin", await encrypted(other, testBytes(500, 33)));
    const item = await scanned("k.bin");
    const outcome = await transferWhole(ctx, item);
    expect(outcome.status === "failed" && outcome.error).toMatch(/^wrong key: /);
    expect(await dst.names("out")).toEqual([]);
  });

  it("fails a source that is not an ECS1 file without writing", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "decrypt", src, dst });
    await src.put("in/plain.txt", new TextEncoder().encode("just some text, not encrypted"));
    const item = await scanned("plain.txt");
    const outcome = await transferWhole(ctx, item);
    expect(outcome.status === "failed" && outcome.error).toMatch(
      /^not restored: not a valid encrypted file \(.+\) — it is cut short or was not made by this app\. Restore an earlier version/,
    );
    expect(await dst.names("out")).toEqual([]);
  });
});

describe("transferWhole: provider failures", { timeout: 60_000 }, () => {
  it("fails with the reconnect message when the destination answers 401, leaving no temp", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/a.bin", testBytes(3000, 41));
    const item = await scanned("a.bin");
    await dst.fault("PUT", "out/", 401);
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: RECONNECT_DST });
    expect(await dst.names("out")).toEqual([]);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: RECONNECT_DST });

    // Called again (a retried step), it returns the recorded failure without any I/O or recount.
    const s = recording(src.provider);
    const d = recording(dst.provider);
    expect(await transferWhole({ ...ctx, src: s.provider, dst: d.provider }, item)).toEqual({
      status: "failed",
      error: RECONNECT_DST,
    });
    expect([...s.calls, ...d.calls]).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 0 });
  });

  it("fails with the reconnect message when an S3 destination (written directly) answers 401", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/s.bin", testBytes(3000, 45));
    const item = await scanned("s.bin");
    await dst.fault("PUT", "out/", 401);
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: RECONNECT_DST });
    expect(await dst.names("out")).toEqual([]);
  });

  it("refuses to MOVE onto a folder at dst_path: item failed, folder kept, temp deleted", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f.bin", testBytes(500, 46));
    const item = await scanned("f.bin");
    await dst.provider.mkdirs("out/f.bin/inside");
    expect(await transferWhole(ctx, item)).toEqual({
      status: "failed",
      error: IN_THE_WAY, // the adapter's Fatal not_a_file
    });
    expect(await dst.names("out")).toEqual(["out/f.bin"]);
    expect(await dst.provider.stat("out/f.bin")).toMatchObject({ isDir: true });
    expect(await dst.names("out/f.bin")).toEqual(["out/f.bin/inside"]);
  });

  it("rethrows a destination 429 as RateLimited, leaving the item for the step retry", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/r.bin", testBytes(3000, 47));
    const item = await scanned("r.bin");
    await dst.fault("PUT", "out/", 429);
    await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(RateLimited);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null });
    expect(await dst.names("out")).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0 });
  });

  it("(M4) a MOVE reported done while an older, shorter file sits at dst_path fails the item SIZE_DIFFERS_AFTER_UPLOAD; no index entry", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/o.bin", testBytes(3000, 48));
    const item = await scanned("o.bin");
    await dst.put("out/o.bin", testBytes(10, 49)); // an older version at the target
    // As a retried MOVE whose first attempt lost the temp would report it: done, nothing moved.
    const lying = wrap(dst.provider, {
      move: async (from: string) => {
        await dst.provider.delete(from);
      },
    });
    expect(await transferWhole({ ...ctx, dst: lying }, item)).toEqual({
      status: "failed",
      error: SIZE_DIFFERS_AFTER_UPLOAD,
    });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed" });
    expect(await getEntry(env.DB, job.id, item.path)).toBeNull();
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
  });

  it("deletes the uploaded temp when the MOVE into place is refused", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/m.bin", testBytes(3000, 44));
    const item = await scanned("m.bin");
    await dst.fault("MOVE", "out/", 401);
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: RECONNECT_DST });
    expect(await dst.names("out")).toEqual([]); // the temp was written, then removed
  });

  it("fails with the reconnect message naming the source when the source answers 401", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/b.bin", testBytes(3000, 42));
    const item = await scanned("b.bin");
    await src.fault("GET", "in/b.bin", 401);
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: RECONNECT_SRC });
    expect(await dst.names("out")).toEqual([]);
  });

  // A destination that answers before reading a large body leaves the body pipeline stalled;
  // abandoning the source then must not surface as an unhandled rejection (workerd reports one
  // when a native FixedLengthStream sits behind a JS TransformStream).
  for (const [transform, status] of [
    ["encrypt", 503],
    ["plain", 429],
  ] as const) {
    it(`rethrows an early ${status} on a 16 MiB ${transform} body without an unhandled rejection`, async () => {
      const src = s3Side();
      const dst = s3Side();
      const { run, ctx, scanned } = await setup({ transform, src, dst });
      await src.put("in/l.bin", testBytes(16 * MiB, 44));
      const item = await scanned("l.bin");
      await dst.fault("PUT", "out/", status);
      await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(status === 503 ? Transient : RateLimited);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null });
      await new Promise((r) => setTimeout(r, 50)); // let any stray rejection surface in this test
      expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    });
  }

  it("a destination error with code HostKeyMismatch, AuthFailed, NoCommonAlgorithm or HostNotAllowed leaves transferWhole as thrown: no item is failed, no counter moves", async () => {
    expect(CONNECT_FATAL_CODES).toEqual(["HostKeyMismatch", "AuthFailed", "NoCommonAlgorithm", "HostNotAllowed"]);
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/k.bin", testBytes(2000, 48));
    const item = await scanned("k.bin");
    // As the SFTP adapter makes them: connectFatal() (a refused login is an AuthExpired).
    const errors = CONNECT_FATAL_CODES.map((code) => connectFatal(code, "sftp connect failed"));
    expect(errors.map((e) => [e.name, e.code, isConnectFatal(e)])).toEqual([
      ["Fatal", "HostKeyMismatch", true],
      ["AuthExpired", "AuthFailed", true],
      ["Fatal", "NoCommonAlgorithm", true],
      ["Fatal", "HostNotAllowed", true],
    ]);
    for (const err of errors) {
      let writes = 0;
      const refusing = wrap(dst.provider, {
        write: async (_path: string, body: ReadableStream<Uint8Array>) => {
          writes++;
          await body.cancel().catch(() => {});
          throw err;
        },
      });
      await expect(transferWhole({ ...ctx, dst: refusing }, item), String(err.code)).rejects.toBe(err);
      expect(writes).toBe(1);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null });
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0, bytesDone: 0 });
    }
    expect(await dst.names("out")).toEqual([]);
    // The connection works again: the same item copies as usual.
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
  });

  it("(fix 1, ruling 3) a server error that only carries a connect-fatal code (an S3 <Code>) fails only the item", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/m.bin", testBytes(2000, 50));
    await src.put("in/n.bin", testBytes(2000, 51));
    const cases = [
      // A 403 is the destination refusing access, whatever code the server put beside it.
      { rel: "m.bin", err: new Fatal("s3 PutObject failed (403)", { status: 403, code: "HostKeyMismatch" }), error: accessDenied("destination") },
      { rel: "n.bin", err: new AuthExpired("s3 PutObject failed (403)", { status: 403, code: "AuthFailed" }), error: accessDenied("destination") },
    ];
    for (const c of cases) {
      expect(isConnectFatal(c.err)).toBe(false);
      const item = await scanned(c.rel);
      const refusing = wrap(dst.provider, {
        write: async (_path: string, body: ReadableStream<Uint8Array>) => {
          await body.cancel().catch(() => {});
          throw c.err;
        },
      });
      expect(await transferWhole({ ...ctx, dst: refusing }, item)).toEqual({ status: "failed", error: c.error });
    }
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 2 });
  });

  it("any other Fatal still fails only the item, as before, with the generic text and its code", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/o.bin", testBytes(2000, 49));
    const item = await scanned("o.bin");
    const refusing = wrap(dst.provider, {
      write: async (_path: string, body: ReadableStream<Uint8Array>) => {
        await body.cancel().catch(() => {});
        throw new Fatal("sftp write failed", { code: "Failure" });
      },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await transferWhole({ ...ctx, dst: refusing }, item)).toEqual({
      status: "failed",
      error: providerError("destination", "Failure"),
    });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: providerError("destination", "Failure") });
    // Unmapped: logged with the run, the side, the class and the code, never the message.
    expect(logged.mock.calls.map((c) => c.join(" "))).toEqual([`run ${run.id}: unmapped destination error: Fatal Failure`]);
    logged.mockRestore();
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
  });

  it("rethrows a destination 503 as Transient, leaving the item for the step retry", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(3000, 43);
    await src.put("in/c.bin", plain);
    const item = await scanned("c.bin");
    await dst.fault("PUT", "out/", 503);
    // Records the 96-byte header each attempt sends, to show the retry encrypts under a new plan.
    const headers: string[] = [];
    const capturing = wrap(dst.provider, {
      write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
        const [mine, theirs] = body.tee();
        const captured = (async () => {
          const reader = mine.getReader();
          const got: number[] = [];
          try {
            while (got.length < 96) {
              const { done, value } = await reader.read();
              if (done) break;
              got.push(...value.subarray(0, 96 - got.length));
            }
          } catch {
            // The attempt was abandoned; keep what arrived.
          } finally {
            reader.cancel().catch(() => {});
            headers.push(hexOf(new Uint8Array(got)));
          }
        })();
        try {
          return await dst.provider.write(path, theirs, size);
        } finally {
          await captured;
        }
      },
    });
    const ctxCapturing = { ...ctx, dst: capturing };

    await expect(transferWhole(ctxCapturing, item)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null });
    expect(await dst.names("out")).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0 });

    // The retry succeeds with a fresh plan: a different header (file key, nonce prefix) is stored.
    expect(await transferWhole(ctxCapturing, item)).toMatchObject({ status: "done" });
    expect(await dst.names("out")).toEqual(["out/c.bin"]);
    expect(headers).toHaveLength(2);
    expect(headers[0]).toHaveLength(192);
    expect(headers[1]).not.toBe(headers[0]);
    const stored = await collect(await dst.provider.read("out/c.bin"));
    expect(hexOf(stored.subarray(0, 96))).toBe(headers[1]);
    expect(await decrypted(ctx.subkeys, stored)).toEqual(plain);
  });
});

// ------------------------------------------------------------------------- previous versions

/** The stamps of two runs a day apart (fixed, so the version paths are known). */
const T1 = Date.UTC(2026, 10, 11, 9, 30, 0, 123);
const T2 = T1 + 86_400_000;
const OLD_PLAIN = testBytes(5000, 61);
const NEW_PLAIN = testBytes(6000, 62);

/** An S3 remote on a private fake that logs each request as "<METHOD> <label>" ("COPY" for a copy). */
function loggedS3Side(label: string, log: string[]): Side {
  const fake = createFakeS3();
  const prefix = unique("s3");
  const inner = fetchOf(fake);
  const logged = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    log.push(req.headers.has("x-amz-copy-source") ? "COPY" : `${req.method} ${label}`);
    return inner(req);
  }) as typeof fetch;
  const provider = createS3Provider(
    {
      endpoint: S3,
      region: "us-east-1",
      bucket: BUCKET,
      accessKeyId: "t11-AK",
      secretAccessKey: "t11-SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
    },
    { fetch: logged, retry: noSleep },
  );
  return side(provider, S3, (rel) => `/${BUCKET}/${prefix}/${rel}`, (r) => fake.handle(r));
}

/** `p`, recording every call as "<method> <its string arguments>". */
function tracing(p: Provider): { provider: Provider; calls: string[] } {
  const calls: string[] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        calls.push([String(key), ...args.filter((a): a is string => typeof a === "string")].join(" "));
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, calls };
}

/** env.DB whose first `batch` after `arm()` fails without committing anything. */
function dbFailingWhenArmed(): { db: D1Database; arm: () => void; fired: () => boolean } {
  let armed = false;
  let fired = false;
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "batch" && armed) {
        return async () => {
          armed = false;
          fired = true;
          throw new Error("D1_ERROR: Network connection lost");
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return {
    db,
    arm: () => {
      armed = true;
    },
    fired: () => fired,
  };
}

/** A job with versions on; `first` is run 1 (stamped T1), `next` ends a run and starts the next. */
async function versionedSetup(opts: { transform: Transform; src: Side; dst: Side; keepVersions?: number }) {
  const job = await storedJob({
    transform: opts.transform,
    srcPath: "in",
    dstPath: "out",
    encryptNames: false,
    keepVersions: opts.keepVersions ?? 3,
  });
  expect(job.keepVersions).toBe(opts.keepVersions ?? 3);
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  const ctxOf = (run: Run, stamp: number): TransferCtx => ({
    db: env.DB,
    run: { ...run, createdAt: stamp },
    job,
    src: opts.src.provider,
    dst: opts.dst.provider,
    subkeys: keys.subkeys,
    sessionKey: keys.sessionKey,
    mapper,
    dstType: opts.dst.type,
  });
  const first = ctxOf(await newRun(job.id), T1);
  const next = async (prev: TransferCtx, stamp = T2): Promise<TransferCtx> => {
    expect(await setStatus(env.DB, prev.run.id, "failed")).toBe(true);
    return ctxOf(await newRun(job.id), stamp);
  };
  /** Records `rel` in `ctx`'s run as the scan would, planned as a copy. */
  const scannedIn = async (ctx: TransferCtx, rel: string): Promise<RunItem> => {
    const full = joinRel(job.srcPath, rel);
    const listed = (await opts.src.provider.list(parentOf(full))).entries.find((e) => e.path === full);
    expect(listed).toBeDefined();
    await upsertScanned(env.DB, ctx.run.id, [{ ...listed!, path: rel }]);
    const dstPath = joinRel(job.dstPath, await mapper.toDst(rel));
    expect(await updateItem(env.DB, ctx.run.id, rel, { action: "copy", dstPath })).toBe(true);
    return itemOf(ctx.run.id, rel);
  };
  return { job, subkeys: keys.subkeys, first, next, scannedIn };
}

/**
 * Encrypt job, versions on: run 1 copies a.txt (OLD_PLAIN); the source then changes (NEW_PLAIN)
 * and run 2 (stamped T2) has scanned it. Run 2's transfer is the test's.
 */
async function replacing(src: Side, dst: Side) {
  const v = await versionedSetup({ transform: "encrypt", src, dst });
  await src.put("in/a.txt", OLD_PLAIN);
  expect(await transferWhole(v.first, await v.scannedIn(v.first, "a.txt"))).toMatchObject({ status: "done" });
  expect(await getEntry(env.DB, v.job.id, "a.txt")).not.toBeNull();
  const firstCiphertext = await collect(await dst.provider.read("out/a.txt"));
  await src.put("in/a.txt", NEW_PLAIN);
  const ctx2 = await v.next(v.first);
  const item = await v.scannedIn(ctx2, "a.txt");
  return { ...v, firstCiphertext, ctx2, item, versionPath: versionPathFor(v.job, "out/a.txt", T2) };
}

const readDigest = async (p: Provider, path: string) => digest(await collect(await p.read(path)));

describe("transferWhole: previous versions (Review Focus 2)", { timeout: 60_000 }, () => {
  it("S3 destination, keepVersions 3: replacing an indexed file keeps the old object as a version before the PUT", async () => {
    const order: string[] = [];
    const src = loggedS3Side("src", order);
    const dst = loggedS3Side("dst", order);
    const r = await replacing(src, dst);
    order.length = 0;

    const outcome = await transferWhole(r.ctx2, r.item);
    expect(outcome).toMatchObject({ status: "done" });
    expect(order).toEqual(["HEAD src", "HEAD dst", "COPY", "GET src", "PUT dst"]);
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await digest(await decrypted(r.subkeys, await collect(await dst.provider.read("out/a.txt"))))).toBe(
      await digest(NEW_PLAIN),
    );
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toMatchObject([
      { versionPath: r.versionPath, size: r.firstCiphertext.length, reason: "replaced", runId: r.ctx2.run.id },
    ]);
    expect(await getEntry(env.DB, r.job.id, "a.txt")).toMatchObject({ lastRunId: r.ctx2.run.id, size: NEW_PLAIN.length });
  });

  it("the kept version of an encrypt job still decrypts to the old plaintext", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    expect(await transferWhole(r.ctx2, r.item)).toMatchObject({ status: "done" });
    const kept = await collect(await dst.provider.read(r.versionPath));
    expect(await digest(await decrypted(r.subkeys, kept))).toBe(await digest(OLD_PLAIN));
  });

  it("(Review Focus 2) S3: the copy fails 400 → the item fails 'could not keep the previous version (Fatal)' and the destination still holds the old object", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    await dst.fault("PUT", "out/.ecs-versions/", 400);
    const s = tracing(src.provider);
    expect(await transferWhole({ ...r.ctx2, src: s.provider }, r.item)).toEqual({
      status: "failed",
      error: "could not keep the previous version (Fatal)",
    });
    expect(s.calls).toEqual(["stat in/a.txt"]); // the source was never read
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(r.firstCiphertext));
    expect(await dst.names("out")).toEqual(["out/a.txt"]);
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toEqual([]);
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "failed" });
  });

  it("(review I-1) S3: the copy answers 404 while the old object is still there → the item fails VERSION_KEEP_FAILED, the object is intact and no PUT is sent", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    const lying = wrap(dst.provider, {
      copy: async () => {
        throw new NotFound("s3 CopyObject failed (404)", { status: 404 });
      },
    });
    const d = tracing(lying);
    const s = tracing(src.provider);
    expect(await transferWhole({ ...r.ctx2, src: s.provider, dst: d.provider }, r.item)).toEqual({
      status: "failed",
      error: VERSION_KEEP_FAILED,
    });
    expect(s.calls).toEqual(["stat in/a.txt"]); // the source was never read
    expect(d.calls.filter((c) => /^(write|delete|move|beginUpload) /.test(c))).toEqual([]);
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toEqual([]);
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "failed", error: VERSION_KEEP_FAILED });
    expect(await getEntry(env.DB, r.job.id, "a.txt")).toMatchObject({ lastRunId: r.first.run.id }); // still run 1's copy
  });

  it("S3: the copy answers 503 → Transient is rethrown, the item stays active, nothing was written and no source read was opened", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    await dst.fault("PUT", "out/.ecs-versions/", 503, 4); // every attempt of the adapter's retry
    const s = tracing(src.provider);
    await expect(transferWhole({ ...r.ctx2, src: s.provider }, r.item)).rejects.toBeInstanceOf(Transient);
    expect(s.calls).toEqual(["stat in/a.txt"]);
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "pending", error: null });
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(r.firstCiphertext));
    expect(await dst.names("out")).toEqual(["out/a.txt"]);
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toEqual([]);

    // The step's retry keeps the version and replaces the file.
    expect(await transferWhole(r.ctx2, r.item)).toMatchObject({ status: "done" });
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toHaveLength(1);
  });

  it("WebDAV destination: the old copy is moved aside after the temp upload and before the final MOVE", async () => {
    const src = s3Side();
    const dst = await davSide();
    const r = await replacing(src, dst);
    const d = tracing(dst.provider);
    expect(await transferWhole({ ...r.ctx2, dst: d.provider }, r.item)).toMatchObject({ status: "done" });
    const steps = d.calls.filter((c) => /^(write|move) /.test(c));
    expect(steps).toHaveLength(3);
    expect(steps[0]).toMatch(/^write out\/\.ecs-tmp-\S+$/);
    expect(steps[1]).toBe(`move out/a.txt ${r.versionPath}`);
    expect(steps[2]).toMatch(/^move out\/\.ecs-tmp-\S+ out\/a\.txt$/);
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await digest(await decrypted(r.subkeys, await collect(await dst.provider.read("out/a.txt"))))).toBe(
      await digest(NEW_PLAIN),
    );
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toMatchObject([{ versionPath: r.versionPath, runId: r.ctx2.run.id }]);
    expect(await getEntry(env.DB, r.job.id, "a.txt")).toMatchObject({ lastRunId: r.ctx2.run.id });
  });

  it("WebDAV: the final MOVE fails after the move aside → the item fails, the version exists, the index entry is gone (the next plan copies)", async () => {
    const src = s3Side();
    const dst = await davSide();
    const r = await replacing(src, dst);
    await dst.fault("MOVE", "out/.ecs-tmp-", 401); // only the temp's MOVE onto dst_path
    expect(await transferWhole(r.ctx2, r.item)).toEqual({ status: "failed", error: RECONNECT_DST });
    expect(await dst.names("out")).toEqual(["out/.ecs-versions"]); // temp deleted; the old copy is aside
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toMatchObject([{ versionPath: r.versionPath }]);
    expect(await getEntry(env.DB, r.job.id, "a.txt")).toBeNull();
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "failed", error: RECONNECT_DST });
  });

  it("(owner's ruling) after an index reset the first replacement is still versioned", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    // What a job edit or a remote edit does to the job's index.
    await env.DB.prepare("DELETE FROM index_entries WHERE job_id = ?").bind(r.job.id).run();
    expect(await getEntry(env.DB, r.job.id, "a.txt")).toBeNull(); // before run 2's transfer
    expect(await transferWhole(r.ctx2, r.item)).toMatchObject({ status: "done" });
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toHaveLength(1);
  });

  for (const kind of ["s3", "dav"] as const) {
    it(`(owner's ruling) a new path with no index entry whose destination file already exists keeps that file as a version (${kind})`, async () => {
      const src = s3Side();
      const dst = await dstOf(kind);
      const v = await versionedSetup({ transform: "plain", src, dst });
      const stranger = testBytes(777, 73);
      const fresh = testBytes(900, 74);
      await dst.put("out/a.txt", stranger);
      await src.put("in/a.txt", fresh);
      const item = await v.scannedIn(v.first, "a.txt");
      expect(await getEntry(env.DB, v.job.id, "a.txt")).toBeNull();

      expect(await transferWhole(v.first, item)).toMatchObject({ status: "done" });
      const vp = versionPathFor(v.job, "out/a.txt", T1);
      expect(await readDigest(dst.provider, vp)).toBe(await digest(stranger));
      expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(fresh));
      expect(await listVersions(env.DB, v.job.id, "a.txt")).toMatchObject([
        { versionPath: vp, size: stranger.length, reason: "replaced", runId: v.first.run.id },
      ]);
    });

    it(`a new path with nothing at the destination makes no version and no row: ${kind === "s3" ? "one extra stat on S3" : "two on WebDAV"}`, async () => {
      const src = s3Side();
      const dst = await dstOf(kind);
      const v = await versionedSetup({ transform: "plain", src, dst });
      await src.put("in/a.txt", testBytes(900, 75));
      const item = await v.scannedIn(v.first, "a.txt");
      const d = tracing(dst.provider);
      expect(await transferWhole({ ...v.first, dst: d.provider }, item)).toMatchObject({ status: "done" });
      const stats = d.calls.filter((c) => c.startsWith("stat "));
      // S3 writes directly (no stat of its own); WebDAV stats dst_path once after the MOVE (M4).
      expect(stats).toEqual(
        kind === "s3"
          ? ["stat out/a.txt"]
          : ["stat out/a.txt", `stat ${versionPathFor(v.job, "out/a.txt", T1)}`, "stat out/a.txt"],
      );
      // Nothing copied, moved or created under .ecs-versions (only the WebDAV recovery stat looks there).
      expect(d.calls.filter((c) => c.startsWith("copy ") || (!c.startsWith("stat ") && c.includes(".ecs-versions")))).toEqual([]);
      expect(await listVersions(env.DB, v.job.id, "a.txt")).toEqual([]);
      expect(await dst.names("out")).toEqual(["out/a.txt"]);
    });

    it(`keepVersions 0 → no version and no extra destination request (${kind})`, async () => {
      const src = s3Side();
      const dst = await dstOf(kind);
      const v = await versionedSetup({ transform: "plain", src, dst, keepVersions: 0 });
      await dst.put("out/a.txt", testBytes(777, 76)); // would be kept if versions were on
      await src.put("in/a.txt", testBytes(900, 77));
      const item = await v.scannedIn(v.first, "a.txt");
      const d = tracing(dst.provider);
      expect(await transferWhole({ ...v.first, dst: d.provider }, item)).toMatchObject({ status: "done" });
      expect(d.calls.map((c) => c.split(" ")[0])).toEqual(kind === "s3" ? ["write"] : ["mkdirs", "write", "move", "stat"]);
      expect(await listVersions(env.DB, v.job.id, "a.txt")).toEqual([]);
      expect(await dst.names("out")).toEqual(["out/a.txt"]);
    });
  }

  it("(I1) WebDAV: D1 fails right after the old copy was moved aside → transferWhole rejects with DbError, the item is still active and not counted failed; the retried call finishes: live copy new, one version, one row", async () => {
    const src = s3Side();
    const dst = await davSide();
    const r = await replacing(src, dst);
    const down = dbFailingWhenArmed();
    // The first D1 batch after the move aside fails (recording the version).
    const arming = wrap(dst.provider, {
      move: async (from: string, to: string) => {
        await dst.provider.move(from, to);
        if (to === r.versionPath) down.arm();
      },
    });
    await expect(transferWhole({ ...r.ctx2, db: down.db, dst: arming }, r.item)).rejects.toBeInstanceOf(DbError);
    expect(down.fired()).toBe(true);
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "pending", error: null });
    expect(await reload(r.ctx2.run)).toMatchObject({ filesFailed: 0, filesDone: 0 });
    expect(await dst.names("out")).toEqual(["out/.ecs-versions"]); // temp deleted; the old copy is aside

    expect(await transferWhole(r.ctx2, r.item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(r.subkeys, await collect(await dst.provider.read("out/a.txt"))))).toBe(
      await digest(NEW_PLAIN),
    );
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toMatchObject([{ versionPath: r.versionPath, runId: r.ctx2.run.id }]);
    expect((await dst.names("out")).sort()).toEqual(["out/.ecs-versions", "out/a.txt"]);
    expect(await itemOf(r.ctx2.run.id, "a.txt")).toMatchObject({ status: "done" });
  });

  it("(I5) S3: an old object over 100 GiB fails the item 'previous version too large to keep'; nothing was copied or written", async () => {
    const src = s3Side();
    const dst = s3Side();
    const v = await versionedSetup({ transform: "plain", src, dst });
    const old = testBytes(700, 78);
    await dst.put("out/a.txt", old);
    await src.put("in/a.txt", testBytes(800, 79));
    const item = await v.scannedIn(v.first, "a.txt");
    const huge = wrap(dst.provider, {
      stat: async (p: string): Promise<Entry | null> => {
        const e = await dst.provider.stat(p);
        return e === null ? null : { ...e, size: MAX_VERSION_COPY_BYTES + 1 };
      },
    });
    const d = tracing(huge);
    const s = tracing(src.provider);
    expect(await transferWhole({ ...v.first, src: s.provider, dst: d.provider }, item)).toEqual({
      status: "failed",
      error: VERSION_TOO_LARGE,
    });
    expect(d.calls).toEqual(["stat out/a.txt"]);
    expect(s.calls).toEqual(["stat in/a.txt"]);
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(old));
    expect(await dst.names("out")).toEqual(["out/a.txt"]);
    expect(await listVersions(env.DB, v.job.id, "a.txt")).toEqual([]);
  });
});

// ------------------------------------------------------------------------ the claim fence (C2 M-1)

const CLAIM_A = "a1a1a1a1";
const CLAIM_B = "b2b2b2b2";

/** Sets the item's status and claim, as a batch attempt (or batch-fail, or a cancel) leaves it. */
async function setClaim(runId: string, path: string, claim: string | null, status = "active"): Promise<void> {
  const res = await env.DB.prepare("UPDATE run_items SET status = ?, claim = ? WHERE run_id = ? AND path = ?")
    .bind(status, claim, runId, path)
    .run();
  expect(res.meta.changes).toBe(1);
}

/** What batch()'s takeover does to the row: the claim moves from `from` to `to` while the item is active. */
async function takeOver(runId: string, path: string, from: string | null, to: string): Promise<void> {
  const res = await env.DB.prepare(
    "UPDATE run_items SET claim = ? WHERE run_id = ? AND path = ? AND status = 'active' AND claim IS ?",
  )
    .bind(to, runId, path, from)
    .run();
  expect(res.meta.changes).toBe(1);
}

/** The item's row as stored, with its claim (RunItem does not carry it). */
const rowOf = (runId: string, path: string) =>
  env.DB.prepare("SELECT status, error, size, claim FROM run_items WHERE run_id = ? AND path = ?")
    .bind(runId, path)
    .first<{ status: string; error: string | null; size: number; claim: string | null }>();

/** The index entry's row as stored, every column (repair included). */
const entryRowOf = (jobId: string, path: string) =>
  env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ? AND path = ?").bind(jobId, path).first();

async function countersOf(run: Run) {
  const r = await reload(run);
  return { filesDone: r.filesDone, filesFailed: r.filesFailed, bytesDone: r.bytesDone, bytesTotal: r.bytesTotal };
}

function latch(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/**
 * `p` as one attempt uses it: every write and move is recorded. With `at: "write"` its first write
 * stops right after the body's first piece went out, with `at: "move"` its first move stops before
 * it is sent, until `release()`; `paused` resolves once it stopped. Without `at` nothing stops.
 */
function pausing(p: Provider, at?: "write" | "move") {
  const written: string[] = [];
  const moved: string[] = [];
  const stopped = latch();
  const released = latch();
  let held = false;
  const stop = async () => {
    if (held) return;
    held = true;
    stopped.open();
    await released.wait;
  };
  const provider = wrap(p, {
    write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
      written.push(path);
      if (at !== "write") return p.write(path, body, size);
      let first = true;
      const slowed = body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, controller) {
            controller.enqueue(chunk);
            if (first) {
              first = false;
              await stop();
            }
          },
        }),
      );
      return p.write(path, slowed, size);
    },
    move: async (from: string, to: string) => {
      moved.push(from);
      if (at === "move") await stop();
      return p.move(from, to);
    },
  });
  return { provider, written, moved, paused: stopped.wait, release: released.open };
}

/** The paths directly in `dir` of `p`, sorted; [] when `dir` does not exist. */
async function namesIn(p: Provider, dir: string): Promise<string[]> {
  try {
    return (await p.list(dir)).entries.map((e) => e.path).sort();
  } catch (e) {
    if (e instanceof NotFound) return [];
    throw e;
  }
}

/**
 * env.DB recording the SQL of every statement prepared through it, and the SQL of the statements
 * of every batch, in order.
 */
function recordingDb(): { db: D1Database; prepared: string[]; batches: string[][] } {
  const prepared: string[] = [];
  const batches: string[][] = [];
  const sqlOf = new WeakMap<object, string>();
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          prepared.push(sql);
          const stmt = target.prepare(sql);
          return new Proxy(stmt, {
            get(s, k) {
              if (k === "bind") {
                return (...args: unknown[]) => {
                  const bound = s.bind(...args);
                  sqlOf.set(bound, sql);
                  return bound;
                };
              }
              const v = Reflect.get(s, k) as unknown;
              return typeof v === "function" ? v.bind(s) : v;
            },
          });
        };
      }
      if (key === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          batches.push(stmts.map((s) => sqlOf.get(s) ?? "(unknown)"));
          return target.batch(stmts);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, prepared, batches };
}

const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim();

describe("transferWhole: the claim fence of a batch attempt (C2 M-1)", { timeout: 60_000 }, () => {
  for (const kind of ["sftp", "webdav"] as const) {
    const title =
      kind === "sftp"
        ? "two attempts of one item on an SFTP destination write two different temps; the destination holds exactly one attempt's complete file, it decrypts to the source, and only the claim holder recorded the item"
        : "the same on a WebDAV destination";
    it(title, async () => {
      const src = s3Side();
      const dst = kind === "sftp" ? { ...(await privateSftp(unique("fence"))), type: "sftp" as const } : await davSide();
      const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
      const plain = testBytes(2 * MiB + 3, 501);
      await src.put("in/f/a.bin", plain);
      const item = await scanned("f/a.bin");
      const dstPath = item.dstPath!;
      const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
      await setClaim(run.id, item.path, CLAIM_A);

      // Attempt A is writing its temp when its step times out; the retry (attempt B) takes the item
      // over and runs it to the end while A's write is stopped.
      const a = pausing(dst.provider, "write");
      const first = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
      await a.paused;
      await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
      const b = pausing(dst.provider);
      expect(await transferWhole({ ...ctx, dst: b.provider, claim: CLAIM_B }, item)).toEqual({
        status: "done",
        bytes: plain.length,
        dstSize: size,
      });
      // A goes on writing its own temp, then finds the item lost before its move.
      a.release();
      expect(await first).toEqual({ status: "lost" });

      const tempA = await tempPathFor(dstPath, run.id, CLAIM_A);
      const tempB = await tempPathFor(dstPath, run.id, CLAIM_B);
      expect(tempA).not.toBe(tempB);
      expect(a.written).toEqual([tempA]);
      expect(b.written).toEqual([tempB]);
      expect(a.moved).toEqual([]);
      expect(b.moved).toEqual([tempB]);
      // One file at the target and no temp. It decrypts (one file key, every chunk's tag checked):
      // no byte of the other attempt is in it.
      expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([dstPath]);
      expect((await dst.provider.stat(dstPath))?.size).toBe(size);
      const stored = await collect(await dst.provider.read(dstPath));
      expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
      // Only B recorded the item, once, under its claim.
      expect(await rowOf(run.id, item.path)).toEqual({ status: "done", error: null, size: item.size, claim: CLAIM_B });
      expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length, filesFailed: 0 });
      expect(await getEntry(env.DB, job.id, item.path)).toMatchObject({ dstPath, dstSize: size, lastRunId: run.id });
    });
  }

  it("an attempt whose item was taken over before the move moves nothing, deletes its temp and changes no row: item, run counters, index entry, repair flag", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/f/a.bin", testBytes(2 * MiB + 3, 502));
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    // The entry a previous run left, flagged for repair by a verify.
    await upsertEntry(env.DB, {
      jobId: job.id,
      path: item.path,
      size: 1,
      mtime: null,
      validator: null,
      dstPath,
      dstSize: 1,
      lastRunId: run.id,
      keyId: null,
    });
    await env.DB.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path = ?").bind(job.id, item.path).run();
    await setClaim(run.id, item.path, CLAIM_A);
    const counters = await countersOf(run);
    const entry = await entryRowOf(job.id, item.path);
    expect(entry).toMatchObject({ repair: 1, size: 1 });

    const a = pausing(dst.provider, "write");
    const attempt = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
    await a.paused;
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    a.release();
    expect(await attempt).toEqual({ status: "lost" });

    expect(a.written).toEqual([await tempPathFor(dstPath, run.id, CLAIM_A)]);
    expect(a.moved).toEqual([]);
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([]); // temp deleted, nothing placed
    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: item.size, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual(counters);
    expect(await entryRowOf(job.id, item.path)).toEqual(entry);
  });

  it("an attempt whose item was taken over before it started opens no source and sends nothing to the destination", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/a.bin", testBytes(5000, 503));
    const item = await scanned("a.bin");
    const counters = await countersOf(run);
    const s = recording(src.provider);
    const d = recording(dst.provider);
    const stale = { ...ctx, src: s.provider, dst: d.provider, claim: CLAIM_A };

    await setClaim(run.id, item.path, CLAIM_B);
    expect(await transferWhole(stale, item)).toEqual({ status: "lost" });
    // Not claimed at all (pending, as a cancel or the janitor puts it back): lost as well.
    await setClaim(run.id, item.path, null, "pending");
    expect(await transferWhole(stale, item)).toEqual({ status: "lost" });

    expect([...s.calls, ...d.calls]).toEqual([]);
    expect(await rowOf(run.id, item.path)).toEqual({ status: "pending", error: null, size: item.size, claim: null });
    expect(await countersOf(run)).toEqual(counters);
  });

  it("lost is also: the item failed under the same claim (batch-fail), or put back to pending by a cancel", async () => {
    for (const how of ["batch-fail", "cancel"] as const) {
      const src = s3Side();
      const dst = await davSide();
      const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
      await src.put("in/f/a.bin", testBytes(2 * MiB + 3, 504));
      const item = await scanned("f/a.bin");
      const dstPath = item.dstPath!;
      await setClaim(run.id, item.path, CLAIM_A);

      const a = pausing(dst.provider, "write");
      const attempt = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
      await a.paused;
      if (how === "batch-fail") {
        // The step gave up (its retries ran out): batch-fail fails the active items. No new claim.
        expect(await failItem(ctx, await itemOf(run.id, item.path), stillFailing("Transient"))).toBe(true);
      } else {
        await setClaim(run.id, item.path, null, "pending"); // cancelNow's reset
      }
      a.release();
      expect(await attempt, how).toEqual({ status: "lost" });

      expect(a.moved, how).toEqual([]);
      expect(await namesIn(dst.provider, parentOf(dstPath)), how).toEqual([]); // its temp deleted
      expect(await getEntry(env.DB, job.id, item.path), how).toBeNull();
      if (how === "batch-fail") {
        expect(await rowOf(run.id, item.path)).toEqual({
          status: "failed",
          error: stillFailing("Transient"),
          size: item.size,
          claim: CLAIM_A, // a failed item keeps its claim: the sweeps name its temp by it
        });
        expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 }); // failItem's count only
      } else {
        expect(await rowOf(run.id, item.path)).toEqual({ status: "pending", error: null, size: item.size, claim: null });
        expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0, bytesDone: 0 });
      }
    }
  });

  it("an attempt that lost the item after its move (the R17 window) records nothing: counters, item and index are the holder's", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(2 * MiB + 3, 505);
    await src.put("in/f/a.bin", plain);
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    await setClaim(run.id, item.path, CLAIM_A);

    // A passed its last claim check and stops right before its move. The retry takes the item over
    // (its delete of A's temp ran while A's PUT was still in flight, so it found nothing) and B
    // places and records its own copy.
    const a = pausing(dst.provider, "move");
    const stale = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
    await a.paused;
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    expect(await transferWhole({ ...ctx, claim: CLAIM_B }, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    const recorded = { counters: await countersOf(run), entry: await entryRowOf(job.id, item.path) };
    // A's move then lands (R17: a stale complete copy may replace the holder's), but A records nothing.
    a.release();
    expect(await stale).toEqual({ status: "lost" });
    expect(a.moved).toEqual([await tempPathFor(dstPath, run.id, CLAIM_A)]);

    expect(await rowOf(run.id, item.path)).toEqual({ status: "done", error: null, size: item.size, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual(recorded.counters);
    expect(recorded.counters).toMatchObject({ filesDone: 1, bytesDone: plain.length, filesFailed: 0 });
    expect(await entryRowOf(job.id, item.path)).toEqual(recorded.entry);
    // Whichever attempt's copy is at the target, it is complete and authentic, and no temp is left.
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([dstPath]);
    const stored = await collect(await dst.provider.read(dstPath));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
  });

  it("a stale attempt whose temp was deleted under it records no failure and counts nothing", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f/a.bin", testBytes(3000, 506));
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    await setClaim(run.id, item.path, CLAIM_A);
    const counters = await countersOf(run);

    const a = pausing(dst.provider, "move");
    const stale = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
    await a.paused;
    // The retry's takeover, as batch() does it: the stored claim's temp deleted, then the claim moved.
    const tempA = await tempPathFor(dstPath, run.id, CLAIM_A);
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([tempA]);
    await dst.provider.delete(tempA);
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    a.release();
    // A's MOVE fails (its temp is gone): an item error for A, but the failure batch is conditional
    // on A's claim, so nothing is recorded.
    expect(await stale).toEqual({ status: "lost" });

    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: item.size, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual(counters);
    expect(await getEntry(env.DB, job.id, item.path)).toBeNull();
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([]);
  });

  it("the claim read failing is a DbError (the step retries), not an item failure", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f/a.bin", testBytes(3000, 507));
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    await setClaim(run.id, item.path, CLAIM_A);
    const counters = await countersOf(run);
    let failed = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare") {
          return (sql: string) => {
            // The claim check before the move (a SELECT conditioned on the claim).
            if (!(/^\s*SELECT/.test(sql) && sql.includes("claim = ?"))) return target.prepare(sql);
            return {
              bind: () => ({
                first: async () => {
                  failed++;
                  throw new Error("D1_ERROR: Network connection lost");
                },
              }),
            } as unknown as D1PreparedStatement;
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const d = pausing(dst.provider);

    await expect(transferWhole({ ...ctx, db, dst: d.provider, claim: CLAIM_A }, item)).rejects.toBeInstanceOf(DbError);
    expect(failed).toBe(1);
    expect(d.moved).toEqual([]);
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([]); // the temp deleted, nothing placed
    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: item.size, claim: CLAIM_A });
    expect(await countersOf(run)).toEqual(counters);
    expect(await getEntry(env.DB, job.id, item.path)).toBeNull();
  });

  it("on an S3 destination a lost attempt records nothing", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(2 * MiB + 3, 508);
    await src.put("in/f/a.bin", plain);
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    await setClaim(run.id, item.path, CLAIM_A);
    const counters = await countersOf(run);

    // No temp on S3: the write goes straight to the target, so only the first check and the
    // conditional recording apply.
    const a = pausing(dst.provider, "write");
    const stale = transferWhole({ ...ctx, dst: a.provider, claim: CLAIM_A }, item);
    await a.paused;
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    a.release();
    expect(await stale).toEqual({ status: "lost" });

    expect(a.written).toEqual([dstPath]);
    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: item.size, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual(counters);
    expect(await getEntry(env.DB, job.id, item.path)).toBeNull();
    // The object A wrote is a complete copy (R17: a stale complete copy may land); B, the holder,
    // will replace and record it.
    const stored = await collect(await dst.provider.read(dstPath));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
  });

  it("without a claim (other callers) the temp name, the statements and their order are as before", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f/a.bin", testBytes(3000, 509));
    const item = await scanned("f/a.bin");
    const rec = recordingDb();
    const d = pausing(dst.provider);

    expect(await transferWhole({ ...ctx, db: rec.db, dst: d.provider }, item)).toMatchObject({ status: "done" });

    const temp = await tempPathFor(item.dstPath!, run.id);
    expect(temp).toContain(`/.ecs-tmp-${run.id.slice(0, 8)}-`);
    expect(d.written).toEqual([temp]);
    expect(d.moved).toEqual([temp]);
    // No claim check, and no statement conditioned on a claim.
    expect(rec.prepared.filter((sql) => sql.includes("claim = ?"))).toEqual([]);
    expect(rec.batches).toHaveLength(1);
    const [counter, finish, entry] = rec.batches[0]!.map(oneLine);
    expect(rec.batches[0]).toHaveLength(3);
    expect(counter).toMatch(/^UPDATE runs SET files_done = files_done \+ 1, bytes_done = bytes_done \+ \?3 WHERE .* AND status IN \('pending', 'active'\)\)$/);
    expect(finish).toBe("UPDATE run_items SET status = ?, error = ? WHERE run_id = ? AND path = ? AND status IN ('pending', 'active')");
    // Since migration 0019 (plan 2026-12-02 "fewer D1 writes", Ruling 6) a new entry also takes the
    // clash key of the run's item, in the INSERT's values only; the statements and their order stay.
    expect(entry).toMatch(
      /^INSERT INTO index_entries \(.*, fold\) VALUES \(\?1, \?2, \?3, \?4, \?5, \?6, \?7, \?8, \?9, \(SELECT fold FROM run_items WHERE run_id = \?10 AND path = \?2\)\) ON CONFLICT/,
    );
    expect(entry).not.toMatch(/DO UPDATE SET .*\bfold\b|seen_run_id/);
  });

  it("with a claim the success batch is counter, index entry, item update last, and the failure batch counter then item, each conditioned on the claim; a failed item keeps its claim", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f/a.bin", testBytes(3000, 510));
    await src.put("in/f/b.bin", testBytes(3001, 511));
    const ok = await scanned("f/a.bin");
    const bad = await scanned("f/b.bin");
    await setClaim(run.id, ok.path, CLAIM_A);
    await setClaim(run.id, bad.path, CLAIM_A);
    const rec = recordingDb();
    const refusing = wrap(dst.provider, {
      move: async (from: string, to: string) => {
        if (to.endsWith("b.bin")) throw new Fatal("webdav MOVE failed: HTTP 500");
        return dst.provider.move(from, to);
      },
    });
    const claimed = { ...ctx, db: rec.db, dst: refusing, claim: CLAIM_A };

    expect(await transferWhole(claimed, ok)).toMatchObject({ status: "done" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // A Fatal without a status (the message's "HTTP 500" is never read): the generic text.
    expect(await transferWhole(claimed, bad)).toEqual({ status: "failed", error: providerError("destination", "no HTTP status") });
    logged.mockRestore();

    // One claim check per item before its move.
    expect(rec.prepared.filter((sql) => /^\s*SELECT/.test(sql) && sql.includes("claim = ?"))).toHaveLength(2);
    expect(rec.batches).toHaveLength(2);
    const [success, failure] = rec.batches.map((b) => b.map(oneLine));
    expect(success).toHaveLength(3);
    expect(success![0]).toMatch(/^UPDATE runs SET files_done = files_done \+ 1, bytes_done = bytes_done \+ \?3 WHERE .*status = 'active' AND claim = \?4\)$/);
    expect(success![1]).toMatch(/^INSERT INTO index_entries \(.*\) SELECT .* WHERE EXISTS \(.*status = 'active' AND claim = \?\d+\) ON CONFLICT .*repair = 0$/);
    expect(success![2]).toBe("UPDATE run_items SET status = ?, error = ? WHERE run_id = ? AND path = ? AND status = 'active' AND claim = ?");
    expect(failure).toHaveLength(2);
    expect(failure![0]).toMatch(
      /^UPDATE runs SET files_failed = files_failed \+ \?3, bytes_total = MAX\(0, bytes_total - COALESCE\(\(SELECT size FROM run_items WHERE run_id = \?1 AND path = \?2 AND action <> 'delete'\), 0\)\) WHERE .*status = 'active' AND claim = \?4\)$/,
    );
    expect(failure![1]).toBe(success![2]);

    expect(await rowOf(run.id, ok.path)).toMatchObject({ status: "done", claim: CLAIM_A });
    expect(await rowOf(run.id, bad.path)).toMatchObject({ status: "failed", claim: CLAIM_A });
    expect(await getEntry(env.DB, job.id, ok.path)).toMatchObject({ dstPath: ok.dstPath, lastRunId: run.id });
    expect(await entryRowOf(job.id, ok.path)).toMatchObject({ repair: 0 });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 1, bytesDone: 3000 });
  });

  it("claimedEntryStmt writes exactly the row upsertEntryStmt writes for the same entry (a new row, and one flagged repair = 1, cleared); without the claim held it writes nothing", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, run, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/e.bin", testBytes(10, 512));
    const item = await scanned("e.bin");
    await setClaim(run.id, item.path, CLAIM_A);
    // Plan 2026-12-02 "fewer D1 writes", Task 4: a new entry takes the clash key of the run's item
    // (Ruling 6); a replaced one keeps its stored key and the run that last settled it.
    await env.DB.prepare("UPDATE run_items SET fold = 'e.bin' WHERE run_id = ? AND path = ?").bind(run.id, item.path).run();
    // Every column set to a value that is not its default, so a column one statement drops shows.
    const entry = {
      jobId: job.id,
      path: item.path,
      size: 10,
      mtime: 1_700_000_000_000,
      validator: '"etag-e"',
      dstPath: "out/e.bin",
      dstSize: 10,
      lastRunId: run.id,
      keyId: "0123456789abcdef",
    };
    const old = { ...entry, size: 1, mtime: null, validator: null, dstPath: "out/old", dstSize: 1, keyId: null };
    const row = () => entryRowOf(job.id, item.path);
    const clear = () => env.DB.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = ?").bind(job.id, item.path).run();
    const plantOld = async () => {
      await clear();
      await upsertEntryStmt(env.DB, old, run.id).run();
      await env.DB.prepare("UPDATE index_entries SET repair = 1, fold = 'old-fold', seen_run_id = 'r-seen' WHERE job_id = ? AND path = ?")
        .bind(job.id, item.path)
        .run();
      expect(await row()).toMatchObject({ repair: 1, size: 1, fold: "old-fold", seen_run_id: "r-seen" });
    };

    // A new row.
    await clear();
    await upsertEntryStmt(env.DB, entry, run.id).run();
    const inserted = await row();
    expect(inserted).toMatchObject({ fold: "e.bin", seen_run_id: null });
    await clear();
    await claimedEntryStmt(env.DB, run, entry, CLAIM_A).run();
    expect(await row()).toEqual(inserted);

    // A row flagged for repair, replaced (the flag cleared; the stored clash key and mark kept).
    await plantOld();
    await upsertEntryStmt(env.DB, entry, run.id).run();
    const replaced = await row();
    expect(replaced).toMatchObject({ repair: 0, size: 10, fold: "old-fold", seen_run_id: "r-seen" });
    await plantOld();
    await claimedEntryStmt(env.DB, run, entry, CLAIM_A).run();
    expect(await row()).toEqual(replaced);

    // A claim the item's row does not hold: nothing written, nothing cleared.
    await plantOld();
    const planted = await row();
    await claimedEntryStmt(env.DB, run, entry, CLAIM_B).run();
    expect(await row()).toEqual(planted);
    await clear();
    await claimedEntryStmt(env.DB, run, entry, CLAIM_B).run();
    expect(await row()).toBeNull();
  });

  it("a holder's copy clears an existing repair = 1 through the fenced index entry", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f/r.bin", testBytes(3000, 514));
    const item = await scanned("f/r.bin");
    await upsertEntry(env.DB, {
      jobId: job.id,
      path: item.path,
      size: 1,
      mtime: null,
      validator: null,
      dstPath: item.dstPath!,
      dstSize: 1,
      lastRunId: run.id,
      keyId: null,
    });
    await env.DB.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path = ?").bind(job.id, item.path).run();
    await setClaim(run.id, item.path, CLAIM_A);

    expect(await transferWhole({ ...ctx, claim: CLAIM_A }, item)).toEqual({ status: "done", bytes: 3000, dstSize: 3000 });
    expect(await entryRowOf(job.id, item.path)).toMatchObject({
      size: 3000,
      mtime: item.mtime,
      validator: item.validator,
      dst_path: item.dstPath,
      dst_size: 3000,
      last_run_id: run.id,
      repair: 0,
    });
    expect(await rowOf(run.id, item.path)).toEqual({ status: "done", error: null, size: 3000, claim: CLAIM_A });
  });

  it("an adopted size (D19) under a claim: a lost attempt changes neither the item's size nor the run's total; the holder records both, once", async () => {
    const src = await davSide();
    const dst = s3Side();
    await src.put("in/Report.docx", testBytes(5000, 515));
    // The listing has an estimate of 4000 bytes; the stat settles it at 5000.
    const source = settling(src.provider, { flag: true, listed: () => 4000 });
    const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src: { provider: source }, dst });
    const item = await scanned("Report.docx");
    expect(item).toMatchObject({ size: 4000, validator: null });
    await env.DB.prepare("UPDATE runs SET files_total = 1, bytes_total = 4000 WHERE id = ?").bind(run.id).run();
    const dstSize = ciphertextSize(5000, DEFAULT_CHUNK_SIZE);
    await setClaim(run.id, item.path, CLAIM_A);

    // Lost: S3 is written in place (no check before a move), so the conditions of the recording
    // batch, the adopted-size pair included, are what stop it.
    const rec = recordingDb();
    const a = pausing(dst.provider, "write");
    const stale = transferWhole({ ...ctx, db: rec.db, dst: a.provider, claim: CLAIM_A }, item);
    await a.paused;
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    a.release();
    expect(await stale).toEqual({ status: "lost" });
    expect(rec.batches).toHaveLength(1);
    const batch = rec.batches[0]!.map(oneLine);
    expect(batch).toHaveLength(5);
    expect(batch[0]).toMatch(/^UPDATE runs SET bytes_total = MAX\(0, bytes_total \+ \?3\) WHERE .*status = 'active' AND claim = \?4\)$/);
    expect(batch[1]).toBe("UPDATE run_items SET size = ? WHERE run_id = ? AND path = ? AND status = 'active' AND claim = ?");
    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: 4000, claim: CLAIM_B });
    expect(await reload(run)).toMatchObject({ filesDone: 0, bytesDone: 0, bytesTotal: 4000, filesFailed: 0 });
    expect(await getEntry(env.DB, job.id, item.path)).toBeNull();

    // The holder: the item's size, the run's total and the entry follow the stat.
    expect(await transferWhole({ ...ctx, claim: CLAIM_B }, item)).toEqual({ status: "done", bytes: 5000, dstSize });
    expect(await rowOf(run.id, item.path)).toEqual({ status: "done", error: null, size: 5000, claim: CLAIM_B });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: 5000, bytesTotal: 5000, filesFailed: 0 });
    expect(await getEntry(env.DB, job.id, item.path)).toMatchObject({ size: 5000, dstSize });
  });
});

describe("transferWhole: a failed file leaves the run's bytes_total (fixes after the R2 run, Task 1)", { timeout: 60_000 }, () => {
  /** Items a (10 B) and b (700 B) planned as copies, the run's total holding both, as the scan leaves it. */
  async function twoItems() {
    const src = s3Side();
    const dst = s3Side();
    const s = await setup({ transform: "plain", src, dst });
    await src.put("in/a.bin", testBytes(10, 601));
    await src.put("in/b.bin", testBytes(700, 602));
    const a = await s.scanned("a.bin");
    const b = await s.scanned("b.bin");
    await env.DB.prepare("UPDATE runs SET files_total = 2, bytes_total = 710 WHERE id = ?").bind(s.run.id).run();
    return { ...s, src, dst, a, b };
  }

  /** `p` whose writes fail as a destination refusing the body with HTTP 413 does, after `before`. */
  const refusing413 = (p: Provider, before: () => Promise<void> = async () => {}) =>
    wrap(p, {
      write: async (_path: string, body: ReadableStream<Uint8Array>) => {
        await before();
        await body.cancel();
        throw new Fatal("s3 PutObject failed: HTTP 413", { status: 413 });
      },
    });

  it("a failed file leaves bytes_total: total drops by its size, bytes_done is untouched", async () => {
    const { run, ctx, dst, a, b } = await twoItems();
    expect(await transferWhole(ctx, a)).toMatchObject({ status: "done", bytes: 10 });
    await dst.fault("PUT", "out/b.bin", 413);
    expect(await transferWhole(ctx, b)).toMatchObject({ status: "failed" });
    expect(await rowOf(run.id, b.path)).toMatchObject({ status: "failed", size: 700 });
    const after = await reload(run);
    expect(after.bytesTotal).toBe(10);
    expect(after.bytesDone).toBe(10);
    expect(after.filesFailed).toBe(1);
    expect(after).toMatchObject({ filesTotal: 2, filesDone: 1 });
  });

  it("failing the same item again (a repeated attempt) subtracts nothing more", async () => {
    const { run, ctx, a, b } = await twoItems();
    expect(await transferWhole(ctx, a)).toMatchObject({ status: "done" });
    const refusing = refusing413(ctx.dst);
    expect(await transferWhole({ ...ctx, dst: refusing }, b)).toMatchObject({ status: "failed" });
    expect(await countersOf(run)).toEqual({ filesDone: 1, filesFailed: 1, bytesDone: 10, bytesTotal: 10 });
    // The step retried: the recorded failure comes back, nothing is counted again.
    expect(await transferWhole({ ...ctx, dst: refusing }, b)).toMatchObject({ status: "failed" });
    expect(await countersOf(run)).toEqual({ filesDone: 1, filesFailed: 1, bytesDone: 10, bytesTotal: 10 });
    // The orchestrator giving up on it as well: nothing recorded, nothing subtracted.
    expect(await failItem(ctx, b, stillFailing("Transient"))).toBe(false);
    expect(await countersOf(run)).toEqual({ filesDone: 1, filesFailed: 1, bytesDone: 10, bytesTotal: 10 });
  });

  it("two attempts failing the same item at once subtract its size once", async () => {
    const { run, ctx, b } = await twoItems();
    // Both attempts get past their "already recorded?" check, then both fail and record.
    let arrived = 0;
    let release!: () => void;
    const bothWriting = new Promise<void>((resolve) => (release = resolve));
    const refusing = refusing413(ctx.dst, async () => {
      if (++arrived === 2) release();
      await bothWriting;
    });
    const outcomes = await Promise.all([transferWhole({ ...ctx, dst: refusing }, b), transferWhole({ ...ctx, dst: refusing }, b)]);
    expect(arrived).toBe(2);
    expect(outcomes.map((o) => o.status)).toEqual(["failed", "failed"]);
    expect(await countersOf(run)).toEqual({ filesDone: 0, filesFailed: 1, bytesDone: 0, bytesTotal: 10 });
  });

  it("an attempt that lost its claim subtracts nothing", async () => {
    const { run, ctx, b } = await twoItems();
    await setClaim(run.id, b.path, CLAIM_A);
    // Attempt A's write is refused, but the retry took the item over before A records anything.
    const stale = refusing413(ctx.dst, () => takeOver(run.id, b.path, CLAIM_A, CLAIM_B));
    expect(await transferWhole({ ...ctx, dst: stale, claim: CLAIM_A }, b)).toEqual({ status: "lost" });
    expect(await rowOf(run.id, b.path)).toEqual({ status: "active", error: null, size: 700, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual({ filesDone: 0, filesFailed: 0, bytesDone: 0, bytesTotal: 710 });
    // The holder's failure is the one counted, once.
    expect(await transferWhole({ ...ctx, dst: refusing413(ctx.dst), claim: CLAIM_B }, b)).toMatchObject({ status: "failed" });
    expect(await countersOf(run)).toEqual({ filesDone: 0, filesFailed: 1, bytesDone: 0, bytesTotal: 10 });
  });
});

describe("classify: item messages for refused names (goal 7)", () => {
  const at = (side: State["side"]): State => ({ side, source: null, decryptError: null });

  it("classify: a file and a folder under one name", () => {
    expect(classify(new Fatal("put: an item that is not a file is in the way", { code: "not_a_file" }), at("destination"), "run")).toBe(IN_THE_WAY);
    expect(classify(new Fatal("mkdirs: a file is in the way", { code: "not_a_folder" }), at("destination"), "run")).toBe(IN_THE_WAY);
    // On the source side the code means nothing of the kind: the generic text with the code.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(classify(new Fatal("read: not a file", { code: "not_a_file" }), at("source"), "run")).toBe(providerError("source", "not_a_file"));
    logged.mockRestore();
  });

  it("classify: two items of one name at the destination", () => {
    expect(classify(new Fatal("gdrive: two items share a name in one folder", { code: "duplicate_name" }), at("destination"), "run")).toBe(
      DESTINATION_TWINS,
    );
  });

  it("classify: a source name with U+FFFD that is not found", () => {
    const path = "docs/caf\uFFFD.txt";
    expect(classify(new NotFound("read: NoSuchFile"), at("source"), "run", path)).toBe(SOURCE_NAME_NOT_UTF8);
    // The re-stat before the copy found nothing: the same message.
    expect(classify(new ItemFailure(SOURCE_MISSING), at("source"), "run", path)).toBe(SOURCE_NAME_NOT_UTF8);
  });

  it("classify: the same without U+FFFD", () => {
    expect(classify(new NotFound("read: NoSuchFile"), at("source"), "run", "docs/cafe.txt")).toBe(SOURCE_MISSING);
    expect(classify(new ItemFailure(SOURCE_MISSING), at("source"), "run", "docs/cafe.txt")).toBe(SOURCE_MISSING);
    expect(classify(new NotFound("read: NoSuchFile"), at("source"), "run")).toBe(SOURCE_MISSING);
    // Another item failure keeps its own text, U+FFFD or not.
    expect(classify(new ItemFailure("source_changed"), at("source"), "run", "caf\uFFFD")).toBe("source_changed");
  });
});

describe("provider errors map to the catalogue (fixes after the R2 run, Task 4)", { timeout: 60_000 }, () => {
  const at = (side: State["side"]): State => ({ side, source: null, decryptError: null });
  /** `p` whose `write` drains the body, then fails with `err`. */
  const writeFails = (p: Provider, err: Error) =>
    wrap(p, {
      write: async (_path: string, body: ReadableStream<Uint8Array>) => {
        await body.cancel().catch(() => {});
        throw err;
      },
    });

  it("a WebDAV PUT answered 413 fails the item with TOO_LARGE_FOR_SERVER, leaving no temp", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/big.bin", testBytes(3000, 601));
    const item = await scanned("big.bin");
    await dst.fault("PUT", "out/", 413);
    expect(await transferWhole({ ...ctx, dstType: "webdav" }, item)).toEqual({ status: "failed", error: TOO_LARGE_FOR_SERVER });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: TOO_LARGE_FOR_SERVER });
    expect(await dst.names("out")).toEqual([]);
  });

  // Gate B of the Dropbox plan, FINDING 10: Koofr refused a name with an emoji (measured with one
  // name); over WebDAV the write (the MOVE into place, the temp name is plain ASCII) answered 405.
  it("a WebDAV MOVE answered 405 for a name with an emoji fails the item with NAME_CHARACTER_REFUSED; a plain name keeps the generic text", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const emoji = `smile ${String.fromCodePoint(0x1f600)}.txt`;
    await src.put(`in/${emoji}`, testBytes(1000, 611));
    await src.put("in/plain.txt", testBytes(1000, 612));
    const item = await scanned(emoji);
    await dst.fault("MOVE", "out/", 405);
    expect(await transferWhole({ ...ctx, dstType: "webdav" }, item)).toEqual({ status: "failed", error: NAME_CHARACTER_REFUSED });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: NAME_CHARACTER_REFUSED });
    const plain = await scanned("plain.txt");
    await dst.fault("MOVE", "out/", 405);
    const generic = providerError("destination", "HTTP 405, MethodNotAllowed");
    expect(await transferWhole({ ...ctx, dstType: "webdav" }, plain)).toEqual({ status: "failed", error: generic });
    expect(await dst.names("out")).toEqual([]); // no temp left behind
    logged.mockRestore();
  });

  it("classify: the 405 text looks at the destination name, not the source name (a decrypt run's source names are encrypted)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const e405 = () => new Fatal("webdav MOVE failed: HTTP 405", { status: 405 });
    const dstPath = `out/smile ${String.fromCodePoint(0x1f600)}.txt`;
    expect(classify(e405(), at("destination"), "run", "hihkhz7ll4", "webdav", dstPath)).toBe(NAME_CHARACTER_REFUSED);
    expect(classify(e405(), at("destination"), "run", dstPath.slice(4), "webdav")).toBe(providerError("destination", "HTTP 405"));
    expect(classify(e405(), at("destination"), "run", "a", "s3", dstPath)).toBe(providerError("destination", "HTTP 405"));
    expect(classify(e405(), at("source"), "run", "a", "webdav", dstPath)).toBe(providerError("source", "HTTP 405"));
  });

  it("an S3 PUT answered 413, an S3 EntityTooLarge and a OneDrive 413 read TOO_LARGE_FOR_DESTINATION", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    for (const rel of ["a.bin", "b.bin", "c.bin"]) await src.put(`in/${rel}`, testBytes(2000, 602));
    // The S3 adapter's own 413, from the fake.
    const a = await scanned("a.bin");
    await dst.fault("PUT", "out/a.bin", 413);
    expect(await transferWhole({ ...ctx, dstType: "s3" }, a)).toEqual({ status: "failed", error: TOO_LARGE_FOR_DESTINATION });
    // S3's EntityTooLarge (a 400 with that <Code>), as the adapter makes it.
    const b = await scanned("b.bin");
    const tooLarge = new Fatal("s3 PutObject failed: HTTP 400 (EntityTooLarge)", { status: 400, code: "EntityTooLarge" });
    expect(await transferWhole({ ...ctx, dst: writeFails(dst.provider, tooLarge), dstType: "s3" }, b)).toEqual({
      status: "failed",
      error: TOO_LARGE_FOR_DESTINATION,
    });
    // OneDrive's 413: not WebDAV, so not the request-limit text.
    const c = await scanned("c.bin");
    const graph413 = new Fatal("onedrive upload failed: HTTP 413", { status: 413 });
    expect(await transferWhole({ ...ctx, dst: writeFails(dst.provider, graph413), dstType: "onedrive" }, c)).toEqual({
      status: "failed",
      error: TOO_LARGE_FOR_DESTINATION,
    });
    expect(await reload(run)).toMatchObject({ filesFailed: 3, filesDone: 0 });
    expect(await dst.names("out")).toEqual([]);
  });

  it("classify: the too-large text follows the destination type, and a 413 on the source side is the generic text", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const e413 = () => new Fatal("x failed: HTTP 413", { status: 413 });
    const entity = () => new Fatal("x failed: HTTP 400 (EntityTooLarge)", { status: 400, code: "EntityTooLarge" });
    expect(classify(e413(), at("destination"), "run", "a", "webdav")).toBe(TOO_LARGE_FOR_SERVER);
    expect(classify(entity(), at("destination"), "run", "a", "webdav")).toBe(TOO_LARGE_FOR_SERVER);
    for (const dstType of ["s3", "onedrive", "gdrive", "sftp", undefined] as const) {
      expect(classify(e413(), at("destination"), "run", "a", dstType), String(dstType)).toBe(TOO_LARGE_FOR_DESTINATION);
      expect(classify(entity(), at("destination"), "run", "a", dstType), String(dstType)).toBe(TOO_LARGE_FOR_DESTINATION);
    }
    expect(classify(e413(), at("source"), "run", "a", "webdav")).toBe(providerError("source", "HTTP 413"));
    expect(classify(entity(), at("source"), "run", "a", "webdav")).toBe(providerError("source", "HTTP 400, EntityTooLarge"));
  });

  it("classify rethrows a Transient and a RateLimited whatever their status (423, 503, 429, 413, 507, 403): nothing is mapped on a retryable error", () => {
    const retryable = [
      new Transient("webdav PUT failed: HTTP 423", { status: 423, code: "Locked" }),
      new Transient("s3 PutObject failed: HTTP 503", { status: 503 }),
      new RateLimited("onedrive upload failed: HTTP 429", 1000, { status: 429 }),
      new Transient("x", { status: 413, code: "EntityTooLarge" }),
      new Transient("x", { status: 507, code: "quota" }),
      new RateLimited("gdrive failed: HTTP 403 (rateLimitExceeded)", null, { status: 403, code: "rateLimitExceeded" }),
      new Transient("network error"),
    ];
    for (const err of retryable) {
      for (const side of ["source", "destination"] as const) {
        let thrown: unknown = null;
        try {
          classify(err, at(side), "run", "a", "webdav");
        } catch (e) {
          thrown = e;
        }
        expect(thrown, `${err.message} on ${side}`).toBe(err);
      }
    }
  });

  it("a source NotFound is still source_missing; a destination NotFound is DESTINATION_GONE", () => {
    expect(classify(new NotFound("s3 GetObject failed: HTTP 404", { status: 404 }), at("source"), "run", "a.txt")).toBe(SOURCE_MISSING);
    expect(classify(new NotFound("s3 GetObject failed: HTTP 404", { status: 404 }), at("source"), "run", "caf\uFFFD.txt")).toBe(
      SOURCE_NAME_NOT_UTF8,
    );
    expect(classify(new NotFound("onedrive upload failed: HTTP 404", { status: 404 }), at("destination"), "run", "a.txt")).toBe(
      DESTINATION_GONE,
    );
  });

  it("a destination size that differs after the upload reads SIZE_DIFFERS_AFTER_UPLOAD", () => {
    expect(classify(new Fatal(PLACED_SIZE_DIFFERS), at("destination"), "run", "a.txt")).toBe(SIZE_DIFFERS_AFTER_UPLOAD);
  });

  it("(plan 2026-11-22) a WebDAV MOVE answered 404 once for the temp file just uploaded: the adapter sends it again, the file is placed, no temp is left", async () => {
    const src = s3Side();
    const dst = await davSide({ private: true });
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(2000, 604);
    await src.put("in/a.txt", plain);
    const item = await scanned("a.txt");
    await dst.fault("MOVE", "out/", 404, 1);
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(plain));
    expect(await dst.names("out")).toEqual(["out/a.txt"]); // no .ecs-tmp- left behind
  });

  it("a server error body holding a host name, a file name and a token: the item error holds only the status and the parsed code", async () => {
    const root = unique("dav");
    const creds = { username: "user", password: "pass" };
    await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`t11-xfer/${root}`);
    const body =
      '<?xml version="1.0"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">' +
      "<s:exception>Sabre\\DAV\\Exception\\BadRequest</s:exception>" +
      "<s:message>PUT https://alice:hunter2@files.host.example/dav/tax/secret-return.pdf refused, token=tok_abc123</s:message></d:error>";
    const leaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method !== "PUT") return fetch(req);
      await req.arrayBuffer();
      return new Response(body, { status: 400, headers: { "content-type": "application/xml; charset=utf-8" } });
    }) as typeof fetch;
    const provider = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, { fetch: leaky, retry: noSleep });
    const src = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst: { provider, type: "webdav" } });
    await src.put("in/secret-return.pdf", testBytes(1500, 603));
    const item = await scanned("secret-return.pdf");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const outcome = await transferWhole({ ...ctx, dstType: "webdav" }, item);
    expect(outcome).toEqual({ status: "failed", error: providerError("destination", "HTTP 400, BadRequest") });
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines).toEqual([`run ${run.id}: unmapped destination error: Fatal HTTP 400, BadRequest`]);
    for (const text of [(outcome as { error: string }).error, ...lines]) {
      for (const leak of ["host.example", "secret-return", "tok_abc123", "hunter2", "alice", "://", "Sabre"]) {
        expect(text, leak).not.toContain(leak);
      }
    }
  });

  it("no item error of classify starts with 'source error:' or 'destination error:'; each is a documented text or a rendering of one, and the log never holds the message", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const leakyMessage = "PUT https://user:pw@host.example/dir/secret.txt failed, token=tok_abc123";
    const classes = [
      (o: { status?: number; code?: string }) => new Fatal(leakyMessage, o),
      (o: { status?: number; code?: string }) => new NotFound(leakyMessage, o),
      (o: { status?: number; code?: string }) => new AuthExpired(leakyMessage, o),
    ];
    const statuses = [undefined, 400, 401, 403, 404, 409, 413, 423, 500, 507];
    const codes = [
      undefined,
      "InvalidRequest",
      "not_a_file",
      "duplicate_name",
      "name_case_conflict",
      "InvalidObjectState",
      "EntityTooLarge",
      "quota",
      "storageQuotaExceeded",
      "quotaExceeded",
      "PermissionDenied",
      "Locked",
      "https://user:pw@host.example/x",
      "host.example",
      "secret.txt",
    ];
    const documented = (text: string) =>
      DOCUMENTED_MESSAGES.includes(
        text
          .replace(/(no advice for) \([^)]*\)/, "$1 (DETAIL)")
          .replace(/(every try met a temporary error) \([^)]*\)/, "$1 (CODE)"),
      );
    let n = 0;
    for (const make of classes) {
      for (const status of statuses) {
        for (const code of codes) {
          for (const side of ["source", "destination"] as const) {
            for (const dstType of ["webdav", "s3", undefined] as const) {
              const err = make({ ...(status === undefined ? {} : { status }), ...(code === undefined ? {} : { code }) });
              const text = classify(err, at(side), "run-x", "dir/secret.txt", dstType);
              const what = `${err.name} ${status} ${code} on ${side} (${dstType})`;
              n++;
              expect(text, what).not.toMatch(/^(source|destination) error:/);
              if (err instanceof NotFound && side === "source") expect(text, what).toBe(SOURCE_MISSING);
              else expect(documented(text), `${what}: ${text}`).toBe(true);
              for (const leak of ["host.example", "secret.txt", "tok_abc123", "pw@", "://"]) expect(text, what).not.toContain(leak);
            }
          }
        }
      }
    }
    expect(n).toBe(3 * statuses.length * codes.length * 2 * 3);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toMatch(
        /^run run-x: unmapped (source|destination) error: (Fatal|NotFound|AuthExpired) (HTTP [1-5][0-9]{2}(, [A-Za-z][\w-]*)?|[A-Za-z][\w-]*|no HTTP status)$/,
      );
      for (const leak of ["host.example", "secret.txt", "tok_abc123", "pw@", "://"]) expect(l).not.toContain(leak);
    }
  });
});

describe("a source error raised mid-body reads as the source's (final review, A1)", { timeout: 60_000 }, () => {
  // The body streams while `state.side` already reads "destination", and a source stream's error
  // surfaces through the destination's write: the source's own mark must decide the text.
  const SIZE = 3000;

  /** `src` whose read yields the first 1000 bytes of the file, then fails with `err` (an SFTP READ failing mid-file). */
  function failingMidBody(src: Provider, err: Error): Provider {
    return wrap(src, {
      read: async () => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.error(err);
              return;
            }
            sent = true;
            controller.enqueue(testBytes(1000, 701));
          },
        });
      },
    });
  }

  /** `dst` whose write reads the whole body, as an adapter sending it does, then fails with `err` when given. */
  function draining(dst: Provider, err?: Error): Provider {
    return wrap(dst, {
      write: async (_path: string, body: ReadableStream<Uint8Array>) => {
        const reader = body.getReader();
        for (;;) if ((await reader.read()).done) break;
        if (err !== undefined) throw err;
      },
    });
  }

  for (const kind of ["s3", "dav"] as const) {
    for (const transform of ["plain", "encrypt"] as const) {
      it(`a source stream failing Fatal PermissionDenied mid-body reads accessDenied("source") (${transform}, ${kind} destination)`, async () => {
        const src = s3Side();
        const dst = await dstOf(kind);
        const { run, ctx, scanned } = await setup({ transform, src, dst });
        await src.put("in/a.bin", testBytes(SIZE, 702));
        const item = await scanned("a.bin");
        const refused = new Fatal("sftp read failed: PermissionDenied", { code: "PermissionDenied" });
        // As the Workflow builds its context: each provider's own errors are marked with its side.
        const outcome = await transferWhole(
          {
            ...ctx,
            src: sided(failingMidBody(src.provider, refused), "source"),
            dst: sided(draining(dst.provider), "destination"),
          },
          item,
        );
        expect(outcome).toEqual({ status: "failed", error: accessDenied("source") });
        expect(sideOf(refused)).toBe("source");
        expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: accessDenied("source") });
        expect(await dst.names("out")).toEqual([]);
      });
    }
  }

  it("the same without sided providers (the engine marks the source stream's error itself)", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/b.bin", testBytes(SIZE, 703));
    const item = await scanned("b.bin");
    const refused = new Fatal("sftp read failed: PermissionDenied", { code: "PermissionDenied" });
    const outcome = await transferWhole({ ...ctx, src: failingMidBody(src.provider, refused), dst: draining(dst.provider) }, item);
    expect(outcome).toEqual({ status: "failed", error: accessDenied("source") });
  });

  it("an unmapped source error mid-body reads and logs as the source's", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/c.bin", testBytes(SIZE, 704));
    const item = await scanned("c.bin");
    const failure = new Fatal("sftp read failed: Failure", { code: "SftpFailure" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const outcome = await transferWhole(
      { ...ctx, src: sided(failingMidBody(src.provider, failure), "source"), dst: sided(draining(dst.provider), "destination") },
      item,
    );
    expect(outcome).toEqual({ status: "failed", error: providerError("source", "SftpFailure") });
    expect(logged.mock.calls.map((c) => c.join(" "))).toEqual([`run ${run.id}: unmapped source error: Fatal SftpFailure`]);
  });

  for (const kind of ["s3", "dav"] as const) {
    it(`a destination write error after the whole body was read still reads the destination text (${kind} destination)`, async () => {
      const src = s3Side();
      const dst = await dstOf(kind);
      const { ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put("in/d.bin", testBytes(SIZE, 705));
      const item = await scanned("d.bin");
      const refused = new Fatal("sftp write failed: PermissionDenied", { code: "PermissionDenied" });
      const outcome = await transferWhole(
        { ...ctx, src: sided(src.provider, "source"), dst: sided(draining(dst.provider, refused), "destination") },
        item,
      );
      expect(outcome).toEqual({ status: "failed", error: accessDenied("destination") });
      expect(sideOf(refused)).toBe("destination");
    });
  }

  it("classify: a marked error keeps its side whatever state.side reads; an unmarked one takes state.side", () => {
    const at = (side: State["side"]): State => ({ side, source: null, decryptError: null });
    const fromSource = new Fatal("x", { code: "PermissionDenied" });
    markSide(fromSource, "source");
    expect(classify(fromSource, at("destination"), "run")).toBe(accessDenied("source"));
    const fromDestination = new AuthExpired("x", { status: 401 });
    markSide(fromDestination, "destination");
    expect(classify(fromDestination, at("source"), "run")).toBe(RECONNECT_DST);
    // The first mark wins: a source error the destination's call rethrows stays the source's.
    markSide(fromSource, "destination");
    expect(sideOf(fromSource)).toBe("source");
    // A source NotFound mid-body is the source file gone, not DESTINATION_GONE.
    const gone = new NotFound("x", { status: 404 });
    markSide(gone, "source");
    expect(classify(gone, at("destination"), "run", "a.txt")).toBe(SOURCE_MISSING);
    expect(classify(new Fatal("x", { code: "PermissionDenied" }), at("destination"), "run")).toBe(accessDenied("destination"));
  });
});

describe("S3 credential and quota codes through the real adapter (final review, A2)", { timeout: 60_000 }, () => {
  /**
   * One S3 remote under a fresh prefix of the routed fake, twice: `side` as usual, and `refusing`,
   * whose `method` requests to an object are answered `status` with an S3 error body whose <Code>
   * is `code` (the adapter parses it as it would a real server's).
   */
  function refusingS3(method: string, status: number, code: string): { side: Side; refusing: Provider } {
    const prefix = unique("s3");
    const config = {
      endpoint: S3,
      region: "us-east-1",
      bucket: BUCKET,
      accessKeyId: "t11-AK",
      secretAccessKey: "t11-SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
    };
    const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method !== method || new URL(req.url).searchParams.has("list-type")) return fetch(req);
      await req.arrayBuffer();
      const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>refused</Message></Error>`;
      return new Response(body, { status, headers: { "content-type": "application/xml" } });
    }) as typeof fetch;
    return {
      side: side(createS3Provider(config, { retry: noSleep }), S3, (rel) => `/${BUCKET}/${prefix}/${rel}`, outbound),
      refusing: createS3Provider(config, { fetch: send, retry: noSleep }),
    };
  }

  for (const code of ["InvalidAccessKeyId", "SignatureDoesNotMatch"]) {
    it(`a destination PUT answered 403 ${code} reads the reconnect text, not "refused access"`, async () => {
      const src = s3Side();
      const dst = refusingS3("PUT", 403, code);
      const { run, ctx, scanned } = await setup({ transform: "plain", src, dst: dst.side });
      await src.put("in/a.bin", testBytes(2000, 901));
      const item = await scanned("a.bin");
      expect(await transferWhole({ ...ctx, dst: dst.refusing }, item)).toEqual({ status: "failed", error: RECONNECT_DST });
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: RECONNECT_DST });
    });

    it(`a source GET answered 403 ${code} reads the reconnect text naming the source`, async () => {
      const src = refusingS3("GET", 403, code);
      const dst = s3Side();
      const { ctx, scanned } = await setup({ transform: "plain", src: src.side, dst });
      await src.side.put("in/b.bin", testBytes(2000, 902));
      const item = await scanned("b.bin");
      expect(await transferWhole({ ...ctx, src: src.refusing }, item)).toEqual({ status: "failed", error: RECONNECT_SRC });
    });
  }

  it("a destination PUT answered 403 QuotaExceeded (Ceph RGW) reads DESTINATION_FULL, not \"refused access\"", async () => {
    const src = s3Side();
    const dst = refusingS3("PUT", 403, "QuotaExceeded");
    const { ctx, scanned } = await setup({ transform: "plain", src, dst: dst.side });
    await src.put("in/c.bin", testBytes(2000, 903));
    const item = await scanned("c.bin");
    expect(await transferWhole({ ...ctx, dst: dst.refusing }, item)).toEqual({ status: "failed", error: DESTINATION_FULL });
  });

  it("a destination PUT answered 403 AccessDenied still reads \"refused access\"", async () => {
    const src = s3Side();
    const dst = refusingS3("PUT", 403, "AccessDenied");
    const { ctx, scanned } = await setup({ transform: "plain", src, dst: dst.side });
    await src.put("in/d.bin", testBytes(2000, 904));
    const item = await scanned("d.bin");
    expect(await transferWhole({ ...ctx, dst: dst.refusing }, item)).toEqual({ status: "failed", error: accessDenied("destination") });
  });
});

describe("a body over the destination's request cap (plan 2026-11-22, Task 4, R17)", { timeout: 60_000 }, () => {
  const CAP = 1000;

  /**
   * A WebDAV destination on a private fake whose capabilities say one request carries at most
   * `CAP` bytes, recording the method of every request it sends from the moment it is returned.
   */
  async function cappedDav(): Promise<Side & { methods: string[] }> {
    const fake = createFakeWebdav();
    const methods: string[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      methods.push(req.method);
      return fake.handle(req);
    }) as typeof fetch;
    const root = unique("dav-cap");
    const creds = { username: "user", password: "pass" };
    const deps = { fetch: f, retry: noSleep };
    await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, deps).mkdirs(`t11-xfer/${root}`);
    const real = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, deps);
    const provider = wrap(real, { capabilities: { ...real.capabilities, maxRequestBody: CAP } });
    methods.length = 0;
    return { ...side(provider, DAV, (rel) => `${DAV_ROOT}${root}/${rel}`, (r) => fake.handle(r)), methods };
  }

  /** `src` counting its reads and the cancels of the streams it returned. */
  function counted(src: Provider): { provider: Provider; reads: number; cancels: number } {
    const out = { provider: src, reads: 0, cancels: 0 };
    out.provider = wrap(src, {
      read: async (...args: Parameters<Provider["read"]>) => {
        out.reads++;
        const reader = (await src.read(...args)).getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const { done, value } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          },
          async cancel(reason) {
            out.cancels++;
            await reader.cancel(reason);
          },
        });
      },
    });
    return out;
  }

  it("plain: a 1001-byte file fails OVER_REQUEST_LIMIT with no MKCOL and no PUT, after the source was opened and released; a 1000-byte file copies", async () => {
    const src = s3Side();
    const dst = await cappedDav();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const big = testBytes(CAP + 1, 950);
    const fits = testBytes(CAP, 951);
    await src.put("in/big/x.bin", big);
    await src.put("in/ok/y.bin", fits);
    const counting = counted(src.provider);

    const x = await scanned("big/x.bin");
    dst.methods.length = 0;
    expect(await transferWhole({ ...ctx, src: counting.provider, dstType: "webdav" }, x)).toEqual({
      status: "failed",
      error: OVER_REQUEST_LIMIT,
    });
    expect(dst.methods.filter((m) => m === "PUT" || m === "MKCOL")).toEqual([]);
    expect(dst.methods).toEqual([]);
    // R17: refused on the exact body size, so after the source was opened; its stream is released.
    expect(counting.reads).toBe(1);
    expect(counting.cancels).toBeGreaterThanOrEqual(1);
    expect(await itemOf(run.id, x.path)).toMatchObject({ status: "failed", error: OVER_REQUEST_LIMIT });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 0, bytesDone: 0 });

    const y = await scanned("ok/y.bin");
    expect(await transferWhole({ ...ctx, src: counting.provider, dstType: "webdav" }, y)).toEqual({
      status: "done",
      bytes: CAP,
      dstSize: CAP,
    });
    expect(dst.methods).toContain("PUT");
    expect(await digest(await collect(await dst.provider.read(y.dstPath!)))).toBe(await digest(fits));
    expect(await dst.names("out")).toEqual(["out/ok"]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 1, bytesDone: CAP });
  });

  it("encrypt: the cap applies to the ciphertext — a 900-byte file (1012 bytes encrypted) is refused the same way; an 888-byte one (1000 encrypted) copies", async () => {
    expect(ciphertextSize(900, DEFAULT_CHUNK_SIZE)).toBe(1012);
    expect(ciphertextSize(888, DEFAULT_CHUNK_SIZE)).toBe(CAP);
    const src = s3Side();
    const dst = await cappedDav();
    const { run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const over = testBytes(900, 952);
    const fits = testBytes(888, 953);
    await src.put("in/big/x.bin", over);
    await src.put("in/ok/y.bin", fits);

    const x = await scanned("big/x.bin");
    dst.methods.length = 0;
    expect(await transferWhole({ ...ctx, dstType: "webdav" }, x)).toEqual({ status: "failed", error: OVER_REQUEST_LIMIT });
    expect(dst.methods).toEqual([]);
    expect(await itemOf(run.id, x.path)).toMatchObject({ status: "failed", error: OVER_REQUEST_LIMIT });

    const y = await scanned("ok/y.bin");
    expect(await transferWhole({ ...ctx, dstType: "webdav" }, y)).toEqual({ status: "done", bytes: 888, dstSize: CAP });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read(y.dstPath!))))).toBe(await digest(fits));
    expect(await dst.names("out")).toEqual(["out/ok"]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 1 });
  });
});

// ------------------------------------------------------------------------- a small file read into memory first

describe("transferWhole with bufferUpTo: a small file is read into memory, then written (transfer speed Task 2)", { timeout: 60_000 }, () => {
  const BUFFER = 4 * MiB;

  /**
   * `src` and `dst` noting, in one list and in order: the source's `read` ("src.read"), the end of
   * the stream it returned ("src.end": its last read answered done), that stream's cancel
   * ("src.cancel"), and every method called on the destination ("dst.<method>"). The stream hands on
   * at most `piece` bytes per pull and reads the source only when asked (highWaterMark 0), so a
   * streamed copy cannot have read a file of many pieces whole before the destination is called.
   */
  function observed(src: Provider, dst: Provider, piece = 64 * 1024) {
    const events: string[] = [];
    const source = wrap(src, {
      read: async (...args: Parameters<Provider["read"]>) => {
        events.push("src.read");
        const reader = (await src.read(...args)).getReader();
        let rest: Uint8Array | null = null;
        return new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              let next = rest;
              if (next === null || next.length === 0) {
                const { done, value } = await reader.read();
                if (done) {
                  events.push("src.end");
                  controller.close();
                  return;
                }
                next = value;
              }
              controller.enqueue(next.subarray(0, piece));
              rest = next.subarray(piece);
            },
            async cancel(reason) {
              events.push("src.cancel");
              await reader.cancel(reason);
            },
          },
          { highWaterMark: 0 },
        );
      },
    });
    const destination = new Proxy(dst, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          events.push(`dst.${String(key)}`);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { src: source, dst: destination, events };
  }

  /** The source's stream ended, and before the first destination call; it was never cancelled. */
  function endedBeforeDestination(events: string[]): void {
    const end = events.indexOf("src.end");
    const first = events.findIndex((e) => e.startsWith("dst."));
    expect(events[0], events.join(" ")).toBe("src.read");
    expect(end, events.join(" ")).toBeGreaterThan(0);
    expect(first, events.join(" ")).toBeGreaterThan(end);
    expect(events).not.toContain("src.cancel");
  }

  /** Fills every "random" buffer with one fixed byte: two encryptions of one file are then the same bytes. */
  function fixedRandom<T>(a: T): T {
    const view = a as unknown as ArrayBufferView;
    new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0x5c);
    return a;
  }

  /** The entry without the fields that name its job and run. */
  const comparable = (e: Awaited<ReturnType<typeof getEntry>>) => {
    expect(e).not.toBeNull();
    return { ...e!, jobId: "", lastRunId: "" };
  };

  /** A WebDAV destination on a private fake, recording the method of every request it sends from the moment it is returned. */
  async function loggedDav(): Promise<Side & { methods: string[] }> {
    const fake = createFakeWebdav();
    const methods: string[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      methods.push(req.method);
      return fake.handle(req);
    }) as typeof fetch;
    const root = unique("dav-buf");
    const creds = { username: "user", password: "pass" };
    const deps = { fetch: f, retry: noSleep };
    await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, deps).mkdirs(`t11-xfer/${root}`);
    const provider = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, deps);
    methods.length = 0;
    return { ...side(provider, DAV, (rel) => `${DAV_ROOT}${root}/${rel}`, (r) => fake.handle(r)), methods };
  }

  for (const transform of ["encrypt", "decrypt", "plain"] as const) {
    for (const [label, kind] of [
      ["S3 → WebDAV", "dav"],
      ["S3 → S3", "s3"],
    ] as const) {
      it(`${transform}, ${label}: the destination holds the bytes the streamed call stores, with the same outcome, index entry and counters; the source's stream ended before the first destination call`, async () => {
        const keys = await getAppKeys(env);
        const src = s3Side();
        const streamedDst = await dstOf(kind);
        const bufferedDst = await dstOf(kind);
        const plain = testBytes(3 * MiB + 5, 811);
        const stored = transform === "decrypt" ? await encrypted(keys.subkeys, plain) : plain;
        expect(stored.length).toBeLessThanOrEqual(BUFFER);
        await src.put("in/d/f.bin", stored);
        const a = await setup({ transform, src, dst: streamedDst });
        const b = await setup({ transform, src, dst: bufferedDst });
        const itemA = await a.scanned("d/f.bin");
        const itemB = await b.scanned("d/f.bin");
        const seen = observed(src.provider, bufferedDst.provider);

        // The same file key, nonce prefix and wrap iv for both calls: an encrypted copy must then
        // be the same bytes, header included. (afterEach restores the spy if a call throws.)
        const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(fixedRandom as typeof crypto.getRandomValues);
        const streamed = await transferWhole(a.ctx, itemA);
        const held = await transferWhole({ ...b.ctx, src: seen.src, dst: seen.dst, bufferUpTo: BUFFER }, itemB);
        random.mockRestore();

        expect(streamed).toMatchObject({ status: "done", bytes: stored.length });
        expect(held).toEqual(streamed);
        const bytesA = await collect(await streamedDst.provider.read(itemA.dstPath!));
        const bytesB = await collect(await bufferedDst.provider.read(itemB.dstPath!));
        expect(await digest(bytesB)).toBe(await digest(bytesA));
        if (transform === "encrypt") {
          expect(hexOf(bytesB.subarray(0, 96))).toBe(hexOf(bytesA.subarray(0, 96)));
          expect(await digest(await decrypted(keys.subkeys, bytesB))).toBe(await digest(plain));
        } else {
          expect(await digest(bytesB)).toBe(await digest(plain));
        }
        expect(await bufferedDst.names(parentOf(itemB.dstPath!))).toEqual([itemB.dstPath]); // no temp left
        expect(comparable(await getEntry(env.DB, b.job.id, itemB.path))).toEqual(
          comparable(await getEntry(env.DB, a.job.id, itemA.path)),
        );
        expect(await itemOf(b.run.id, itemB.path)).toMatchObject({ status: "done", error: null });
        expect(await countersOf(b.run)).toEqual(await countersOf(a.run));
        endedBeforeDestination(seen.events);
      });
    }
  }

  it("a file of bufferUpTo + 1 bytes is streamed (the destination's write begins while the source is still open); one of exactly bufferUpTo is read first", async () => {
    const LIMIT = 256 * 1024;
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const over = testBytes(LIMIT + 1, 812);
    const at = testBytes(LIMIT, 813);
    await src.put("in/over.bin", over);
    await src.put("in/at.bin", at);

    const overItem = await scanned("over.bin");
    const s1 = observed(src.provider, dst.provider, 4 * 1024);
    expect(await transferWhole({ ...ctx, src: s1.src, dst: s1.dst, bufferUpTo: LIMIT }, overItem)).toEqual({
      status: "done",
      bytes: LIMIT + 1,
      dstSize: LIMIT + 1,
    });
    const write = s1.events.indexOf("dst.write");
    expect(write, s1.events.join(" ")).toBeGreaterThan(0);
    expect(s1.events.indexOf("src.end"), s1.events.join(" ")).toBeGreaterThan(write);
    expect(await digest(await collect(await dst.provider.read("out/over.bin")))).toBe(await digest(over));

    const atItem = await scanned("at.bin");
    const s2 = observed(src.provider, dst.provider, 4 * 1024);
    expect(await transferWhole({ ...ctx, src: s2.src, dst: s2.dst, bufferUpTo: LIMIT }, atItem)).toEqual({
      status: "done",
      bytes: LIMIT,
      dstSize: LIMIT,
    });
    endedBeforeDestination(s2.events);
    expect(await digest(await collect(await dst.provider.read("out/at.bin")))).toBe(await digest(at));
  });

  it("a 0-byte file copies with bufferUpTo set: the source was opened and ended before the destination was called", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/empty.txt", new Uint8Array(0));
    const item = await scanned("empty.txt");
    const seen = observed(src.provider, dst.provider);
    expect(await transferWhole({ ...ctx, src: seen.src, dst: seen.dst, bufferUpTo: BUFFER }, item)).toEqual({
      status: "done",
      bytes: 0,
      dstSize: 0,
    });
    endedBeforeDestination(seen.events);
    expect(await dst.provider.stat("out/empty.txt")).toMatchObject({ size: 0, isDir: false });
    expect(await dst.names("out")).toEqual(["out/empty.txt"]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: 0 });
  });

  it("a source that yields more bytes than scanned, fewer, or fails 503 mid-body: source_changed, source_changed, a rethrown Transient marked as the source's; the destination got no request in all three", async () => {
    const src = s3Side();
    const dst = await loggedDav();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    for (const name of ["long.bin", "short.bin", "broken.bin"]) await src.put(`in/${name}`, testBytes(4096, 25));
    const long = await scanned("long.bin");
    const short = await scanned("short.bin");
    const broken = await scanned("broken.bin");
    const buffering = { ...ctx, bufferUpTo: BUFFER };

    dst.methods.length = 0;
    expect(await transferWhole({ ...buffering, src: growingSource(src.provider) }, long)).toEqual({
      status: "failed",
      error: "source_changed",
    });
    expect(dst.methods).toEqual([]);

    const shorter = wrap(src.provider, { read: async () => streamOfPieces(testBytes(4096, 25).subarray(0, 4095)) });
    expect(await transferWhole({ ...buffering, src: shorter }, short)).toEqual({ status: "failed", error: "source_changed" });
    expect(dst.methods).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 2, filesDone: 0, bytesDone: 0 });

    const failure = new Transient("S3 GetObject: 503 mid-body", { status: 503 });
    const failing = wrap(src.provider, {
      read: async () => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) return controller.error(failure);
            sent = true;
            controller.enqueue(testBytes(1000, 25));
          },
        });
      },
    });
    let caught: unknown = null;
    await transferWhole({ ...buffering, src: failing }, broken).catch((e: unknown) => (caught = e));
    expect(caught).toBe(failure);
    expect(sideOf(failure)).toBe("source");
    expect(dst.methods).toEqual([]);
    // Left for the step's retry: untouched, nothing counted.
    expect(await itemOf(run.id, broken.path)).toMatchObject({ status: "pending", error: null });
    expect(await reload(run)).toMatchObject({ filesFailed: 2, filesDone: 0, bytesDone: 0 });
    expect(await dst.names("out")).toEqual([]);
  });

  it("with a claim: an attempt whose item was taken over before the move moves nothing, deletes its temp and changes no row: item, run counters, index entry, repair flag", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/f/a.bin", testBytes(2 * MiB + 3, 502));
    const item = await scanned("f/a.bin");
    const dstPath = item.dstPath!;
    // The entry a previous run left, flagged for repair by a verify.
    await upsertEntry(env.DB, {
      jobId: job.id,
      path: item.path,
      size: 1,
      mtime: null,
      validator: null,
      dstPath,
      dstSize: 1,
      lastRunId: run.id,
      keyId: null,
    });
    await env.DB.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path = ?").bind(job.id, item.path).run();
    await setClaim(run.id, item.path, CLAIM_A);
    const counters = await countersOf(run);
    const entry = await entryRowOf(job.id, item.path);
    expect(entry).toMatchObject({ repair: 1, size: 1 });

    const a = pausing(dst.provider, "write");
    const seen = observed(src.provider, a.provider);
    const attempt = transferWhole({ ...ctx, src: seen.src, dst: seen.dst, claim: CLAIM_A, bufferUpTo: BUFFER }, item);
    await a.paused;
    await takeOver(run.id, item.path, CLAIM_A, CLAIM_B);
    a.release();
    expect(await attempt).toEqual({ status: "lost" });

    endedBeforeDestination(seen.events);
    expect(a.written).toEqual([await tempPathFor(dstPath, run.id, CLAIM_A)]);
    expect(a.moved).toEqual([]);
    expect(await namesIn(dst.provider, parentOf(dstPath))).toEqual([]); // temp deleted, nothing placed
    expect(await rowOf(run.id, item.path)).toEqual({ status: "active", error: null, size: item.size, claim: CLAIM_B });
    expect(await countersOf(run)).toEqual(counters);
    expect(await entryRowOf(job.id, item.path)).toEqual(entry);
  });

  it("in a timed step the time spent reading into memory is the kind `buffer`, once per buffered file; a streamed file adds none", async () => {
    const LIMIT = 64 * 1024;
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/small.bin", testBytes(LIMIT, 814));
    await src.put("in/large.bin", testBytes(LIMIT + 1, 815));
    const small = await scanned("small.bin");
    const large = await scanned("large.bin");
    const lines: string[] = [];
    await withStepTiming(
      ctx.run.id,
      "batch:0",
      async () => {
        expect(await transferWhole({ ...ctx, bufferUpTo: LIMIT }, small)).toMatchObject({ status: "done" });
        expect(await transferWhole({ ...ctx, bufferUpTo: LIMIT }, large)).toMatchObject({ status: "done" });
      },
      (line) => lines.push(line),
    );
    expect(lines).toHaveLength(1);
    const { k } = JSON.parse(lines[0]!) as { k: Record<string, [number, number, number]> };
    expect(k.buffer?.[0]).toBe(1);

    // Outside a timed step nothing is timed, and the copy is the same.
    await src.put("in/again.bin", testBytes(LIMIT, 816));
    expect(await transferWhole({ ...ctx, bufferUpTo: LIMIT }, await scanned("again.bin"))).toMatchObject({ status: "done" });
  });

  it("a size settled at transfer time (Plan 3C D19) with bufferUpTo: the stat's size is adopted and read whole (one allocation of the new size) before the destination is called; the same outcome, index entry and counters as the streamed call", async () => {
    const src = await davSide();
    const dst = s3Side();
    const bytes = testBytes(5000, 817);
    await src.put("in/Report.docx", bytes);
    // As in the D19 test: the listing says 4000 bytes, the stat settles it at 5000.
    const source = settling(src.provider, { flag: true, listed: () => 4000 });
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src: { ...src, provider: source }, dst });
    const item = await scanned("Report.docx");
    expect(item).toMatchObject({ size: 4000, validator: null });
    await env.DB.prepare("UPDATE runs SET files_total = 1, bytes_total = 4000 WHERE id = ?").bind(run.id).run();

    const seen = observed(source, dst.provider);
    const dstSize = ciphertextSize(5000, DEFAULT_CHUNK_SIZE);
    expect(await transferWhole({ ...ctx, src: seen.src, dst: seen.dst, bufferUpTo: BUFFER }, item)).toEqual({
      status: "done",
      bytes: 5000,
      dstSize,
    });
    endedBeforeDestination(seen.events);
    expect(await decrypted(subkeys, await collect(await dst.provider.read("out/Report.docx")))).toEqual(bytes);
    expect(await getEntry(env.DB, job.id, "Report.docx")).toMatchObject({ size: 5000, dstSize, validator: null, mtime: item.mtime });
    expect(await itemOf(run.id, "Report.docx")).toMatchObject({ status: "done", size: 5000, error: null });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0, bytesDone: 5000, bytesTotal: 5000 });
  });
});

// ------------------------------------------------------------------------- the stat with the read (transfer speed Task 5)

describe("transferWhole: the source's stat comes with the read (transfer speed Task 5, R9)", { timeout: 60_000 }, () => {
  /**
   * `src` noting, in order, every call of `readWithEntry`, `stat` and `read`, and the end
   * (`<call>.end`) or cancel (`<call>.cancel`) of each stream they returned; `openAt` holds, for
   * each call, how many of the source's calls and streams were still open when it began, and
   * `maxOpen()` the most ever open at once. `entryOf` replaces the entry `readWithEntry` answers.
   */
  function watched(src: Provider, entryOf: (e: Entry | null) => Entry | null = (e) => e) {
    const events: string[] = [];
    const openAt: number[] = [];
    let open = 0;
    let maxOpen = 0;
    const opened = () => {
      open++;
      maxOpen = Math.max(maxOpen, open);
    };
    const track = (name: string, s: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
      opened();
      const reader = s.getReader();
      let closed = false;
      const close = (what: string) => {
        if (closed) return;
        closed = true;
        open--;
        events.push(`${name}.${what}`);
      };
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const r = await reader.read();
          if (r.done) {
            close("end");
            controller.close();
          } else controller.enqueue(r.value);
        },
        async cancel(reason) {
          close("cancel");
          await reader.cancel(reason);
        },
      });
    };
    async function call<T>(name: string, fn: () => Promise<T>): Promise<T> {
      events.push(name);
      openAt.push(open);
      opened();
      try {
        return await fn();
      } finally {
        open--;
      }
    }
    const provider = wrap(src, {
      readWithEntry: async (path: string) => {
        const got = await call("readWithEntry", () => src.readWithEntry!(path));
        return { entry: entryOf(got.entry), body: track("readWithEntry", got.body) };
      },
      stat: (path: string) => call("stat", () => src.stat(path)),
      read: async (...args: Parameters<Provider["read"]>) => track("read", await call("read", () => src.read(...args))),
    });
    return { provider, events, openAt, maxOpen: () => maxOpen };
  }

  it("(8) S3 → WebDAV, a file unchanged since the scan: one GET of the source and no HEAD; the copy and its index entry as before", async () => {
    const log: string[] = [];
    const src = loggedS3Side("src", log);
    const dst = await davSide();
    const { job, run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(70 * 1024, 901);
    await src.put("in/u.bin", plain);
    const item = await scanned("u.bin");
    log.length = 0; // the scan's listing
    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    expect(log).toEqual(["GET src"]);
    expect(await decrypted(subkeys, await collect(await dst.provider.read(item.dstPath!)))).toEqual(plain);
    expect(await getEntry(env.DB, job.id, item.path)).toEqual({
      jobId: job.id,
      path: item.path,
      size: item.size,
      mtime: item.mtime,
      validator: item.validator,
      dstPath: item.dstPath,
      dstSize: size,
      lastRunId: run.id,
      keyId: subkeys.fingerprint,
      // Migration 0019: a copied entry is not marked by any run.
      seenRunId: null,
    });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length, filesFailed: 0 });
  });

  it("(8) the same through the source's own entry on WebDAV: one GET, no PROPFIND of the source", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(4000, 902);
    await src.put("in/w.bin", bytes);
    const item = await scanned("w.bin");
    const seen = watched(src.provider);
    expect(await transferWhole({ ...ctx, src: seen.provider }, item)).toEqual({ status: "done", bytes: 4000, dstSize: 4000 });
    expect(seen.events).toEqual(["readWithEntry", "readWithEntry.end"]);
    expect(await collect(await dst.provider.read("out/w.bin"))).toEqual(bytes);
  });

  for (const [label, entryOf] of [
    ["(10) an entry with another modification time", (e: Entry | null) => (e === null ? null : { ...e, mtime: (e.mtime ?? 0) + 60_000 })],
    ["(10) an entry with another size", (e: Entry | null) => (e === null ? null : { ...e, size: e.size + 1 })],
    ["(10) an entry with another validator", (e: Entry | null) => (e === null ? null : { ...e, validator: "other-etag" })],
    ["(10) an entry that is a folder", (e: Entry | null) => (e === null ? null : { ...e, size: 0, isDir: true })],
    ["(11) no entry (null)", () => null],
  ] as const) {
    it(`${label} while stat answers the snapshot: that body is cancelled before stat is called, then a plain read; the file is copied`, async () => {
      const src = s3Side();
      const dst = await davSide();
      const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
      const bytes = testBytes(3000, 903);
      await src.put("in/n.bin", bytes);
      const item = await scanned("n.bin");
      const seen = watched(src.provider, entryOf);
      expect(await transferWhole({ ...ctx, src: seen.provider }, item)).toEqual({ status: "done", bytes: 3000, dstSize: 3000 });
      expect(seen.events).toEqual(["readWithEntry", "readWithEntry.cancel", "stat", "read", "read.end"]);
      // Never two of the file's source calls or streams open at once.
      expect(seen.openAt).toEqual([0, 0, 0]);
      expect(seen.maxOpen()).toBe(1);
      expect(await collect(await dst.provider.read("out/n.bin"))).toEqual(bytes);
      expect(await itemOf(run.id, "n.bin")).toMatchObject({ status: "done", error: null });
    });
  }

  it("(9, R9) an entry that confirms the snapshot never hides a body of another length: one byte more fails source_changed, nothing written", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/grow.bin", testBytes(4096, 25));
    const item = await scanned("grow.bin");
    const longer = testBytes(4097, 25);
    const growing = wrap(src.provider, {
      readWithEntry: async (path: string) => ({ entry: await src.provider.stat(path), body: streamOfPieces(longer.subarray(0, 4096), longer.subarray(4096)) }),
    });
    expect(await transferWhole({ ...ctx, src: growing }, item)).toEqual({ status: "failed", error: "source_changed" });
    expect(await dst.names("out")).toEqual([]);
  });

  it("(12) readWithEntry answering NotFound: the item fails source_missing (SOURCE_NAME_NOT_UTF8 for a name holding U+FFFD), with no stat", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx } = await setup({ transform: "plain", src, dst });
    for (const [rel, expected] of [
      ["gone.bin", "source_missing"],
      ["caf�.bin", SOURCE_NAME_NOT_UTF8],
    ] as const) {
      await upsertScanned(env.DB, run.id, [{ path: rel, size: 10, mtime: null, isDir: false, validator: null }]);
      expect(await updateItem(env.DB, run.id, rel, { action: "copy", dstPath: `out/${rel}` })).toBe(true);
      const item = await itemOf(run.id, rel);
      const calls: string[] = [];
      const missing = wrap(src.provider, {
        readWithEntry: async () => {
          calls.push("readWithEntry");
          throw new NotFound("s3 GetObject failed: HTTP 404", { status: 404 });
        },
        stat: async (path: string) => {
          calls.push("stat");
          return src.provider.stat(path);
        },
      });
      expect(await transferWhole({ ...ctx, src: missing }, item), rel).toEqual({ status: "failed", error: expected });
      expect(calls, rel).toEqual(["readWithEntry"]);
      expect(await itemOf(run.id, rel), rel).toMatchObject({ status: "failed", error: expected });
    }
    expect(await dst.names("out")).toEqual([]);
  });

  it("(13) versions kept on an S3 destination: readWithEntry is never called, the old object is copied aside before the source is opened", async () => {
    const src = s3Side();
    const dst = s3Side();
    const r = await replacing(src, dst);
    const s = tracing(src.provider);
    let withEntry = 0;
    const counting = wrap(s.provider, {
      readWithEntry: async () => {
        withEntry++;
        throw new Error("readWithEntry must not be called");
      },
    });
    expect(await transferWhole({ ...r.ctx2, src: counting }, r.item)).toMatchObject({ status: "done" });
    expect(withEntry).toBe(0);
    expect(s.calls).toEqual(["stat in/a.txt", "read in/a.txt"]);
    expect(await readDigest(dst.provider, r.versionPath)).toBe(await digest(r.firstCiphertext));
  });

  it("(13) versions kept on a WebDAV destination (atomic moves: the old copy is moved aside later): readWithEntry is used", async () => {
    const src = s3Side();
    const dst = await davSide();
    const r = await replacing(src, dst);
    const seen = watched(src.provider);
    expect(await transferWhole({ ...r.ctx2, src: seen.provider }, r.item)).toMatchObject({ status: "done" });
    expect(seen.events).toEqual(["readWithEntry", "readWithEntry.end"]);
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toHaveLength(1);
  });

  it("(14) a source without readWithEntry (as Drive and SFTP): stat, then read, as before", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(2000, 904);
    await src.put("in/p.bin", bytes);
    const item = await scanned("p.bin");
    const s = tracing(wrap(src.provider, { readWithEntry: undefined }));
    expect(await transferWhole({ ...ctx, src: s.provider }, item)).toEqual({ status: "done", bytes: 2000, dstSize: 2000 });
    expect(s.calls).toEqual(["stat in/p.bin", "read in/p.bin"]);
    expect(await collect(await dst.provider.read("out/p.bin"))).toEqual(bytes);
  });

  it("(fix round 1, the R9 latch) a source whose read's entry always disagrees while its stat confirms: the first file costs three calls, every later one stat then read, and readWithEntry is not called again", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    const files = [0, 1, 2].map((i) => testBytes(1500 + i, 905 + i));
    for (const [i, bytes] of files.entries()) await src.put(`in/l${i}.bin`, bytes);
    const items: RunItem[] = [];
    for (let i = 0; i < files.length; i++) items.push(await scanned(`l${i}.bin`));
    // As a server whose GET Last-Modified is a minute off its HEAD's.
    const seen = watched(src.provider, (e) => (e === null ? null : { ...e, mtime: (e.mtime ?? 0) + 60_000 }));
    const c = { ...ctx, src: seen.provider };
    const perFile: string[][] = [];
    for (const [i, item] of items.entries()) {
      const from = seen.events.length;
      expect(await transferWhole(c, item), item.path).toEqual({ status: "done", bytes: files[i]!.length, dstSize: files[i]!.length });
      perFile.push(seen.events.slice(from));
    }
    expect(perFile).toEqual([
      ["readWithEntry", "readWithEntry.cancel", "stat", "read", "read.end"],
      ["stat", "read", "read.end"],
      ["stat", "read", "read.end"],
    ]);
    for (const [i, bytes] of files.entries()) expect(await collect(await dst.provider.read(`out/l${i}.bin`))).toEqual(bytes);
    // Another provider object (the next step's) tries the read's entry again.
    const fresh = watched(src.provider);
    await src.put("in/l9.bin", testBytes(700, 909));
    expect(await transferWhole({ ...ctx, src: fresh.provider }, await scanned("l9.bin"))).toMatchObject({ status: "done" });
    expect(fresh.events).toEqual(["readWithEntry", "readWithEntry.end"]);
  });

  it("(fix round 1) no latch for a file that did change, nor for an entry that is no file description (null, a folder): the next file still reads with its entry", async () => {
    const cases: [string, (e: Entry | null) => Entry | null][] = [
      ["null", () => null],
      ["a folder", (e) => (e === null ? null : { ...e, size: 0, isDir: true })],
    ];
    for (const [label, entryOf] of cases) {
      const src = s3Side();
      const dst = await davSide();
      const { ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put("in/a.bin", testBytes(800, 910));
      await src.put("in/b.bin", testBytes(900, 911));
      const a = await scanned("a.bin");
      const b = await scanned("b.bin");
      let first = true;
      // Only the first file's entry is replaced.
      const seen = watched(src.provider, (e) => {
        if (!first) return e;
        first = false;
        return entryOf(e);
      });
      const c = { ...ctx, src: seen.provider };
      expect(await transferWhole(c, a), label).toMatchObject({ status: "done" });
      const from = seen.events.length;
      expect(await transferWhole(c, b), label).toMatchObject({ status: "done" });
      expect(seen.events.slice(from), label).toEqual(["readWithEntry", "readWithEntry.end"]);
    }
    // A changed file: its entry and its stat both disagree with the snapshot.
    const src = s3Side();
    const dst = await davSide();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/x.bin", testBytes(600, 912));
    await src.put("in/y.bin", testBytes(650, 913));
    const x = await scanned("x.bin");
    const y = await scanned("y.bin");
    await src.put("in/x.bin", testBytes(601, 914));
    const seen = watched(src.provider);
    const c = { ...ctx, src: seen.provider };
    expect(await transferWhole(c, x)).toEqual({ status: "failed", error: "source_changed" });
    expect(seen.events).toEqual(["readWithEntry", "readWithEntry.cancel", "stat"]);
    const from = seen.events.length;
    expect(await transferWhole(c, y)).toMatchObject({ status: "done" });
    expect(seen.events.slice(from)).toEqual(["readWithEntry", "readWithEntry.end"]);
  });

  it("(fix round 1) readWithEntry answering AuthExpired: the item fails with the reconnect message naming the source, as a read answering it does today; nothing is written", async () => {
    const outcomes: unknown[] = [];
    for (const how of ["readWithEntry", "read"] as const) {
      const src = s3Side();
      const dst = await davSide();
      const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put("in/k.bin", testBytes(300, 915));
      const item = await scanned("k.bin");
      const refused = new AuthExpired("s3 GetObject failed: HTTP 401", { status: 401 });
      const failing = async () => {
        throw refused;
      };
      // As the Workflow builds its context: the source's own errors are marked with its side.
      const source = sided(wrap(src.provider, how === "readWithEntry" ? { readWithEntry: failing } : { read: failing }), "source");
      const outcome = await transferWhole({ ...ctx, src: source }, item);
      outcomes.push(outcome);
      expect(outcome, how).toEqual({ status: "failed", error: RECONNECT_SRC });
      expect(sideOf(refused), how).toBe("source");
      expect(await itemOf(run.id, item.path), how).toMatchObject({ status: "failed", error: RECONNECT_SRC });
      expect(await dst.names("out"), how).toEqual([]);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
  });

  it("(fix round 1) a confirmed body that fails mid-stream under bufferUpTo is the source's failure, before any destination call, as a read's body failing is today", async () => {
    const outcomes: unknown[] = [];
    for (const how of ["readWithEntry", "read"] as const) {
      const src = s3Side();
      const dst = await davSide();
      const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
      await src.put("in/m.bin", testBytes(3000, 916));
      const item = await scanned("m.bin");
      const refused = new Fatal("sftp read failed: PermissionDenied", { code: "PermissionDenied" });
      /** The first 1000 bytes, then `refused`. */
      const failingBody = () => {
        let sent = false;
        return new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.error(refused);
              return;
            }
            sent = true;
            controller.enqueue(testBytes(1000, 917));
          },
        });
      };
      const source = sided(
        wrap(
          src.provider,
          how === "readWithEntry"
            ? { readWithEntry: async (path: string) => ({ entry: await src.provider.stat(path), body: failingBody() }) }
            : { read: async () => failingBody() },
        ),
        "source",
      );
      const d = recording(dst.provider);
      const outcome = await transferWhole({ ...ctx, src: source, dst: d.provider, bufferUpTo: 4 * MiB }, item);
      outcomes.push(outcome);
      expect(outcome, how).toEqual({ status: "failed", error: accessDenied("source") });
      expect(d.calls, how).toEqual([]); // no destination request at all
      expect(await itemOf(run.id, item.path), how).toMatchObject({ status: "failed", error: accessDenied("source") });
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
  });
});

describe("transferWhole: bytes and size classes in the step's timing (transfer speed Task 5c)", { timeout: 60_000 }, () => {
  type Line = { k: Record<string, [number, number, number]>; s: Record<string, number> };
  const SMALL = 4 * MiB;
  const NEW_KEYS = ["src.bytes", "dst.bytes", "small.bytes", "large.bytes", "file.small", "file.large"];

  /** The one timing line of a timed `batch:0` step that runs `fn`. */
  async function timed(runId: string, fn: () => Promise<void>): Promise<Line> {
    const lines: string[] = [];
    await withStepTiming(runId, "batch:0", fn, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0]!) as Line;
    for (const [kind, v] of Object.entries(line.k)) for (const n of v) expect(Number.isNaN(n), kind).toBe(false);
    for (const [what, n] of Object.entries(line.s)) expect(Number.isNaN(n), what).toBe(false);
    return line;
  }

  /** None of the counters and kinds Task 5c adds. */
  const noneNew = (line: Line, label: string) => {
    for (const key of NEW_KEYS) {
      expect(line.s[key], `${label}: ${key}`).toBeUndefined();
      expect(line.k[key], `${label}: ${key}`).toBeUndefined();
    }
  };

  it("5. an encrypt copy of 3 MiB + 5 bytes with smallUpTo 4 MiB: src.bytes and small.bytes its size, dst.bytes the ciphertext's, file.small once; a plain 5 MiB copy is large; a 0-byte file is small with no NaN anywhere", async () => {
    const src = s3Side();
    const dst = await davSide();
    const enc = await setup({ transform: "encrypt", src, dst });
    await src.put("in/e.bin", testBytes(3 * MiB + 5, 901));
    const item = await enc.scanned("e.bin");
    const line = await timed(enc.run.id, async () => {
      expect(await transferWhole({ ...enc.ctx, smallUpTo: SMALL }, item)).toMatchObject({ status: "done" });
    });
    expect(line.s["src.bytes"]).toBe(3_145_733);
    expect(line.s["dst.bytes"]).toBe(enc.ctx.mapper.expectedDstSize(3_145_733));
    expect(line.s["dst.bytes"]).toBe(ciphertextSize(3_145_733, DEFAULT_CHUNK_SIZE));
    expect(line.k["file.small"]?.[0]).toBe(1);
    expect(line.s["small.bytes"]).toBe(3_145_733);
    expect(line.k["file.large"]).toBeUndefined();
    expect(line.s["large.bytes"]).toBeUndefined();

    const pSrc = s3Side();
    const pDst = s3Side();
    const plain = await setup({ transform: "plain", src: pSrc, dst: pDst });
    await pSrc.put("in/big.bin", testBytes(5 * MiB, 902));
    await pSrc.put("in/zero.bin", new Uint8Array(0));
    const big = await plain.scanned("big.bin");
    const zero = await plain.scanned("zero.bin");
    const large = await timed(plain.run.id, async () => {
      expect(await transferWhole({ ...plain.ctx, smallUpTo: SMALL }, big)).toMatchObject({ status: "done" });
    });
    expect(large.k["file.large"]?.[0]).toBe(1);
    expect(large.s["large.bytes"]).toBe(5_242_880);
    expect(large.s["src.bytes"]).toBe(5_242_880);
    expect(large.s["dst.bytes"]).toBe(5_242_880);
    expect(large.k["file.small"]).toBeUndefined();
    expect(large.s["small.bytes"]).toBeUndefined();

    const empty = await timed(plain.run.id, async () => {
      expect(await transferWhole({ ...plain.ctx, smallUpTo: SMALL }, zero)).toEqual({ status: "done", bytes: 0, dstSize: 0 });
    });
    expect(empty.k["file.small"]?.[0]).toBe(1);
    expect(empty.k["file.large"]).toBeUndefined();
    for (const key of ["src.bytes", "dst.bytes", "small.bytes"]) expect(empty.s[key] ?? 0, key).toBe(0);
    expect(empty.s["large.bytes"]).toBeUndefined();
  });

  it("6. without smallUpTo: src.bytes and dst.bytes are counted, no size-class kind or counter; outside a timed step the copy is as before", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/a.bin", testBytes(70_001, 903));
    const item = await scanned("a.bin");
    const line = await timed(run.id, async () => {
      expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: 70_001, dstSize: 70_001 });
    });
    expect(line.s["src.bytes"]).toBe(70_001);
    expect(line.s["dst.bytes"]).toBe(70_001);
    for (const key of ["file.small", "file.large"]) expect(line.k[key], key).toBeUndefined();
    for (const key of ["small.bytes", "large.bytes"]) expect(line.s[key], key).toBeUndefined();

    // No timer: nothing to count into, and the same outcome.
    await src.put("in/b.bin", testBytes(4_000, 904));
    expect(await transferWhole({ ...ctx, smallUpTo: SMALL }, await scanned("b.bin"))).toEqual({ status: "done", bytes: 4_000, dstSize: 4_000 });
    expect(await reload(run)).toMatchObject({ filesDone: 2, bytesDone: 74_001 });
  });

  it("7. nothing is counted for a file that fails source_changed, one whose destination answers 401, a call that rethrows a Transient, a second call for an item already done, or a lost attempt (before its move, and after it: the R17 window)", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    const sized = { ...ctx, smallUpTo: SMALL };

    // source_changed
    await src.put("in/changed.bin", testBytes(5000, 905));
    const changed = await scanned("changed.bin");
    await src.put("in/changed.bin", testBytes(5001, 905));
    noneNew(
      await timed(run.id, async () => {
        expect(await transferWhole(sized, changed)).toEqual({ status: "failed", error: "source_changed" });
      }),
      "source_changed",
    );

    // The destination answers 401.
    await src.put("in/denied.bin", testBytes(3000, 906));
    const denied = await scanned("denied.bin");
    await dst.fault("PUT", "out/", 401);
    noneNew(
      await timed(run.id, async () => {
        expect(await transferWhole(sized, denied)).toEqual({ status: "failed", error: RECONNECT_DST });
      }),
      "401",
    );

    // A Transient, rethrown for the step's retry.
    await src.put("in/busy.bin", testBytes(3000, 907));
    const busy = await scanned("busy.bin");
    await dst.fault("PUT", "out/", 503);
    noneNew(
      await timed(run.id, async () => {
        await expect(transferWhole(sized, busy)).rejects.toBeInstanceOf(Transient);
      }),
      "Transient",
    );

    // A second call for an item already done: the recorded outcome, nothing counted.
    expect(await transferWhole(sized, busy)).toMatchObject({ status: "done" });
    noneNew(
      await timed(run.id, async () => {
        expect(await transferWhole(sized, busy)).toMatchObject({ status: "done" });
      }),
      "recorded",
    );

    // Lost before its move: taken over while its write was under way.
    await src.put("in/f/lost.bin", testBytes(2 * MiB + 3, 908));
    const lost = await scanned("f/lost.bin");
    await setClaim(run.id, lost.path, CLAIM_A);
    noneNew(
      await timed(run.id, async () => {
        const a = pausing(dst.provider, "write");
        const attempt = transferWhole({ ...sized, dst: a.provider, claim: CLAIM_A }, lost);
        await a.paused;
        await takeOver(run.id, lost.path, CLAIM_A, CLAIM_B);
        a.release();
        expect(await attempt).toEqual({ status: "lost" });
      }),
      "lost before the move",
    );

    // Lost after its move (R17): the holder B records the copy in the same step; only B's copy is counted.
    await src.put("in/f/late.bin", testBytes(2 * MiB + 7, 909));
    const late = await scanned("f/late.bin");
    await setClaim(run.id, late.path, CLAIM_A);
    const both = await timed(run.id, async () => {
      const a = pausing(dst.provider, "move");
      const stale = transferWhole({ ...sized, dst: a.provider, claim: CLAIM_A }, late);
      await a.paused;
      await takeOver(run.id, late.path, CLAIM_A, CLAIM_B);
      expect(await transferWhole({ ...sized, claim: CLAIM_B }, late)).toMatchObject({ status: "done" });
      a.release();
      expect(await stale).toEqual({ status: "lost" });
    });
    expect(both.k["file.small"]?.[0]).toBe(1);
    expect(both.s["src.bytes"]).toBe(2 * MiB + 7);
    expect(both.s["small.bytes"]).toBe(2 * MiB + 7);
    expect(both.s["dst.bytes"]).toBe(ciphertextSize(2 * MiB + 7, DEFAULT_CHUNK_SIZE));
  });

  it("8. an adopted size (D19): src.bytes and small.bytes are the adopted size, the one the index entry records", async () => {
    const src = await davSide();
    const dst = s3Side();
    await src.put("in/Report.docx", testBytes(5000, 910));
    const source = settling(src.provider, { flag: true, listed: () => 4000 });
    const { job, run, ctx, scanned } = await setup({ transform: "encrypt", src: { ...src, provider: source }, dst });
    const item = await scanned("Report.docx");
    expect(item.size).toBe(4000);
    const line = await timed(run.id, async () => {
      expect(await transferWhole({ ...ctx, smallUpTo: SMALL }, item)).toMatchObject({ status: "done", bytes: 5000 });
    });
    expect(await getEntry(env.DB, job.id, "Report.docx")).toMatchObject({ size: 5000 });
    expect(line.s["src.bytes"]).toBe(5000);
    expect(line.s["small.bytes"]).toBe(5000);
    expect(line.s["dst.bytes"]).toBe(ciphertextSize(5000, DEFAULT_CHUNK_SIZE));
    expect(line.k["file.small"]?.[0]).toBe(1);
  });
});

describe("transferWhole to Dropbox: a large whole file through the write's own session, a small one through files/upload (Dropbox plan Task 6)", { timeout: 60_000 }, () => {
  it("a 5 MiB file: start, one append of every byte, finish; a 1 KiB file: one files/upload", async () => {
    const src = s3Side();
    const d = privateDropbox();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst: { provider: d.provider, type: "dropbox" } });
    const big = testBytes(5 * MiB, 3001);
    const small = testBytes(1024, 3002);
    await src.put("in/big.bin", big);
    await src.put("in/small.bin", small);
    expect(await transferWhole(ctx, await scanned("big.bin"))).toEqual({ status: "done", bytes: big.length, dstSize: big.length });
    expect(await transferWhole(ctx, await scanned("small.bin"))).toEqual({ status: "done", bytes: small.length, dstSize: small.length });
    const routes = d.sent.filter((x) => x.route !== "files/get_metadata").map((x) => [x.route, x.bytes]);
    expect(routes).toEqual([
      ["files/upload_session/start", 0],
      ["files/upload_session/append_v2", big.length],
      ["files/upload_session/finish", 0],
      ["files/upload", small.length],
    ]);
    expect(await digest(await collect(await d.provider.read("out/big.bin")))).toBe(await digest(big)); // toEqual on 5 MiB is slow
    expect(await collect(await d.provider.read("out/small.bin"))).toEqual(small);
    expect(d.fake.pendingSessions()).toBe(0);
  });
});

describe("transferWhole to pCloud: a file under the part threshold goes whole through one uploadfile, never a session (pCloud plan Task 6)", { timeout: 60_000 }, () => {
  it("a 5 MiB file and a 1 KiB file: each one uploadfile under a temp name, then a rename; no upload_* call", async () => {
    const src = s3Side();
    const d = privatePcloud();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst: { provider: d.provider, type: "pcloud" } });
    expect(d.provider.capabilities.multipartUpload).toBe(true);
    const big = testBytes(5 * MiB, 3011);
    const small = testBytes(1024, 3012);
    await src.put("in/big.bin", big);
    await src.put("in/small.bin", small);
    expect(await transferWhole(ctx, await scanned("big.bin"))).toEqual({ status: "done", bytes: big.length, dstSize: big.length });
    expect(await transferWhole(ctx, await scanned("small.bin"))).toEqual({ status: "done", bytes: small.length, dstSize: small.length });
    const puts = d.sent.filter((x) => x.method === "uploadfile").map((x) => x.bytes);
    expect(puts).toEqual([big.length, small.length]);
    expect(d.sent.filter((x) => x.method.startsWith("upload_"))).toEqual([]);
    expect(await digest(await collect(await d.provider.read("out/big.bin")))).toBe(await digest(big)); // toEqual on 5 MiB is slow
    expect(await collect(await d.provider.read("out/small.bin"))).toEqual(small);
    expect(d.fake.pendingSessions()).toBe(0);
  });
});

// ------------------------------------------------------------------------- a stored size over one upload

describe("a stored size over one upload (plan 2026-12-04, SFTP big files, Task 3)", () => {
  it("no other destination reaches either check: for each adapter with parts, every part size the API accepts and each transform, the largest whole body is at most maxSingleUpload; without parts (WebDAV) the request limit comes first", async () => {
    const all = await adapterCapabilities();
    const failures: string[] = [];
    let rows = 0;
    for (const [type, caps] of Object.entries(all) as [RemoteType, Capabilities][]) {
      if (!caps.multipartUpload) {
        // Every file goes whole; `place` refuses a body over maxRequestBody first, so neither the
        // check in `copy` nor the one in `place` against maxSingleUpload can be true. (An SFTP
        // remote set to "whole files only" is the one destination without parts whose limit is
        // under its request limit: the SFTP engine tests cover it.)
        expect(type).toBe("webdav");
        expect(caps.maxSingleUpload, type).toBeGreaterThanOrEqual(caps.maxRequestBody);
        continue;
      }
      for (let mib = MIN_PART_SIZE_MIB; mib <= 1024; mib++) {
        for (const transform of ["encrypt", "plain", "decrypt"] as const) {
          const threshold = partThresholdBytes(jobFixture({ partSizeMib: mib, transform }), caps);
          // A file of at most `threshold` stored source bytes goes whole. Its body: the
          // ciphertext for encrypt; for plain the file itself; for decrypt the plaintext, which
          // is smaller than the ciphertext the item's size is.
          const body = transform === "encrypt" ? ciphertextSize(threshold, DEFAULT_CHUNK_SIZE) : threshold;
          rows++;
          if (body > caps.maxSingleUpload) failures.push(`${type}, ${mib} MiB, ${transform}: ${body} > ${caps.maxSingleUpload}`);
        }
      }
    }
    expect(failures).toEqual([]);
    // S3, Google Drive, OneDrive, Dropbox, SFTP (the option off) and pCloud (its maxSingleUpload is
    // Number.MAX_SAFE_INTEGER, so no row can fail for it), each part size, three transforms.
    expect(rows).toBe(6 * (1024 - MIN_PART_SIZE_MIB + 1) * 3);
  });
});

describe("a file alone in its step that is too slow (plan sftp-big, Task 6, Q8)", { timeout: 60_000 }, () => {
  const MINUTE = 60_000;
  const START = 1_000_000;
  /** A deadline already past on its own clock: any non-empty file is slow on its first chunk. */
  const past = (): NonNullable<TransferCtx["deadline"]> => ({ at: START - 1, now: () => START });
  /** A deadline the clock never reaches. */
  const future = (): NonNullable<TransferCtx["deadline"]> => ({ at: START + 50 * MINUTE, now: () => START });

  const attemptsOf = async (runId: string, path: string): Promise<number> =>
    (await env.DB.prepare("SELECT attempts FROM run_items WHERE run_id = ? AND path = ?").bind(runId, path).first<{ attempts: number }>())!
      .attempts;

  /** What a rejected promise rejected with (null when it resolved). */
  const rejectionOf = (p: Promise<unknown>): Promise<unknown> =>
    p.then(
      () => null,
      (e: unknown) => e,
    );

  /**
   * A plain job from S3 to a private `kind` destination (the body fails mid-request: see the file's
   * header): one 4 KiB file planned as a copy, the run's total holding it, claimed by CLAIM_A as a
   * batch attempt leaves it, and an older file at its target.
   */
  async function slowCase(kind: "dav" | "s3", seed: number) {
    const src = s3Side();
    const dst = await dstOf(kind, { private: true });
    const s = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(4096, seed);
    await src.put("in/slow.bin", bytes);
    const item = await s.scanned("slow.bin");
    await env.DB.prepare("UPDATE runs SET files_total = 1, bytes_total = ? WHERE id = ?").bind(bytes.length, s.run.id).run();
    const old = testBytes(100, seed + 1);
    await dst.put("out/slow.bin", old);
    await setClaim(s.run.id, item.path, CLAIM_A);
    return { ...s, src, dst, item, bytes, old };
  }

  it("first slow try: a retryable StepTooSlow; the item is still active with its claim, attempts 1, no temp file is left, the target is untouched, no counter moved", async () => {
    const c = await slowCase("dav", 6101);
    const before = await countersOf(c.run);
    const err = await rejectionOf(transferWhole({ ...c.ctx, claim: CLAIM_A, deadline: past() }, c.item));
    expect(err).toBeInstanceOf(Transient);
    expect(err).toMatchObject({ retryable: true, code: STEP_TOO_SLOW_CODE });
    expect(await rowOf(c.run.id, c.item.path)).toEqual({ status: "active", error: null, size: c.item.size, claim: CLAIM_A });
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(1);
    expect(await c.dst.names("out")).toEqual(["out/slow.bin"]);
    expect(await readDigest(c.dst.provider, "out/slow.bin")).toBe(await digest(c.old));
    expect(await countersOf(c.run)).toEqual(before);
  });

  for (const [kind, takesParts] of [
    ["dav", false],
    ["s3", true],
  ] as const) {
    it(`second slow try: the item fails wholeFileTooSlow(${takesParts}) on a destination ${takesParts ? "with" : "without"} parts (${kind}), counted once, its size leaves bytes_total, no temp file`, async () => {
      const c = await slowCase(kind, takesParts ? 6103 : 6102);
      expect(c.ctx.dst.capabilities.multipartUpload).toBe(takesParts);
      expect(SLOW_TRIES).toBe(2);
      const slow = { ...c.ctx, claim: CLAIM_A, deadline: past() };
      expect(await rejectionOf(transferWhole(slow, c.item))).toMatchObject({ code: STEP_TOO_SLOW_CODE });
      const error = wholeFileTooSlow(takesParts);
      expect(await transferWhole(slow, c.item)).toEqual({ status: "failed", error });
      expect(await rowOf(c.run.id, c.item.path)).toEqual({ status: "failed", error, size: c.item.size, claim: CLAIM_A });
      expect(await attemptsOf(c.run.id, c.item.path)).toBe(2);
      expect(await countersOf(c.run)).toEqual({ filesDone: 0, filesFailed: 1, bytesDone: 0, bytesTotal: 0 });
      expect(await c.dst.names("out")).toEqual(["out/slow.bin"]);
      expect(await readDigest(c.dst.provider, "out/slow.bin")).toBe(await digest(c.old));
    });
  }

  it("lastTry and a first slow try: the item fails with the same text at once, attempts 1, nothing is thrown", async () => {
    const c = await slowCase("dav", 6104);
    expect(await transferWhole({ ...c.ctx, claim: CLAIM_A, deadline: past(), lastTry: true }, c.item)).toEqual({
      status: "failed",
      error: wholeFileTooSlow(false),
    });
    expect(await rowOf(c.run.id, c.item.path)).toMatchObject({ status: "failed", error: wholeFileTooSlow(false) });
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(1);
    expect(await countersOf(c.run)).toMatchObject({ filesFailed: 1, bytesTotal: 0 });
  });

  it("the clock passes the deadline only after the destination received the file's last byte: the copy completes, the item is done, attempts 0", async () => {
    const src = s3Side();
    const dst = await davSide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const bytes = testBytes(300_001, 6105);
    await src.put("in/edge.bin", bytes);
    const item = await scanned("edge.bin");
    await setClaim(run.id, item.path, CLAIM_A);
    let t = START;
    const clock = () => t;
    let moved = false;
    // The destination moves the clock: once it has been handed `size` bytes (the stored size),
    // before it reads on to the end of the body. That read is exactLength's extra pull.
    const late = wrap(dst.provider, {
      write: (path: string, body: ReadableStream<Uint8Array>, size: number) => {
        const reader = body.getReader();
        let handed = 0;
        const counted = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              const { done, value } = await reader.read();
              if (done) {
                controller.close();
                return;
              }
              handed += value.length;
              controller.enqueue(value);
              if (handed >= size && !moved) {
                moved = true;
                t += 51 * MINUTE;
              }
            },
            cancel: (reason) => reader.cancel(reason),
          },
          { highWaterMark: 0 },
        );
        return dst.provider.write(path, counted, size);
      },
    });
    expect(
      await transferWhole({ ...ctx, dst: late, claim: CLAIM_A, deadline: { at: START + 50 * MINUTE, now: clock } }, item),
    ).toEqual({ status: "done", bytes: bytes.length, dstSize: bytes.length });
    expect(moved).toBe(true);
    expect(await attemptsOf(run.id, item.path)).toBe(0);
    expect(await rowOf(run.id, item.path)).toMatchObject({ status: "done", claim: CLAIM_A });
    expect(await readDigest(dst.provider, "out/edge.bin")).toBe(await digest(bytes));
  });

  it("a slow try that lost its claim meanwhile answers lost and changes nothing", async () => {
    const c = await slowCase("dav", 6106);
    const before = await countersOf(c.run);
    const taking = wrap(c.dst.provider, {
      write: async (path: string, body: ReadableStream<Uint8Array>, size: number) => {
        // The retry takes the item over while this attempt writes.
        await takeOver(c.run.id, c.item.path, CLAIM_A, CLAIM_B);
        return c.dst.provider.write(path, body, size);
      },
    });
    expect(await transferWhole({ ...c.ctx, dst: taking, claim: CLAIM_A, deadline: past() }, c.item)).toEqual({ status: "lost" });
    expect(await rowOf(c.run.id, c.item.path)).toEqual({ status: "active", error: null, size: c.item.size, claim: CLAIM_B });
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(0);
    expect(await countersOf(c.run)).toEqual(before);
    expect(await c.dst.names("out")).toEqual(["out/slow.bin"]);
  });

  it("without a deadline the same copy completes; a context with a deadline and no claim never takes the slow branch (the copy completes)", async () => {
    const c = await slowCase("dav", 6107);
    expect(await transferWhole({ ...c.ctx, claim: CLAIM_A }, c.item)).toEqual({ status: "done", bytes: 4096, dstSize: 4096 });
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(0);
    expect(await readDigest(c.dst.provider, "out/slow.bin")).toBe(await digest(c.bytes));

    // No claim (a caller outside a batch): no wrapper, so StepTooSlow never reaches classify.
    const d = await slowCase("dav", 6108);
    await setClaim(d.run.id, d.item.path, null, "pending");
    expect(await transferWhole({ ...d.ctx, deadline: past() }, d.item)).toEqual({ status: "done", bytes: 4096, dstSize: 4096 });
    expect(await attemptsOf(d.run.id, d.item.path)).toBe(0);
    expect(await rowOf(d.run.id, d.item.path)).toMatchObject({ status: "done", error: null });
    expect(await readDigest(d.dst.provider, "out/slow.bin")).toBe(await digest(d.bytes));
  });

  it("a dropped connection, then a slow try, then a dropped connection: attempts 1 and the item is still retried (only the deadline counts)", async () => {
    const c = await slowCase("dav", 6109);
    const dropping = wrap(c.dst.provider, {
      write: async (_path: string, body: ReadableStream<Uint8Array>) => {
        await body.cancel();
        throw new Transient("webdav PUT failed: network error");
      },
    });
    const dropped = { ...c.ctx, dst: dropping, claim: CLAIM_A, deadline: future() };
    const first = await rejectionOf(transferWhole(dropped, c.item));
    expect(first).toBeInstanceOf(Transient);
    expect((first as Transient).code).not.toBe(STEP_TOO_SLOW_CODE);
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(0);
    expect(await rejectionOf(transferWhole({ ...c.ctx, claim: CLAIM_A, deadline: past() }, c.item))).toMatchObject({
      code: STEP_TOO_SLOW_CODE,
    });
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(1);
    const third = await rejectionOf(transferWhole(dropped, c.item));
    expect(third).toBeInstanceOf(Transient);
    expect((third as Transient).code).not.toBe(STEP_TOO_SLOW_CODE);
    expect(await attemptsOf(c.run.id, c.item.path)).toBe(1);
    expect(await rowOf(c.run.id, c.item.path)).toEqual({ status: "active", error: null, size: c.item.size, claim: CLAIM_A });
  });

  it("versions on (WebDAV): after two slow tries the old copy is still at the target and no version row exists", async () => {
    const src = s3Side();
    const dst = await davSide({ private: true });
    const r = await replacing(src, dst);
    await setClaim(r.ctx2.run.id, r.item.path, CLAIM_A);
    const slow = { ...r.ctx2, claim: CLAIM_A, deadline: past() };
    expect(await rejectionOf(transferWhole(slow, r.item))).toMatchObject({ code: STEP_TOO_SLOW_CODE });
    expect(await transferWhole(slow, r.item)).toEqual({ status: "failed", error: wholeFileTooSlow(false) });
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(r.firstCiphertext));
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toEqual([]);
    expect(await dst.names("out")).toEqual(["out/a.txt"]);
  });
});

/**
 * `p`, recording the options argument of every `write` and `move` with the path written or moved
 * onto, and how many arguments the call had (plan 2026-12-18, Task 1).
 */
function placing(p: Provider): { provider: Provider; placed: { method: "write" | "move"; path: string; opts: unknown; argc: number }[] } {
  const placed: { method: "write" | "move"; path: string; opts: unknown; argc: number }[] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (key === "write") placed.push({ method: "write", path: args[0] as string, opts: args[3], argc: args.length });
        if (key === "move") placed.push({ method: "move", path: args[1] as string, opts: args[2], argc: args.length });
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, placed };
}

describe("transferWhole: the destination is told when a file has no index entry (plan 2026-12-18, Task 1)", { timeout: 60_000 }, () => {
  /**
   * One job and run on `dst`: `new.txt` has no index entry, `indexed.txt` one a previous run left
   * (the source changed since), `repair.txt` one flagged for repair by a verify. Each is copied.
   */
  async function threeFiles(dst: Side, extra: Partial<TransferCtx> = {}) {
    const src = s3Side();
    const rec = placing(dst.provider);
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst: { ...dst, provider: rec.provider } });
    const items: Record<string, RunItem> = {};
    for (const [i, name] of ["new.txt", "indexed.txt", "repair.txt"].entries()) {
      await src.put(`in/${name}`, testBytes(3000 + i, 700 + i));
      items[name] = await scanned(name);
    }
    for (const name of ["indexed.txt", "repair.txt"]) {
      await upsertEntry(env.DB, {
        jobId: job.id,
        path: name,
        size: 1,
        mtime: null,
        validator: null,
        dstPath: items[name]!.dstPath!,
        dstSize: 1,
        lastRunId: run.id,
        keyId: null,
      });
    }
    await env.DB.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path = ?").bind(job.id, "repair.txt").run();
    /** The calls of one file: its writes and moves, in order. */
    const callsOf = async (name: string) => {
      const from = rec.placed.length;
      expect(await transferWhole({ ...ctx, ...extra }, items[name]!)).toMatchObject({ status: "done" });
      return rec.placed.slice(from);
    };
    return { job, run, ctx, items, callsOf };
  }

  it("without an atomic move (S3): write gets { expectNew: true } for a file without an entry, false for one with an entry, false for one flagged repair", async () => {
    const dst = s3Side();
    const f = await threeFiles(dst);
    expect(await f.callsOf("new.txt")).toEqual([{ method: "write", path: "out/new.txt", opts: { expectNew: true }, argc: 4 }]);
    expect(await f.callsOf("indexed.txt")).toEqual([{ method: "write", path: "out/indexed.txt", opts: { expectNew: false }, argc: 4 }]);
    expect(await f.callsOf("repair.txt")).toEqual([{ method: "write", path: "out/repair.txt", opts: { expectNew: false }, argc: 4 }]);
    // The copies are made as before, and the recorded outcome reads as before (the query's other columns).
    expect(await readDigest(dst.provider, "out/new.txt")).toBe(await digest(testBytes(3000, 700)));
    expect(await recordedOutcome(f.ctx, f.items["new.txt"]!)).toEqual({ status: "done", bytes: 3000, dstSize: 3000 });
    expect(await recordedOutcome(f.ctx, f.items["repair.txt"]!)).toEqual({ status: "done", bytes: 3002, dstSize: 3002 });
  });

  for (const refuses of [undefined, false] as const) {
    it(`with an atomic move (WebDAV), moveRefusesExisting ${String(refuses)}: the temp's write gets no options, move gets { expectNew: false } whether or not the file is indexed`, async () => {
      const dst = await davSide();
      const f = await threeFiles(dst, refuses === undefined ? {} : { moveRefusesExisting: refuses });
      if (refuses === undefined) expect("moveRefusesExisting" in f.ctx).toBe(false);
      for (const name of ["new.txt", "indexed.txt", "repair.txt"]) {
        const calls = await f.callsOf(name);
        expect(calls.map((c) => c.method), name).toEqual(["write", "move"]);
        expect(calls[0]!.path, name).toMatch(/^out\/\.ecs-tmp-/);
        expect(calls[0]!.argc, name).toBe(3); // the temp's write: nothing passed
        expect(calls[0]!.opts, name).toBeUndefined();
        expect(calls[1], name).toEqual({ method: "move", path: `out/${name}`, opts: { expectNew: false }, argc: 3 });
      }
      expect(await readDigest(dst.provider, "out/new.txt")).toBe(await digest(testBytes(3000, 700)));
    });
  }

  it("with an atomic move (WebDAV) and moveRefusesExisting true: move gets { expectNew: true } for a file without an entry, false for one with an entry or flagged repair", async () => {
    const dst = await davSide();
    const f = await threeFiles(dst, { moveRefusesExisting: true });
    const expected: Record<string, boolean> = { "new.txt": true, "indexed.txt": false, "repair.txt": false };
    for (const [name, expectNew] of Object.entries(expected)) {
      const calls = await f.callsOf(name);
      expect(calls.map((c) => c.method), name).toEqual(["write", "move"]);
      expect(calls[0]!.argc, name).toBe(3);
      expect(calls[0]!.opts, name).toBeUndefined();
      expect(calls[1], name).toEqual({ method: "move", path: `out/${name}`, opts: { expectNew }, argc: 3 });
    }
    expect(await readDigest(dst.provider, "out/indexed.txt")).toBe(await digest(testBytes(3001, 701)));
  });

  it("versions on (WebDAV): keepReplaced's move aside passes nothing; the final move gets its hint", async () => {
    const src = s3Side();
    const dst = await davSide();
    const r = await replacing(src, dst);
    const rec = placing(dst.provider);
    const ctx = { ...r.ctx2, dst: rec.provider, moveRefusesExisting: true };
    expect(await transferWhole(ctx, r.item)).toMatchObject({ status: "done" });
    expect(rec.placed.map((c) => [c.method, c.argc])).toEqual([
      ["write", 3], // the temp
      ["move", 2], // the old copy aside (keepReplaced)
      ["move", 3], // the final move
    ]);
    expect(rec.placed[2]).toEqual({ method: "move", path: "out/a.txt", opts: { expectNew: false }, argc: 3 });
    expect(await listVersions(env.DB, r.job.id, "a.txt")).toHaveLength(1);
  });
});

describe("transferWhole: a new file's MOVE on a probed WebDAV server (plan speed-v01, Task 3)", { timeout: 60_000 }, () => {
  /**
   * A WebDAV destination on a private fake (built with `opts`), logging every request it sends as
   * "<method>[ <Overwrite>] <decoded path>" from the moment it is returned.
   */
  async function davLog(opts: Parameters<typeof createFakeWebdav>[0] = {}): Promise<Side & { log: string[] }> {
    const fake = createFakeWebdav(opts);
    const log: string[] = [];
    const root = unique("dav-f");
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const overwrite = req.headers.get("overwrite");
      const path = decodeURIComponent(new URL(req.url).pathname).slice(`${DAV_ROOT}${root}/`.length).replace(/\/$/, "");
      log.push(`${req.method}${overwrite === null ? "" : ` ${overwrite}`} ${path}`);
      return fake.handle(req);
    }) as typeof fetch;
    const creds = { username: "user", password: "pass" };
    const deps = { fetch: f, retry: noSleep };
    await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, deps).mkdirs(`t11-xfer/${root}`);
    const provider = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, deps);
    log.length = 0;
    return { ...side(provider, DAV, (rel) => `${DAV_ROOT}${root}/${rel}`, (r) => fake.handle(r)), log };
  }

  /** The log from the temp's PUT on, temp names read as "<temp>". */
  const fromPut = (log: string[]) => {
    const at = log.findIndex((l) => l.startsWith("PUT "));
    return log.slice(at).map((l) => l.replace(/\.ecs-tmp-[0-9a-f]{8}-[0-9a-f]{16}/, "<temp>"));
  };

  it("12. moveRefusesExisting: a new file is moved with Overwrite: F and no PROPFIND before it, then one PROPFIND (the size check); an indexed file that changed: PROPFIND, MOVE T; without moveRefusesExisting a new file too", async () => {
    const src = s3Side();
    const dst = await davLog();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    for (const [i, name] of ["new.txt", "changed.txt", "plain.txt"].entries()) await src.put(`in/${name}`, testBytes(900 + i, 820 + i));
    const fresh = await scanned("new.txt");
    const changed = await scanned("changed.txt");
    const plainNew = await scanned("plain.txt");
    await dst.put("out/changed.txt", testBytes(5, 829));
    await upsertEntry(env.DB, {
      jobId: job.id,
      path: "changed.txt",
      size: 5,
      mtime: null,
      validator: null,
      dstPath: "out/changed.txt",
      dstSize: 5,
      lastRunId: run.id,
      keyId: null,
    });
    const probed = { ...ctx, moveRefusesExisting: true };

    dst.log.length = 0;
    expect(await transferWhole(probed, fresh)).toMatchObject({ status: "done", bytes: 900 });
    expect(fromPut(dst.log)).toEqual(["PUT out/<temp>", "MOVE F out/<temp>", "PROPFIND out/new.txt"]);

    dst.log.length = 0;
    expect(await transferWhole(probed, changed)).toMatchObject({ status: "done", bytes: 901 });
    expect(fromPut(dst.log)).toEqual(["PUT out/<temp>", "PROPFIND out/changed.txt", "MOVE T out/<temp>", "PROPFIND out/changed.txt"]);

    dst.log.length = 0;
    expect(await transferWhole(ctx, plainNew)).toMatchObject({ status: "done", bytes: 902 });
    expect(fromPut(dst.log)).toEqual(["PUT out/<temp>", "PROPFIND out/plain.txt", "MOVE T out/<temp>", "PROPFIND out/plain.txt"]);

    for (const [i, name] of ["new.txt", "changed.txt", "plain.txt"].entries()) {
      expect(await readDigest(dst.provider, `out/${name}`), name).toBe(await digest(testBytes(900 + i, 820 + i)));
    }
    expect(await dst.names("out")).toEqual(["out/changed.txt", "out/new.txt", "out/plain.txt"]);
  });

  it("13. a step run again after its MOVE (the file already at its name, no index entry), moveRefusesExisting: the copy succeeds and the file holds the new upload", async () => {
    const src = s3Side();
    const dst = await davLog();
    const { ctx, scanned, run } = await setup({ transform: "plain", src, dst });
    await src.put("in/again.bin", testBytes(1200, 831));
    const item = await scanned("again.bin");
    // What the first attempt's MOVE left: a copy at the name (other bytes: the source changed in between).
    await dst.put("out/again.bin", testBytes(1100, 832));
    // The step's retry took the item over under its own claim.
    await setClaim(run.id, item.path, CLAIM_B);
    dst.log.length = 0;
    expect(await transferWhole({ ...ctx, moveRefusesExisting: true, claim: CLAIM_B }, item)).toMatchObject({ status: "done", bytes: 1200 });
    expect(fromPut(dst.log)).toEqual(["PUT out/<temp>", "MOVE F out/<temp>", "PROPFIND out/again.bin", "MOVE T out/<temp>", "PROPFIND out/again.bin"]);
    expect(await readDigest(dst.provider, "out/again.bin")).toBe(await digest(testBytes(1200, 831)));
    expect(await dst.names("out")).toEqual(["out/again.bin"]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
  });

  it("14. versions on (keepVersions 2), moveRefusesExisting, a file without an entry at the target: the old file is kept as a version, the new one placed", async () => {
    const src = s3Side();
    const dst = await davLog();
    const v = await versionedSetup({ transform: "plain", src, dst, keepVersions: 2 });
    const old = testBytes(700, 841);
    await dst.put("out/a.txt", old);
    await src.put("in/a.txt", NEW_PLAIN);
    const item = await v.scannedIn(v.first, "a.txt");
    expect(await transferWhole({ ...v.first, moveRefusesExisting: true }, item)).toMatchObject({ status: "done" });
    const versions = await listVersions(env.DB, v.job.id, "a.txt");
    expect(versions).toHaveLength(1);
    expect(await readDigest(dst.provider, versions[0]!.versionPath)).toBe(await digest(old));
    expect(await readDigest(dst.provider, "out/a.txt")).toBe(await digest(NEW_PLAIN));
    // The final MOVE went with F onto the name the old file had left: nothing refused it.
    expect(dst.log.filter((l) => l.startsWith("MOVE F"))).toHaveLength(1);
  });
});
