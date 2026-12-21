// Multipart transfers between the routed fakes over the Worker's real outbound fetch: encrypt in
// equal parts (every part but the last exactly P = 16 × (1 MiB + 16) bytes, as R2 requires),
// decrypt and plain copies in parts, the nonce-reuse guard on a retried part, sources that
// change between parts, cancellation, and sealed-session tampering; and (Plan 3C Task 2) an
// adapter's unsent bytes (its `carry`, in run_items.unsent_sealed) and secret upload sessions.
//
// The fakes are singletons shared by every test file, so this file only uses the bucket
// "t12-parts" and the folder "/dav/t12-parts/", each test under its own fresh prefix, and resets
// only those. Cases where a part's request body itself fails mid-upload write to a private fake
// instance (workerd logs an "uncaught" Network connection lost for an errored outbound request
// body even when the rejection is handled; see the Task 11 tests).
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  HEADER_LENGTH,
  TAG_LENGTH,
  ciphertextSize,
  createDecryptStream,
  encryptFile,
  fromBase64,
  prepareFile,
  readHeader,
  restoreFilePlan,
  toBase64,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  DESTINATION_GONE_NO_STATUS,
  PCLOUD_WRITE_REFUSED,
  TOO_LARGE_FOR_DESTINATION,
  accessDenied,
  fileTooLarge,
  partTooSlow,
  providerError,
} from "../../../shared/item-messages.js";
import {
  DESTINATION_TOO_SLOW_CODE,
  SOURCE_TOO_SLOW_CODE,
  type PartWatchTimers,
} from "../../../src/engine/streams.js";
import { CLOUDFLARE_REQUEST_BODY_LIMIT, MAX_REQUEST_BODY, MAX_REQUEST_PART_MIB } from "../../../shared/request-limit.js";
import { getEntry, upsertEntry } from "../../../src/db/index-entries.js";
import { listItems, selectItems, updateItem, upsertScanned, type RunItem } from "../../../src/db/items.js";
import type { Transform } from "../../../src/db/jobs.js";
import { setStatus } from "../../../src/db/runs.js";
import { listVersions } from "../../../src/db/versions.js";
import { joinRel, pathMapper } from "../../../src/engine/paths.js";
import { planStep } from "../../../src/engine/plan.js";
import {
  AUTO_PART_MAX_MIB,
  DbError,
  MAX_UPLOAD_CARRY_BYTES,
  TransferMisuse,
  UPLOAD_CARRY_TOO_LARGE,
  UPLOAD_GONE,
  abortParts,
  beginParts,
  failItem,
  finishParts,
  itemPartMib,
  multipartEtag,
  openPartSession,
  partCount,
  partMibFor,
  partSizing,
  partThresholdBytes,
  recordedUpload,
  requestCapMib,
  resealable,
  transferPart,
  usesMultipart,
  type PartSession,
} from "../../../src/engine/transfer-parts.js";
import { transferWhole, type TransferCtx } from "../../../src/engine/transfer-whole.js";
import {
  MAX_VERSION_COPY_BYTES,
  VERSION_KEEP_FAILED,
  VERSION_TOO_LARGE,
  versionPathFor,
} from "../../../src/engine/versions.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";
import { concat, fromHex, md5Hex, type FakeServer } from "../../fakes/common.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { sideOf, sided } from "../../../src/providers/side.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import {
  AuthExpired,
  CONNECT_FATAL_CODES,
  Fatal,
  connectFatal,
  NotFound,
  RateLimited,
  Transient,
  type Capabilities,
  type Provider,
  type ReadOptions,
  type UploadDeadline,
  type UploadHint,
  type UploadSession,
} from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys, open, seal } from "../../../src/secrets.js";
import { UPLOAD_KEPT_RESTARTING, cleanUpDeadRuns } from "../../../src/workflows/transfer-run.js";
import type { FakeDropboxOptions } from "../../fakes/fake-dropbox.js";
import type { FakePcloudOptions } from "../../fakes/fake-pcloud.js";
import {
  adapterCapabilities,
  asSource,
  carrying,
  jobFixture,
  newRun,
  notAtomic,
  privateDropbox,
  privatePcloud,
  reload,
  storedJob,
  type PrivateDropbox,
  type PrivatePcloud,
} from "./helpers.js";

const MiB = 1024 * 1024;
const PART_MIB = 16;
/** Destination bytes of every encrypted part but the last. */
const P = PART_MIB * (DEFAULT_CHUNK_SIZE + TAG_LENGTH);
const BUCKET = "t12-parts";
const S3 = "https://s3.fake.test";
const DAV = "https://dav.fake.test";
const DAV_ROOT = "/dav/t12-parts/";
const noSleep = { sleep: async () => {} };
const RECONNECT_DST = "authentication failed on destination — reconnect the remote";

let seq = 0;
const unique = (label: string) => `${label}-${Date.now().toString(36)}-${++seq}`;

type Send = (r: Request) => Promise<Response>;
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

const fetchOf = (fake: FakeServer) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await control(S3, "__reset", { pathPrefix: `/${BUCKET}/` });
  await control(DAV, "__reset", { pathPrefix: DAV_ROOT });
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
  let o = 0;
  return new ReadableStream({
    pull(controller) {
      if (o >= bytes.length) return controller.close();
      const n = Math.min(MiB, bytes.length - o);
      controller.enqueue(bytes.slice(o, o + n));
      o += n;
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** SHA-256 hex with the length: comparing megabytes with toEqual is slow. */
async function digest(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `${bytes.length}:${[...d].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

async function decrypted(subkeys: Subkeys, ciphertext: Uint8Array): Promise<Uint8Array> {
  const d = createDecryptStream(subkeys);
  const out = await collect(streamOf(ciphertext).pipeThrough(d));
  await d.done;
  return out;
}

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

interface Side {
  provider: Provider;
  /** The remote's type (TransferCtx `dstType` when it is the destination). */
  type: RemoteType;
  /** "/bucket/prefix/rel" or "/dav/…/rel", as the control endpoints name it. */
  controlPath(rel: string): string;
  /** Creates or replaces `rel` with `bytes` through the provider (streamed). */
  put(rel: string, bytes: Uint8Array): Promise<void>;
  /** Replaces `rel` out of band (new ETag, Last-Modified a second later). */
  mutate(rel: string, bytes: Uint8Array): Promise<void>;
  fault(method: string, rel: string, status: number, opts?: { count?: number; query?: string }): Promise<void>;
}

function side(provider: Provider, origin: string, controlPath: (rel: string) => string, send: Send): Side {
  return {
    provider,
    type: origin === DAV ? "webdav" : "s3",
    controlPath,
    put: async (rel, bytes) => {
      if (rel.includes("/")) await provider.mkdirs(parentOf(rel));
      await provider.write(rel, streamOf(bytes), bytes.length);
    },
    mutate: (rel, bytes) => control(origin, "__mutate", { path: controlPath(rel), bytes: b64(bytes) }, send),
    fault: (method, rel, status, opts = {}) =>
      control(
        origin,
        "__fault",
        { method, pathPrefix: controlPath(rel), status, count: opts.count ?? 1, ...(opts.query ? { query: opts.query } : {}) },
        send,
      ),
  };
}

/** Over outbound fetch, but GETs lose their If-Match (an S3-compatible server that ignores it). */
const stripIfMatch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const req = new Request(input, init);
  if (req.method !== "GET") return fetch(req);
  const headers = new Headers(req.headers);
  headers.delete("if-match");
  return fetch(new Request(req.url, { method: "GET", headers }));
}) as typeof fetch;

function s3Side(opts: { fake?: FakeServer; ignoresIfMatch?: boolean; fetch?: typeof fetch } = {}): Side {
  const prefix = unique("s3");
  const provider = createS3Provider(
    {
      endpoint: S3,
      region: "us-east-1",
      bucket: BUCKET,
      accessKeyId: "t12-AK",
      secretAccessKey: "t12-SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
    },
    opts.fake
      ? { fetch: fetchOf(opts.fake), retry: noSleep }
      : opts.fetch
        ? { fetch: opts.fetch, retry: noSleep }
        : opts.ignoresIfMatch
        ? { fetch: stripIfMatch, retry: noSleep }
        : { retry: noSleep },
  );
  const fake = opts.fake;
  return side(provider, S3, (rel) => `/${BUCKET}/${prefix}/${rel}`, fake ? (r) => fake.handle(r) : outbound);
}

async function davSide(): Promise<Side> {
  const root = unique("dav");
  const creds = { username: "user", password: "pass" };
  await createWebdavProvider({ baseUrl: `${DAV}/dav/`, ...creds }, { retry: noSleep }).mkdirs(`t12-parts/${root}`);
  const provider = createWebdavProvider({ baseUrl: `${DAV}${DAV_ROOT}${root}/`, ...creds }, { retry: noSleep });
  return side(provider, DAV, (rel) => `${DAV_ROOT}${root}/${rel}`, outbound);
}

interface Dump {
  objects: { path: string; size: number }[];
  uploads: { path: string; uploadId: string; parts: { partNumber: number; size: number }[] }[];
}

/** The fake S3's objects and in-progress uploads under `s`'s remote root. */
async function dumpOf(s: Side, fake?: FakeServer): Promise<Dump> {
  const url = `${S3}/__dump?prefix=${encodeURIComponent(s.controlPath(""))}`;
  const r = fake ? await fake.handle(new Request(url)) : await fetch(url);
  return (await r.json()) as Dump;
}

/** `p` with some methods replaced; every other member is `p`'s own, bound to it. */
function wrap(p: Provider, overrides: Partial<Record<keyof Provider, unknown>>): Provider {
  return new Proxy(p, {
    get(target, key) {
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

/** `p` as a server that ignores If-Match would behave: `read` drops its options. */
const ignoringIfMatch = (p: Provider): Provider =>
  wrap(p, { read: (path: string, range?: { start: number; end: number }) => p.read(path, range) });

const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

async function itemOf(runId: string, path: string): Promise<RunItem> {
  const { items } = await listItems(env.DB, runId, { limit: 1000 });
  const item = items.find((i) => i.path === path);
  expect(item).toBeDefined();
  return item!;
}

async function setup(opts: { transform: Transform; src: Side; dst: Side; keepVersions?: number }) {
  const job = await storedJob({
    transform: opts.transform,
    srcPath: "in",
    dstPath: "out",
    encryptNames: false,
    partSizeMib: PART_MIB,
    keepVersions: opts.keepVersions ?? 0,
  });
  expect(job.partSizeMib).toBe(PART_MIB);
  expect(job.keepVersions).toBe(opts.keepVersions ?? 0);
  const run = await newRun(job.id);
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  const ctx: TransferCtx = {
    db: env.DB,
    run,
    job,
    src: opts.src.provider,
    dst: opts.dst.provider,
    subkeys: keys.subkeys,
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
    await env.DB.prepare("UPDATE runs SET bytes_total = bytes_total + ? WHERE id = ?").bind(listed!.size, run.id).run();
    const dstPath = joinRel(job.dstPath, await mapper.toDst(rel));
    expect(await updateItem(env.DB, run.id, rel, { action: "copy", dstPath })).toBe(true);
    return itemOf(run.id, rel);
  };
  /** The item's persisted session, opened as the engine does. */
  const session = async (item: RunItem): Promise<PartSession> => {
    const row = await itemOf(run.id, item.path);
    expect(row.sessionSealed).not.toBeNull();
    const s = await openPartSession(keys.sessionKey, run.id, item.path, row.sessionSealed!);
    expect(s).not.toBeNull();
    return s!;
  };
  return { job, run, ctx, subkeys: keys.subkeys, scanned, session };
}

/** Runs every part of a begun item in order; returns the outcomes. */
async function allParts(ctx: TransferCtx, item: RunItem): Promise<unknown[]> {
  const total = (await itemOf(ctx.run.id, item.path)).partsTotal;
  const out: unknown[] = [];
  for (let k = 0; k < total; k++) out.push(await transferPart(ctx, item, k));
  return out;
}

const partSizes = (d: Dump) => d.uploads.flatMap((u) => u.parts.map((p) => p.size));

describe("usesMultipart and partCount", () => {
  const s3Caps = { multipartUpload: true, maxRequestBody: MAX_REQUEST_BODY } as Provider["capabilities"];
  const davCaps = { multipartUpload: false, maxRequestBody: MAX_REQUEST_BODY } as Provider["capabilities"];
  const dst = (caps: Provider["capabilities"]) => ({ capabilities: caps }) as Provider;
  const item = (size: number) => ({ size }) as RunItem;

  it("uses parts only above the job's part size and only where the destination has multipart", () => {
    const job = jobFixture({ partSizeMib: 16 });
    expect(usesMultipart(job, dst(s3Caps), item(16 * MiB))).toBe(false);
    expect(usesMultipart(job, dst(s3Caps), item(16 * MiB + 1))).toBe(true);
    expect(usesMultipart(job, dst(davCaps), item(1024 * MiB))).toBe(false);
  });

  it("counts plaintext parts for encrypt and plain, and chunk groups for decrypt", () => {
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "encrypt" }), item(40 * MiB + 7), 10_000)).toBe(3);
    // Encrypt counts destination parts: 32 MiB of plaintext is 32 MiB + 608 bytes > 2·P.
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "encrypt" }), item(32 * MiB), 10_000)).toBe(3);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "encrypt" }), item(32 * MiB - 50), 10_000)).toBe(3);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "encrypt" }), item(32 * MiB - 200), 10_000)).toBe(2);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "plain" }), item(32 * MiB), 10_000)).toBe(2);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "plain" }), item(32 * MiB + 1), 10_000)).toBe(3);
    // 41 chunks of ciphertext → ceil(41 / 16) = 3 parts.
    const ct = ciphertextSize(40 * MiB + 7, DEFAULT_CHUNK_SIZE);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "decrypt" }), item(ct), 10_000)).toBe(3);
    const ct32 = ciphertextSize(32 * MiB, DEFAULT_CHUNK_SIZE);
    expect(partCount(jobFixture({ partSizeMib: 16, transform: "decrypt" }), item(ct32), 10_000)).toBe(2);
  });

  it("counts a file over the job's part size × maxParts at its larger part size", () => {
    // 3 TiB at 256 MiB would be 12288 parts: 315 MiB parts make 9987.
    const job = jobFixture({ partSizeMib: 256, transform: "plain" });
    expect(partCount(job, item(3 * 1024 * 1024 * MiB), 10_000)).toBe(9987);
    expect(partCount(job, item(100 * 1024 * MiB), 10_000)).toBe(400);
  });
});

// ------------------------------------------------- spec 2026-11-17 goal 6: automatic part size

/**
 * A destination on a private fake S3 that takes parts of any size (equal but the last, as R2),
 * declaring at most `maxParts` parts.
 */
function fewPartsSide(maxParts: number): { dst: Side; dump: () => Promise<Dump> } {
  const fake = createFakeS3({ minPartSize: 1 });
  const raw = s3Side({ fake });
  const provider = wrap(raw.provider, { capabilities: { ...raw.provider.capabilities, maxParts, minPartSize: 1 } });
  return { dst: { ...raw, provider }, dump: () => dumpOf(raw, fake) };
}

/** `setup`, with the job's part size lowered to 1 MiB in memory (the jobs table holds 16–1024). */
async function smallParts(transform: Transform, src: Side, dst: Side, autoPartMaxMib?: number) {
  const s = await setup({ transform, src, dst });
  const job = { ...s.job, partSizeMib: 1 };
  const ctx: TransferCtx = { ...s.ctx, job, ...(autoPartMaxMib === undefined ? {} : { autoPartMaxMib }) };
  return { ...s, job, ctx };
}

/** The source bytes of a `plain`-byte file for `transform`: the file itself, or its encryption. */
async function sourceOf(transform: Transform, subkeys: Subkeys, plain: Uint8Array): Promise<Uint8Array> {
  if (transform !== "decrypt") return plain;
  const plan = await prepareFile(subkeys, { plaintextSize: plain.length });
  return collect(streamOf(plain).pipeThrough(encryptFile(plan)));
}

describe("goal 6: a file too large for the job's part size uses a larger part size", { timeout: 60_000 }, () => {
  const sized = (size: number) => ({ size }) as RunItem;

  it("partMibFor", () => {
    expect(AUTO_PART_MAX_MIB).toBe(1024);
    const job = jobFixture({ partSizeMib: 256, transform: "plain" });
    expect(partMibFor(job, 100 * 1024 * MiB, 10_000)).toBe(256);
    expect(partMibFor(job, 3 * 1024 * 1024 * MiB, 10_000)).toBe(315);
    expect(partMibFor(job, 10_000 * 1024 * MiB, 10_000)).toBe(1024);
    expect(partMibFor(job, 10_000 * 1024 * MiB + 1, 10_000)).toBe(1024);
    const small = jobFixture({ partSizeMib: 1, transform: "plain" });
    expect(partMibFor(small, 5 * MiB, 3)).toBe(2);
    expect(partMibFor(small, 5 * MiB, 3, 1)).toBe(1); // a lower ceiling: none fits
    expect(partMibFor(small, 3 * MiB, 3)).toBe(1); // the job's own size fits

    // Encrypt: the smallest value whose (destination) part count fits.
    const enc = jobFixture({ partSizeMib: 256, transform: "encrypt" });
    const size = 3 * 1024 * 1024 * MiB;
    const m = partMibFor(enc, size, 10_000);
    const at = (mib: number) => partCount({ ...enc, partSizeMib: mib }, sized(size), Number.MAX_SAFE_INTEGER);
    expect(m).toBeGreaterThan(256);
    expect(m).toBeLessThanOrEqual(AUTO_PART_MAX_MIB);
    expect(at(m)).toBeLessThanOrEqual(10_000);
    expect(at(m - 1)).toBeGreaterThan(10_000);
    expect(partCount(enc, sized(size), 10_000)).toBe(at(m));
    // Encrypt at the ceiling: P = 1024 × (1 MiB + 16), and the 96-byte header makes 10000 × 1024 MiB
    // of plaintext one sealed part too many; the ceiling is returned (the upload then fails).
    expect(partMibFor(enc, 10_000 * 1024 * MiB - MiB, 10_000)).toBe(1024);
    expect(partCount(enc, sized(10_000 * 1024 * MiB - MiB), 10_000)).toBe(10_000);
    expect(partMibFor(enc, 10_000 * 1024 * MiB, 10_000)).toBe(1024);
    expect(partCount(enc, sized(10_000 * 1024 * MiB), 10_000)).toBe(10_001);

    // Decrypt: chunk groups of 1 MiB chunks.
    const dec = jobFixture({ partSizeMib: 1, transform: "decrypt" });
    expect(partMibFor(dec, ciphertextSize(5 * MiB, DEFAULT_CHUNK_SIZE), 3)).toBe(2);
  });

  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`a file over the job's part size × maxParts goes up with larger parts (${transform})`, async () => {
      const src = s3Side();
      const { dst, dump } = fewPartsSide(3);
      const { run, ctx, subkeys, scanned, session } = await smallParts(transform, src, dst);
      const plain = testBytes(5 * MiB, 1001);
      await src.put("in/f.bin", await sourceOf(transform, subkeys, plain));
      const item = await scanned("f.bin");
      expect(usesMultipart(ctx.job, dst.provider, item)).toBe(true);
      // No session yet: the size partMibFor picks, 2 MiB (1 MiB would take 5 parts).
      expect(await itemPartMib(ctx, item)).toBe(2);

      await beginParts(ctx, item);
      const row = await itemOf(run.id, item.path);
      expect(row).toMatchObject({ status: "pending", error: null, partsTotal: 3, partsDone: 0 });
      expect((await session(item)).perPart).toBe(transform === "plain" ? 2 * MiB : 2);
      expect(await itemPartMib(ctx, row)).toBe(2);

      expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
      const sizes = partSizes(await dump());
      expect(sizes.length).toBeLessThanOrEqual(3);
      const two = transform === "encrypt" ? 2 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH) : 2 * MiB;
      expect(sizes.slice(0, 2)).toEqual([two, two]);

      expect((await finishParts(ctx, item)).status).toBe("done");
      const stored = await collect(await dst.provider.read("out/f.bin"));
      const back = transform === "encrypt" ? await decrypted(subkeys, stored) : stored;
      expect(await digest(back)).toBe(await digest(plain));
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "done", error: null, sessionSealed: null });
      expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
      expect((await dump()).uploads).toEqual([]);
    });
  }

  it("other files of the job keep the job's part size", async () => {
    const src = s3Side();
    const { dst, dump } = fewPartsSide(3);
    const { run, ctx, scanned, session } = await smallParts("plain", src, dst);
    const big = testBytes(5 * MiB, 1011);
    const small = testBytes(2 * MiB, 1012);
    await src.put("in/big.bin", big);
    await src.put("in/small.bin", small);
    const bigItem = await scanned("big.bin");
    const smallItem = await scanned("small.bin");

    await beginParts(ctx, bigItem);
    expect((await session(bigItem)).perPart).toBe(2 * MiB);
    await beginParts(ctx, smallItem);
    expect((await session(smallItem)).perPart).toBe(MiB);
    expect(await itemOf(run.id, smallItem.path)).toMatchObject({ partsTotal: 2 });
    expect(await itemPartMib(ctx, await itemOf(run.id, smallItem.path))).toBe(1);

    expect(await allParts(ctx, smallItem)).toEqual(["ok", "ok"]);
    const d = await dump();
    const smallUpload = d.uploads.find((u) => u.path === dst.controlPath("out/small.bin"));
    expect(smallUpload?.parts.map((p) => p.size)).toEqual([MiB, MiB]);
    expect((await finishParts(ctx, smallItem)).status).toBe("done");
    expect(await digest(await collect(await dst.provider.read("out/small.bin")))).toBe(await digest(small));

    expect(await allParts(ctx, bigItem)).toEqual(["ok", "ok", "ok"]);
    expect((await finishParts(ctx, bigItem)).status).toBe("done");
    expect(await digest(await collect(await dst.provider.read("out/big.bin")))).toBe(await digest(big));
    expect(await reload(run)).toMatchObject({ filesDone: 2, filesFailed: 0 });
  });

  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`a file too large even with the largest part fails with the new message (${transform})`, async () => {
      const src = s3Side();
      const { dst, dump } = fewPartsSide(3);
      const { run, ctx, subkeys, scanned } = await smallParts(transform, src, dst, 1);
      await src.put("in/huge.bin", await sourceOf(transform, subkeys, testBytes(5 * MiB, 1021)));
      const item = await scanned("huge.bin");

      await beginParts(ctx, item);
      expect(await itemOf(run.id, item.path)).toMatchObject({
        status: "failed",
        error: fileTooLarge(3, 1),
        sessionSealed: null,
        partsDone: 0,
      });
      expect(fileTooLarge(3, 1)).not.toContain("raise the job's part size");
      // Refused before any request to the destination: no upload was begun.
      expect((await dump()).uploads).toEqual([]);
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
    });
  }

  it("a resumed upload keeps its recorded part size", async () => {
    const src = s3Side();
    const { dst, dump } = fewPartsSide(3);
    const { run, ctx, subkeys, scanned, session } = await smallParts("encrypt", src, dst);
    const plain = testBytes(5 * MiB, 1031);
    await src.put("in/r.bin", plain);
    const item = await scanned("r.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect((await session(item)).perPart).toBe(2);

    // Resumed after the job's part size was edited to 4 MiB: the file would now get 4 MiB parts,
    // but the upload goes on with the 2 MiB parts its session recorded.
    const later: TransferCtx = { ...ctx, job: { ...ctx.job, partSizeMib: 4 } };
    expect(partMibFor(later.job, item.size, 3)).toBe(4);
    expect(await itemPartMib(later, await itemOf(run.id, item.path))).toBe(2);
    expect(await transferPart(later, item, 1)).toBe("ok");
    expect(await transferPart(later, item, 2)).toBe("ok");
    const P2 = 2 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH);
    const ct = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    expect(partSizes(await dump())).toEqual([P2, P2, ct - 2 * P2]);
    expect(await finishParts(later, item)).toEqual({ status: "done", bytes: plain.length, dstSize: ct });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/r.bin"))))).toBe(
      await digest(plain),
    );
  });

  // §7.9 Task 10: `estimatedCounted`'s automatic branch (the counted bytes are estimated from
  // `partMibFor`, not from the job's part size).
  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`failing an item whose session column is unreadable takes back the bytes estimated from the automatic part size (${transform})`, async () => {
      const src = s3Side();
      const { dst } = fewPartsSide(3);
      const { run, ctx, subkeys, scanned } = await smallParts(transform, src, dst);
      await src.put("in/u.bin", await sourceOf(transform, subkeys, testBytes(5 * MiB, 1041)));
      const item = await scanned("u.bin");
      // The job's part size is 1 MiB; this file goes up in 2 MiB parts (1 MiB would take 5).
      expect(await itemPartMib(ctx, item), transform).toBe(2);
      // Another file of the run already done, so an over-estimate is not hidden by MAX(0, …).
      await env.DB.prepare("UPDATE runs SET bytes_done = bytes_done + ?2, bytes_total = bytes_total + ?2 WHERE id = ?1")
        .bind(run.id, 10 * MiB)
        .run();
      const before = await reload(run);
      expect(before.bytesDone, transform).toBe(10 * MiB);

      await beginParts(ctx, item);
      expect(await transferPart(ctx, item, 0), transform).toBe("ok");
      expect(await transferPart(ctx, item, 1), transform).toBe("ok");
      // Two parts of 2 MiB counted (decrypt: of ciphertext, the header in the first); with the
      // job's 1 MiB the estimate would take back only about half of it.
      expect((await reload(run)).bytesDone - before.bytesDone, transform).toBeGreaterThanOrEqual(4 * MiB);

      // The envelope that recorded the counted bytes is unreadable: they are estimated.
      expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: "{}" })).toBe(true);
      expect(await itemPartMib(ctx, await itemOf(run.id, item.path)), transform).toBe(2);
      expect(await failItem(ctx, item, "given up"), transform).toBe(true);
      expect(await reload(run), transform).toMatchObject({
        filesFailed: 1,
        bytesDone: before.bytesDone,
        bytesTotal: before.bytesTotal - item.size,
      });
      expect(await itemOf(run.id, item.path), transform).toMatchObject({
        status: "failed",
        error: "given up",
        sessionSealed: null,
        partsDone: 0,
      });
    });
  }
});

// ------------------------- plan 2026-11-22 Task 3: no request body over Cloudflare's 100 MiB limit

/** A request cap of 6 MiB parts: an encrypted 6 MiB part with the header, 96 + 6 × (1 MiB + 16) bytes. */
const CAP6 = HEADER_LENGTH + 6 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH);

interface Sent {
  method: string;
  query: string;
  bytes: number;
}

/**
 * An S3 destination on a private fake (S3's own minimum part size and equal parts), whose provider
 * declares `maxRequestBody` = CAP6 (and `maxParts`, when given): what Cloudflare's 100 MiB limit
 * is to a real S3 remote, at a size a test can send. Every request body the fake receives is
 * recorded (its length), so a test can show that none was over the cap.
 */
function cappedSide(opts: { maxParts?: number } = {}): { dst: Side; dump: () => Promise<Dump>; sent: Sent[] } {
  const fake = createFakeS3();
  const sent: Sent[] = [];
  const recorder: FakeServer = {
    handle: async (req: Request) => {
      if (req.body === null) return fake.handle(req);
      const body = new Uint8Array(await req.arrayBuffer());
      sent.push({ method: req.method, query: new URL(req.url).search, bytes: body.length });
      return fake.handle(new Request(req.url, { method: req.method, headers: req.headers, body }));
    },
    reset: () => fake.reset(),
  };
  const raw = s3Side({ fake: recorder });
  const capabilities: Capabilities = {
    ...raw.provider.capabilities,
    maxRequestBody: CAP6,
    ...(opts.maxParts === undefined ? {} : { maxParts: opts.maxParts }),
  };
  const provider = wrap(raw.provider, { capabilities });
  return { dst: { ...raw, provider }, dump: () => dumpOf(raw, fake), sent };
}

describe("Cloudflare's 100 MiB request limit: S3-type parts and whole files of at most 96 MiB (plan 2026-11-22, R11–R14)", { timeout: 60_000 }, () => {
  const sized = (size: number) => ({ size }) as RunItem;
  const asDst = (caps: Capabilities) => ({ capabilities: caps }) as Provider;

  it("the constants: the largest body is an encrypted 96 MiB file, under Cloudflare's limit", () => {
    expect(CLOUDFLARE_REQUEST_BODY_LIMIT).toBe(104_857_600);
    expect(CLOUDFLARE_REQUEST_BODY_LIMIT).toBe(100 * MiB);
    expect(MAX_REQUEST_PART_MIB).toBe(96);
    expect(MAX_REQUEST_BODY).toBe(100_664_928);
    expect(MAX_REQUEST_BODY).toBe(ciphertextSize(96 * MiB, DEFAULT_CHUNK_SIZE));
    expect(MAX_REQUEST_BODY).toBe(HEADER_LENGTH + 96 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH));
    expect(MAX_REQUEST_BODY).toBeLessThan(CLOUDFLARE_REQUEST_BODY_LIMIT);
    expect(CLOUDFLARE_REQUEST_BODY_LIMIT - MAX_REQUEST_BODY).toBe(4_192_672);
    // R11: an encrypted 99 MiB would still fit, 100 MiB would not.
    expect(ciphertextSize(99 * MiB, DEFAULT_CHUNK_SIZE)).toBeLessThanOrEqual(CLOUDFLARE_REQUEST_BODY_LIMIT);
    expect(ciphertextSize(100 * MiB, DEFAULT_CHUNK_SIZE)).toBeGreaterThan(CLOUDFLARE_REQUEST_BODY_LIMIT);
    // A part of 96 MiB fits one request in every transform: encrypted, plain or decrypted.
    expect(96 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH)).toBe(100_664_832);
    expect(96 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH)).toBeLessThanOrEqual(MAX_REQUEST_BODY);
    expect(96 * MiB).toBeLessThanOrEqual(MAX_REQUEST_BODY);
  });

  it("requestCapMib: whole MiB of a part that fits one request; Infinity without a cap", () => {
    expect(requestCapMib({ maxRequestBody: MAX_REQUEST_BODY })).toBe(96);
    expect(requestCapMib({ maxRequestBody: MAX_REQUEST_BODY - 1 })).toBe(95);
    expect(requestCapMib({ maxRequestBody: CAP6 })).toBe(6);
    expect(requestCapMib({ maxRequestBody: CAP6 - 1 })).toBe(5);
    expect(requestCapMib({ maxRequestBody: 1000 })).toBe(1); // never below 1 MiB
    expect(requestCapMib({ maxRequestBody: Number.MAX_SAFE_INTEGER })).toBe(Number.POSITIVE_INFINITY);
  });

  it("each adapter's maxRequestBody; S3 caps the job's part size and the automatic ceiling at 96 MiB, Drive, OneDrive and SFTP do not", async () => {
    const caps = await adapterCapabilities();
    expect(caps.s3.maxRequestBody).toBe(MAX_REQUEST_BODY);
    expect(caps.webdav.maxRequestBody).toBe(MAX_REQUEST_BODY);
    for (const t of ["gdrive", "onedrive", "sftp"] as const) expect(caps[t].maxRequestBody, t).toBe(Number.MAX_SAFE_INTEGER);
    // maxSingleUpload keeps its value.
    expect(caps.s3.maxSingleUpload).toBe(5 * 1024 * MiB);

    for (const transform of ["plain", "encrypt", "decrypt"] as const) {
      const job = jobFixture({ partSizeMib: 256, transform });
      // S3: the job's 256 MiB becomes 96, and so does the automatic part size's ceiling.
      expect(partSizing(job, caps.s3), transform).toEqual({ job: { transform, partSizeMib: 96 }, ceilingMib: 96 });
      expect(partThresholdBytes(job, caps.s3), transform).toBe(96 * MiB);
      expect(usesMultipart(job, asDst(caps.s3), sized(96 * MiB)), transform).toBe(false);
      expect(usesMultipart(job, asDst(caps.s3), sized(96 * MiB + 1)), transform).toBe(true);
      // A job's part size under the cap is kept; the ceiling is still the cap.
      const small = jobFixture({ partSizeMib: 16, transform });
      expect(partSizing(small, caps.s3), transform).toEqual({ job: { transform, partSizeMib: 16 }, ceilingMib: 96 });
      expect(partThresholdBytes(small, caps.s3), transform).toBe(16 * MiB);
      // The test seam's lower ceiling stays lower.
      expect(partSizing(small, caps.s3, 1).ceilingMib, transform).toBe(1);
      // Drive, OneDrive and SFTP: the job's size and the 1024 MiB ceiling in full.
      for (const t of ["gdrive", "onedrive", "sftp"] as const) {
        expect(partSizing(job, caps[t]), `${t} ${transform}`).toEqual({
          job: { transform, partSizeMib: 256 },
          ceilingMib: AUTO_PART_MAX_MIB,
        });
        expect(partThresholdBytes(job, caps[t]), `${t} ${transform}`).toBe(256 * MiB);
        expect(usesMultipart(job, asDst(caps[t]), sized(256 * MiB)), `${t} ${transform}`).toBe(false);
        expect(usesMultipart(job, asDst(caps[t]), sized(256 * MiB + 1)), `${t} ${transform}`).toBe(true);
      }
      // WebDAV has no multipart: never in parts, whatever its cap.
      expect(partThresholdBytes(job, caps.webdav), transform).toBe(Number.MAX_SAFE_INTEGER);
      expect(usesMultipart(job, asDst(caps.webdav), sized(1024 * MiB)), transform).toBe(false);
    }

    // The largest file on S3-type storage: 10,000 parts of 96 MiB, about 937 GiB (R14).
    const plain = jobFixture({ partSizeMib: 256, transform: "plain" });
    const s = partSizing(plain, caps.s3);
    const capped = { ...plain, ...s.job };
    expect(partMibFor(s.job, 3 * 1024 * 1024 * MiB, 10_000, s.ceilingMib)).toBe(96); // uncapped: 315
    expect(partMibFor(plain, 3 * 1024 * 1024 * MiB, 10_000)).toBe(315);
    expect(partCount(capped, sized(10_000 * 96 * MiB), 10_000, s.ceilingMib)).toBe(10_000);
    expect(partCount(capped, sized(10_000 * 96 * MiB + 1), 10_000, s.ceilingMib)).toBe(10_001);
    expect((10_000 * 96 * MiB) / (1024 * MiB)).toBe(937.5); // GiB
  });

  for (const transform of ["plain", "encrypt"] as const) {
    it(`a job of 256 MiB: a 20 MiB file goes up in parts of the capped size, a 5 MiB one whole; no request body over the cap (${transform})`, async () => {
      const src = s3Side();
      const { dst, dump, sent } = cappedSide();
      const s = await setup({ transform, src, dst });
      // The jobs table holds the stored part size; this job's is 256 MiB, the form's default.
      const ctx: TransferCtx = { ...s.ctx, job: { ...s.job, partSizeMib: 256 } };
      const big = testBytes(20 * MiB, 3001);
      const small = testBytes(5 * MiB, 3002);
      await src.put("in/big.bin", big);
      await src.put("in/small.bin", small);
      const bigItem = await s.scanned("big.bin");
      const smallItem = await s.scanned("small.bin");

      expect(partThresholdBytes(ctx.job, dst.provider.capabilities)).toBe(6 * MiB);
      expect(usesMultipart(ctx.job, dst.provider, bigItem)).toBe(true);
      expect(usesMultipart(ctx.job, dst.provider, smallItem)).toBe(false);
      expect(await itemPartMib(ctx, bigItem)).toBe(6);

      await beginParts(ctx, bigItem);
      expect(await itemOf(s.run.id, bigItem.path)).toMatchObject({ status: "pending", error: null, partsTotal: 4, partsDone: 0 });
      expect(await allParts(ctx, bigItem)).toEqual(["ok", "ok", "ok", "ok"]);
      const per = transform === "encrypt" ? 6 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH) : 6 * MiB;
      const bigDst = transform === "encrypt" ? ciphertextSize(big.length, DEFAULT_CHUNK_SIZE) : big.length;
      const last = bigDst - 3 * per;
      expect(last).toBe(transform === "encrypt" ? HEADER_LENGTH + 2 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH) : 2 * MiB);
      expect(partSizes(await dump())).toEqual([per, per, per, last]);
      expect(await finishParts(ctx, bigItem)).toEqual({ status: "done", bytes: big.length, dstSize: bigDst });

      const smallDst = transform === "encrypt" ? ciphertextSize(small.length, DEFAULT_CHUNK_SIZE) : small.length;
      expect(await transferWhole(ctx, smallItem)).toEqual({ status: "done", bytes: small.length, dstSize: smallDst });

      // Every request body the destination received fits one request.
      expect(sent.length).toBeGreaterThan(0);
      for (const b of sent) expect(b.bytes, `${b.method} ${b.query}`).toBeLessThanOrEqual(CAP6);
      const puts = sent.filter((b) => b.method === "PUT");
      expect(puts.filter((b) => b.query.includes("partNumber=")).map((b) => b.bytes)).toEqual([per, per, per, last]);
      // The small file: one PutObject, no multipart upload.
      expect(puts.filter((b) => !b.query.includes("partNumber=")).map((b) => b.bytes)).toEqual([smallDst]);

      for (const [rel, bytes] of [
        ["out/big.bin", big],
        ["out/small.bin", small],
      ] as const) {
        const stored = await collect(await dst.provider.read(rel));
        const back = transform === "encrypt" ? await decrypted(s.subkeys, stored) : stored;
        expect(await digest(back), rel).toBe(await digest(bytes));
      }
      expect(await reload(s.run)).toMatchObject({ filesDone: 2, filesFailed: 0 });
      expect((await dump()).uploads).toEqual([]);
    });
  }

  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`a file needing more than maxParts at the capped size fails fileTooLarge(maxParts, 6), nothing sent (${transform})`, async () => {
      const src = s3Side();
      const { dst, dump, sent } = cappedSide({ maxParts: 2 });
      const s = await setup({ transform, src, dst });
      const ctx: TransferCtx = { ...s.ctx, job: { ...s.job, partSizeMib: 256 } };
      await src.put("in/huge.bin", await sourceOf(transform, s.subkeys, testBytes(20 * MiB, 3011)));
      const item = await s.scanned("huge.bin");
      // Uncapped, 20 MiB would go up as one part of 256 MiB; capped, 6 MiB parts need 4.
      expect(usesMultipart(ctx.job, dst.provider, item)).toBe(true);
      expect(await itemPartMib(ctx, item)).toBe(6);

      await beginParts(ctx, item);
      expect(await itemOf(s.run.id, item.path)).toMatchObject({
        status: "failed",
        error: fileTooLarge(2, 6),
        sessionSealed: null,
        partsDone: 0,
      });
      expect(fileTooLarge(2, 6)).toContain("(2 parts of 6 MiB;");
      // Refused before any request to the destination: no upload begun, no body sent.
      expect((await dump()).uploads).toEqual([]);
      expect(sent).toEqual([]);
      expect(await reload(s.run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
    });
  }
});

describe("transferPart: encrypt, decrypt and plain copies in equal parts", { timeout: 60_000 }, () => {
  it("encrypts 40 MiB+7 in 3 parts of exactly P bytes but the last, equal to encryptFile of the plan", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(40 * MiB + 7, 101);
    await src.put("in/big.bin", plain);
    const item = await scanned("big.bin");
    expect(usesMultipart(job, dst.provider, item)).toBe(true);

    await beginParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsTotal: 3, partsDone: 0, partInFlight: null });
    const s = await session(item);
    expect(s.plan).toBeDefined();
    const plan = await restoreFilePlan(subkeys, s.plan!);
    // Seal check: the file key never appears in the column in clear.
    const keyB64 = toBase64(plan.fileKeyRaw);
    const keyHex = hexOf(plan.fileKeyRaw);
    const column = async () => (await itemOf(run.id, item.path)).sessionSealed ?? "";
    expect(await column()).not.toContain(keyB64);
    expect(await column()).not.toContain(keyHex);

    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    const progress: number[] = [];
    for (let k = 0; k < 3; k++) {
      expect(await transferPart(ctx, item, k)).toBe("ok");
      progress.push((await reload(run)).bytesDone);
      expect(await column()).not.toContain(keyB64);
      expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: k + 1, partInFlight: null, status: "pending" });
    }
    // Bytes count per part (plaintext bytes of the source), once each.
    expect(progress).toEqual([16 * MiB, 32 * MiB, plain.length]);

    // R2: every part but the last is exactly P bytes; the last is not larger.
    const d = await dumpOf(dst);
    expect(d.uploads).toHaveLength(1);
    expect(d.uploads[0]!.path).toBe(dst.controlPath("out/big.bin"));
    expect(partSizes(d)).toEqual([P, P, size - 2 * P]);
    expect(size - 2 * P).toBeLessThanOrEqual(P);

    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    expect((await dumpOf(dst)).uploads).toEqual([]);
    const stored = await collect(await dst.provider.read("out/big.bin"));
    const expected = await collect(streamOf(plain).pipeThrough(encryptFile(plan)));
    expect(await digest(stored)).toBe(await digest(expected));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));

    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "done", error: null, sessionSealed: null, partInFlight: null });
    expect(await getEntry(env.DB, job.id, item.path)).toEqual({
      jobId: job.id,
      path: item.path,
      size: item.size,
      mtime: item.mtime,
      validator: item.validator,
      dstPath: "out/big.bin",
      dstSize: size,
      lastRunId: run.id,
      keyId: subkeys.fingerprint,
      // Migration 0019: the run whose scan last found the file unchanged (none: it was copied).
      seenRunId: null,
    });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0, bytesDone: plain.length });

    // Called again on the finished item: the recorded outcome, with no I/O at all.
    const sp = recording(src.provider);
    const dp = recording(dst.provider);
    const again = { ...ctx, src: sp.provider, dst: dp.provider };
    expect(await transferPart(again, item, 1)).toBe("ok");
    expect(await finishParts(again, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    await beginParts(again, item);
    await abortParts(again, item);
    expect([...sp.calls, ...dp.calls]).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
  });

  it("decrypts back in parts of 16 MiB plaintext, byte for byte", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned } = await setup({ transform: "decrypt", src, dst });
    const plain = testBytes(40 * MiB + 7, 102);
    const plan = await prepareFile(subkeys, { plaintextSize: plain.length });
    const ciphertext = await collect(streamOf(plain).pipeThrough(encryptFile(plan)));
    await src.put("in/big.bin", ciphertext);
    const item = await scanned("big.bin");

    await beginParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsTotal: 3, partsDone: 0 });
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(partSizes(await dumpOf(dst))).toEqual([16 * MiB, 16 * MiB, 8 * MiB + 7]);
    expect((await reload(run)).bytesDone).toBe(ciphertext.length);
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: ciphertext.length, dstSize: plain.length });
    expect(await digest(await collect(await dst.provider.read("out/big.bin")))).toBe(await digest(plain));
    expect((await dumpOf(dst)).uploads).toEqual([]);
  });

  it("copies a file as is in parts", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(33 * MiB + 3, 103);
    await src.put("in/p.bin", plain);
    const item = await scanned("p.bin");

    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(partSizes(await dumpOf(dst))).toEqual([16 * MiB, 16 * MiB, MiB + 3]);
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: plain.length });
    expect(await digest(await collect(await dst.provider.read("out/p.bin")))).toBe(await digest(plain));
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
  });

  for (const [label, size] of [
    ["exactly 32 MiB (a multiple of the part size)", 32 * MiB],
    ["32 MiB − 50 (its end within 96 bytes of a part boundary)", 32 * MiB - 50],
  ] as const) {
    it(`encrypts ${label} in parts of exactly P, the end in a carry-only last part`, async () => {
      const src = s3Side();
      const dst = s3Side();
      const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
      const plain = testBytes(size, 171);
      await src.put("in/e.bin", plain);
      const item = await scanned("e.bin");
      await beginParts(ctx, item);
      const plan = await restoreFilePlan(subkeys, (await session(item)).plan!);
      expect(await itemOf(run.id, item.path)).toMatchObject({ partsTotal: 3 });
      expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
      const ct = ciphertextSize(size, DEFAULT_CHUNK_SIZE);
      const sizes = partSizes(await dumpOf(dst));
      expect(sizes).toEqual([P, P, ct - 2 * P]);
      expect(sizes[2]).toBeGreaterThan(0);
      expect(sizes[2]).toBeLessThanOrEqual(HEADER_LENGTH); // only the carry
      expect((await reload(run)).bytesDone).toBe(size);
      expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: size, dstSize: ct });
      const stored = await collect(await dst.provider.read("out/e.bin"));
      expect(await digest(stored)).toBe(await digest(await collect(streamOf(plain).pipeThrough(encryptFile(plan)))));
      expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
    });
  }

  it("refuses to run parts out of order or before beginParts", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/o.bin", testBytes(16 * MiB + 1, 104));
    const item = await scanned("o.bin");
    await expect(transferPart(ctx, item, 0)).rejects.toBeInstanceOf(TransferMisuse);
    await beginParts(ctx, item);
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(TransferMisuse);
    await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(TransferMisuse);
    await abortParts(ctx, item);
  });

  it("beginParts called again (a retried step) keeps the upload it began", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/b.bin", testBytes(16 * MiB + 1, 105));
    const item = await scanned("b.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    await beginParts(ctx, item);
    expect((await session(item)).upload).toEqual(first.upload);
    expect((await dumpOf(dst)).uploads).toHaveLength(1);
    await abortParts(ctx, item);
  });
});

describe("transferPart: the nonce-reuse guard on a retried part", { timeout: 60_000 }, () => {
  it("(a) a retry with the strong validator unchanged continues with the persisted plan (crash before parts_done advanced)", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 111);
    await src.put("in/r.bin", plain);
    const item = await scanned("r.bin");
    expect(item.validator).not.toBeNull();
    await beginParts(ctx, item);
    const s0 = await session(item);
    const plan = await restoreFilePlan(subkeys, s0.plan!);
    expect(await transferPart(ctx, item, 0)).toBe("ok");

    // The state a crash leaves after part 1 was uploaded but before the DB recorded it.
    const before = await itemOf(run.id, item.path);
    const bytesBefore = (await reload(run)).bytesDone;
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: before.sessionSealed, partsDone: 1, partInFlight: 1 })).toBe(true);
    await env.DB.prepare("UPDATE runs SET bytes_done = ? WHERE id = ?").bind(bytesBefore, run.id).run();

    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect((await session(item)).plan).toEqual(s0.plan); // the same file key and nonce prefix
    expect(await transferPart(ctx, item, 2)).toBe("ok");
    expect((await reload(run)).bytesDone).toBe(plain.length);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await collect(await dst.provider.read("out/r.bin"));
    const expected = await collect(streamOf(plain).pipeThrough(encryptFile(plan)));
    expect(await digest(stored)).toBe(await digest(expected));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
  });

  it("(a) a part retried after a Transient upload error reuses the plan and counts its bytes once", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 112);
    await src.put("in/t.bin", plain);
    const item = await scanned("t.bin");
    await beginParts(ctx, item);
    const plan = await restoreFilePlan(subkeys, (await session(item)).plan!);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/t.bin", 503, { query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: 1 });
    expect((await reload(run)).bytesDone).toBe(16 * MiB);

    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect((await reload(run)).bytesDone).toBe(32 * MiB);
    expect(await transferPart(ctx, item, 2)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
    const stored = await collect(await dst.provider.read("out/t.bin"));
    expect(await digest(stored)).toBe(await digest(await collect(streamOf(plain).pipeThrough(encryptFile(plan)))));
  });

  // Final review B, I-2: a destination that answers a large part before reading its body, then
  // the engine abandoning the source (countedSource.cancel errors it), must not surface as an
  // unhandled rejection from the adapter's native FixedLengthStream. Three early answers in a
  // row, each followed by a short wait so a stray rejection lands in this test; then the part
  // goes through. The mechanism itself is pinned deterministically in
  // test/worker/providers/upload.test.ts.
  it("(a2) early 503 and 429 answers on a large part, three in a row, leave no unhandled rejection; the parts then go through", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 116);
    await src.put("in/e.bin", plain);
    const item = await scanned("e.bin");
    await beginParts(ctx, item);
    for (const status of [503, 429, 503] as const) {
      await dst.fault("PUT", "out/e.bin", status, { query: "partNumber=1" });
      await expect(transferPart(ctx, item, 0)).rejects.toBeInstanceOf(status === 503 ? Transient : RateLimited);
      await new Promise((r) => setTimeout(r, 50)); // let any stray rejection surface in this test
    }
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/e.bin")))).toBe(await digest(plain));
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
  });

  it("(b) a retry with no strong validator (WebDAV source) aborts, restarts under a fresh plan and still decrypts", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 113);
    await src.put("in/w.bin", plain);
    const item = await scanned("w.bin");
    expect(item.validator).toBeNull();
    await beginParts(ctx, item);
    const first = await session(item);
    const firstPrefix = hexOf(readHeader(Uint8Array.from(atob(first.plan!.header), (c) => c.charCodeAt(0))).noncePrefix);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/w.bin", 503, { query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);

    // The source is unchanged, but nothing proves it: the persisted plan must not seal chunk 16 again.
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.upload).not.toEqual(first.upload);
    const secondPrefix = hexOf(readHeader(Uint8Array.from(atob(second.plan!.header), (c) => c.charCodeAt(0))).noncePrefix);
    expect(secondPrefix).not.toBe(firstPrefix);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: null, partsTotal: 3 });
    expect((await reload(run)).bytesDone).toBe(0);
    const d = await dumpOf(dst);
    expect(d.uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]); // the first was aborted
    expect(d.uploads[0]!.parts).toEqual([]);

    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
    const stored = await collect(await dst.provider.read("out/w.bin"));
    expect(hexOf(readHeader(stored.subarray(0, HEADER_LENGTH)).noncePrefix)).toBe(secondPrefix);
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
  });

  it("(M7) two attempts entering a fresh part at once: only one seals under the persisted plan", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 115);
    await src.put("in/c.bin", plain);
    const item = await scanned("c.bin");
    expect(item.validator).toBeNull();
    await beginParts(ctx, item);
    // Both attempts have read the row (part_in_flight still NULL) before either passes its re-stat.
    const arrived: (() => void)[] = [];
    let armed = true;
    const barrier = wrap(src.provider, {
      stat: async (path: string) => {
        const entry = await src.provider.stat(path);
        if (armed) {
          await new Promise<void>((release) => {
            arrived.push(release);
            if (arrived.length === 2) {
              armed = false;
              for (const go of arrived) go();
            }
          });
        }
        return entry;
      },
    });
    let sealed = 0;
    const counting = wrap(dst.provider, {
      uploadPart: (...args: Parameters<Provider["uploadPart"]>) => {
        sealed++;
        return dst.provider.uploadPart(...args);
      },
    });
    const racing = { ...ctx, src: barrier, dst: counting };
    const results = await Promise.all([transferPart(racing, item, 0), transferPart(racing, item, 0)]);
    expect([...results].sort()).toEqual(["ok", "restarted"]);
    expect(sealed).toBe(1);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: null });

    // The loser's re-run finds part 0 done; the file completes and decrypts.
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await transferPart(ctx, item, 2)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/c.bin"))))).toBe(await digest(plain));
  });

  it("(b) a retry after the source changed (S3, validator differs) restarts and uploads the new content", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/m.bin", testBytes(32 * MiB + 5, 114));
    const item = await scanned("m.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/m.bin", 503, { query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);

    const changed = testBytes(32 * MiB + 9, 115);
    await src.mutate("in/m.bin", changed);
    // Through a server that ignores If-Match: the re-stat guard alone must catch the change.
    expect(await transferPart({ ...ctx, src: ignoringIfMatch(src.provider) }, item, 1)).toBe("restarted");
    const d = await dumpOf(dst);
    expect(d.uploads.map((u) => u.uploadId)).not.toContain(first.upload.uploadId);
    expect(d.uploads).toHaveLength(1);
    // The item now describes the source as it is.
    const now = await src.provider.stat("in/m.bin");
    expect(await itemOf(run.id, item.path)).toMatchObject({ size: changed.length, validator: now!.validator, partsDone: 0 });

    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done", bytes: changed.length });
    const stored = await collect(await dst.provider.read("out/m.bin"));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(changed));
    expect(await getEntry(env.DB, job.id, item.path)).toMatchObject({ size: changed.length, validator: now!.validator });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: changed.length, bytesTotal: changed.length });
  });
});

/** The plan's raw file key and nonce prefix (hex), to tell two plans apart. */
function planIdentity(s: PartSession): { fileKey: string; noncePrefix: string } {
  const header = readHeader(Uint8Array.from(atob(s.plan!.header), (c) => c.charCodeAt(0)));
  return { fileKey: s.plan!.fileKey, noncePrefix: hexOf(header.noncePrefix) };
}

describe("transferPart: a retried part re-seals only after an atomic conditional read of an MD5 validator (A L1, A L2)", { timeout: 60_000 }, () => {
  const MD5 = "d41d8cd98f00b204e9800998ecf8427e";

  it("resealable: only an atomic conditional read with an MD5-shaped validator", async () => {
    const caps = await adapterCapabilities();
    const table: [string, Capabilities, string | null, boolean][] = [
      ["S3, MD5", caps.s3, MD5, true],
      ["S3, multipart MD5", caps.s3, `${MD5}-12`, true],
      ["S3, multipart MD5, 10000 parts", caps.s3, `${MD5}-10000`, true],
      ["S3, part count 0", caps.s3, `${MD5}-0`, false],
      ["S3, part count of 6 digits", caps.s3, `${MD5}-100000`, false],
      ["S3, upper case", caps.s3, MD5.toUpperCase(), false],
      ["S3, 31 hex", caps.s3, MD5.slice(1), false],
      ["S3, quoted", caps.s3, `"${MD5}"`, false],
      ["S3, abc", caps.s3, "abc", false],
      ["S3, no validator", caps.s3, null, false],
      ["WebDAV", caps.webdav, MD5, false],
      ["SFTP", caps.sftp, MD5, false],
      ["Google Drive", caps.gdrive, MD5, false],
      ["OneDrive", caps.onedrive, MD5, false],
      ["pCloud", caps.pcloud, MD5, false],
      ["S3 without the flag", notAtomic(caps.s3), MD5, false],
    ];
    for (const [label, c, validator, expected] of table) expect(resealable(c, validator), label).toBe(expected);
  });

  it("only the S3 adapter declares atomicConditionalRead", async () => {
    const caps = await adapterCapabilities();
    expect(Object.keys(caps).sort()).toEqual(["dropbox", "gdrive", "onedrive", "pcloud", "s3", "sftp", "webdav"]);
    expect(caps.s3.atomicConditionalRead).toBe(true);
    // Dropbox checks the download's own content hash but does not declare it in version 1 (Dropbox plan R8);
    // pCloud checks the hash in a stat, a separate request (pCloud plan R10 step 7).
    for (const type of ["webdav", "sftp", "gdrive", "onedrive", "dropbox", "pcloud"] as const) {
      expect(caps[type].atomicConditionalRead, type).toBeUndefined();
    }
  });

  /**
   * An encrypt of `rel` (32 MiB + 5, three parts) from `wrapped` (a view of `src`) to a fresh S3
   * destination: begun, part 0 sent, part 1 failed Transient after its flag was set.
   */
  async function retryPending(src: Side, wrapped: Provider, rel: string, seed: number) {
    const dst = s3Side();
    const t = await setup({ transform: "encrypt", src: { ...src, provider: wrapped }, dst });
    const plain = testBytes(32 * MiB + 5, seed);
    await src.put(`in/${rel}`, plain);
    const item = await t.scanned(rel);
    expect(item.validator).not.toBeNull();
    await beginParts(t.ctx, item);
    const first = await t.session(item);
    expect(await transferPart(t.ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", `out/${rel}`, 503, { query: "partNumber=2" });
    await expect(transferPart(t.ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(t.run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: 1 });
    return { ...t, dst, plain, item, first };
  }

  /** The retry restarted under a fresh plan, the old upload aborted; the file then completes and decrypts. */
  async function expectRestartedAndFinished(r: Awaited<ReturnType<typeof retryPending>>, rel: string): Promise<void> {
    expect(await transferPart(r.ctx, r.item, 1)).toBe("restarted");
    const second = await r.session(r.item);
    expect(second.upload).not.toEqual(r.first.upload);
    const a = planIdentity(r.first);
    const b = planIdentity(second);
    expect(b.fileKey).not.toBe(a.fileKey);
    expect(b.noncePrefix).not.toBe(a.noncePrefix);
    expect(await itemOf(r.run.id, r.item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: null });
    expect((await reload(r.run)).bytesDone).toBe(0);
    const d = await dumpOf(r.dst);
    expect(d.uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]); // the first was aborted
    expect(d.uploads[0]!.parts).toEqual([]);

    expect(await allParts(r.ctx, r.item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(r.ctx, r.item)).toMatchObject({ status: "done" });
    expect(await reload(r.run)).toMatchObject({ filesDone: 1, bytesDone: r.plain.length });
    const stored = await collect(await r.dst.provider.read(`out/${rel}`));
    expect(hexOf(readHeader(stored.subarray(0, HEADER_LENGTH)).noncePrefix)).toBe(b.noncePrefix);
    expect(await digest(await decrypted(r.subkeys, stored))).toBe(await digest(r.plain));
  }

  it("(b) a retried part from a source without an atomic conditional read restarts under a fresh plan, even with the validator unchanged", async () => {
    const src = s3Side();
    const wrapped = asSource(src.provider, { capabilities: notAtomic(src.provider.capabilities) });
    const r = await retryPending(src, wrapped, "n.bin", 121);
    // The validator is MD5-shaped and the source unchanged: only the missing flag forbids the re-seal.
    expect(r.item.validator).toMatch(/^[0-9a-f]{32}$/);
    expect(await src.provider.stat("in/n.bin")).toMatchObject({ validator: r.item.validator, size: r.plain.length });
    await expectRestartedAndFinished(r, "n.bin");
  });

  it("(b) a retried part whose S3 validator is not MD5-shaped restarts", async () => {
    const src = s3Side();
    const wrapped = asSource(src.provider, { validator: () => "0123456789abcdef" });
    expect(wrapped.capabilities.atomicConditionalRead).toBe(true);
    const r = await retryPending(src, wrapped, "g.bin", 122);
    expect(r.item.validator).toBe("0123456789abcdef");
    await expectRestartedAndFinished(r, "g.bin");
  });

  it("(c) on the last generation, such a retry fails the item 'upload kept restarting …' and aborts its upload", async () => {
    const src = s3Side();
    const wrapped = asSource(src.provider, { capabilities: notAtomic(src.provider.capabilities) });
    const r = await retryPending(src, wrapped, "l.bin", 123);
    let begun = 0;
    const counting = wrap(r.dst.provider, {
      beginUpload: (...args: Parameters<Provider["beginUpload"]>) => {
        begun++;
        return r.dst.provider.beginUpload(...args);
      },
    });
    const res = await transferPart({ ...r.ctx, dst: counting }, r.item, 1, { noRestart: UPLOAD_KEPT_RESTARTING });
    expect(res).toEqual({ failed: UPLOAD_KEPT_RESTARTING });
    expect(begun).toBe(0); // no fresh upload
    expect(await itemOf(r.run.id, r.item.path)).toMatchObject({
      status: "failed",
      error: UPLOAD_KEPT_RESTARTING,
      sessionSealed: null,
      partInFlight: null,
    });
    expect(await reload(r.run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
    const d = await dumpOf(r.dst);
    expect(d.uploads).toEqual([]);
    expect(d.objects).toEqual([]);
  });
});

/**
 * `side`'s provider, except that the first range read starting at `from` first replaces `rel`
 * with `bytes` out of band: the source changes after the part's re-stat passed, before its read.
 */
function changingBeforeRead(s: Side, rel: string, bytes: Uint8Array, from: number): Provider {
  let fired = false;
  return wrap(s.provider, {
    read: async (path: string, range?: { start: number; end: number }, opts?: { ifMatch?: string }) => {
      if (!fired && range !== undefined && range.start === from) {
        fired = true;
        await s.mutate(rel, bytes);
      }
      return s.provider.read(path, range, opts);
    },
  });
}

describe("transferPart: the source changes between the re-stat and the read (If-Match)", { timeout: 60_000 }, () => {
  it("(a) on the persisted-plan retry path: restarted, never sealed under the old plan, final object is the new content", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/i.bin", testBytes(32 * MiB + 5, 161));
    const item = await scanned("i.bin");
    expect(item.validator).not.toBeNull();
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/i.bin", 503, { query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);

    // The retry's re-stat still matches the snapshot; the file is replaced just before the read.
    const changed = testBytes(32 * MiB + 5, 162);
    const racing = changingBeforeRead(src, "in/i.bin", changed, 16 * MiB);
    expect(await transferPart({ ...ctx, src: racing }, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.plan!.header).not.toBe(first.plan!.header);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]);
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: 0, validator: (await src.provider.stat("in/i.bin"))!.validator });

    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await collect(await dst.provider.read("out/i.bin"));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(changed));
  });

  it("(a) on a source server that ignores If-Match: the response ETag check still restarts the file", async () => {
    const src = s3Side({ ignoresIfMatch: true });
    const dst = s3Side();
    const { ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/k.bin", testBytes(32 * MiB + 5, 167));
    const item = await scanned("k.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/k.bin", 503, { query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    const changed = testBytes(32 * MiB + 5, 168);
    expect(await transferPart({ ...ctx, src: changingBeforeRead(src, "in/k.bin", changed, 16 * MiB) }, item, 1)).toBe(
      "restarted",
    );
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await collect(await dst.provider.read("out/k.bin"));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(changed));
  });

  it("(b) on a normal part: source_changed, upload aborted, nothing at dst_path", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/j.bin", testBytes(32 * MiB + 5, 163));
    const item = await scanned("j.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const racing = changingBeforeRead(src, "in/j.bin", testBytes(32 * MiB + 5, 164), 16 * MiB);
    expect(await transferPart({ ...ctx, src: racing }, item, 1)).toEqual({ failed: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("a decrypt part whose source changes before its header read fails source_changed", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, subkeys, scanned } = await setup({ transform: "decrypt", src, dst });
    const plain = testBytes(16 * MiB + 5, 165);
    const encrypt = async (bytes: Uint8Array) =>
      collect(streamOf(bytes).pipeThrough(encryptFile(await prepareFile(subkeys, { plaintextSize: bytes.length }))));
    await src.put("in/d.bin", await encrypt(plain));
    const item = await scanned("d.bin");
    await beginParts(ctx, item);
    const racing = changingBeforeRead(src, "in/d.bin", await encrypt(testBytes(16 * MiB + 5, 166)), 0);
    expect(await transferPart({ ...ctx, src: racing }, item, 0)).toEqual({ failed: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
  });
});

describe("transferPart: the source changed between parts (Review Focus 1)", { timeout: 60_000 }, () => {
  it("(c) a normal part after the source changed fails source_changed, aborts the upload, writes nothing", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/c.bin", testBytes(32 * MiB + 5, 121));
    const item = await scanned("c.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await src.mutate("in/c.bin", testBytes(32 * MiB + 5, 122)); // same size, new bytes

    // Through a server that ignores If-Match: the normal part's re-stat alone must catch it.
    expect(await transferPart({ ...ctx, src: ignoringIfMatch(src.provider) }, item, 1)).toEqual({ failed: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await dst.provider.stat("out/c.bin")).toBeNull();
    expect(await itemOf(run.id, item.path)).toMatchObject({
      status: "failed",
      error: "source_changed",
      sessionSealed: null,
      partInFlight: null,
    });
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });

    // Called again (a retried step): the recorded failure, no I/O, counted once.
    const sp = recording(src.provider);
    const dp = recording(dst.provider);
    expect(await transferPart({ ...ctx, src: sp.provider, dst: dp.provider }, item, 1)).toEqual({ failed: "source_changed" });
    expect(await finishParts({ ...ctx, src: sp.provider, dst: dp.provider }, item)).toEqual({ status: "failed", error: "source_changed" });
    expect([...sp.calls, ...dp.calls]).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1 });
  });

  it("(c) WebDAV source (no validator): a normal part after the source changed fails source_changed", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/c.bin", testBytes(16 * MiB + 5, 125));
    const item = await scanned("c.bin");
    expect(item.validator).toBeNull();
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await src.mutate("in/c.bin", testBytes(16 * MiB + 5, 126)); // same size; Last-Modified a second later
    expect(await transferPart(ctx, item, 1)).toEqual({ failed: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("a plain part after the source changed fails source_changed too", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/p.bin", testBytes(16 * MiB + 5, 123));
    const item = await scanned("p.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await src.mutate("in/p.bin", testBytes(16 * MiB + 5, 124));
    expect(await transferPart(ctx, item, 1)).toEqual({ failed: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
  });

  it("a source changed after the last part fails at finish: nothing is completed", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/f.bin", testBytes(16 * MiB + 5, 125));
    const item = await scanned("f.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    await src.mutate("in/f.bin", testBytes(16 * MiB + 5, 126));
    expect(await finishParts(ctx, item)).toEqual({ status: "failed", error: "source_changed" });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });
  });

  it("a source gone before beginParts fails source_missing without starting an upload", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/g.bin", testBytes(16 * MiB + 5, 127));
    const item = await scanned("g.bin");
    await src.provider.delete("in/g.bin");
    await beginParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "source_missing", sessionSealed: null });
    expect((await dumpOf(dst)).uploads).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1 });
  });

  for (const [label, delta] of [
    ["longer", 1],
    ["shorter", -1],
  ] as const) {
    it(`a part whose source read is one byte ${label} than its range fails source_changed and aborts`, async () => {
      const fake = createFakeS3();
      const src = s3Side();
      const dst = s3Side({ fake });
      const { ctx, scanned } = await setup({ transform: "encrypt", src, dst });
      const plain = testBytes(16 * MiB + 5, 128);
      await src.put("in/s.bin", plain);
      const item = await scanned("s.bin");
      await beginParts(ctx, item);
      // Stat still matches, but the range read returns one byte more or fewer.
      const odd = wrap(src.provider, {
        read: async (_path: string, range?: { start: number; end: number }) => {
          const r = range!;
          const bytes = testBytes(r.end - r.start + delta, 129);
          return streamOf(bytes);
        },
      });
      expect(await transferPart({ ...ctx, src: odd }, item, 0)).toEqual({ failed: "source_changed" });
      expect(await dumpOf(dst, fake)).toEqual({ objects: [], uploads: [] });
    });
  }

  it("never lets a destination that commits a part on Content-Length keep a part whose source grew", async () => {
    // Like a real S3: a part is stored once Content-Length bytes arrived, without waiting for the
    // body to close. holdBack withholds the part's last piece until the source ended at exactly
    // the range's length, so the overflow aborts the request first.
    const committed: string[] = [];
    const real = createFakeS3();
    const eager = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method !== "PUT" || !url.searchParams.has("partNumber") || req.body === null) return real.handle(req);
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
      committed.push(url.searchParams.get("partNumber")!);
      return new Response(null, { status: 200, headers: { etag: '"stored"' } });
    }) as typeof fetch;
    const prefix = unique("eager");
    const dstProvider = createS3Provider(
      {
        endpoint: S3,
        region: "us-east-1",
        bucket: BUCKET,
        accessKeyId: "t12-AK",
        secretAccessKey: "t12-SK",
        pathStyle: true,
        prefix,
        fixedPartSize: true,
      },
      { fetch: eager, retry: noSleep },
    );
    const src = s3Side();
    const dst: Side = { ...s3Side({ fake: real }), provider: dstProvider };
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/g.bin", testBytes(16 * MiB + 5, 130));
    const item = await scanned("g.bin");
    await beginParts(ctx, item);
    const growing = wrap(src.provider, {
      read: async (_path: string, range?: { start: number; end: number }) => {
        const n = range!.end - range!.start;
        const longer = testBytes(n + 1, 131);
        return new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(longer.slice(0, n));
            c.enqueue(longer.slice(n));
            c.close();
          },
        });
      },
    });
    expect(await transferPart({ ...ctx, src: growing }, item, 0)).toEqual({ failed: "source_changed" });
    expect(committed).toEqual([]);
  });
});

describe("abortParts, failures and the sealed session", { timeout: 60_000 }, () => {
  it("abortParts mid-way leaves no in-progress upload and takes back the counted bytes (Review Focus 3)", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/a.bin", testBytes(32 * MiB + 5, 141));
    const item = await scanned("a.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect((await dumpOf(dst)).uploads).toHaveLength(1);
    await abortParts(ctx, item);
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await itemOf(run.id, item.path)).toMatchObject({ sessionSealed: null, partsDone: 0, partInFlight: null });
    expect((await reload(run)).bytesDone).toBe(0);
    await abortParts(ctx, item); // nothing left: a no-op
  });

  it("a destination 401 on a part fails the item with the reconnect message and aborts the upload", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/u.bin", testBytes(16 * MiB + 5, 142));
    const item = await scanned("u.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/u.bin", 401, { query: "partNumber=2" });
    expect(await transferPart(ctx, item, 1)).toEqual({ failed: RECONNECT_DST });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  /**
   * Over outbound fetch, but every UploadPart is answered 400 with an S3 error body whose
   * <Code> is `code` and whose <Message> holds a host name, a file name and a token.
   */
  const partsRefused = (code: string) =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method !== "PUT" || !new URL(req.url).searchParams.has("partNumber")) return fetch(req);
      await req.arrayBuffer();
      const message = "part of https://alice:hunter2@files.host.example/tax/secret-return.pdf refused, token=tok_abc123";
      const body = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
      return new Response(body, { status: 400, headers: { "content-type": "application/xml" } });
    }) as typeof fetch;

  it("a part refused with EntityTooLarge fails the item with TOO_LARGE_FOR_DESTINATION and aborts the upload", async () => {
    const src = s3Side();
    const dst = s3Side({ fetch: partsRefused("EntityTooLarge") });
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/secret-return.pdf", testBytes(16 * MiB + 5, 401));
    const item = await scanned("secret-return.pdf");
    await beginParts({ ...ctx, dstType: "s3" }, item);
    expect(await transferPart({ ...ctx, dstType: "s3" }, item, 0)).toEqual({ failed: TOO_LARGE_FOR_DESTINATION });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: TOO_LARGE_FOR_DESTINATION, sessionSealed: null });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] }); // the upload was aborted
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("a part refused with a code that looks like a host name: the item error holds the status only, never the body", async () => {
    // "files.host.example" passes the adapter's own code check (letters, digits, . _ -); the item
    // text drops a code with a "." so no host or file name reaches it.
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const src = s3Side();
    const dst = s3Side({ fetch: partsRefused("files.host.example") });
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/secret-return.pdf", testBytes(16 * MiB + 5, 402));
    const item = await scanned("secret-return.pdf");
    await beginParts(ctx, item);
    const outcome = await transferPart(ctx, item, 0);
    expect(outcome).toEqual({ failed: providerError("destination", "HTTP 400") });
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines).toEqual([`run ${run.id}: unmapped destination error: Fatal HTTP 400`]);
    for (const text of [(outcome as { failed: string }).failed, (await itemOf(run.id, item.path)).error!, ...lines]) {
      for (const leak of ["host.example", "secret-return", "tok_abc123", "hunter2", "alice", "://"]) expect(text, leak).not.toContain(leak);
    }
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
  });

  it("a multipart item failed after two parts were counted: bytes_done loses the counted bytes, bytes_total the item's size, once", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/small.bin", testBytes(10, 188));
    await src.put("in/m.bin", testBytes(32 * MiB + 5, 189)); // parts of 16 MiB, 16 MiB and 5 bytes
    await scanned("small.bin");
    const item = await scanned("m.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await reload(run)).toMatchObject({ filesFailed: 0, bytesDone: 32 * MiB, bytesTotal: 10 + 32 * MiB + 5 });

    await dst.fault("PUT", "out/m.bin", 401, { query: "partNumber=3" });
    expect(await transferPart(ctx, item, 2)).toEqual({ failed: RECONNECT_DST });
    const once = { filesFailed: 1, bytesDone: 0, bytesTotal: 10 };
    expect(await reload(run)).toMatchObject(once);
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });

    // A retried step, finishParts and the orchestrator giving up: the recorded failure, nothing more.
    expect(await transferPart(ctx, item, 2)).toEqual({ failed: RECONNECT_DST });
    expect(await finishParts(ctx, item)).toMatchObject({ status: "failed", error: RECONNECT_DST });
    expect(await failItem(ctx, item, "given up")).toBe(false);
    expect(await reload(run)).toMatchObject(once);
  });

  it("failItem called twice subtracts the size once", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/small.bin", testBytes(10, 192));
    await src.put("in/g.bin", testBytes(16 * MiB + 5, 193));
    await scanned("small.bin");
    const item = await scanned("g.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect(await reload(run)).toMatchObject({ bytesDone: 16 * MiB, bytesTotal: 10 + 16 * MiB + 5 });

    // Two calls at once (two steps giving up on the same item): exactly one records the failure.
    const recorded = await Promise.all([failItem(ctx, item, "given up"), failItem(ctx, item, "given up")]);
    expect(recorded.filter((r) => r)).toHaveLength(1);
    const once = { filesFailed: 1, bytesDone: 0, bytesTotal: 10 };
    expect(await reload(run)).toMatchObject(once);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: null });
    // And once more afterwards.
    expect(await failItem(ctx, item, "given up")).toBe(false);
    expect(await reload(run)).toMatchObject(once);
  });

  it("a destination 429 on a part is rethrown with the session intact", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/q.bin", testBytes(16 * MiB + 5, 143));
    const item = await scanned("q.bin");
    await beginParts(ctx, item);
    await dst.fault("PUT", "out/q.bin", 429, { query: "partNumber=1" });
    await expect(transferPart(ctx, item, 0)).rejects.toMatchObject({ name: "RateLimited" });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: 0 });
    expect((await itemOf(run.id, item.path)).sessionSealed).not.toBeNull();
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
  });

  it("a tampered session is treated as lost: the old upload is aborted and the file restarts, never decrypting garbage", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 151);
    await src.put("in/x.bin", plain);
    const item = await scanned("x.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const column = (await itemOf(run.id, item.path)).sessionSealed!;
    const envelope = JSON.parse(column) as { sealed: string };
    const raw = Uint8Array.from(atob(envelope.sealed), (c) => c.charCodeAt(0));
    raw[raw.length - 20]! ^= 1;
    const tampered = JSON.stringify({ ...envelope, sealed: b64(raw) });
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: tampered })).toBe(true);
    expect(await openPartSession(ctx.sessionKey, run.id, item.path, tampered)).toBeNull();

    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.plan!.header).not.toBe(first.plan!.header);
    const d = await dumpOf(dst);
    expect(d.uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]);
    expect((await reload(run)).bytesDone).toBe(0);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/x.bin"))))).toBe(await digest(plain));
  });

  it("a session moved to another item (wrong AAD) is lost for that item; the other item's upload is left alone", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/a.bin", testBytes(16 * MiB + 5, 152));
    await src.put("in/b.bin", testBytes(16 * MiB + 5, 153));
    const a = await scanned("a.bin");
    const b = await scanned("b.bin");
    await beginParts(ctx, a);
    await beginParts(ctx, b);
    const aSession = await session(a);
    const bSession = await session(b);
    const aColumn = (await itemOf(run.id, a.path)).sessionSealed!;
    expect(await openPartSession(ctx.sessionKey, run.id, b.path, aColumn)).toBeNull();
    expect(await updateItem(env.DB, run.id, b.path, { sessionSealed: aColumn })).toBe(true);

    expect(await transferPart(ctx, b, 0)).toBe("restarted");
    const ids = (await dumpOf(dst)).uploads.map((u) => u.uploadId);
    expect(ids).toContain(aSession.upload.uploadId); // a's upload was not aborted through b
    const bNew = await session(b);
    expect(bNew.upload.path).toBe("out/b.bin");
    expect(ids).toContain(bNew.upload.uploadId);
    expect(bNew.upload.uploadId).not.toBe(bSession.upload.uploadId);

    expect(await allParts(ctx, a)).toEqual(["ok", "ok"]);
    expect(await allParts(ctx, b)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, a)).toMatchObject({ status: "done" });
    expect(await finishParts(ctx, b)).toMatchObject({ status: "done" });
    // b's first upload lost its handle with the overwritten session: abort it here.
    await dst.provider.abortUpload(bSession.upload);
    expect((await dumpOf(dst)).uploads).toEqual([]);
  });

  it("a D1 error after a part uploaded is rethrown as DbError: nothing aborted or failed, the retry continues", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(32 * MiB + 5, 181);
    await src.put("in/db.bin", plain);
    const item = await scanned("db.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    let armed = true;
    const flaky = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch" && armed) {
          return async () => {
            armed = false;
            throw new Error("D1_ERROR: Network connection lost");
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(transferPart({ ...ctx, db: flaky }, item, 1)).rejects.toBeInstanceOf(DbError);
    expect(armed).toBe(false);
    const d = await dumpOf(dst);
    expect(d.uploads).toHaveLength(1);
    expect(d.uploads[0]!.parts.map((x) => x.partNumber)).toEqual([1, 2]); // nothing aborted
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: 1 });
    expect(await reload(run)).toMatchObject({ filesFailed: 0, bytesDone: 16 * MiB });

    expect(await transferPart(ctx, item, 1)).toBe("ok"); // strong validator: the plan continues
    expect(await transferPart(ctx, item, 2)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/db.bin"))))).toBe(await digest(plain));
  });

  it("(M3) beginParts whose batch committed but whose D1 call failed keeps the recorded upload; the retry continues", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(16 * MiB + 9, 183);
    await src.put("in/lost.bin", plain);
    const item = await scanned("lost.bin");
    let armed = true;
    const lostResponse = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch" && armed) {
          return async (stmts: D1PreparedStatement[]) => {
            armed = false;
            await target.batch(stmts); // committed…
            throw new Error("D1_ERROR: Network connection lost"); // …but the answer was lost
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(beginParts({ ...ctx, db: lostResponse }, item)).rejects.toBeInstanceOf(DbError);
    expect(armed).toBe(false);
    const recorded = await session(item);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([recorded.upload.uploadId]); // not aborted

    await beginParts(ctx, item); // the step's retry: the session is there, nothing new begins
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/lost.bin"))))).toBe(await digest(plain));
  });

  it("(M3) beginParts whose D1 call failed without committing still aborts its upload", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/never.bin", testBytes(16 * MiB + 9, 184));
    const item = await scanned("never.bin");
    let armed = true;
    const down = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch" && armed) {
          return async () => {
            armed = false;
            throw new Error("D1_ERROR: Network connection lost");
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(beginParts({ ...ctx, db: down }, item)).rejects.toBeInstanceOf(DbError);
    expect((await dumpOf(dst)).uploads).toEqual([]);
  });

  it("a retryable error aborting the upload is rethrown before the failure is recorded", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/ab.bin", testBytes(16 * MiB + 5, 182));
    const item = await scanned("ab.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault("PUT", "out/ab.bin", 401, { query: "partNumber=2", count: 2 });
    await dst.fault("DELETE", "out/ab.bin", 503, { count: 4 }); // every attempt of the adapter's retry
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partInFlight: 1 });
    expect((await itemOf(run.id, item.path)).sessionSealed).not.toBeNull();
    expect((await reload(run)).filesFailed).toBe(0);
    expect((await dumpOf(dst)).uploads).toHaveLength(1);

    // The step reruns: the same failure, now aborted and recorded once.
    expect(await transferPart(ctx, item, 1)).toEqual({ failed: RECONNECT_DST });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("a stale attempt failing after a newer one began the item again changes nothing", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/st.bin", testBytes(32 * MiB + 5, 183));
    const item = await scanned("st.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    // While the old attempt reads part 1, a newer one cancels and begins the item again; then the
    // old attempt's read fails.
    const racing = wrap(src.provider, {
      read: async () => {
        await abortParts(ctx, item);
        await beginParts(ctx, item);
        throw new AuthExpired("s3 GetObject failed: HTTP 403", { status: 403 });
      },
    });
    expect(await transferPart({ ...ctx, src: racing }, item, 1)).toBe("restarted");
    const now = await itemOf(run.id, item.path);
    expect(now).toMatchObject({ status: "pending", error: null, partsDone: 0, partInFlight: null });
    const newer = await session(item);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([newer.upload.uploadId]);
    expect(await reload(run)).toMatchObject({ filesFailed: 0, bytesDone: 0 });
    await abortParts(ctx, item);
  });

  it("(M9) a part whose record no longer applies (the item began again meanwhile) answers restarted, not ok", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/m9.bin", testBytes(32 * MiB + 5, 189));
    const item = await scanned("m9.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    // Part 1 uploads; before this attempt records it, a newer one cancels and begins the item again.
    const racing = wrap(dst.provider, {
      uploadPart: async (...args: Parameters<Provider["uploadPart"]>) => {
        const receipt = await dst.provider.uploadPart(...args);
        await abortParts(ctx, item);
        await beginParts(ctx, item);
        return receipt;
      },
    });
    expect(await transferPart({ ...ctx, dst: racing }, item, 1)).toBe("restarted");
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: null });
    const newer = await session(item);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([newer.upload.uploadId]);
    expect(await reload(run)).toMatchObject({ filesFailed: 0, bytesDone: 0 });
    await abortParts(ctx, item);
  });

  it("a session made for another snapshot than the row's is lost: abort and restart", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/sn.bin", testBytes(32 * MiB + 5, 184));
    const item = await scanned("sn.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    // Someone points the row at another version (D1 tampering): the sealed snapshot disagrees.
    expect(await updateItem(env.DB, run.id, item.path, { validator: "0".repeat(32), partInFlight: 1 })).toBe(true);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.plan!.header).not.toBe(first.plan!.header);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]);
    expect(second.snapshot.validator).toBe((await src.provider.stat("in/sn.bin"))!.validator);
    expect((await reload(run)).bytesDone).toBe(0);
    await abortParts(ctx, item);
  });

  it("a session made for another transform is lost: abort and restart", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, ctx, scanned, session } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/tr.bin", testBytes(16 * MiB + 5, 185));
    const item = await scanned("tr.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    const plainCtx = { ...ctx, job: { ...job, transform: "plain" as const } };
    expect(await transferPart(plainCtx, item, 0)).toBe("restarted");
    const second = await session(item);
    expect(second.transform).toBe("plain");
    expect(second.plan).toBeUndefined();
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]);
    expect(second.upload.uploadId).not.toBe(first.upload.uploadId);
    await abortParts(plainCtx, item);
  });

  it("an unreadable envelope is lost: restart, and the bytes its parts counted are taken back", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/gb.bin", testBytes(32 * MiB + 5, 186));
    const item = await scanned("gb.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect((await reload(run)).bytesDone).toBe(16 * MiB);
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: "not json" })).toBe(true);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    expect((await reload(run)).bytesDone).toBe(0);
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: 0 });
    await abortParts(ctx, item);
    // The first upload's handle was in the unreadable envelope: abort it through the fake.
    for (const u of (await dumpOf(dst)).uploads) await dst.provider.abortUpload({ kind: "s3", path: "out/gb.bin", uploadId: u.uploadId });
    expect((await dumpOf(dst)).uploads).toEqual([]);
  });
});

// ------------------------------------------- previous versions, N3, the narrowed in-flight flag

const readDigest = async (p: Provider, path: string) => digest(await collect(await p.read(path)));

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

const OLD_OBJECT = testBytes(3000, 201);

/**
 * A plain S3 → S3 item of 2 parts, every part uploaded, ready for finishParts; with `old`, that
 * object sits at the destination path first (with no index entry).
 */
async function readyToFinish(opts: { keepVersions: number; old?: Uint8Array }) {
  const src = s3Side();
  const dst = s3Side();
  const t = await setup({ transform: "plain", src, dst, keepVersions: opts.keepVersions });
  if (opts.old !== undefined) await dst.put("out/big.bin", opts.old);
  const plain = testBytes(16 * MiB + 5, 202);
  await src.put("in/big.bin", plain);
  const item = await t.scanned("big.bin");
  await beginParts(t.ctx, item);
  expect(await allParts(t.ctx, item)).toEqual(["ok", "ok"]);
  if (opts.old !== undefined) {
    expect(await readDigest(dst.provider, "out/big.bin")).toBe(await digest(opts.old)); // replaced only at completion
  }
  return { ...t, src, dst, plain, item, versionPath: versionPathFor(t.job, "out/big.bin", t.run.createdAt) };
}

describe("finishParts: previous versions (Review Focus 2) and a lost upload (N3)", { timeout: 60_000 }, () => {
  it("finishParts keeps the old object right before completing the upload", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    // As an earlier run left it.
    await upsertEntry(env.DB, {
      jobId: f.job.id,
      path: "big.bin",
      size: OLD_OBJECT.length,
      mtime: null,
      validator: null,
      dstPath: "out/big.bin",
      dstSize: OLD_OBJECT.length,
      lastRunId: crypto.randomUUID(),
      keyId: null,
    });
    const d = recording(f.dst.provider);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toMatchObject({ status: "done" });
    expect(d.calls).toEqual(["stat", "copy", "finishUpload"]);
    expect(await readDigest(f.dst.provider, f.versionPath)).toBe(await digest(OLD_OBJECT));
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(f.plain));
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toMatchObject([
      { versionPath: f.versionPath, size: OLD_OBJECT.length, reason: "replaced", runId: f.run.id },
    ]);
    expect(await getEntry(env.DB, f.job.id, "big.bin")).toMatchObject({ lastRunId: f.run.id, size: f.plain.length });
    expect((await dumpOf(f.dst)).uploads).toEqual([]);
  });

  it("(owner's ruling) finishParts keeps an existing destination object the index does not know", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    expect(await getEntry(env.DB, f.job.id, "big.bin")).toBeNull();
    expect(await finishParts(f.ctx, f.item)).toMatchObject({ status: "done" });
    expect(await readDigest(f.dst.provider, f.versionPath)).toBe(await digest(OLD_OBJECT));
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(f.plain));
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toHaveLength(1);
  });

  it("(I1) finishParts: D1 fails inside keepVersion → DbError is rethrown, the upload is NOT aborted and the session is intact; the retry completes", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    const before = await itemOf(f.run.id, f.item.path);
    const down = dbFailingWhenArmed();
    // The first D1 batch after the version copy fails (recording the version).
    const arming = wrap(f.dst.provider, {
      copy: async (...args: Parameters<Provider["copy"]>) => {
        await f.dst.provider.copy(...args);
        down.arm();
      },
    });
    await expect(finishParts({ ...f.ctx, db: down.db, dst: arming }, f.item)).rejects.toBeInstanceOf(DbError);
    expect(down.fired()).toBe(true);
    const d = await dumpOf(f.dst);
    expect(d.uploads).toHaveLength(1);
    expect(d.uploads[0]!.parts.map((p) => p.partNumber)).toEqual([1, 2]); // nothing aborted
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({
      status: "pending",
      error: null,
      partsDone: 2,
      sessionSealed: before.sessionSealed,
    });
    expect(await reload(f.run)).toMatchObject({ filesFailed: 0, filesDone: 0 });
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(OLD_OBJECT)); // not replaced

    expect(await finishParts(f.ctx, f.item)).toMatchObject({ status: "done" });
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(f.plain));
    expect(await readDigest(f.dst.provider, f.versionPath)).toBe(await digest(OLD_OBJECT));
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toMatchObject([{ versionPath: f.versionPath, runId: f.run.id }]);
    expect((await dumpOf(f.dst)).uploads).toEqual([]);
    expect(await reload(f.run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
  });

  it("finishParts: the version copy answers 503 → rethrown, the session and its parts intact; the retry completes without re-sending a part", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    const before = await itemOf(f.run.id, f.item.path);
    await f.dst.fault("PUT", "out/.ecs-versions/", 503, { count: 4 }); // every attempt of the adapter's retry
    await expect(finishParts(f.ctx, f.item)).rejects.toBeInstanceOf(Transient);
    const d = await dumpOf(f.dst);
    expect(d.uploads).toHaveLength(1);
    expect(d.uploads[0]!.parts.map((p) => p.partNumber)).toEqual([1, 2]);
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({ status: "pending", partsDone: 2, sessionSealed: before.sessionSealed });
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toEqual([]);
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(OLD_OBJECT));

    const s = recording(f.src.provider);
    const r = recording(f.dst.provider);
    expect(await finishParts({ ...f.ctx, src: s.provider, dst: r.provider }, f.item)).toMatchObject({ status: "done" });
    expect(s.calls).toEqual(["stat"]);
    expect(r.calls).toEqual(["stat", "copy", "finishUpload"]); // no UploadPart
    expect(await readDigest(f.dst.provider, f.versionPath)).toBe(await digest(OLD_OBJECT));
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(f.plain));
  });

  /** After a keep failure: the item failed with `error`, its upload aborted, the old object intact, no version. */
  async function keepFailed(f: Awaited<ReturnType<typeof readyToFinish>>, error: string): Promise<void> {
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({ status: "failed", error, sessionSealed: null });
    expect((await dumpOf(f.dst)).uploads).toEqual([]); // aborted
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(OLD_OBJECT));
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toEqual([]);
    expect(await getEntry(env.DB, f.job.id, "big.bin")).toBeNull();
    expect(await reload(f.run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });
  }

  it("(review I-1) finishParts: the version copy answers 404 while the old object is still there → the item fails VERSION_KEEP_FAILED, no Complete is sent", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    const lying = wrap(f.dst.provider, {
      copy: async () => {
        throw new NotFound("s3 CopyObject failed (404)", { status: 404 });
      },
    });
    const d = recording(lying);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toEqual({ status: "failed", error: VERSION_KEEP_FAILED });
    expect(d.calls).toEqual(["stat", "copy", "stat", "abortUpload"]); // no finishUpload, no delete
    await keepFailed(f, VERSION_KEEP_FAILED);
  });

  it("(review M-3) finishParts: the version copy answers 400 → the item fails 'could not keep the previous version (Fatal)', the upload is aborted, the old object intact", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    await f.dst.fault("PUT", "out/.ecs-versions/", 400);
    const d = recording(f.dst.provider);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toEqual({
      status: "failed",
      error: "could not keep the previous version (Fatal)",
    });
    expect(d.calls).not.toContain("finishUpload");
    await keepFailed(f, "could not keep the previous version (Fatal)");
  });

  it("(review M-3) finishParts: an old object over the copy limit → the item fails VERSION_TOO_LARGE before any copy, the upload is aborted, the old object intact", async () => {
    const f = await readyToFinish({ keepVersions: 3, old: OLD_OBJECT });
    const huge = wrap(f.dst.provider, {
      stat: async (path: string) => {
        const e = await f.dst.provider.stat(path);
        return e !== null && path === "out/big.bin" ? { ...e, size: MAX_VERSION_COPY_BYTES + 1 } : e;
      },
    });
    const d = recording(huge);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toEqual({ status: "failed", error: VERSION_TOO_LARGE });
    expect(d.calls).toEqual(["stat", "abortUpload"]); // no copy, no finishUpload
    await keepFailed(f, VERSION_TOO_LARGE);
  });

  it("(N3) a NoSuchUpload at completion fails the item with UPLOAD_GONE", async () => {
    const f = await readyToFinish({ keepVersions: 0 });
    await f.dst.provider.abortUpload((await f.session(f.item)).upload); // gone behind the engine's back
    expect(await finishParts(f.ctx, f.item)).toEqual({ status: "failed", error: UPLOAD_GONE });
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({ status: "failed", error: UPLOAD_GONE, sessionSealed: null });
    expect(await reload(f.run)).toMatchObject({ filesDone: 0, filesFailed: 1, bytesDone: 0 });
    expect(await f.dst.provider.stat("out/big.bin")).toBeNull();
  });

  it("(review I-2) multipartEtag: the hex MD5 of the parts' binary MD5s in part order, '-', the count; null for a receipt that is not an MD5", async () => {
    const h1 = "0123456789abcdef0123456789abcdef";
    const h2 = "fedcba9876543210fedcba9876543210";
    const expected = `${md5Hex(concat([fromHex(h1), fromHex(h2)]))}-2`;
    expect(await multipartEtag([{ partNumber: 2, etag: `"${h2}"` }, { partNumber: 1, etag: `"${h1.toUpperCase()}"` }])).toBe(expected);
    expect(await multipartEtag([{ partNumber: 1, etag: h1 }])).toBe(`${md5Hex(fromHex(h1))}-1`);
    expect(await multipartEtag([])).toBeNull();
    expect(await multipartEtag([{ partNumber: 1, etag: `W/"${h1}"` }])).toBeNull();
    expect(await multipartEtag([{ partNumber: 1, etag: `"${h1}"` }, { partNumber: 2, etag: '"not-an-md5"' }])).toBeNull();
  });

  it("(review I-2) a Complete that landed with its response lost (NoSuchUpload on the retry) and whose object matches → done, indexed, one version; the next run skips the file", async () => {
    const f = await readyToFinish({ keepVersions: 1, old: OLD_OBJECT });
    // The first Complete lands; its answer is lost, so the adapter's retry gets NoSuchUpload.
    const lost = wrap(f.dst.provider, {
      finishUpload: async (...args: Parameters<Provider["finishUpload"]>) => {
        await f.dst.provider.finishUpload(...args);
        return f.dst.provider.finishUpload(...args);
      },
    });
    const d = recording(lost);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toEqual({
      status: "done",
      bytes: f.plain.length,
      dstSize: f.plain.length,
    });
    expect(d.calls).toEqual(["stat", "copy", "finishUpload", "stat"]); // the version, Complete, the ETag check
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({ status: "done", error: null, sessionSealed: null });
    expect(await reload(f.run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
    expect(await getEntry(env.DB, f.job.id, "big.bin")).toMatchObject({
      size: f.plain.length,
      dstPath: "out/big.bin",
      dstSize: f.plain.length,
      lastRunId: f.run.id,
    });
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(f.plain));
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toMatchObject([{ versionPath: f.versionPath, runId: f.run.id }]);
    expect((await dumpOf(f.dst)).uploads).toEqual([]);

    // The next run finds the file unchanged: skipped, so no second version pushes the real one out.
    expect(await setStatus(env.DB, f.run.id, "succeeded")).toBe(true);
    const run2 = await newRun(f.job.id);
    const listed = (await f.src.provider.list("in")).entries.find((e) => e.path === "in/big.bin");
    expect(listed).toBeDefined();
    await upsertScanned(env.DB, run2.id, [{ ...listed!, path: "big.bin" }]);
    for (let i = 0; !(await planStep(env.DB, run2, f.job, f.ctx.mapper, f.dst.provider, { maxItems: 500 }, f.subkeys, f.ctx.dstType)).done; i++) {
      expect(i).toBeLessThan(10);
    }
    expect(await itemOf(run2.id, "big.bin")).toMatchObject({ action: "skip", status: "skipped" });
    expect(await listVersions(env.DB, f.job.id, "big.bin")).toHaveLength(1);
  });

  it("(review I-2) NoSuchUpload while the destination holds another object → UPLOAD_GONE, the object untouched", async () => {
    const f = await readyToFinish({ keepVersions: 0, old: OLD_OBJECT });
    await f.dst.provider.abortUpload((await f.session(f.item)).upload); // gone behind the engine's back
    const d = recording(f.dst.provider);
    expect(await finishParts({ ...f.ctx, dst: d.provider }, f.item)).toEqual({ status: "failed", error: UPLOAD_GONE });
    expect(d.calls).toEqual(["finishUpload", "stat", "abortUpload"]); // the ETag check found another object
    expect(await itemOf(f.run.id, f.item.path)).toMatchObject({ status: "failed", error: UPLOAD_GONE, sessionSealed: null });
    expect(await readDigest(f.dst.provider, "out/big.bin")).toBe(await digest(OLD_OBJECT));
    expect(await getEntry(env.DB, f.job.id, "big.bin")).toBeNull();
    expect(await reload(f.run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
  });
});

describe("transferPart: the in-flight flag is set once the part's source read opened (M15, Review Focus 3)", { timeout: 60_000 }, () => {
  it("(M15, Review Focus 3) a 503 on the part's source read leaves part_in_flight NULL; the retry continues the same upload on a WebDAV source", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(16 * MiB + 5, 211);
    await src.put("in/big.bin", plain);
    const item = await scanned("big.bin");
    expect(item.validator).toBeNull(); // a retry holding the flag would have to restart the file
    await beginParts(ctx, item);
    const first = await session(item);

    await src.fault("GET", "in/big.bin", 503, { count: 4 }); // every attempt of the adapter's retry
    await expect(transferPart(ctx, item, 0)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: null });

    expect(await transferPart(ctx, await itemOf(run.id, item.path), 0)).toBe("ok"); // not "restarted"
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect((await session(item)).upload).toEqual(first.upload);
    expect((await dumpOf(dst)).uploads.map((u) => u.uploadId)).toEqual([first.upload.uploadId]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/big.bin"))))).toBe(
      await digest(plain),
    );
  });

  it("(M15) a destination failure after the source opened still sets the flag, and a WebDAV source restarts the file", async () => {
    const src = await davSide();
    const dst = s3Side();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(16 * MiB + 5, 212);
    await src.put("in/big.bin", plain);
    const item = await scanned("big.bin");
    await beginParts(ctx, item);
    const first = await session(item);

    await dst.fault("PUT", "out/big.bin", 503, { query: "partNumber=1" });
    await expect(transferPart(ctx, item, 0)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: 0 });

    expect(await transferPart(ctx, item, 0)).toBe("restarted"); // bytes may have been sealed: never again
    const second = await session(item);
    expect(second.upload).not.toEqual(first.upload);
    expect(second.plan!.header).not.toBe(first.plan!.header);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/big.bin"))))).toBe(
      await digest(plain),
    );
  });

  it("(M15) an attempt that loses the flag race seals nothing: its source is cancelled and no UploadPart is sent", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "encrypt", src, dst });
    await src.put("in/big.bin", testBytes(16 * MiB + 5, 213));
    const item = await scanned("big.bin");
    await beginParts(ctx, item);

    let pulled = 0;
    let cancelled = false;
    const racing = wrap(src.provider, {
      read: async (path: string, range?: { start: number; end: number }, opts?: { ifMatch?: string }) => {
        const inner = await src.provider.read(path, range, opts);
        // Another attempt takes the part's flag while this one's read is opening.
        await env.DB.prepare("UPDATE run_items SET part_in_flight = 0 WHERE run_id = ? AND path = ?").bind(run.id, item.path).run();
        const reader = inner.getReader();
        return new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              pulled++;
              const r = await reader.read();
              if (r.done) controller.close();
              else controller.enqueue(r.value);
            },
            async cancel(reason) {
              cancelled = true;
              await reader.cancel(reason);
            },
          },
          { highWaterMark: 0 }, // nothing is pulled unless someone reads
        );
      },
    });
    let sent = 0;
    const counting = wrap(dst.provider, {
      uploadPart: (...args: Parameters<Provider["uploadPart"]>) => {
        sent++;
        return dst.provider.uploadPart(...args);
      },
    });

    expect(await transferPart({ ...ctx, src: racing, dst: counting }, item, 0)).toBe("restarted");
    expect(sent).toBe(0);
    expect(pulled).toBe(0);
    expect(cancelled).toBe(true);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: 0 });
    const d = await dumpOf(dst);
    expect(d.uploads).toHaveLength(1);
    expect(d.uploads[0]!.parts).toEqual([]);
    await abortParts(ctx, item);
  });
});

// ------------------------------------------- Plan 3B seams: the upload hint, connect failures

/** The errors the SFTP adapter throws for connect failures no retry can fix (connectFatal()). */
const connectFailures = (): Error[] => CONNECT_FATAL_CODES.map((code) => connectFatal(code, "sftp connect failed"));

/** `p` whose `method` throws `err` (a request body, if any, is cancelled first). */
function throwing(p: Provider, method: "beginUpload" | "uploadPart" | "finishUpload", err: Error): Provider {
  const overrides: Partial<Record<keyof Provider, unknown>> = {};
  overrides[method] = async (...args: unknown[]) => {
    const body = args[2];
    if (body instanceof ReadableStream) await body.cancel().catch(() => {});
    throw err;
  };
  return wrap(p, overrides);
}

describe("Plan 3B seams: the upload hint and connect failures", { timeout: 60_000 }, () => {
  it("beginParts hands the destination the part size and the final size", async () => {
    const size = 16 * MiB + 1;
    for (const transform of ["plain", "encrypt", "decrypt"] as const) {
      const src = s3Side();
      const dst = s3Side();
      const { ctx, subkeys, scanned } = await setup({ transform, src, dst });
      const plain = testBytes(size, 181);
      if (transform === "decrypt") {
        // The source is an encrypted file; parts carry 16 chunks of plaintext each.
        const plan = await prepareFile(subkeys, { plaintextSize: size });
        await src.put("in/h.bin", await collect(streamOf(plain).pipeThrough(encryptFile(plan))));
      } else {
        await src.put("in/h.bin", plain);
      }
      const item = await scanned("h.bin");
      const hints: (UploadHint | undefined)[] = [];
      const recordingDst = wrap(dst.provider, {
        beginUpload: (path: string, hint?: UploadHint) => {
          hints.push(hint);
          return dst.provider.beginUpload(path, hint);
        },
      });
      await beginParts({ ...ctx, dst: recordingDst }, item);
      // plain and decrypt: 16 MiB parts of the plaintext, the file's size; encrypt: P, the ciphertext's size.
      expect(hints, transform).toEqual([
        transform === "encrypt"
          ? { partSize: P, totalSize: ciphertextSize(size, DEFAULT_CHUNK_SIZE) }
          : { partSize: 16 * MiB, totalSize: size },
      ]);
      await abortParts(ctx, item);
    }
  });

  it("the same from beginParts, transferPart and finishParts: thrown, the session and the item untouched", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 182);
    await src.put("in/c.bin", plain);
    const item = await scanned("c.bin");
    const untouched = async (sessionSealed: string | null, uploads: number) => {
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null, sessionSealed, partsDone: 0 });
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0, bytesDone: 0 });
      expect((await dumpOf(dst)).uploads).toHaveLength(uploads);
    };

    // beginParts: nothing begun, nothing recorded.
    for (const err of connectFailures()) {
      await expect(beginParts({ ...ctx, dst: throwing(dst.provider, "beginUpload", err) }, item)).rejects.toBe(err);
      await untouched(null, 0);
    }
    await beginParts(ctx, item);
    const sealed = (await itemOf(run.id, item.path)).sessionSealed;
    expect(sealed).not.toBeNull();

    // transferPart: the upload is not aborted, the session stays.
    for (const err of connectFailures().slice(0, 2)) {
      await expect(transferPart({ ...ctx, dst: throwing(dst.provider, "uploadPart", err) }, item, 0)).rejects.toBe(err);
      await untouched(sealed, 1);
    }
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    const afterParts = (await itemOf(run.id, item.path)).sessionSealed;

    // finishParts: nothing completed, aborted or failed.
    for (const err of connectFailures()) {
      await expect(finishParts({ ...ctx, dst: throwing(dst.provider, "finishUpload", err) }, item)).rejects.toBe(err);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null, sessionSealed: afterParts, partsDone: 2 });
      expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 0 });
      expect((await dumpOf(dst)).uploads).toHaveLength(1);
    }
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: plain.length });
    expect(await digest(await collect(await dst.provider.read("out/c.bin")))).toBe(await digest(plain));
  });

  it("any other Fatal still fails only the item, as before, with the generic text and its code", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/f.bin", testBytes(16 * MiB + 5, 183));
    const item = await scanned("f.bin");
    await beginParts(ctx, item);
    const other = new Fatal("sftp write failed", { code: "Failure" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await transferPart({ ...ctx, dst: throwing(dst.provider, "uploadPart", other) }, item, 0)).toEqual({
      failed: providerError("destination", "Failure"),
    });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", sessionSealed: null });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] }); // the upload was aborted
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("(final review I-1) abortParts whose abort meets a connect failure returns with the session kept; once the remote answers it aborts as before", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/k.bin", testBytes(16 * MiB + 5, 184));
    const item = await scanned("k.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const before = await itemOf(run.id, item.path);
    const runBefore = await reload(run);
    expect(before.sessionSealed).not.toBeNull();

    for (const err of connectFailures()) {
      let aborts = 0;
      const refusing = wrap(dst.provider, {
        abortUpload: async () => {
          aborts++;
          throw err;
        },
      });
      await abortParts({ ...ctx, dst: refusing }, item); // returns: a cancel can still finish
      expect(aborts).toBe(1);
      expect(await itemOf(run.id, item.path)).toEqual(before); // session, parts and counts kept
      expect(await reload(run)).toMatchObject({ bytesDone: runBefore.bytesDone });
      expect((await dumpOf(dst)).uploads).toHaveLength(1);
    }

    await abortParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", sessionSealed: null, partsDone: 0 });
    expect((await dumpOf(dst)).uploads).toEqual([]);
  });

  it("(final review I-1) a part that fails for another reason, whose abort then meets a connect failure, rethrows that failure: nothing recorded, the session kept", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/m.bin", testBytes(16 * MiB + 5, 185));
    const item = await scanned("m.bin");
    await beginParts(ctx, item);
    const before = await itemOf(run.id, item.path);
    const err = connectFatal("HostKeyMismatch", "sftp connect failed");
    const broken = wrap(dst.provider, {
      uploadPart: async (_s: unknown, _n: number, body: ReadableStream<Uint8Array>) => {
        await body.cancel().catch(() => {});
        throw new Fatal("sftp write failed", { code: "Failure" });
      },
      abortUpload: async () => {
        throw err;
      },
    });
    await expect(transferPart({ ...ctx, dst: broken }, item, 0)).rejects.toBe(err);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null, sessionSealed: before.sessionSealed });
    expect(await reload(run)).toMatchObject({ filesFailed: 0 });
    expect((await dumpOf(dst)).uploads).toHaveLength(1);
    await abortParts(ctx, item);
  });

  it("(final review, controller ruling) failItem whose abort meets a connect failure still fails the item but keeps its session for the next run's janitor; any other abort error clears it as before", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/g.bin", testBytes(16 * MiB + 5, 186));
    await src.put("in/h.bin", testBytes(16 * MiB + 5, 187));
    const kept = await scanned("g.bin");
    const cleared = await scanned("h.bin");
    for (const item of [kept, cleared]) {
      await beginParts(ctx, item);
      expect(await transferPart(ctx, item, 0)).toBe("ok");
    }
    const refusing = (err: Error) =>
      wrap(dst.provider, {
        abortUpload: async () => {
          throw err;
        },
      });

    // A connect failure: failed and counted, the session (and the upload it names) kept.
    const sealed = (await itemOf(run.id, kept.path)).sessionSealed;
    expect(sealed).not.toBeNull();
    expect(await failItem({ ...ctx, dst: refusing(connectFatal("HostKeyMismatch", "sftp connect failed")) }, kept, "given up")).toBe(true);
    expect(await itemOf(run.id, kept.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: sealed });
    expect(await reload(run)).toMatchObject({ filesFailed: 1 });
    // The janitor reads the handle from the kept column, for this item's own destination.
    const upload = recordedUpload(sealed!, kept.dstPath);
    expect(upload).not.toBeNull();

    // Any other refusal: failed, the session dropped (that remote cannot clean it up), as before.
    expect(await failItem({ ...ctx, dst: refusing(new Fatal("s3 AbortMultipartUpload failed (400)")) }, cleared, "given up")).toBe(true);
    expect(await itemOf(run.id, cleared.path)).toMatchObject({ status: "failed", sessionSealed: null });
    expect(await reload(run)).toMatchObject({ filesFailed: 2 });
    // Calling again changes nothing.
    expect(await failItem(ctx, kept, "given up")).toBe(false);

    expect((await dumpOf(dst)).uploads).toHaveLength(2);
    await dst.provider.abortUpload(upload!);
    expect((await dumpOf(dst)).uploads).toHaveLength(1); // the other one is the orphan "as before"
  });
});

// ------------------------------------------------- Plan 3C Task 2: an adapter's unsent bytes

const WITHHOLD = 1000;
const SECRET_URL = "https://upload.example.test/session?upload_id=SECRET-TOKEN-0123456789";

const sha256Hex = async (b: Uint8Array) => hexOf(new Uint8Array(await crypto.subtle.digest("SHA-256", b)));
/** The carry's AAD (its own prefix) and, for comparison, the session's. */
const unsentAad = (runId: string, path: string) => `item-unsent:${runId}:${path}`;
const sessionAad = (runId: string, path: string) => `item:${runId}:${path}`;

/**
 * A destination that withholds the last `withhold` bytes of every part as its carry (`carrying`,
 * test/worker/engine/helpers.ts), on a private fake S3 that takes parts of any size (the carry
 * makes them unequal, and the final carry is a short part of its own).
 */
function carrySide(opts: { withhold?: number; uploadCarryBytes?: number; secretUrl?: string } = {}) {
  const fake = createFakeS3({ fixedPartSize: false, minPartSize: 1 });
  const raw = s3Side({ fake });
  const { provider, log } = carrying(raw.provider, { ...opts, withhold: opts.withhold ?? WITHHOLD });
  const dst: Side = { ...raw, provider };
  return { dst, raw, log, dump: () => dumpOf(raw, fake) };
}

interface Columns {
  session_sealed: string | null;
  unsent_sealed: string | null;
}

async function columnsOf(runId: string, path: string): Promise<Columns> {
  const row = await env.DB.prepare("SELECT session_sealed, unsent_sealed FROM run_items WHERE run_id = ? AND path = ?")
    .bind(runId, path)
    .first<Columns>();
  expect(row).not.toBeNull();
  return row!;
}

const cleared: Columns = { session_sealed: null, unsent_sealed: null };

/** env.DB, recording the SQL of every prepared statement. */
function sqlRecording(): { db: D1Database; sql: string[] } {
  const sql: string[] = [];
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare") {
        return (q: string) => {
          sql.push(q);
          return target.prepare(q);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, sql };
}

/** `p`, recording how many arguments each of its methods was called with. */
function arityRecording(p: Provider): { provider: Provider; arity: Record<string, number[]> } {
  const arity: Record<string, number[]> = {};
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        const name = String(key);
        const seen = arity[name];
        if (seen === undefined) arity[name] = [args.length];
        else seen.push(args.length);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, arity };
}

describe("Plan 3C seam: an adapter's unsent bytes (carry)", { timeout: 60_000 }, () => {
  it("an adapter's carry is persisted in unsent_sealed (not in session_sealed, not in the receipts) by the UPDATE that records the part, and handed to the next part and to finishUpload", async () => {
    const src = s3Side();
    const { dst, log, dump } = carrySide();
    const { run, ctx, subkeys, scanned, session } = await setup({ transform: "encrypt", src, dst });
    const plain = testBytes(40 * MiB + 7, 301);
    await src.put("in/c.bin", plain);
    const item = await scanned("c.bin");
    await beginParts(ctx, item);
    expect((await columnsOf(run.id, item.path)).unsent_sealed).toBeNull();
    const first = await session(item);
    expect(first.unsentHash).toBeUndefined();
    const plan = await restoreFilePlan(subkeys, first.plan!);

    for (let k = 0; k < 3; k++) {
      expect(await transferPart(ctx, item, k)).toBe("ok");
      const returned = log.returned[k]!.carry;
      expect(returned.length).toBe(WITHHOLD);
      const row = await columnsOf(run.id, item.path);
      expect(row.unsent_sealed).not.toBeNull();
      // Sealed under its own AAD: it opens to exactly the carry the adapter answered.
      expect(await open<string>(ctx.sessionKey, row.unsent_sealed!, unsentAad(run.id, item.path))).toBe(b64(returned));
      await expect(open(ctx.sessionKey, row.unsent_sealed!, sessionAad(run.id, item.path))).rejects.toThrow();
      // The session holds its hash only; the receipts are the adapter's receipts without the carry.
      const s = await session(item);
      expect(s.unsentHash).toBe(await sha256Hex(returned));
      expect(JSON.stringify(s)).not.toContain(b64(returned));
      expect(s.receipts.map((r) => Object.keys(r).sort())).toEqual(s.receipts.map(() => ["etag", "partNumber"]));
      expect(s.receipts.map((r) => r.partNumber)).toEqual(Array.from({ length: k + 1 }, (_, i) => i + 1));
      // The encrypt carry (≤ 96 bytes between chunk-bearing parts) is untouched by it.
      expect(fromBase64(s.carry).length).toBe(k < 2 ? HEADER_LENGTH : 0);
      expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: k + 1, partInFlight: null });
    }
    // Each part was handed the carry the part before it answered; the first none.
    expect(log.given.map((g) => (g.carry === null ? null : hexOf(g.carry)))).toEqual([
      null,
      hexOf(log.returned[0]!.carry),
      hexOf(log.returned[1]!.carry),
    ]);

    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    expect(log.finished.map((c) => (c === null ? null : hexOf(c)))).toEqual([hexOf(log.returned[2]!.carry)]);
    expect(await columnsOf(run.id, item.path)).toEqual(cleared);
    expect((await dump()).uploads).toEqual([]);
    // Every byte arrived exactly once, in order: the object is encryptFile of the plan.
    const stored = await collect(await dst.provider.read("out/c.bin"));
    expect(await digest(stored)).toBe(await digest(await collect(streamOf(plain).pipeThrough(encryptFile(plan)))));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
  });

  it("the carry's AAD is disjoint from every session AAD: a carry never opens as a session, nor a session as a carry", async () => {
    const src = s3Side();
    const { dst } = carrySide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/x", testBytes(5000, 380));
    const item = await scanned("x");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const row = await columnsOf(run.id, item.path);
    const carry = row.unsent_sealed!;
    const sessionSealed = (JSON.parse(row.session_sealed!) as { sealed: string }).sealed;

    // Each opens under its own AAD only.
    expect(typeof (await open<unknown>(ctx.sessionKey, carry, unsentAad(run.id, "x")))).toBe("string");
    expect(typeof (await open<unknown>(ctx.sessionKey, sessionSealed, sessionAad(run.id, "x")))).toBe("object");
    // The carry of "x" is not the session of "x:unsent" (the AAD a ":unsent" suffix would have made),
    // nor of "x" itself.
    for (const path of ["x:unsent", "x"]) {
      await expect(open(ctx.sessionKey, carry, sessionAad(run.id, path)), path).rejects.toThrow();
      const moved = JSON.stringify({ ...(JSON.parse(row.session_sealed!) as object), sealed: carry });
      expect(await openPartSession(ctx.sessionKey, run.id, path, moved), path).toBeNull();
    }
    // The session of "x" is not the carry of any path: "x", nor one a prefix split could make.
    for (const path of ["x", "", `${run.id}:x`]) {
      await expect(open(ctx.sessionKey, sessionSealed, unsentAad(run.id, path)), path).rejects.toThrow();
    }
    // In the engine: the session's sealed part put in the carry column loses the session.
    await env.DB.prepare("UPDATE run_items SET unsent_sealed = ? WHERE run_id = ? AND path = ?").bind(sessionSealed, run.id, item.path).run();
    expect(await finishParts(ctx, item)).toEqual({ status: "failed", error: expect.any(String) });
    expect(await columnsOf(run.id, item.path)).toEqual(cleared);
  });

  it("a destination declaring more than MAX_UPLOAD_CARRY_BYTES is refused before any request; exactly the cap begins", async () => {
    expect(MAX_UPLOAD_CARRY_BYTES).toBe(512 * 1024);
    expect(UPLOAD_CARRY_TOO_LARGE).not.toContain("over.bin"); // a fixed text, never the path
    const src = s3Side();
    const over = carrySide({ uploadCarryBytes: MAX_UPLOAD_CARRY_BYTES + 1 });
    const calls = arityRecording(over.dst.provider);
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst: { ...over.dst, provider: calls.provider } });
    await src.put("in/over.bin", testBytes(5000, 390));
    const item = await scanned("over.bin");
    await beginParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({
      status: "failed",
      error: UPLOAD_CARRY_TOO_LARGE, // the engine's own text, never a provider error's
      sessionSealed: null,
    });
    expect((await columnsOf(run.id, item.path)).unsent_sealed).toBeNull();
    expect(calls.arity).toEqual({}); // not one call on the destination
    expect((await over.dump()).uploads).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1 });

    // At the cap, the upload begins and goes up as usual.
    const atCap = carrySide({ uploadCarryBytes: MAX_UPLOAD_CARRY_BYTES });
    const f = await setup({ transform: "plain", src, dst: atCap.dst });
    await src.put("in/cap.bin", testBytes(5000, 391));
    const capItem = await f.scanned("cap.bin");
    await beginParts(f.ctx, capItem);
    expect(await transferPart(f.ctx, capItem, 0)).toBe("ok");
    expect(await finishParts(f.ctx, capItem)).toMatchObject({ status: "done" });
  });

  it("a carry column that does not hash to the session's unsentHash loses the session", async () => {
    const src = s3Side();
    const { dst, dump } = carrySide();
    const { run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 302);
    await src.put("in/h.bin", plain);
    const item = await scanned("h.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const first = await session(item);

    // Another carry, sealed correctly for this item: it opens, but it is not the session's.
    const other = await seal(ctx.sessionKey, b64(testBytes(WITHHOLD, 303)), unsentAad(run.id, item.path));
    await env.DB.prepare("UPDATE run_items SET unsent_sealed = ? WHERE run_id = ? AND path = ?").bind(other, run.id, item.path).run();
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.upload.uploadId).not.toBe(first.upload.uploadId);
    expect(second.unsentHash).toBeUndefined();
    expect((await columnsOf(run.id, item.path)).unsent_sealed).toBeNull();
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: 0, partInFlight: null });
    expect((await reload(run)).bytesDone).toBe(0);
    expect((await dump()).uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]); // the old one aborted

    // A session that names a carry while the column is NULL is lost the same way.
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect((await session(item)).unsentHash).toBeDefined();
    await env.DB.prepare("UPDATE run_items SET unsent_sealed = NULL WHERE run_id = ? AND path = ?").bind(run.id, item.path).run();
    expect(await transferPart(ctx, item, 1)).toBe("restarted");

    // A carry moved from another item (another AAD) does not open: lost too.
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const moved = await seal(ctx.sessionKey, b64(testBytes(WITHHOLD, 304)), unsentAad(run.id, "elsewhere.bin"));
    await env.DB.prepare("UPDATE run_items SET unsent_sealed = ? WHERE run_id = ? AND path = ?").bind(moved, run.id, item.path).run();
    expect(await transferPart(ctx, item, 1)).toBe("restarted");

    // Left alone, the file goes up whole.
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/h.bin")))).toBe(await digest(plain));
    expect(await columnsOf(run.id, item.path)).toEqual(cleared);
  });

  it("fail, finish, abort, restart and the janitor all clear unsent_sealed", async () => {
    const src = s3Side();
    const { dst } = carrySide();
    const { job, run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
    // One part each (a carry left after it), but restart.bin, which has two.
    const names = ["fail.bin", "finish.bin", "abort.bin", "given-up.bin", "kept.bin", "restart.bin", "dead.bin"];
    const items: Record<string, RunItem> = {};
    for (const [i, name] of names.entries()) {
      await src.put(`in/${name}`, testBytes(name === "restart.bin" ? 16 * MiB + 5 : 5000, 310 + i));
      items[name] = await scanned(name);
      await beginParts(ctx, items[name]!);
      expect(await transferPart(ctx, items[name]!, 0)).toBe("ok");
      expect((await columnsOf(run.id, name)).unsent_sealed).not.toBeNull();
    }

    // fail (the source changed after the last part: the item fails, recorded by `fail`).
    await src.mutate("in/fail.bin", testBytes(5000, 399));
    expect(await finishParts(ctx, items["fail.bin"]!)).toEqual({ status: "failed", error: expect.any(String) });
    expect(await columnsOf(run.id, "fail.bin")).toEqual(cleared);

    // finish.
    expect(await finishParts(ctx, items["finish.bin"]!)).toMatchObject({ status: "done" });
    expect(await columnsOf(run.id, "finish.bin")).toEqual(cleared);

    // abortParts.
    await abortParts(ctx, items["abort.bin"]!);
    expect(await columnsOf(run.id, "abort.bin")).toEqual(cleared);

    // failItem; and failItem whose abort meets a connect failure keeps the session WITH its carry.
    expect(await failItem(ctx, items["given-up.bin"]!, "given up")).toBe(true);
    expect(await columnsOf(run.id, "given-up.bin")).toEqual(cleared);
    const before = await columnsOf(run.id, "kept.bin");
    const refusing = wrap(dst.provider, {
      abortUpload: async () => {
        throw connectFatal("HostKeyMismatch", "sftp connect failed");
      },
    });
    expect(await failItem({ ...ctx, dst: refusing }, items["kept.bin"]!, "given up")).toBe(true);
    expect(await columnsOf(run.id, "kept.bin")).toEqual(before);

    // restart (the session is lost: a fresh upload begins, without a carry).
    expect(await updateItem(env.DB, run.id, "restart.bin", { sessionSealed: "not json" })).toBe(true);
    expect(await transferPart(ctx, items["restart.bin"]!, 1)).toBe("restarted");
    expect((await columnsOf(run.id, "restart.bin")).unsent_sealed).toBeNull();
    expect((await session(items["restart.bin"]!)).unsentHash).toBeUndefined();
    await abortParts(ctx, items["restart.bin"]!);

    // The janitor of the job's next run: the dead run's sessions go, their carries with them.
    expect(await setStatus(env.DB, run.id, "failed", "the run stopped unexpectedly")).toBe(true);
    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 2 }); // dead.bin, and kept.bin's kept session
    for (const name of ["dead.bin", "kept.bin"]) expect(await columnsOf(run.id, name), name).toEqual(cleared);
  });

  it("selectItems and the janitor's page query do not read unsent_sealed", async () => {
    const src = s3Side();
    const { dst } = carrySide();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/q.bin", testBytes(5000, 320));
    const item = await scanned("q.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect((await columnsOf(run.id, item.path)).unsent_sealed).not.toBeNull();

    const { db, sql } = sqlRecording();
    const page = await selectItems(db, run.id, { where: "session_sealed IS NOT NULL", limit: 10 });
    expect(page.map((i) => i.path)).toEqual(["q.bin"]);
    expect(Object.keys(page[0]!).some((k) => k.toLowerCase().includes("unsent"))).toBe(false);
    expect(await setStatus(env.DB, run.id, "failed", "the run stopped unexpectedly")).toBe(true);
    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, db, run: next })).toEqual({ cleaned: 1 });
    expect(await columnsOf(run.id, item.path)).toEqual(cleared);

    // The janitor's page query ran; the only statement naming the column is its clearing UPDATE.
    expect(sql.some((q) => q.includes("FROM runs r JOIN run_items i"))).toBe(true);
    const naming = sql.filter((q) => q.includes("unsent_sealed"));
    expect(naming).toHaveLength(1);
    expect(naming[0]).toMatch(/^\s*UPDATE run_items SET session_sealed = NULL, unsent_sealed = NULL/);
  });

  it("a retried part gets the carry that preceded it, not the one the failed attempt returned", async () => {
    const src = s3Side();
    const { dst, log } = carrySide();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 330);
    await src.put("in/r.bin", plain);
    const item = await scanned("r.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const afterFirst = await columnsOf(run.id, item.path);
    const carry0 = hexOf(log.returned[0]!.carry);

    // Part 2 reaches the server (the adapter answers a carry), then the answer is lost.
    const lostAnswer = wrap(dst.provider, {
      uploadPart: async (...args: Parameters<Provider["uploadPart"]>) => {
        await dst.provider.uploadPart(...args);
        throw new Transient("s3 UploadPart failed (503)");
      },
    });
    await expect(transferPart({ ...ctx, dst: lostAnswer }, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(log.returned).toHaveLength(2);
    expect(hexOf(log.returned[1]!.carry)).not.toBe(carry0);
    expect(await columnsOf(run.id, item.path)).toEqual(afterFirst); // neither column changed
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsDone: 1, partInFlight: 1 });

    // A D1 failure recording part 2 changes neither column either.
    const flaky = dbFailingWhenArmed();
    flaky.arm();
    await expect(transferPart({ ...ctx, db: flaky.db }, item, 1)).rejects.toBeInstanceOf(DbError);
    expect(flaky.fired()).toBe(true);
    expect(await columnsOf(run.id, item.path)).toEqual(afterFirst);

    // Both retries were handed the carry recorded before them.
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(log.given.filter((g) => g.partNumber === 2).map((g) => (g.carry === null ? null : hexOf(g.carry)))).toEqual([
      carry0,
      carry0,
      carry0,
    ]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/r.bin")))).toBe(await digest(plain));
  });

  it("a restart begins without a carry", async () => {
    const src = s3Side();
    const { dst, log } = carrySide();
    const { run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 340);
    await src.put("in/s.bin", plain);
    const item = await scanned("s.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    // The session is tampered with: lost, the file restarts.
    const column = (await columnsOf(run.id, item.path)).session_sealed!;
    const envelope = JSON.parse(column) as { sealed: string };
    const raw = Uint8Array.from(atob(envelope.sealed), (c) => c.charCodeAt(0));
    raw[raw.length - 20]! ^= 1;
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: JSON.stringify({ ...envelope, sealed: b64(raw) }) })).toBe(true);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    expect((await columnsOf(run.id, item.path)).unsent_sealed).toBeNull();
    expect((await session(item)).unsentHash).toBeUndefined();
    const handed = log.given.length;
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(log.given[handed]).toEqual({ partNumber: 1, carry: null }); // the new upload's first part: none
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/s.bin")))).toBe(await digest(plain));
  });

  it("a carry over uploadCarryBytes is a TransferMisuse; a carry from an adapter that declares 0 loses the session", async () => {
    for (const declared of [WITHHOLD - 1, 0]) {
      const src = s3Side();
      const { dst } = carrySide({ uploadCarryBytes: declared });
      const { run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
      await src.put("in/m.bin", testBytes(5000, 350));
      const item = await scanned("m.bin");
      await beginParts(ctx, item);
      const before = await columnsOf(run.id, item.path);
      await expect(transferPart(ctx, item, 0), String(declared)).rejects.toBeInstanceOf(TransferMisuse);
      // Nothing recorded: the session as it was, no carry, the item not failed.
      expect(await columnsOf(run.id, item.path)).toEqual(before);
      expect((await session(item)).unsentHash).toBeUndefined();
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0 });
      await abortParts(ctx, item);
    }

    // A carry column under a destination that declares none (S3): the session is lost.
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
    expect(dst.provider.capabilities.uploadCarryBytes).toBe(0);
    const plain = testBytes(16 * MiB + 5, 351);
    await src.put("in/z.bin", plain);
    const item = await scanned("z.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const first = await session(item);
    const stray = await seal(ctx.sessionKey, b64(testBytes(10, 352)), unsentAad(run.id, item.path));
    await env.DB.prepare("UPDATE run_items SET unsent_sealed = ? WHERE run_id = ? AND path = ?").bind(stray, run.id, item.path).run();
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    expect((await session(item)).upload.uploadId).not.toBe(first.upload.uploadId);
    expect((await columnsOf(run.id, item.path)).unsent_sealed).toBeNull();
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/z.bin")))).toBe(await digest(plain));
  });

  it("with secretSession the stored column holds only kind and path in clear", async () => {
    const src = s3Side();
    const { dst, dump } = carrySide({ secretUrl: SECRET_URL });
    expect(dst.provider.capabilities.secretSession).toBe(true);
    const { run, ctx, scanned, session } = await setup({ transform: "plain", src, dst });
    const plain = testBytes(16 * MiB + 5, 360);
    await src.put("in/sec.bin", plain);
    const item = await scanned("sec.bin");
    await beginParts(ctx, item);
    const check = async () => {
      const row = await columnsOf(run.id, item.path);
      for (const value of [row.session_sealed ?? "", row.unsent_sealed ?? ""]) {
        expect(value).not.toContain("SECRET-TOKEN");
        expect(value).not.toContain("upload.example.test");
        expect(value).not.toContain(encodeURIComponent(SECRET_URL));
      }
      const envelope = JSON.parse(row.session_sealed!) as { upload: Record<string, unknown> };
      expect(envelope.upload).toEqual({ kind: "s3", path: "out/sec.bin" });
      // The whole handle is in the sealed part, for the adapter.
      expect((await session(item)).upload.url).toBe(SECRET_URL);
      expect(recordedUpload(row.session_sealed!, "out/sec.bin")).toEqual({ kind: "s3", path: "out/sec.bin" });
    };
    await check();
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await check();

    // The sealed part lost: only the stub is left to abort, which such an adapter treats as
    // nothing to abort (its sessions expire by themselves); the file restarts.
    const lostUpload = (await session(item)).upload.uploadId;
    const column = (await columnsOf(run.id, item.path)).session_sealed!;
    const envelope = JSON.parse(column) as { sealed: string };
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: JSON.stringify({ ...envelope, sealed: "AAAA" }) })).toBe(true);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    expect((await dump()).uploads.map((u) => u.uploadId)).toContain(lostUpload); // not aborted: no URL to abort with
    await check();
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/sec.bin")))).toBe(await digest(plain));
  });

  it("S3/WebDAV/SFTP pass no carry and store exactly the pre-3C columns (S3 encrypt, decrypt and plain)", async () => {
    // What the engine stored and called before Plan 3C, fixed here: the session's fields, the
    // envelope's (with the whole upload handle in clear), no unsent column, and the adapter called
    // with exactly the arguments it was called with before (no carry argument at all). Every
    // adapter whose uploadCarryBytes is 0 takes the same path.
    const layout = {
      plain: { partBytesCt: 16 * MiB, perPart: 16 * MiB },
      encrypt: { partBytesCt: 16 * (MiB + 16), perPart: 16 },
      decrypt: { partBytesCt: 16 * MiB, perPart: 16 },
    };
    const sessionKeys = {
      plain: ["carry", "partBytesCt", "perPart", "receipts", "snapshot", "transform", "upload", "v"],
      encrypt: ["carry", "partBytesCt", "perPart", "plan", "receipts", "snapshot", "transform", "upload", "v"],
      decrypt: ["carry", "header", "partBytesCt", "perPart", "receipts", "snapshot", "transform", "upload", "v"],
    };
    for (const transform of ["plain", "encrypt", "decrypt"] as const) {
      const src = s3Side();
      const dst = s3Side();
      const counted = arityRecording(dst.provider);
      const { run, ctx, subkeys, scanned, session } = await setup({ transform, src, dst: { ...dst, provider: counted.provider } });
      const plain = testBytes(16 * MiB + 5, 370);
      let source = plain;
      if (transform === "decrypt") {
        const p = await prepareFile(subkeys, { plaintextSize: plain.length });
        source = await collect(streamOf(plain).pipeThrough(encryptFile(p)));
      }
      await src.put("in/g.bin", source);
      const item = await scanned("g.bin");
      await beginParts(ctx, item);
      const plan = transform === "encrypt" ? await restoreFilePlan(subkeys, (await session(item)).plan!) : null;
      expect(await session(item), transform).toMatchObject(layout[transform]);
      const total = (await itemOf(run.id, item.path)).partsTotal;
      for (let k = 0; k <= total; k++) {
        const row = await columnsOf(run.id, item.path);
        expect(row.unsent_sealed, transform).toBeNull();
        const s = await session(item);
        expect(Object.keys(s).sort(), transform).toEqual(sessionKeys[transform]);
        const envelope = JSON.parse(row.session_sealed!) as Record<string, unknown>;
        // Task 7 (fixes after the R2 run): the part size in clear, the S3 handle with its native key.
        expect(Object.keys(envelope).sort(), transform).toEqual(["counted", "partMib", "sealed", "upload", "v"]);
        expect(envelope.partMib, transform).toBe(16);
        expect(envelope.upload, transform).toEqual(s.upload);
        expect(Object.keys(s.upload).sort(), transform).toEqual(["key", "kind", "path", "uploadId"]);
        for (const r of s.receipts) expect(Object.keys(r).sort(), transform).toEqual(["etag", "partNumber"]);
        if (k < total) expect(await transferPart(ctx, item, k), transform).toBe("ok");
      }
      expect(await finishParts(ctx, item), transform).toMatchObject({ status: "done" });
      expect(await columnsOf(run.id, item.path), transform).toEqual(cleared);
      expect(counted.arity.beginUpload, transform).toEqual([2]);
      expect(counted.arity.uploadPart, transform).toEqual(Array.from({ length: total }, () => 4));
      expect(counted.arity.finishUpload, transform).toEqual([2]);
      const stored = await collect(await dst.provider.read("out/g.bin"));
      const expected = plan === null ? plain : await collect(streamOf(plain).pipeThrough(encryptFile(plan)));
      expect(await digest(stored), transform).toBe(await digest(expected));
    }
  });
});

// --------------------------------- fixes after the R2 run, Task 7: the session column's run and part size

describe("Task 7: a session column belongs to its run, and carries its part size in clear", { timeout: 60_000 }, () => {
  it("a session column sealed for one run does not open for another run's item of the same path", async () => {
    const src = s3Side();
    const { dst } = fewPartsSide(10);
    const { run, ctx, scanned } = await smallParts("plain", src, dst);
    await src.put("in/s.bin", testBytes(3 * MiB, 701));
    const item = await scanned("s.bin");
    await beginParts(ctx, item);
    const column = (await itemOf(run.id, item.path)).sessionSealed!;
    expect(await openPartSession(ctx.sessionKey, run.id, item.path, column)).not.toBeNull();

    // Another run, on its own job (a job holds one active run at a time), with an item of the same path.
    const other = await smallParts("plain", src, dst);
    expect(other.run.id).not.toBe(run.id);
    expect(await openPartSession(other.ctx.sessionKey, other.run.id, item.path, column)).toBeNull();
  });

  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`a new session column carries partMib in clear, and itemPartMib answers it without opening the seal (${transform})`, async () => {
      const src = s3Side();
      const { dst } = fewPartsSide(3);
      const { run, ctx, subkeys, scanned } = await smallParts(transform, src, dst);
      await src.put("in/m.bin", await sourceOf(transform, subkeys, testBytes(5 * MiB, 702)));
      const item = await scanned("m.bin");
      await beginParts(ctx, item);
      const row = await itemOf(run.id, item.path);
      const envelope = JSON.parse(row.sessionSealed!) as Record<string, unknown>;
      expect(Object.keys(envelope)).toEqual(["v", "upload", "counted", "partMib", "sealed"]);
      expect(envelope.partMib).toBe(2); // 1 MiB would take 5 parts of the 3 allowed
      expect(await itemPartMib(ctx, row)).toBe(2);

      // The seal replaced by garbage and the clear size changed: the answer is the clear size alone.
      const garbage = JSON.stringify({ ...envelope, partMib: 64, sealed: "AAAA" });
      expect(await openPartSession(ctx.sessionKey, run.id, item.path, garbage)).toBeNull();
      expect(await itemPartMib(ctx, { ...row, sessionSealed: garbage })).toBe(64);
    });
  }

  it("a column without partMib (an old row) still answers the size from the opened session", async () => {
    const src = s3Side();
    const { dst } = fewPartsSide(3);
    const { run, ctx, scanned } = await smallParts("plain", src, dst);
    await src.put("in/o.bin", testBytes(5 * MiB, 703));
    const item = await scanned("o.bin");
    await beginParts(ctx, item);
    const row = await itemOf(run.id, item.path);
    const { partMib, ...rest } = JSON.parse(row.sessionSealed!) as Record<string, unknown>;
    expect(partMib).toBe(2);
    const old = JSON.stringify(rest);
    expect(await openPartSession(ctx.sessionKey, run.id, item.path, old)).not.toBeNull();
    expect(recordedUpload(old, item.dstPath)).not.toBeNull();

    // The job's part size was edited to 4 MiB since: partMibFor now says 4, the opened session 2.
    const later: TransferCtx = { ...ctx, job: { ...ctx.job, partSizeMib: 4 } };
    expect(partMibFor(later.job, row.size, 3)).toBe(4);
    expect(await itemPartMib(later, { ...row, sessionSealed: old })).toBe(2);

    // Such a row is resumed, and the column it is sealed back into carries the size.
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: old })).toBe(true);
    expect(await transferPart(later, item, 0)).toBe("ok");
    const resealed = (await itemOf(run.id, item.path)).sessionSealed!;
    expect((JSON.parse(resealed) as Record<string, unknown>).partMib).toBe(2);
  });

  it("a column whose partMib is 0, 1.5, 4096 or a string does not parse", async () => {
    const src = s3Side();
    const { dst } = fewPartsSide(3);
    const { run, ctx, scanned } = await smallParts("plain", src, dst);
    await src.put("in/b.bin", testBytes(5 * MiB, 704));
    const item = await scanned("b.bin");
    await beginParts(ctx, item);
    const row = await itemOf(run.id, item.path);
    const envelope = JSON.parse(row.sessionSealed!) as Record<string, unknown>;
    const later: TransferCtx = { ...ctx, job: { ...ctx.job, partSizeMib: 4 } };
    const withMib = (partMib: unknown) => JSON.stringify({ ...envelope, partMib });

    for (const good of [1, 2, AUTO_PART_MAX_MIB]) {
      expect(await openPartSession(ctx.sessionKey, run.id, item.path, withMib(good)), String(good)).not.toBeNull();
      expect(recordedUpload(withMib(good), item.dstPath), String(good)).not.toBeNull();
      expect(await itemPartMib(later, { ...row, sessionSealed: withMib(good) }), String(good)).toBe(good);
    }
    for (const bad of [0, 1.5, 4096, AUTO_PART_MAX_MIB + 1, -2, "16", null, true]) {
      const column = withMib(bad);
      expect(await openPartSession(ctx.sessionKey, run.id, item.path, column), String(bad)).toBeNull();
      expect(recordedUpload(column, item.dstPath), String(bad)).toBeNull();
      // Not an envelope: the size the job's part size gives, never the column's.
      expect(await itemPartMib(later, { ...row, sessionSealed: column }), String(bad)).toBe(4);
    }
  });
});

describe("a source error raised mid-part reads as the source's (final review, A1)", { timeout: 60_000 }, () => {
  /** `src` whose read yields 1000 bytes of the part's range, then fails with `err` (an SFTP READ failing mid-file). */
  function failingMidPart(src: Provider, err: Error): Provider {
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
            controller.enqueue(testBytes(1000, 801));
          },
        });
      },
    });
  }

  /** `dst` whose uploadPart reads the whole part, as an adapter sending it does, then fails with `err` when given. */
  function drainingParts(dst: Provider, err?: Error): Provider {
    return wrap(dst, {
      uploadPart: async (_s: unknown, partNumber: number, body: ReadableStream<Uint8Array>) => {
        const reader = body.getReader();
        for (;;) if ((await reader.read()).done) break;
        if (err !== undefined) throw err;
        return { partNumber, etag: '"drained"' };
      },
    });
  }

  for (const transform of ["plain", "encrypt"] as const) {
    it(`a source stream failing Fatal PermissionDenied mid-part reads accessDenied("source") and aborts the upload (${transform})`, async () => {
      const src = s3Side();
      const dst = s3Side();
      const { run, ctx, scanned } = await setup({ transform, src, dst });
      await src.put("in/a.bin", testBytes(16 * MiB + 5, 802));
      const item = await scanned("a.bin");
      await beginParts(ctx, item);
      const refused = new Fatal("sftp read failed: PermissionDenied", { code: "PermissionDenied" });
      // As the Workflow builds its context: each provider's own errors are marked with its side.
      const failing: TransferCtx = {
        ...ctx,
        src: sided(failingMidPart(src.provider, refused), "source"),
        dst: sided(drainingParts(dst.provider), "destination"),
      };
      expect(await transferPart(failing, item, 0)).toEqual({ failed: accessDenied("source") });
      expect(sideOf(refused)).toBe("source");
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: accessDenied("source"), sessionSealed: null });
      expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] }); // the upload was aborted
      expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
    });
  }

  it("the same without sided providers (the engine marks the source stream's error itself)", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/b.bin", testBytes(16 * MiB + 5, 803));
    const item = await scanned("b.bin");
    await beginParts(ctx, item);
    const refused = new Fatal("sftp read failed: PermissionDenied", { code: "PermissionDenied" });
    const failing: TransferCtx = { ...ctx, src: failingMidPart(src.provider, refused), dst: drainingParts(dst.provider) };
    expect(await transferPart(failing, item, 0)).toEqual({ failed: accessDenied("source") });
  });

  it("a destination part error after the whole part was read still reads the destination text", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/c.bin", testBytes(16 * MiB + 5, 804));
    const item = await scanned("c.bin");
    await beginParts(ctx, item);
    const refused = new Fatal("sftp write failed: PermissionDenied", { code: "PermissionDenied" });
    const failing: TransferCtx = {
      ...ctx,
      src: sided(src.provider, "source"),
      dst: sided(drainingParts(dst.provider, refused), "destination"),
    };
    expect(await transferPart(failing, item, 0)).toEqual({ failed: accessDenied("destination") });
    expect(sideOf(refused)).toBe("destination");
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: accessDenied("destination") });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
  });
});

// ------------------------------------------------- Dropbox (its plan's Task 6): upload sessions

describe("a Dropbox destination: one sequential upload session per file (Dropbox plan Task 6)", { timeout: 60_000 }, () => {
  const APPEND = "files/upload_session/append_v2";
  const FINISH = "files/upload_session/finish";

  /** A private fake Dropbox as the destination (the remote root is the account's root). */
  function dropboxSide(opts: FakeDropboxOptions = {}): { d: PrivateDropbox; dst: Side } {
    const d = privateDropbox(opts);
    const dst: Side = {
      provider: d.provider,
      type: "dropbox",
      controlPath: (rel) => `/${rel}`,
      put: async (rel, bytes) => d.provider.write(rel, streamOf(bytes), bytes.length),
      mutate: (rel, bytes) => d.seed(rel, bytes),
      fault: async () => {
        throw new Error("use d.control for the fake Dropbox's faults");
      },
    };
    return { d, dst };
  }

  /** `setup` with the job's part size lowered to 1 MiB in memory, and versions kept when asked. */
  async function smallDropbox(transform: Transform, src: Side, dst: Side, keepVersions = 0) {
    const s = await setup({ transform, src, dst, keepVersions });
    const job = { ...s.job, partSizeMib: 1 };
    return { ...s, job, ctx: { ...s.ctx, job } as TransferCtx };
  }

  const dataAppends = (d: PrivateDropbox) => d.sent.filter((x) => x.route === APPEND && x.bytes > 0).map((x) => x.bytes);
  const sessionIdOf = (s: PartSession) => String(s.upload["id"]);

  it("an encrypt job of a file a little over two parts: one append per part, each under the cap and not a multiple of 4 MiB; the path appears only at the finish", async () => {
    const src = s3Side();
    const { d, dst } = dropboxSide();
    const { run, ctx, subkeys, scanned, session } = await smallDropbox("encrypt", src, dst);
    const plain = testBytes(2 * MiB + 100, 2001);
    await src.put("in/e.bin", plain);
    const item = await scanned("e.bin");
    expect(usesMultipart(ctx.job, dst.provider, item)).toBe(true);
    await beginParts(ctx, item);
    expect((await session(item)).upload).toMatchObject({ kind: "dropbox", path: "out/e.bin", rev: "" });
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await dst.provider.stat("out/e.bin")).toBeNull();
    const sizes = dataAppends(d);
    expect(sizes.length).toBe(3);
    expect(sizes[0]).toBe(sizes[1]);
    for (const n of sizes) {
      expect(n).toBeLessThanOrEqual(MAX_REQUEST_BODY);
      expect(n % (4 * MiB)).not.toBe(0);
    }
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/e.bin"))))).toBe(await digest(plain));
    expect(d.fake.pendingSessions()).toBe(0);
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
  });

  it("a restarted file (a retried part with no strong validator at the source) opens a new session", async () => {
    const src = await davSide();
    const { d, dst } = dropboxSide();
    const { ctx, subkeys, scanned, session } = await smallDropbox("encrypt", src, dst);
    const plain = testBytes(2 * MiB + 100, 2011);
    await src.put("in/w.bin", plain);
    const item = await scanned("w.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await d.control("__fault", {
      method: "POST",
      pathPrefix: `/2/${APPEND}:${sessionIdOf(first)}/`,
      query: `;offset=${first.partBytesCt};bytes=${first.partBytesCt};`,
      status: 503,
      count: 1,
    });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(sessionIdOf(second)).not.toBe(sessionIdOf(first));
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/w.bin"))))).toBe(await digest(plain));
    // The first session was abandoned (Dropbox has no call to drop one): it ends by itself.
    expect(d.fake.pendingSessions()).toBe(1);
  });

  it("keepVersions keeps the old file right before the commit; the update then matches the rev beginUpload saw", async () => {
    const src = s3Side();
    const { d, dst } = dropboxSide();
    const { job, ctx, scanned } = await smallDropbox("plain", src, dst, 1);
    const old = testBytes(1000, 2021);
    await d.seed("out/k.bin", old);
    const plain = testBytes(2 * MiB + 7, 2022);
    await src.put("in/k.bin", plain);
    const item = await scanned("k.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/k.bin")))).toBe(await digest(plain));
    const versions = await listVersions(env.DB, job.id, "k.bin");
    expect(versions.length).toBe(1);
    expect(await collect(await dst.provider.read(versions[0]!.versionPath))).toEqual(old);
    expect(d.sent.filter((x) => x.route === FINISH).map((x) => x.status)).toEqual([200]);
  });

  const MODELS: [string, FakeDropboxOptions][] = [
    ["remembered", { finishRepeat: "remembered" }],
    ["recommit, same", { finishRepeat: "recommit", updateOntoIdentical: "same" }],
    ["recommit, conflict", { finishRepeat: "recommit", updateOntoIdentical: "conflict" }],
  ];
  for (const [label, model] of MODELS) {
    for (const replaced of [false, true]) {
      it(`a finishParts step retried after the commit landed and its answer was lost (${replaced ? "a replaced file, a version kept" : "a new file"}; ${label})`, async () => {
        const src = s3Side();
        const { d, dst } = dropboxSide(model);
        const { job, run, ctx, scanned } = await smallDropbox("plain", src, dst, 1);
        const old = testBytes(900, 2031);
        if (replaced) await d.seed("out/r.bin", old);
        const plain = testBytes(2 * MiB + 9, 2032);
        await src.put("in/r.bin", plain);
        const item = await scanned("r.bin");
        await beginParts(ctx, item);
        expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
        // The finish lands, its answer is lost, and the in-call retries meet 503s: the step fails.
        await d.control("__fault", { method: "POST", pathPrefix: `/2/${FINISH}:/out/r.bin/`, status: 200, count: 1, lost: true });
        await d.control("__fault", { method: "POST", pathPrefix: `/2/${FINISH}:/out/r.bin/`, status: 503, count: 3 });
        await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(Transient);
        // The step is retried.
        const out = await finishParts(ctx, item);
        if (!replaced) {
          expect(out).toMatchObject({ status: "done" }); // measured (Gate 0 2g)
          // One commit: the file's rev is the first this account ever made (the fake's revs count
          // from 1 at the front; nothing else was written to this private fake).
          const file = (await d.items()).find((i) => i.path === "/out/r.bin")!;
          expect(Number.parseInt((file.rev ?? "").slice(0, 9), 16)).toBe(1);
        } else if (out.status === "failed") {
          expect(out).toEqual({ status: "failed", error: UPLOAD_GONE }); // the next run copies it again
        }
        expect(await reload(run)).toMatchObject({ filesDone: out.status === "done" ? 1 : 0 });
        expect(await digest(await collect(await dst.provider.read("out/r.bin")))).toBe(await digest(plain));
        const versions = await listVersions(env.DB, job.id, "r.bin");
        if (replaced) {
          // Kept once, and it is the old file: our new file is never kept as a version of itself.
          expect(versions.length).toBe(1);
          expect(await collect(await dst.provider.read(versions[0]!.versionPath))).toEqual(old);
        } else {
          expect(versions).toEqual([]);
        }
      });
    }
  }

  it("a lost session at a part fails the item with DESTINATION_GONE (no 'HTTP 404'); at the finish with UPLOAD_GONE", async () => {
    const src = s3Side();
    const { d, dst } = dropboxSide();
    const { run, ctx, scanned, session } = await smallDropbox("plain", src, dst);
    await src.put("in/p.bin", testBytes(2 * MiB + 1, 2041));
    await src.put("in/f.bin", testBytes(2 * MiB + 2, 2042));
    const p = await scanned("p.bin");
    const f = await scanned("f.bin");
    await beginParts(ctx, p);
    await beginParts(ctx, f);
    expect(await transferPart(ctx, p, 0)).toBe("ok");
    await d.control("__expire-session", { sessionId: sessionIdOf(await session(p)) });
    expect(await transferPart(ctx, p, 1)).toEqual({ failed: DESTINATION_GONE_NO_STATUS });
    expect(DESTINATION_GONE_NO_STATUS).not.toContain("HTTP 404");
    expect(await allParts(ctx, f)).toEqual(["ok", "ok", "ok"]);
    await d.control("__expire-session", { sessionId: sessionIdOf(await session(f)) });
    expect(await finishParts(ctx, f)).toEqual({ status: "failed", error: UPLOAD_GONE });
    expect(await dst.provider.stat("out/f.bin")).toBeNull();
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 2 });
  });

  it("a session older than 7 days by the fake's clock (between two parts; between the last part and the finish): the same two outcomes, then the next run copies the file with a new session", async () => {
    const src = s3Side();
    const { d, dst } = dropboxSide();
    const first = await smallDropbox("plain", src, dst);
    const pBytes = testBytes(2 * MiB + 3, 2051);
    const fBytes = testBytes(2 * MiB + 4, 2052);
    await src.put("in/p.bin", pBytes);
    await src.put("in/f.bin", fBytes);
    const p = await first.scanned("p.bin");
    const f = await first.scanned("f.bin");
    await beginParts(first.ctx, p);
    await beginParts(first.ctx, f);
    const old = { p: sessionIdOf(await first.session(p)), f: sessionIdOf(await first.session(f)) };
    const week = 7 * 24 * 3600 * 1000 + 1000;
    expect(await transferPart(first.ctx, p, 0)).toBe("ok");
    await d.control("__age-session", { sessionId: old.p, ms: week });
    expect(await transferPart(first.ctx, p, 1)).toEqual({ failed: DESTINATION_GONE_NO_STATUS });
    expect(await allParts(first.ctx, f)).toEqual(["ok", "ok", "ok"]);
    await d.control("__age-session", { sessionId: old.f, ms: week });
    expect(await finishParts(first.ctx, f)).toEqual({ status: "failed", error: UPLOAD_GONE });

    // The next run: a new session each, and a clean copy.
    const next = await smallDropbox("plain", src, dst);
    for (const [rel, bytes] of [["p.bin", pBytes], ["f.bin", fBytes]] as const) {
      const item = await next.scanned(rel);
      await beginParts(next.ctx, item);
      expect(Object.values(old)).not.toContain(sessionIdOf(await next.session(item)));
      expect(await allParts(next.ctx, item)).toEqual(["ok", "ok", "ok"]);
      expect(await finishParts(next.ctx, item)).toMatchObject({ status: "done" });
      expect(await digest(await collect(await dst.provider.read(`out/${rel}`)))).toBe(await digest(bytes));
    }
    expect(await reload(next.run)).toMatchObject({ filesDone: 2, filesFailed: 0 });
  });

  it("partThresholdBytes and requestCapMib for Dropbox's capabilities equal S3's", async () => {
    const caps = await adapterCapabilities();
    expect(requestCapMib(caps.dropbox)).toBe(requestCapMib(caps.s3));
    for (const transform of ["plain", "encrypt", "decrypt"] as const) {
      for (const partSizeMib of [16, 96, 256, 1024]) {
        const job = jobFixture({ transform, partSizeMib });
        expect(partThresholdBytes(job, caps.dropbox), `${transform} ${partSizeMib}`).toBe(partThresholdBytes(job, caps.s3));
      }
    }
  });
});

// ------------------------------------------------- pCloud (its plan's Task 6): upload sessions

describe("a pCloud destination: one upload session per file (pCloud plan Task 6)", { timeout: 60_000 }, () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** Longer than a session lives after its last use (support, 2026-12-08: 10 days). */
  const IDLE = 10 * DAY + 60_000;

  /** A private fake pCloud as the destination (the remote root is the account's root), on its own clock. */
  function pcloudSide(opts: FakePcloudOptions = {}): { d: PrivatePcloud; dst: Side } {
    const d = privatePcloud(opts);
    const dst: Side = {
      provider: d.provider,
      type: "pcloud",
      controlPath: (rel) => `/${rel}`,
      put: async (rel, bytes) => d.provider.write(rel, streamOf(bytes), bytes.length),
      mutate: (rel, bytes) => d.seed(rel, bytes),
      fault: async () => {
        throw new Error("use d.control for the fake pCloud's faults");
      },
    };
    return { d, dst };
  }

  /** `setup` with the job's part size lowered to 1 MiB in memory, and versions kept when asked. */
  async function smallPcloud(transform: Transform, src: Side, dst: Side, keepVersions = 0) {
    const s = await setup({ transform, src, dst, keepVersions });
    const job = { ...s.job, partSizeMib: 1 };
    return { ...s, job, ctx: { ...s.ctx, job } as TransferCtx };
  }

  const sentTo = (d: PrivatePcloud, method: string) => d.sent.filter((x) => x.method === method);
  const sessionIdOf = (s: PartSession) => String(s.upload["id"]);

  it("an encrypt job of a file a little over two parts: one upload_write per part, each under the cap; the path appears only at the save; the saved session is not pending", async () => {
    const src = s3Side();
    const { d, dst } = pcloudSide();
    const { run, ctx, subkeys, scanned, session } = await smallPcloud("encrypt", src, dst);
    const plain = testBytes(2 * MiB + 100, 2101);
    await src.put("in/e.bin", plain);
    const item = await scanned("e.bin");
    expect(usesMultipart(ctx.job, dst.provider, item)).toBe(true);
    await beginParts(ctx, item);
    expect((await session(item)).upload).toMatchObject({ kind: "pcloud", path: "out/e.bin" });
    expect(sessionIdOf(await session(item))).toMatch(/^[0-9]{19,20}$/);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await dst.provider.stat("out/e.bin")).toBeNull();
    const sizes = sentTo(d, "upload_write").map((x) => x.bytes);
    expect(sizes.length).toBe(3);
    expect(sizes[0]).toBe(sizes[1]);
    for (const n of sizes) expect(n).toBeLessThanOrEqual(MAX_REQUEST_BODY);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/e.bin"))))).toBe(await digest(plain));
    expect(sentTo(d, "upload_save").map((x) => x.status)).toEqual([200]);
    expect(sentTo(d, "uploadfile")).toEqual([]);
    expect(d.fake.pendingSessions()).toBe(0);
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0 });
  });

  it("a restarted file (a retried part with no strong validator at the source) opens a new session, and the old one is aborted", async () => {
    const src = await davSide();
    const { d, dst } = pcloudSide();
    const { ctx, subkeys, scanned, session } = await smallPcloud("encrypt", src, dst);
    const plain = testBytes(2 * MiB + 100, 2111);
    await src.put("in/w.bin", plain);
    const item = await scanned("w.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await d.control("__fault", { method: "PUT", pathPrefix: "/upload_write:", query: `uploadoffset=${first.partBytesCt}`, status: 503, count: 1 });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(sessionIdOf(second)).not.toBe(sessionIdOf(first));
    expect(sentTo(d, "upload_delete").map((x) => x.status)).toEqual([200]);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await decrypted(subkeys, await collect(await dst.provider.read("out/w.bin"))))).toBe(await digest(plain));
    expect(d.fake.pendingSessions()).toBe(0);
  });

  it("keepVersions keeps the old file right before the save: the old file stays at the path while the parts go up", async () => {
    const src = s3Side();
    const { d, dst } = pcloudSide();
    const { job, ctx, scanned } = await smallPcloud("plain", src, dst, 1);
    const old = testBytes(1000, 2121);
    await d.seed("out/k.bin", old);
    const plain = testBytes(2 * MiB + 7, 2122);
    await src.put("in/k.bin", plain);
    const item = await scanned("k.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await collect(await dst.provider.read("out/k.bin"))).toEqual(old);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/k.bin")))).toBe(await digest(plain));
    const versions = await listVersions(env.DB, job.id, "k.bin");
    expect(versions.length).toBe(1);
    expect(await collect(await dst.provider.read(versions[0]!.versionPath))).toEqual(old);
    expect(sentTo(d, "upload_save").map((x) => x.status)).toEqual([200]);
  });

  for (const model of ["again", "gone"] as const) {
    for (const replaced of [false, true]) {
      it(`a finishParts step retried after the save landed and its answer was lost (${replaced ? "a replaced file, a version kept" : "a new file"}; saveRepeat "${model}"): done, or UPLOAD_GONE with our bytes at the path`, async () => {
        const src = s3Side();
        const { d, dst } = pcloudSide({ saveRepeat: model });
        const { job, run, ctx, scanned } = await smallPcloud("plain", src, dst, 1);
        const old = testBytes(900, 2131);
        if (replaced) await d.seed("out/r.bin", old);
        const plain = testBytes(2 * MiB + 9, 2132);
        await src.put("in/r.bin", plain);
        const item = await scanned("r.bin");
        await beginParts(ctx, item);
        expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
        // The save lands, its answer is lost, and the in-call retries meet 503s: the step fails.
        await d.control("__fault", { method: "*", pathPrefix: "/upload_save:/out/r.bin/", lost: true, count: 1 });
        await d.control("__fault", { method: "*", pathPrefix: "/upload_save:/out/r.bin/", status: 503, count: 3 });
        await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(Transient);
        // The step is retried.
        const out = await finishParts(ctx, item);
        if (model === "again") expect(out).toMatchObject({ status: "done" }); // as measured (G12)
        else expect(out).toEqual({ status: "failed", error: UPLOAD_GONE }); // the next run copies it again
        expect(await reload(run)).toMatchObject({ filesDone: out.status === "done" ? 1 : 0 });
        expect(await digest(await collect(await dst.provider.read("out/r.bin")))).toBe(await digest(plain));
        expect((await d.items()).filter((i) => i.path === "/out/r.bin").map((i) => i.kind)).toEqual(["file"]);
        const versions = await listVersions(env.DB, job.id, "r.bin");
        if (replaced) {
          // Kept once, and it is the old file: our new file is never kept as a version of itself.
          expect(versions.length).toBe(1);
          expect(await collect(await dst.provider.read(versions[0]!.versionPath))).toEqual(old);
        } else {
          expect(versions).toEqual([]);
        }
      });
    }
  }

  it("a session idle for 10 days and a minute (the fake's clock): between two parts the item fails DESTINATION_GONE_NO_STATUS, before the save UPLOAD_GONE; each session is aborted (2067: done), and the next run copies each file through a new session", async () => {
    const src = s3Side();
    const { d, dst } = pcloudSide();
    const first = await smallPcloud("plain", src, dst);
    const pBytes = testBytes(2 * MiB + 3, 2141);
    const fBytes = testBytes(2 * MiB + 4, 2142);
    await src.put("in/p.bin", pBytes);
    await src.put("in/f.bin", fBytes);
    const p = await first.scanned("p.bin");
    await beginParts(first.ctx, p);
    const old = [sessionIdOf(await first.session(p))];
    expect(await transferPart(first.ctx, p, 0)).toBe("ok");
    d.clock.now += IDLE;
    expect(await transferPart(first.ctx, p, 1)).toEqual({ failed: DESTINATION_GONE_NO_STATUS });
    const f = await first.scanned("f.bin");
    await beginParts(first.ctx, f);
    old.push(sessionIdOf(await first.session(f)));
    expect(await allParts(first.ctx, f)).toEqual(["ok", "ok", "ok"]);
    d.clock.now += IDLE;
    expect(await finishParts(first.ctx, f)).toEqual({ status: "failed", error: UPLOAD_GONE });
    expect(await dst.provider.stat("out/f.bin")).toBeNull();
    expect(await reload(first.run)).toMatchObject({ filesDone: 0, filesFailed: 2 });
    expect(sentTo(d, "upload_delete").map((x) => x.status)).toEqual([200, 200]);
    for (const it of [p, f]) expect((await itemOf(first.run.id, it.path)).sessionSealed).toBeNull();

    // The next run: a new session each, and a clean copy.
    const next = await smallPcloud("plain", src, dst);
    for (const [rel, bytes] of [["p.bin", pBytes], ["f.bin", fBytes]] as const) {
      const item = await next.scanned(rel);
      await beginParts(next.ctx, item);
      expect(old).not.toContain(sessionIdOf(await next.session(item)));
      expect(await allParts(next.ctx, item)).toEqual(["ok", "ok", "ok"]);
      expect(await finishParts(next.ctx, item)).toMatchObject({ status: "done" });
      expect(await digest(await collect(await dst.provider.read(`out/${rel}`)))).toBe(await digest(bytes));
    }
    expect(await reload(next.run)).toMatchObject({ filesDone: 2, filesFailed: 0 });
  });

  it("a file in parts whose upload_write answers 2003 fails with PCLOUD_WRITE_REFUSED; the abort's own 2003 does not change the item's error, and no session row is left", async () => {
    const src = s3Side();
    const { d, dst } = pcloudSide();
    const { run, ctx, scanned } = await smallPcloud("plain", src, dst);
    await src.put("in/w.bin", testBytes(2 * MiB + 11, 2151));
    const item = await scanned("w.bin");
    await beginParts(ctx, item);
    await d.control("__fault", { method: "PUT", pathPrefix: "/upload_write:", result: 2003, count: 1 });
    await d.control("__fault", { method: "*", pathPrefix: "/upload_delete:", result: 2003, count: 1 });
    expect(await transferPart(ctx, item, 0)).toEqual({ failed: PCLOUD_WRITE_REFUSED });
    expect(sentTo(d, "upload_write")).toHaveLength(1);
    expect(sentTo(d, "upload_delete")).toHaveLength(1);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: PCLOUD_WRITE_REFUSED, sessionSealed: null });
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
    // pCloud removes the session itself after 10 idle days.
    expect(d.fake.pendingSessions()).toBe(1);
    expect(await dst.provider.stat("out/w.bin")).toBeNull();
  });

  for (const idle of [false, true]) {
    it(`main's abort rule: upload_delete answers 5000 on every try while the item is failed: the row is kept; the next run's janitor ${idle ? "meets a session pCloud removed after 11 idle days (2067) and counts it done" : "aborts the session"}`, async () => {
      const src = s3Side();
      const { d, dst } = pcloudSide();
      const { job, run, ctx, scanned } = await smallPcloud("plain", src, dst);
      await src.put("in/k.bin", testBytes(2 * MiB + 5, 2161));
      const item = await scanned("k.bin");
      await beginParts(ctx, item);
      expect(await transferPart(ctx, item, 0)).toBe("ok");
      const sealed = (await itemOf(run.id, item.path)).sessionSealed;
      expect(sealed).not.toBeNull();
      // The first try and the adapter's 3 retries (withRetry's 4 attempts).
      await d.control("__fault", { method: "*", pathPrefix: "/upload_delete:", result: 5000, count: 4 });
      expect(await failItem(ctx, item, "given up")).toBe(true);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: sealed });
      expect(d.fake.pendingSessions()).toBe(1);
      if (idle) d.clock.now += 11 * DAY;

      expect(await setStatus(env.DB, run.id, "failed", "given up")).toBe(true);
      const next = await newRun(job.id);
      expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 1 });
      expect(sentTo(d, "upload_delete")).toHaveLength(5);
      expect(d.fake.pendingSessions()).toBe(0);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: null });
    });
  }

  it("a save whose folder is gone at both tries (2005 twice) is Transient folder_gone: the step goes again with the session kept, never UPLOAD_GONE", async () => {
    const src = s3Side();
    const { d, dst } = pcloudSide();
    const { run, ctx, scanned } = await smallPcloud("plain", src, dst);
    const plain = testBytes(2 * MiB + 13, 2171);
    await src.put("in/g.bin", plain);
    const item = await scanned("g.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    const sealed = (await itemOf(run.id, item.path)).sessionSealed;
    await d.control("__fault", { method: "*", pathPrefix: "/upload_save:", result: 2005, count: 2 });
    const e = await finishParts(ctx, item).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("folder_gone");
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", sessionSealed: sealed });
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    expect(await digest(await collect(await dst.provider.read("out/g.bin")))).toBe(await digest(plain));
    expect(sentTo(d, "upload_delete")).toEqual([]);
  });

  it("partThresholdBytes and requestCapMib for pCloud's capabilities equal S3's", async () => {
    const caps = await adapterCapabilities();
    expect(caps.pcloud.multipartUpload).toBe(true);
    expect(requestCapMib(caps.pcloud)).toBe(requestCapMib(caps.s3));
    for (const transform of ["plain", "encrypt", "decrypt"] as const) {
      for (const partSizeMib of [16, 96, 256, 1024]) {
        const job = jobFixture({ transform, partSizeMib });
        expect(partThresholdBytes(job, caps.pcloud), `${transform} ${partSizeMib}`).toBe(partThresholdBytes(job, caps.s3));
      }
    }
  });
});

// ------------------------------- plan 2026-12-04 (SFTP big files) Task 5: a kept failed upload

describe("failItem keeps a failed upload's session when its abort could not reach the storage (plan sftp-big, Task 5, Ruling 9)", { timeout: 60_000 }, () => {
  /** What every failItem here leaves on the run: today's count, whether the session is kept or not. */
  const failedOnce = (bytesTotal: number) => ({ filesFailed: 1, filesDone: 0, bytesDone: 0, bytesTotal });

  it("S3: a 503 on the abort (the adapter's retries included) fails the item once and keeps its session; finalize does not touch it again; the next run's janitor aborts the upload and clears the session", async () => {
    const src = s3Side();
    const dst = s3Side();
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/small.bin", testBytes(10, 420));
    await src.put("in/k.bin", testBytes(16 * MiB + 5, 421));
    await scanned("small.bin");
    const item = await scanned("k.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    expect(await reload(run)).toMatchObject({ bytesDone: 16 * MiB, bytesTotal: 10 + 16 * MiB + 5 });
    const sealed = (await itemOf(run.id, item.path)).sessionSealed;
    expect(sealed).not.toBeNull();

    // Every AbortMultipartUpload answers 503: the first try and the adapter's 3 retries (withRetry's 4 attempts).
    await dst.fault("DELETE", "out/k.bin", 503, { count: 4, query: "uploadId=" });
    expect(await failItem(ctx, item, "given up")).toBe(true);
    expect(await itemOf(run.id, item.path)).toMatchObject({
      status: "failed",
      error: "given up",
      sessionSealed: sealed,
      partsDone: 0,
      partInFlight: null,
    });
    expect(await reload(run)).toMatchObject(failedOnce(10));
    expect((await dumpOf(dst)).uploads).toHaveLength(1);

    // finalize (failLeftoverParts) and any later give-up: the recorded failure, nothing more.
    expect(await failItem(ctx, item, "given up")).toBe(false);
    expect(await reload(run)).toMatchObject(failedOnce(10));
    expect((await itemOf(run.id, item.path)).sessionSealed).toBe(sealed);

    // The next run's janitor, the storage answering again.
    expect(await setStatus(env.DB, run.id, "failed", "given up")).toBe(true);
    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 1 });
    expect((await dumpOf(dst)).uploads).toEqual([]);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: null });
    expect(await reload(run)).toMatchObject(failedOnce(10));
    expect(await reload(next)).toMatchObject({ filesFailed: 0, filesDone: 0, bytesDone: 0, bytesTotal: 0 });
  });

  it("which abort errors keep the session: a retryable one (Transient, RateLimited) and a connect-fatal one; any other clears it as today; the count is the same either way", async () => {
    const cases: Array<{ name: string; error: () => Error; kept: boolean }> = [
      { name: "transient.bin", error: () => new Transient("s3 AbortMultipartUpload failed (503)", { status: 503 }), kept: true },
      { name: "rate.bin", error: () => new RateLimited("s3 AbortMultipartUpload failed (429)", null, { status: 429 }), kept: true },
      { name: "fatal-connect.bin", error: () => connectFatal("HostKeyMismatch", "sftp connect failed"), kept: true },
      { name: "fatal.bin", error: () => new Fatal("s3 AbortMultipartUpload failed (400)", { status: 400 }), kept: false },
      { name: "auth.bin", error: () => new AuthExpired("s3 AbortMultipartUpload failed (403)", { status: 403 }), kept: false },
      { name: "plain-error.bin", error: () => new Error("not a provider error"), kept: false },
    ];
    const src = s3Side();
    const dst = s3Side();
    const { run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    for (const [i, c] of cases.entries()) {
      await src.put(`in/${c.name}`, testBytes(16 * MiB + 5, 430 + i));
      const item = await scanned(c.name);
      await beginParts(ctx, item);
      const sealed = (await itemOf(run.id, item.path)).sessionSealed;
      expect(sealed, c.name).not.toBeNull();
      const before = await reload(run);
      const refusing = wrap(dst.provider, {
        abortUpload: async () => {
          throw c.error();
        },
      });
      expect(await failItem({ ...ctx, dst: refusing }, item, "given up"), c.name).toBe(true);
      expect(await itemOf(run.id, item.path), c.name).toMatchObject({
        status: "failed",
        error: "given up",
        sessionSealed: c.kept ? sealed : null,
      });
      expect(await reload(run), c.name).toMatchObject({
        filesFailed: before.filesFailed + 1,
        bytesDone: before.bytesDone,
        bytesTotal: before.bytesTotal - (16 * MiB + 5),
      });
      expect(await failItem(ctx, item, "given up"), c.name).toBe(false);
    }
    // No abort reached the storage: every upload is still there. The kept ones wait for the next
    // run's janitor; the cleared ones are the orphans of today (that storage refused for good).
    expect((await dumpOf(dst)).uploads).toHaveLength(cases.length);
  });

  it("OneDrive-like (secretSession): the kept row's clear envelope holds the upload's kind and path only, never its URL; the janitor drops it", async () => {
    const src = s3Side();
    const { dst } = carrySide({ secretUrl: SECRET_URL });
    expect(dst.provider.capabilities.secretSession).toBe(true);
    const { job, run, ctx, scanned } = await setup({ transform: "plain", src, dst });
    await src.put("in/os.bin", testBytes(16 * MiB + 5, 440));
    const item = await scanned("os.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const before = await columnsOf(run.id, item.path);
    expect(before.unsent_sealed).not.toBeNull();

    const down = wrap(dst.provider, {
      abortUpload: async () => {
        throw new Transient("onedrive abortUpload failed (503)", { status: 503 });
      },
    });
    expect(await failItem({ ...ctx, dst: down }, item, "given up")).toBe(true);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up" });
    expect(await reload(run)).toMatchObject(failedOnce(0));
    const kept = await columnsOf(run.id, item.path);
    expect(kept).toEqual(before); // the session with its unsent bytes
    for (const value of [kept.session_sealed!, kept.unsent_sealed!]) {
      expect(value).not.toContain("SECRET-TOKEN");
      expect(value).not.toContain("upload.example.test");
      expect(value).not.toContain(encodeURIComponent(SECRET_URL));
    }
    const envelope = JSON.parse(kept.session_sealed!) as { upload: Record<string, unknown> };
    expect(envelope.upload).toEqual({ kind: "s3", path: "out/os.bin" });
    expect(recordedUpload(kept.session_sealed!, "out/os.bin")).toEqual({ kind: "s3", path: "out/os.bin" });

    // The janitor has only the stub, which such an adapter treats as nothing to abort: the row's
    // session and unsent bytes go, no counter moves.
    expect(await setStatus(env.DB, run.id, "failed", "given up")).toBe(true);
    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 1 });
    expect(await columnsOf(run.id, item.path)).toEqual(cleared);
    expect(await reload(run)).toMatchObject(failedOnce(0));
  });
});

// Plan 2026-11-29-pcloud-api, 10.7 (R26): the part watch inside transferPart. A clock and timers
// the test moves (never real time); the destinations read the body themselves, so no outbound
// request body ever errors.
describe("transferPart: a part that crawls ends in minutes, with a text (10.7, R26)", { timeout: 60_000 }, () => {
  const ONE_MBIT: UploadDeadline = { bytesPerSecond: 125_000, floorMs: 300_000 };
  const C = DEFAULT_CHUNK_SIZE + TAG_LENGTH;

  /** The watch's clock and timers; `advance` runs the timers that fall due, in order. */
  function partClock(start = 5_000_000) {
    let now = start;
    let next = 0;
    const pending = new Map<number, { at: number; fn: () => void }>();
    const timers: PartWatchTimers = {
      set: (fn, ms) => {
        const id = ++next;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      clear: (handle) => {
        pending.delete(handle as number);
      },
    };
    return {
      now: () => now,
      timers,
      pending: () => pending.size,
      advance(ms: number): void {
        now += ms;
        for (const [id, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
          if (t.at > now || !pending.has(id)) continue;
          pending.delete(id);
          t.fn();
        }
      },
    };
  }

  async function waitFor(cond: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 2000; i++) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /**
   * `p`, whose reads of a part's range hand out `pieces` and then never another byte (with
   * `end`, they end there instead: the source has sent all it had); a decrypt header's read is
   * `p`'s own.
   */
  function crawling(p: Provider, pieces: Uint8Array[] = [], end = false) {
    const seen = { cancelled: 0 };
    const provider = wrap(p, {
      read: async (path: string, range?: { start: number; end: number }, opts?: ReadOptions) => {
        if (range !== undefined && range.start === 0 && range.end <= HEADER_LENGTH) return p.read(path, range, opts);
        let i = 0;
        return new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              const next = pieces[i++];
              if (next !== undefined) return controller.enqueue(next);
              if (end) return controller.close();
              return new Promise<void>(() => {});
            },
            cancel() {
              seen.cancelled++;
            },
          },
          { highWaterMark: 0 },
        );
      },
    });
    return { provider, seen };
  }

  /**
   * `p` as a destination whose part upload reads the body itself and, when the body errors,
   * rejects with what `onBodyError` makes of it (`headersWithin` makes a codeless "network error"
   * Transient of a failed body). With `firstOnly` it takes one piece and then waits for the body
   * to end. Counts part uploads and aborts; `uploadDeadline` as given. `firstRead.done` is set
   * once its first `reader.read()` has returned (the first piece was taken).
   */
  function slowDestination(p: Provider, o: { onBodyError: (e: unknown) => unknown; firstOnly?: boolean; uploadDeadline?: UploadDeadline }) {
    const seen = { parts: 0, aborts: 0 };
    const firstRead = { done: false };
    const capabilities: Capabilities = o.uploadDeadline === undefined ? p.capabilities : { ...p.capabilities, uploadDeadline: o.uploadDeadline };
    const provider = wrap(p, {
      capabilities,
      uploadPart: async (_s: UploadSession, _n: number, body: ReadableStream<Uint8Array>) => {
        seen.parts++;
        const reader = body.getReader();
        try {
          if (o.firstOnly === true) {
            await reader.read();
            firstRead.done = true;
            await reader.closed;
          } else {
            for (;;) {
              const r = await reader.read();
              firstRead.done = true;
              if (r.done) break;
            }
          }
        } catch (e) {
          throw o.onBodyError(e);
        }
        throw new Error("the test's destination saw the body end");
      },
      abortUpload: async (s: UploadSession) => {
        seen.aborts++;
        return p.abortUpload(s);
      },
    });
    return { provider, seen, firstRead };
  }

  const networkError = () => new Transient("s3 UploadPart failed: network error");

  /** What a promise settled with. */
  const settled = (p: Promise<unknown>) => p.then((value) => ({ value }), (error: unknown) => ({ error }));

  /**
   * Starts part 0 with the watch on `clock`, waits for T0 (the watch's timer), moves the clock 180 s.
   * `settle`: a fixed wait in ms first, or a condition to wait for (the destination's first piece).
   */
  async function crawl(run: () => Promise<unknown>, clock: ReturnType<typeof partClock>, settle: number | (() => boolean) = 0) {
    const p = settled(run());
    await waitFor(() => clock.pending() === 1, "the destination's first read (T0)");
    if (typeof settle === "function") await waitFor(settle, "the destination's first piece");
    else if (settle > 0) await new Promise((r) => setTimeout(r, settle));
    clock.advance(180_000);
    const out = await p;
    expect(clock.pending()).toBe(0);
    return out;
  }

  async function plainItem(label: string, seed: number) {
    const src = s3Side();
    const dst = s3Side();
    const r = await setup({ transform: "plain", src, dst });
    await src.put(`in/${label}.bin`, testBytes(16 * MiB + 5, seed));
    const item = await r.scanned(`${label}.bin`);
    await beginParts(r.ctx, item);
    return { ...r, src, dst, item };
  }

  for (const [label, own] of [
    ["a codeless Transient 'network error' of its own", networkError],
    ["a Fatal of its own", () => new Fatal("s3 UploadPart failed: HTTP 400", { status: 400 })],
  ] as const) {
    it(`(I1) the verdict survives the destination: a destination that rejects with ${label} when its body errors still answers retry SourceTooSlow`, async () => {
      const { ctx, run, src, dst, item } = await plainItem("i1", 7001);
      const clock = partClock();
      const slow = crawling(src.provider);
      const d = slowDestination(dst.provider, { onBodyError: own });
      const out = await crawl(
        () => transferPart({ ...ctx, src: slow.provider, dst: d.provider }, item, 0, { now: clock.now, timers: clock.timers, stepStartedAt: clock.now() }),
        clock,
      );
      expect("error" in out).toBe(true);
      const e = (out as { error: unknown }).error;
      expect(e).toBeInstanceOf(Transient);
      expect((e as Transient).code).toBe(SOURCE_TOO_SLOW_CODE);
      expect(sideOf(e)).toBe("source");
      // A retry: nothing recorded, nothing aborted, the session kept for the next try.
      expect(d.seen.aborts).toBe(0);
      expect(slow.seen.cancelled).toBeGreaterThanOrEqual(1);
      expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", error: null, partsDone: 0, partInFlight: 0 });
      expect((await itemOf(run.id, item.path)).sessionSealed).not.toBeNull();
      expect((await dumpOf(dst)).uploads).toHaveLength(1);
    });
  }

  it("(I1) a destination that rejects on its own, with no verdict, is classified as today: a Transient is rethrown as it is, a Fatal fails the item with its text", async () => {
    const own = new Transient("s3 UploadPart failed: HTTP 503", { status: 503 });
    const a = await plainItem("i1-own", 7002);
    const busy = wrap(a.dst.provider, { uploadPart: async () => Promise.reject(own) });
    const clock = partClock();
    await expect(transferPart({ ...a.ctx, dst: busy }, a.item, 0, { now: clock.now, timers: clock.timers })).rejects.toBe(own);
    expect(clock.pending()).toBe(0);

    const b = await plainItem("i1-fatal", 7003);
    const refusing = wrap(b.dst.provider, { uploadPart: async () => Promise.reject(new Fatal("x", { status: 400, code: "InvalidRequest" })) });
    expect(await transferPart({ ...b.ctx, dst: refusing }, b.item, 0, { now: clock.now, timers: clock.timers })).toEqual({
      failed: providerError("destination", "HTTP 400, InvalidRequest"),
    });
    expect(clock.pending()).toBe(0);
  });

  it("without slowFails the destination gets no request after the stop (0 aborts); with slowFails exactly the abort, and the item fails partTooSlow(\"source\") at once, no retry", async () => {
    const a = await plainItem("abort-0", 7004);
    const clockA = partClock();
    const da = slowDestination(a.dst.provider, { onBodyError: networkError });
    const outA = await crawl(
      () => transferPart({ ...a.ctx, src: crawling(a.src.provider).provider, dst: da.provider }, a.item, 0, { now: clockA.now, timers: clockA.timers }),
      clockA,
    );
    expect(((outA as { error: unknown }).error as Transient).code).toBe(SOURCE_TOO_SLOW_CODE);
    expect(da.seen).toEqual({ parts: 1, aborts: 0 });

    const b = await plainItem("abort-1", 7005);
    const clockB = partClock();
    const db = slowDestination(b.dst.provider, { onBodyError: networkError });
    const outB = await crawl(
      () =>
        transferPart({ ...b.ctx, src: crawling(b.src.provider).provider, dst: db.provider }, b.item, 0, {
          now: clockB.now,
          timers: clockB.timers,
          slowFails: true,
        }),
      clockB,
    );
    expect(outB).toEqual({ value: { failed: partTooSlow("source") } });
    expect(db.seen).toEqual({ parts: 1, aborts: 1 });
    expect(await itemOf(b.run.id, b.item.path)).toMatchObject({ status: "failed", error: partTooSlow("source"), sessionSealed: null });
    expect(await dumpOf(b.dst)).toEqual({ objects: [], uploads: [] });
    expect(await reload(b.run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("with slowFails a destination that takes the bytes too slowly fails the item partTooSlow(\"destination\"), its upload aborted", async () => {
    const { ctx, run, src, dst, item } = await plainItem("dst-slow", 7006);
    const clock = partClock();
    // The source sends the whole 16 MiB part at once, a first piece of 64 KiB and the rest, and
    // ends; the destination takes the first piece and nothing more. The clock moves only once that
    // piece was taken: a source read still pending when it moves counts as waiting for the source
    // (the waiting is measured on the part's clock), and the verdict would rightly be the source's.
    const first = new Uint8Array(64 * 1024);
    const rest = new Uint8Array(16 * MiB - 64 * 1024);
    const d = slowDestination(dst.provider, { onBodyError: networkError, firstOnly: true, uploadDeadline: ONE_MBIT });
    const out = await crawl(
      () =>
        transferPart({ ...ctx, src: crawling(src.provider, [first, rest], true).provider, dst: d.provider }, item, 0, {
          now: clock.now,
          timers: clock.timers,
          slowFails: true,
        }),
      clock,
      () => d.firstRead.done,
    );
    expect(out).toEqual({ value: { failed: partTooSlow("destination") } });
    expect(d.seen.aborts).toBe(1);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: partTooSlow("destination") });
    expect(await dumpOf(dst)).toEqual({ objects: [], uploads: [] });
  });

  /** A decrypt job's item of two parts (17 chunks of ciphertext), begun. */
  async function decryptItem(label: string, seed: number) {
    const src = s3Side();
    const dst = s3Side();
    const r = await setup({ transform: "decrypt", src, dst });
    const plain = testBytes(16 * MiB + 5, seed);
    const ciphertext = await collect(streamOf(plain).pipeThrough(encryptFile(await prepareFile(r.subkeys, { plaintextSize: plain.length }))));
    await src.put(`in/${label}.bin`, ciphertext);
    const item = await r.scanned(`${label}.bin`);
    await beginParts(r.ctx, item);
    return { ...r, src, dst, item, ciphertext };
  }

  for (const slowFails of [false, true]) {
    it(`(m1) a decrypt part the watch stops while its source sends nothing (the decrypt stream torn down with it): ${slowFails ? "with slowFails the item fails partTooSlow(\"source\")" : "retry SourceTooSlow, the item not failed, nothing aborted"}, never "integrity: …"`, async () => {
      const { ctx, run, src, dst, item } = await decryptItem(`m1-a-${slowFails}`, 7010);
      const clock = partClock();
      const d = slowDestination(dst.provider, { onBodyError: networkError });
      const out = await crawl(
        () =>
          transferPart({ ...ctx, src: crawling(src.provider).provider, dst: d.provider }, item, 0, {
            now: clock.now,
            timers: clock.timers,
            ...(slowFails ? { slowFails: true } : {}),
          }),
        clock,
      );
      const row = await itemOf(run.id, item.path);
      if (slowFails) {
        expect(out).toEqual({ value: { failed: partTooSlow("source") } });
        expect(row).toMatchObject({ status: "failed", error: partTooSlow("source") });
        expect(d.seen.aborts).toBe(1);
      } else {
        expect(((out as { error: unknown }).error as Transient).code).toBe(SOURCE_TOO_SLOW_CODE);
        expect(row).toMatchObject({ status: "pending", error: null });
        expect(row.sessionSealed).not.toBeNull();
        expect(d.seen.aborts).toBe(0);
      }
      expect(row.error ?? "").not.toMatch(/^integrity: /);
    });

    it(`(m1) a decrypt part the watch stops after its decrypt stream failed on its own (a damaged chunk read ahead, so decryptError is set while the destination waits): ${slowFails ? "with slowFails the item fails with the slow text" : "retry with the slow code"}, never "integrity: …"`, async () => {
      const { ctx, run, src, dst, item, ciphertext } = await decryptItem(`m1-b-${slowFails}`, 7011);
      const clock = partClock();
      // Two good chunks (the destination's first piece needs both: holdBack withholds the last),
      // then a damaged one, which the pipes read ahead and the decrypt stream refuses, then nothing.
      const damaged = ciphertext.slice(HEADER_LENGTH + 2 * C, HEADER_LENGTH + 3 * C);
      damaged[100] = (damaged[100]! ^ 0xff) & 0xff;
      const pieces = [ciphertext.slice(HEADER_LENGTH, HEADER_LENGTH + C), ciphertext.slice(HEADER_LENGTH + C, HEADER_LENGTH + 2 * C), damaged];
      // The destination takes one piece and then waits; its deadline (D = T0 + 330 s) makes the stop come at 180 s.
      const d = slowDestination(dst.provider, { onBodyError: networkError, firstOnly: true, uploadDeadline: ONE_MBIT });
      const out = await crawl(
        () =>
          transferPart({ ...ctx, src: crawling(src.provider, pieces).provider, dst: d.provider }, item, 0, {
            now: clock.now,
            timers: clock.timers,
            ...(slowFails ? { slowFails: true } : {}),
          }),
        clock,
        200,
      );
      const row = await itemOf(run.id, item.path);
      // The source sent at once: the waiting was the destination's.
      if (slowFails) {
        expect(out).toEqual({ value: { failed: partTooSlow("destination") } });
        expect(row).toMatchObject({ status: "failed", error: partTooSlow("destination") });
        expect(d.seen.aborts).toBe(1);
      } else {
        expect(((out as { error: unknown }).error as Transient).code).toBe(DESTINATION_TOO_SLOW_CODE);
        expect(row).toMatchObject({ status: "pending", error: null });
        expect(d.seen.aborts).toBe(0);
      }
      expect(row.error ?? "").not.toMatch(/^integrity: /);
    });
  }

  it("a part at normal speed makes the same calls as today and leaves no timer", async () => {
    const { ctx, run, src, dst, item } = await plainItem("normal", 7020);
    const clock = partClock();
    const s = recording(src.provider);
    const d = recording(dst.provider);
    expect(await transferPart({ ...ctx, src: s.provider, dst: d.provider }, item, 0, { now: clock.now, timers: clock.timers, stepStartedAt: clock.now() })).toBe("ok");
    expect(s.calls).toEqual(["stat", "read"]);
    expect(d.calls).toEqual(["uploadPart"]);
    expect(clock.pending()).toBe(0);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: null });
    // Without the seams too (the runtime's clock and timers): the same.
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
  });

  it("the step's deadline counts from stepStartedAt: 58 minutes, 50 with slowFails (a part with half its bytes taken at once and then none)", async () => {
    // The source sends the whole 16 MiB part at once and ends; the destination takes 8 MiB and
    // then nothing, so the waiting is the destination's. At the first check (180 s) the pace
    // clause would need D at most 45 s away to stop it, so a stop there is the deadline clause's
    // (D already passed), and no stop means D is still ahead. (A source that never ended after
    // its last byte would leave a read pending, and the waiting would rightly be the source's.)
    for (const [agoMin, slowFails, stoppedAtFirstCheck] of [
      [57, false, true], // D = T0 + 1 min
      [50, false, false], // D = T0 + 8 min
      [49, true, true], // D = T0 + 1 min
      [45, true, false], // D = T0 + 5 min
    ] as const) {
      const what = `${agoMin} min ago, slowFails ${slowFails}`;
      const a = await plainItem(`budget-${agoMin}-${slowFails}`, 7030);
      const clock = partClock();
      const half = new Uint8Array(8 * MiB);
      const d = slowDestination(a.dst.provider, { onBodyError: networkError, firstOnly: true });
      let out: { value?: unknown; error?: unknown } | null = null;
      void settled(
        transferPart({ ...a.ctx, src: crawling(a.src.provider, [half, half.slice()], true).provider, dst: d.provider }, a.item, 0, {
          now: clock.now,
          timers: clock.timers,
          stepStartedAt: clock.now() - agoMin * 60_000,
          ...(slowFails ? { slowFails: true } : {}),
        }),
      ).then((o) => {
        out = o;
      });
      await waitFor(() => clock.pending() === 1, `T0 (${what})`);
      await waitFor(() => d.firstRead.done, `the destination's first piece (${what})`);
      clock.advance(180_000);
      await waitFor(() => out !== null || clock.pending() === 1, `the first check (${what})`);
      await new Promise((r) => setTimeout(r, 50));
      expect(out !== null, what).toBe(stoppedAtFirstCheck);
      // Then on: every check runs, and the part is stopped at the latest when D passes.
      for (let i = 0; i < 200 && out === null; i++) {
        clock.advance(30_000);
        await new Promise((r) => setTimeout(r, 5));
      }
      await waitFor(() => out !== null, `the stop (${what})`);
      expect(clock.pending(), what).toBe(0);
      const settledWith = out as unknown as { value?: unknown; error?: unknown };
      if (slowFails) expect(settledWith, what).toEqual({ value: { failed: partTooSlow("destination") } });
      else expect((settledWith.error as Transient).code, what).toBe(DESTINATION_TOO_SLOW_CODE);
    }
  });
});
