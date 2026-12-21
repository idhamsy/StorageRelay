// The engine on SFTP (Plan 3B Task 10), end to end against the test SFTP server
// (test/fakes/fake-sftp.ts): SFTP as destination (whole files through a temp name and a rename,
// multipart through write-at-offset into one temp file) and as source (no strong validator, so a
// part is never sealed again under a persisted plan: a retry restarts the file), connect failures
// that end the run after one connection, two SFTP remotes in one step, previous versions as
// server-side renames, mirror deletions (refused with plaintext names), and links on an SFTP
// source. Also the carry-overs of Tasks 4 and 7: the rename-aside put-back seen from the engine
// (ruling I-1), a lost finishUpload answer with versions on, and pruning that meets a changed host
// key. And (plan 2026-12-04 Task 5) a failed item whose abort could not reach the server keeps
// its session for the next run's janitor.
//
// Each test has its own SFTP root and tagged listener (helpers.ts `privateSftp`: its log, counts
// and faults are its own) and its own in-isolate fake S3 (`privateS3`). Faults are armed on the
// tagged listener only. "drop" faults are never served by the fake: a test that needs a request
// that landed with its answer lost makes it land itself, through a provider on the shared port.
import { env } from "cloudflare:workers";
import { afterAll, afterEach, describe, expect, it } from "vitest";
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
  type Subkeys,
} from "@storagerelay/crypto";
import { overSingleUpload, providerError } from "../../../shared/item-messages.js";
import { getEntry } from "../../../src/db/index-entries.js";
import { listItems, updateItem, upsertScanned, type RunItem } from "../../../src/db/items.js";
import type { Job } from "../../../src/db/jobs.js";
import { setStatus, type Run } from "../../../src/db/runs.js";
import { insertVersionStmt, listVersions } from "../../../src/db/versions.js";
import {
  MIRROR_WARNINGS,
  NOT_DELETED_CHANGED,
  mirrorCheck,
  mirrorDecide,
  mirrorDeleteStep,
  mirrorPlanStep,
} from "../../../src/engine/mirror.js";
import { joinRel, pathMapper, type PathMapper } from "../../../src/engine/paths.js";
import { planStep } from "../../../src/engine/plan.js";
import { SKIPPED_LINK, scanStep, skippedLinksWarning } from "../../../src/engine/scan.js";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import {
  UPLOAD_GONE,
  abortParts,
  beginParts,
  failItem,
  finishParts,
  openPartSession,
  transferPart,
  usesMultipart,
  type PartSession,
} from "../../../src/engine/transfer-parts.js";
import { SOURCE_CHANGED, transferWhole, type TransferCtx } from "../../../src/engine/transfer-whole.js";
import { VERSION_PATH_TAKEN, markVersions, pruneVersions, versionPathFor } from "../../../src/engine/versions.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { closeProviders, track, withProviderScope } from "../../../src/providers/scope.js";
import {
  AuthExpired,
  NotFound,
  type ProviderError,
  Transient,
  isConnectFatal,
  type ListPage,
  type Provider,
} from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { cleanUpDeadRuns } from "../../../src/workflows/transfer-run.js";
import {
  cleanUpSftp,
  closeSftpProviders,
  newRun,
  privateS3,
  privateSftp,
  reload,
  storedJob,
  type SftpDump,
  type SftpLogEntry,
} from "./helpers.js";

const MiB = 1024 * 1024;
/** Destination bytes of every encrypted part but the last (partSizeMib 16). */
const P = 16 * (DEFAULT_CHUNK_SIZE + TAG_LENGTH);
/** The multipart files of the brief: three parts of 16 MiB. */
const BIG = 40 * MiB + 5;
const WRONG_PIN = `SHA256:${"A".repeat(43)}`;
const POSIX_RENAME = "posix-rename@openssh.com";

afterEach(async () => {
  await closeSftpProviders();
});

afterAll(async () => {
  await cleanUpSftp();
});

let seq = 0;
const label = (s: string) => `${s}-${Date.now().toString(36)}-${++seq}`;

// ------------------------------------------------------------------------------------ bytes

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

const readAll = async (p: Provider, path: string) => collect(await p.read(path));

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Length and SHA-256: comparing megabytes with toEqual is slow. */
const digest = async (bytes: Uint8Array) => `${bytes.length}:${await sha256Hex(bytes)}`;

async function decrypted(subkeys: Subkeys, ciphertext: Uint8Array): Promise<Uint8Array> {
  const d = createDecryptStream(subkeys);
  const out = await collect(streamOf(ciphertext).pipeThrough(d));
  await d.done;
  return out;
}

const hexOf = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

const putS3 = (f: { provider: Provider }, rel: string, bytes: Uint8Array) => f.provider.write(rel, streamOf(bytes), bytes.length);

// ------------------------------------------------------------------------------ the fake SFTP

const requests = (entries: SftpLogEntry[]) => entries.filter((e) => e.path !== undefined);
const ops = (entries: SftpLogEntry[]) => entries.map((e) => e.op);
const lastSeq = (entries: SftpLogEntry[]) => entries.reduce((m, e) => Math.max(m, e.seq), 0);
const isRename = (op: string) => op === "RENAME" || op === POSIX_RENAME;
const renamesIn = (entries: SftpLogEntry[]) => requests(entries).filter((e) => isRename(e.op));
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const fileAt = (d: SftpDump, path: string) => d.files.find((f) => f.path === path);
const tempFiles = (d: SftpDump) => d.files.filter((f) => isTempName(basename(f.path)));
const versionFiles = (d: SftpDump) => d.files.filter((f) => f.path.includes("/.ecs-versions/")).map((f) => f.path);

/** Polls `read` until `done` holds. */
async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const until = Date.now() + 10_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The rejection of `promise` (null when it resolves). */
const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => null,
    (e: unknown) => e,
  );

interface S3Dump {
  objects: Array<{ path: string; size: number }>;
  uploads: Array<{ path: string; uploadId: string; parts: Array<{ partNumber: number; size: number }> }>;
}

/** Every file under `dir` of `p` (full paths, sorted). */
async function files(p: Provider, dir = "out"): Promise<string[]> {
  const out: string[] = [];
  let cursor: string | undefined;
  do {
    let page: ListPage;
    try {
      page = await p.list(dir, cursor);
    } catch (e) {
      if (e instanceof NotFound) return out;
      throw e;
    }
    for (const e of page.entries) {
      if (e.isDir) out.push(...(await files(p, e.path)));
      else out.push(e.path);
    }
    cursor = page.cursor;
  } while (cursor !== undefined);
  return out.sort();
}

// ---------------------------------------------------------------------------------- the engine

async function itemOf(runId: string, path: string): Promise<RunItem> {
  const { items } = await listItems(env.DB, runId, { limit: 1000 });
  const item = items.find((i) => i.path === path);
  expect(item, path).toBeDefined();
  return item!;
}

/**
 * The destination's type (TransferCtx `dstType`). This file's destinations are SFTP and S3, told
 * apart by the one capability they differ in here: SFTP renames atomically, S3 does not.
 */
const typeOf = (dst: Provider): RemoteType => (dst.capabilities.atomicMove ? "sftp" : "s3");

interface Setup {
  job: Job;
  run: Run;
  ctx: TransferCtx;
  subkeys: Subkeys;
  /** Records `rel` (under the job's source folder "in") as the scan would, planned as a copy. */
  scanned(rel: string): Promise<RunItem>;
  /** The item's persisted part session, opened as the engine does. */
  session(item: RunItem): Promise<PartSession>;
}

/** A job "in" → "out" (encrypt, plaintext names, parts of 16 MiB unless `fields` say otherwise) and its run. */
async function setup(src: Provider, dst: Provider, fields: Record<string, unknown> = {}): Promise<Setup> {
  const job = await storedJob({
    transform: "encrypt",
    srcPath: "in",
    dstPath: "out",
    encryptNames: false,
    partSizeMib: 16,
    ...fields,
  });
  expect(job.partSizeMib).toBe(16);
  const run = await newRun(job.id);
  const keys = await getAppKeys(env);
  const mapper = await pathMapper(job, keys.subkeys);
  const ctx: TransferCtx = {
    db: env.DB,
    run,
    job,
    src,
    dst,
    subkeys: keys.subkeys,
    sessionKey: keys.sessionKey,
    mapper,
    dstType: typeOf(dst),
  };
  const scanned = async (rel: string): Promise<RunItem> => {
    const full = joinRel(job.srcPath, rel);
    const listed = (await src.list(parentOf(full))).entries.find((e) => e.path === full);
    expect(listed, rel).toBeDefined();
    await upsertScanned(env.DB, run.id, [{ ...listed!, path: rel }]);
    await env.DB.prepare("UPDATE runs SET bytes_total = bytes_total + ? WHERE id = ?").bind(listed!.size, run.id).run();
    const dstPath = joinRel(job.dstPath, await mapper.toDst(rel));
    expect(await updateItem(env.DB, run.id, rel, { action: "copy", dstPath })).toBe(true);
    return itemOf(run.id, rel);
  };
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

/**
 * The Workflow's batch (`forEachLimit` in src/workflows/transfer-run.ts): `fn` on every item,
 * `limit` at a time, every item tried; returns what each one threw.
 */
async function batch<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<unknown[]> {
  const errors: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return errors;
}

// ------------------------------------------------------------------------- whole runs (mirror)

interface World {
  src: Provider;
  dst: Provider;
  job: Job;
  subkeys: Subkeys;
  sessionKey: CryptoKey;
  mapper: PathMapper;
}

async function world(src: Provider, dst: Provider, fields: Record<string, unknown>): Promise<World> {
  const job = await storedJob({ transform: "plain", srcPath: "in", dstPath: "out", encryptNames: false, ...fields });
  const keys = await getAppKeys(env);
  return { src, dst, job, subkeys: keys.subkeys, sessionKey: keys.sessionKey, mapper: await pathMapper(job, keys.subkeys) };
}

const ctxOf = (w: World, run: Run): TransferCtx => ({
  db: env.DB,
  run,
  job: w.job,
  src: w.src,
  dst: w.dst,
  subkeys: w.subkeys,
  sessionKey: w.sessionKey,
  mapper: w.mapper,
  dstType: typeOf(w.dst),
});

/** `ctx` with its run as stored now (what a Workflow step reads first). */
const fresh = async (ctx: TransferCtx): Promise<TransferCtx> => ({ ...ctx, run: await reload(ctx.run) });

/** One run of the job up to its mirror phase: scan, plan, every copy (whole files). */
async function runOnce(w: World): Promise<TransferCtx> {
  const run = await newRun(w.job.id);
  for (let i = 0; ; i++) {
    if (i > 100) throw new Error("scan did not finish");
    if ((await scanStep(env.DB, run, w.job, w.src, { maxEntries: 2000 })).done) break;
  }
  for (let i = 0; ; i++) {
    if (i > 100) throw new Error("plan did not finish");
    if ((await planStep(env.DB, run, w.job, w.mapper, w.dst, { maxItems: 500 }, w.subkeys, typeOf(w.dst))).done) break;
  }
  const ctx = ctxOf(w, run);
  const { items } = await listItems(env.DB, run.id, { status: "pending", action: "copy", limit: 1000 });
  for (const item of items) expect(await transferWhole(ctx, item), item.path).toMatchObject({ status: "done" });
  return fresh(ctx);
}

async function endRun(ctx: TransferCtx): Promise<void> {
  expect(await setStatus(env.DB, ctx.run.id, "succeeded")).toBe(true);
}

/** check → plan → decide → delete, as the Workflow runs them. */
async function mirrorAll(ctx: TransferCtx): Promise<void> {
  const { next } = await mirrorCheck(await fresh(ctx));
  if (next === "none") return;
  if (next === "plan") {
    let after = 0;
    for (let i = 0; ; i++) {
      if (i > 100) throw new Error("mirror plan did not finish");
      const r = await mirrorPlanStep(ctx, after);
      after = r.after;
      if (r.done) break;
    }
    if (!(await mirrorDecide(ctx)).go) return;
  }
  for (let i = 0; ; i++) {
    if (i > 100) throw new Error("mirror delete did not finish");
    if ((await mirrorDeleteStep(await fresh(ctx), { lastAttempt: false })).done) return;
  }
}

async function deleteItems(runId: string): Promise<Array<{ path: string; status: string; error: string | null }>> {
  const { results } = await env.DB.prepare(
    "SELECT path, status, error FROM run_items WHERE run_id = ? AND action = 'delete' ORDER BY path",
  )
    .bind(runId)
    .all<{ path: string; status: string; error: string | null }>();
  return results;
}

// =============================================================================================

describe("SFTP as destination", { timeout: 120_000 }, () => {
  it("S3 → SFTP, encrypt, whole file: lands through a temp name and a rename, and decrypts to the source bytes", async () => {
    const src = privateS3(label("d1"));
    const dst = await privateSftp("d1");
    const { run, job, ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    const plain = testBytes(3 * MiB + 7, 201);
    await putS3(src, "in/a.bin", plain);
    const item = await scanned("a.bin");
    expect(usesMultipart(job, ctx.dst, item)).toBe(false);
    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);

    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    const temp = dst.abs(await tempPathFor("out/a.bin", run.id));
    const reqs = requests(await dst.log());
    const writes = reqs.filter((e) => e.op === "WRITE");
    expect(writes.length).toBeGreaterThan(0);
    expect(new Set(writes.map((e) => e.path))).toEqual(new Set([temp]));
    expect(renamesIn(reqs).map((e) => [e.op, e.path, e.to])).toEqual([[POSIX_RENAME, temp, dst.abs("out/a.bin")]]);
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size])).toEqual([["out/a.bin", size]]);
    expect(await digest(await decrypted(subkeys, await readAll(dst.provider, "out/a.bin")))).toBe(await digest(plain));
    expect(await getEntry(env.DB, job.id, "a.bin")).toMatchObject({ dstPath: "out/a.bin", dstSize: size });
  });

  it("S3 → SFTP, encrypt, multipart: three parts at the expected offsets, one rename, no temp file left, decrypts", async () => {
    const src = privateS3(label("d2"));
    const dst = await privateSftp("d2");
    const { run, job, ctx, subkeys, scanned, session } = await setup(src.provider, dst.provider);
    const plain = testBytes(BIG, 202);
    const CT = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);
    await putS3(src, "in/big.bin", plain);
    const item = await scanned("big.bin");
    expect(usesMultipart(job, ctx.dst, item)).toBe(true);

    await beginParts(ctx, item);
    expect(await itemOf(run.id, item.path)).toMatchObject({ partsTotal: 3, partsDone: 0 });
    const s = await session(item);
    expect(s.upload).toMatchObject({ kind: "sftp", path: "out/big.bin", partSize: P, totalSize: CT });
    const tmp = String(s.upload.tmp);
    expect(parentOf(tmp)).toBe("out");
    expect(isTempName(basename(tmp))).toBe(true);
    expect(tempFiles(await dst.dump()).map((f) => [f.path, f.size])).toEqual([[tmp, 0]]);

    const firsts: number[] = [];
    const ends: number[] = [];
    for (let k = 0; k < 3; k++) {
      const since = lastSeq(await dst.log());
      expect(await transferPart(ctx, item, k)).toBe("ok");
      const writes = requests(await dst.log(since)).filter((e) => e.op === "WRITE");
      expect(new Set(writes.map((e) => e.path))).toEqual(new Set([dst.abs(tmp)]));
      firsts.push(Math.min(...writes.map((e) => e.offset!)));
      ends.push(Math.max(...writes.map((e) => e.offset! + e.length!)));
    }
    expect(firsts).toEqual([0, P, 2 * P]);
    expect(ends).toEqual([P, 2 * P, CT]);
    expect(renamesIn(await dst.log())).toEqual([]); // nothing replaced before finishParts

    const since = lastSeq(await dst.log());
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: CT });
    expect(renamesIn(await dst.log(since)).map((e) => [e.op, e.path, e.to])).toEqual([
      [POSIX_RENAME, dst.abs(tmp), dst.abs("out/big.bin")],
    ]);
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size])).toEqual([["out/big.bin", CT]]);
    expect(await digest(await decrypted(subkeys, await readAll(dst.provider, "out/big.bin")))).toBe(await digest(plain));
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 0, bytesDone: plain.length });
  });

  it("S3 → SFTP, plain, multipart: byte-identical", async () => {
    const src = privateS3(label("d3"));
    const dst = await privateSftp("d3");
    const { ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain" });
    const plain = testBytes(BIG, 203);
    await putS3(src, "in/p.bin", plain);
    const item = await scanned("p.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toEqual({ status: "done", bytes: plain.length, dstSize: plain.length });
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size, f.sha256])).toEqual([["out/p.bin", plain.length, await sha256Hex(plain)]]);
  });

  it("a part retried under a persisted plan (S3 source, strong validator) rewrites the same range into the same temp file", async () => {
    const src = privateS3(label("d4"));
    const dst = await privateSftp("d4");
    const { run, ctx, subkeys, scanned, session } = await setup(src.provider, dst.provider);
    const plain = testBytes(BIG, 204);
    await putS3(src, "in/r.bin", plain);
    const item = await scanned("r.bin");
    expect(item.validator).not.toBeNull();
    await beginParts(ctx, item);
    const s = await session(item);
    const tmp = String(s.upload.tmp);
    expect(await transferPart(ctx, item, 0)).toBe("ok");

    // Part 2 loses the connection 1 MiB in (its first 32 WRITEs are served).
    await dst.fault({ op: "WRITE", rel: tmp, status: "drop", afterBytes: MiB });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: 1 });

    const since = lastSeq(await dst.log());
    expect(await transferPart(ctx, item, 1)).toBe("ok"); // continued, not "restarted"
    const again = await session(item);
    expect(again.upload).toEqual(s.upload); // the same temp file
    expect(again.plan).toEqual(s.plan); // the same file key and nonce prefix
    const writes = requests(await dst.log(since)).filter((e) => e.op === "WRITE");
    expect(new Set(writes.map((e) => e.path))).toEqual(new Set([dst.abs(tmp)]));
    expect(Math.min(...writes.map((e) => e.offset!))).toBe(P);
    expect(Math.max(...writes.map((e) => e.offset! + e.length!))).toBe(2 * P);

    expect(await transferPart(ctx, item, 2)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await readAll(dst.provider, "out/r.bin");
    const plan = await restoreFilePlan(subkeys, s.plan!);
    expect(await digest(stored)).toBe(await digest(await collect(streamOf(plain).pipeThrough(encryptFile(plan)))));
    expect(await digest(await decrypted(subkeys, stored))).toBe(await digest(plain));
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: plain.length });
  });

  it("a failed item aborts its upload: no temp file is left", async () => {
    const src = privateS3(label("d5"));
    const dst = await privateSftp("d5");
    const { run, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain" });
    await putS3(src, "in/f.bin", testBytes(16 * MiB + 5, 205));
    const item = await scanned("f.bin");
    await beginParts(ctx, item);
    const tmp = String((await session(item)).upload.tmp);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([tmp]);

    await dst.fault({ op: "WRITE", rel: tmp, status: "FAILURE" });
    expect(await transferPart(ctx, item, 0)).toEqual({ failed: providerError("destination", "SftpFailure") });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", sessionSealed: null, partInFlight: null });
    expect((await dst.dump()).files).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1, bytesDone: 0 });
  });

  it("finishParts whose rename landed but was not recorded fails the item UPLOAD_GONE and records no index entry", async () => {
    const src = privateS3(label("d6"));
    const dst = await privateSftp("d6");
    const { run, job, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain" });
    const plain = testBytes(BIG, 206);
    await putS3(src, "in/g.bin", plain);
    const item = await scanned("g.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    const tmp = String((await session(item)).upload.tmp);

    await dst.fault({ op: POSIX_RENAME, rel: tmp, status: "drop" });
    await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 3 });
    // The rename landed and only its answer was lost: the fake never serves a dropped request, so
    // the test makes it land, over the shared port.
    await dst.outside().move(tmp, "out/g.bin");

    expect(await finishParts(ctx, item)).toEqual({ status: "failed", error: UPLOAD_GONE });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: UPLOAD_GONE, sessionSealed: null });
    expect(await getEntry(env.DB, job.id, "g.bin")).toBeNull();
    expect(await reload(run)).toMatchObject({ filesDone: 0, filesFailed: 1 });
    // Nothing lost: the destination holds the complete file; the next run uploads it again.
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/g.bin", await sha256Hex(plain)]]);
  });

  it("cancel and the janitor remove the temp files of unfinished multipart and whole-file items", async () => {
    const src = privateS3(label("d7"));
    const dst = await privateSftp("d7");
    const { run, job, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain" });
    for (const [rel, size, seed] of [
      ["c.bin", 16 * MiB + 5, 271],
      ["m.bin", 16 * MiB + 5, 272],
      ["w.bin", 1000, 273],
    ] as const) {
      await putS3(src, `in/${rel}`, testBytes(size, seed));
    }

    // Cancel: abortParts (what cancelling a run does to every item holding an upload session).
    const c = await scanned("c.bin");
    await beginParts(ctx, c);
    expect(await transferPart(ctx, c, 0)).toBe("ok");
    const tmpC = String((await session(c)).upload.tmp);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([tmpC]);
    await abortParts(ctx, c);
    expect(tempFiles(await dst.dump())).toEqual([]);
    expect(await itemOf(run.id, "c.bin")).toMatchObject({ sessionSealed: null, partsDone: 0 });

    // The janitor: the run dies with a multipart item mid-upload and a claimed whole-file item
    // whose temp file was written.
    const m = await scanned("m.bin");
    await beginParts(ctx, m);
    expect(await transferPart(ctx, m, 0)).toBe("ok");
    const w = await scanned("w.bin");
    expect(await updateItem(env.DB, run.id, "w.bin", { status: "active" })).toBe(true);
    const tempW = await tempPathFor("out/w.bin", run.id);
    await dst.putBytes(tempW, testBytes(1000, 273));
    expect(tempFiles(await dst.dump()).map((f) => f.path).sort()).toEqual(
      [String((await session(m)).upload.tmp), tempW].sort(),
    );
    expect(w.dstPath).toBe("out/w.bin");
    expect(await setStatus(env.DB, run.id, "failed")).toBe(true);

    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 2 });
    expect(tempFiles(await dst.dump())).toEqual([]);
    expect(await itemOf(run.id, "m.bin")).toMatchObject({ sessionSealed: null });
    expect(await itemOf(run.id, "w.bin")).toMatchObject({ status: "pending" });
  });
});

// =============================================================================================

describe("SFTP as source", { timeout: 120_000 }, () => {
  it("SFTP → S3, encrypt, whole and multipart: decrypts to the source bytes", async () => {
    const src = await privateSftp("s1");
    const dst = privateS3(label("s1"));
    const { job, ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    await src.putSeeded("in/small.bin", 2 * MiB + 3, 11);
    await src.putSeeded("in/big.bin", BIG, 12);

    const small = await scanned("small.bin");
    expect(small.validator).toBeNull(); // SFTP: size and mtime only
    expect(usesMultipart(job, ctx.dst, small)).toBe(false);
    expect(await transferWhole(ctx, small)).toMatchObject({ status: "done" });

    const big = await scanned("big.bin");
    expect(usesMultipart(job, ctx.dst, big)).toBe(true);
    await beginParts(ctx, big);
    expect(await allParts(ctx, big)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, big)).toMatchObject({ status: "done" });

    const d = await src.dump();
    for (const rel of ["small.bin", "big.bin"]) {
      const plain = await decrypted(subkeys, await readAll(dst.provider, `out/${rel}`));
      expect(await sha256Hex(plain), rel).toBe(fileAt(d, `in/${rel}`)!.sha256);
    }
  });

  it("SFTP → S3, decrypt of a file this app encrypted: byte-identical", async () => {
    const src = await privateSftp("s2");
    const dst = privateS3(label("s2"));
    const { ctx, subkeys, scanned } = await setup(src.provider, dst.provider, { transform: "decrypt" });
    await src.provider.mkdirs("in");
    const plains: Record<string, Uint8Array> = { "whole.bin": testBytes(3 * MiB + 1, 21), "parts.bin": testBytes(BIG, 22) };
    for (const [rel, plain] of Object.entries(plains)) {
      const plan = await prepareFile(subkeys, { plaintextSize: plain.length });
      const ct = await collect(streamOf(plain).pipeThrough(encryptFile(plan)));
      await src.provider.write(`in/${rel}`, streamOf(ct), ct.length);
    }

    const whole = await scanned("whole.bin");
    expect(await transferWhole(ctx, whole)).toMatchObject({ status: "done" });
    const parts = await scanned("parts.bin");
    expect(usesMultipart(ctx.job, ctx.dst, parts)).toBe(true);
    await beginParts(ctx, parts);
    expect(await allParts(ctx, parts)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, parts)).toMatchObject({ status: "done" });

    for (const [rel, plain] of Object.entries(plains)) {
      expect(await digest(await readAll(dst.provider, `out/${rel}`)), rel).toBe(await digest(plain));
    }
  });

  it("nonce rule: a part retried with part_in_flight set restarts the file — the first upload is aborted, a new plan is made, and the finished object's wrapped file key differs from the first attempt's", async () => {
    const src = await privateSftp("s3");
    const dst = privateS3(label("s3"));
    const { run, ctx, subkeys, scanned, session } = await setup(src.provider, dst.provider);
    await src.putSeeded("in/big.bin", BIG, 31);
    const item = await scanned("big.bin");
    expect(item.validator).toBeNull();

    await beginParts(ctx, item);
    const first = await session(item);
    // The header part 1 of the first attempt went up with (its first 96 bytes).
    const firstHeader = readHeader(fromBase64(first.plan!.header));
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    await dst.fault({ method: "PUT", rel: "out/big.bin", status: 503, count: 1, query: "partNumber=2" });
    await expect(transferPart(ctx, item, 1)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 1, partInFlight: 1 });

    // Part 2 may have sent sealed bytes, and nothing proves the source is the same: start over.
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.upload).not.toEqual(first.upload);
    const secondHeader = readHeader(fromBase64(second.plan!.header));
    expect(hexOf(secondHeader.wrappedFileKey)).not.toBe(hexOf(firstHeader.wrappedFileKey));
    expect(hexOf(secondHeader.noncePrefix)).not.toBe(hexOf(firstHeader.noncePrefix));
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "pending", partsDone: 0, partInFlight: null, partsTotal: 3 });
    expect((await reload(run)).bytesDone).toBe(0);
    const d = await dst.dump<S3Dump>();
    expect(d.uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]); // the first was aborted
    expect(d.uploads[0]!.parts).toEqual([]);

    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await readAll(dst.provider, "out/big.bin");
    const storedHeader = readHeader(stored.subarray(0, HEADER_LENGTH));
    expect(hexOf(storedHeader.wrappedFileKey)).toBe(hexOf(secondHeader.wrappedFileKey));
    expect(hexOf(storedHeader.wrappedFileKey)).not.toBe(hexOf(firstHeader.wrappedFileKey));
    expect(await sha256Hex(await decrypted(subkeys, stored))).toBe(fileAt(await src.dump(), "in/big.bin")!.sha256);
  });

  it("nonce rule: no persisted plan is ever reused for an SFTP source, also when size and mtime are unchanged", async () => {
    const src = await privateSftp("s4");
    const dst = privateS3(label("s4"));
    const { run, ctx, subkeys, scanned, session } = await setup(src.provider, dst.provider);
    await src.putSeeded("in/big.bin", BIG, 41);
    const item = await scanned("big.bin");
    await beginParts(ctx, item);
    const first = await session(item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");

    // The state a crash leaves after part 2 went up but before the DB recorded it.
    const before = await itemOf(run.id, item.path);
    const bytesBefore = (await reload(run)).bytesDone;
    const statBefore = await src.provider.stat("in/big.bin");
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await updateItem(env.DB, run.id, item.path, { sessionSealed: before.sessionSealed, partsDone: 1, partInFlight: 1 })).toBe(true);
    await env.DB.prepare("UPDATE runs SET bytes_done = ? WHERE id = ?").bind(bytesBefore, run.id).run();

    const statNow = await src.provider.stat("in/big.bin");
    expect(statNow).toEqual(statBefore); // the same size and mtime: all SFTP can tell
    expect(statNow).toMatchObject({ size: BIG, validator: null });
    expect(await transferPart(ctx, item, 1)).toBe("restarted");
    const second = await session(item);
    expect(second.plan!.header).not.toBe(first.plan!.header);
    expect((await dst.dump<S3Dump>()).uploads.map((u) => u.uploadId)).toEqual([second.upload.uploadId]);

    expect(await allParts(ctx, item)).toEqual(["ok", "ok", "ok"]);
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    const stored = await readAll(dst.provider, "out/big.bin");
    expect(hexOf(readHeader(stored.subarray(0, HEADER_LENGTH)).noncePrefix)).toBe(
      hexOf(readHeader(fromBase64(second.plan!.header)).noncePrefix),
    );
    expect(await sha256Hex(await decrypted(subkeys, stored))).toBe(fileAt(await src.dump(), "in/big.bin")!.sha256);
    expect(await reload(run)).toMatchObject({ filesDone: 1, bytesDone: BIG });
  });

  it("a source file that grew between the scan and the transfer fails source_changed and writes nothing", async () => {
    const src = await privateSftp("s5");
    const dst = privateS3(label("s5"));
    const { run, ctx, scanned } = await setup(src.provider, dst.provider);
    const mtime = 1_700_000_000;
    await src.putSeeded("in/g.bin", 1000, 51, mtime);
    await src.putSeeded("in/h.bin", BIG, 52, mtime);
    const g = await scanned("g.bin");
    const h = await scanned("h.bin");
    await src.putSeeded("in/g.bin", 1500, 51, mtime);
    await src.putSeeded("in/h.bin", BIG + 1, 52, mtime);

    expect(await transferWhole(ctx, g)).toEqual({ status: "failed", error: SOURCE_CHANGED });
    await beginParts(ctx, h);
    expect(await itemOf(run.id, "h.bin")).toMatchObject({ status: "failed", error: SOURCE_CHANGED, sessionSealed: null });
    expect(await dst.dump<S3Dump>()).toEqual({ objects: [], uploads: [] });
    expect(await reload(run)).toMatchObject({ filesFailed: 2, filesDone: 0 });
  });

  it("a link to a file is copied; a link to a folder, a broken link and a socket are skipped items; nothing fails and the warning counts 3", async () => {
    const src = await privateSftp("s6");
    const dst = privateS3(label("s6"));
    const w = await world(src.provider, dst.provider, { transform: "plain" });
    await src.putSeeded("in/f.txt", 300, 61);
    await src.putSeeded("in/dir/inner.txt", 200, 62);
    await src.putSeeded("elsewhere/x.txt", 100, 63);
    await src.link("in/lf", "in/f.txt");
    await src.link("in/ld", "elsewhere");
    await src.link("in/broken", "in/nothing-here");
    await src.special("in/sock");

    const ctx = await runOnce(w);
    const { items } = await listItems(env.DB, ctx.run.id, { limit: 100 });
    expect(items.map((i) => [i.path, i.action, i.status, i.error]).sort()).toEqual(
      [
        ["broken", "skip", "skipped", SKIPPED_LINK],
        ["dir/inner.txt", "copy", "done", null],
        ["f.txt", "copy", "done", null],
        ["ld", "skip", "skipped", SKIPPED_LINK],
        ["lf", "copy", "done", null],
        ["sock", "skip", "skipped", SKIPPED_LINK],
      ].sort(),
    );
    expect(ctx.run).toMatchObject({ filesDone: 3, filesFailed: 0, filesSkipped: 3, warning: skippedLinksWarning(3) });
    expect(await files(dst.provider)).toEqual(["out/dir/inner.txt", "out/f.txt", "out/lf"]);
    const sha = fileAt(await src.dump(), "in/f.txt")!.sha256;
    expect(await sha256Hex(await readAll(dst.provider, "out/lf"))).toBe(sha);
    expect(await sha256Hex(await readAll(dst.provider, "out/f.txt"))).toBe(sha);
  });
});

// =============================================================================================

describe("connect failures end the run, once (I-1)", { timeout: 120_000 }, () => {
  /** 20 small files on a private S3 source, scanned; the destination is `dst`. */
  async function twentyFiles(dst: Provider) {
    const src = privateS3(label("c"));
    const s = await setup(src.provider, dst, { transform: "plain" });
    const items: RunItem[] = [];
    for (let i = 0; i < 20; i++) {
      const rel = `f${String(i).padStart(2, "0")}.bin`;
      await src.put(`in/${rel}`, 100 + i);
      items.push(await s.scanned(rel));
    }
    return { ...s, items };
  }

  async function nothingFailed(run: Run): Promise<void> {
    const { items } = await listItems(env.DB, run.id, { limit: 100 });
    expect(items).toHaveLength(20);
    expect(items.filter((i) => i.status !== "pending")).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 0, filesDone: 0 });
  }

  it("a wrong pin on the destination: a batch of 20 small files throws HostKeyMismatch out of the step; the fake's log shows exactly one connect and no login; no item is failed", async () => {
    const dst = await privateSftp("c1");
    const bad = await dst.another({ hostKeySha256: WRONG_PIN });
    const { run, ctx, items } = await twentyFiles(bad.provider);

    const errors = await batch(items, 3, (item) => transferWhole(ctx, item));
    expect(errors).toHaveLength(20); // every item rethrew it: none recorded a failure
    for (const e of errors) {
      expect(isConnectFatal(e)).toBe(true);
      expect((e as ProviderError).code).toBe("HostKeyMismatch");
    }
    await closeProviders(bad.provider);
    const entries = await waitFor(() => bad.log(), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);
    await nothingFailed(run);
    expect((await dst.dump()).files).toEqual([]);
  });

  it("a wrong password on the destination: the same with AuthFailed; exactly one connect and one login attempt", async () => {
    const dst = await privateSftp("c2");
    const bad = await dst.another({ password: "wrong-password" });
    const { run, ctx, items } = await twentyFiles(bad.provider);

    const errors = await batch(items, 3, (item) => transferWhole(ctx, item));
    expect(errors).toHaveLength(20);
    for (const e of errors) {
      expect(e).toBeInstanceOf(AuthExpired);
      expect(isConnectFatal(e)).toBe(true);
      expect((e as ProviderError).code).toBe("AuthFailed");
    }
    await closeProviders(bad.provider);
    const entries = await waitFor(() => bad.log(), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual(["auth:password:fail"]);
    await nothingFailed(run);
    expect((await dst.dump()).files).toEqual([]);
  });

  it("a wrong pin on the source during a multipart item: thrown from transferPart, the session untouched, one connect", async () => {
    const src = await privateSftp("c3");
    const dst = privateS3(label("c3"));
    const { run, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain" });
    await src.putSeeded("in/big.bin", 16 * MiB + 5, 71);
    const item = await scanned("big.bin");
    await beginParts(ctx, item);
    expect(await transferPart(ctx, item, 0)).toBe("ok");
    const before = await itemOf(run.id, item.path);
    const runBefore = await reload(run);

    const bad = await src.another({ hostKeySha256: WRONG_PIN });
    const err = await rejectionOf(transferPart({ ...ctx, src: bad.provider }, item, 1));
    expect(isConnectFatal(err)).toBe(true);
    expect((err as ProviderError).code).toBe("HostKeyMismatch");
    expect(await itemOf(run.id, item.path)).toEqual(before); // session, parts and flag untouched
    expect(await reload(run)).toMatchObject({ bytesDone: runBefore.bytesDone, filesFailed: 0 });
    const d = await dst.dump<S3Dump>();
    expect(d.uploads).toHaveLength(1); // not aborted
    expect(d.uploads[0]!.parts.map((p) => p.partNumber)).toEqual([1]);
    await closeProviders(bad.provider);
    const entries = await waitFor(() => bad.log(), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);

    // With the right key the item goes on where it stopped.
    expect(await transferPart(ctx, item, 1)).toBe("ok");
    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
  });
});

// =============================================================================================

describe("SFTP → SFTP", { timeout: 120_000 }, () => {
  it("two SFTP remotes: a step holds two connections and both are closed afterwards", async () => {
    const src = await privateSftp("x-src");
    const dst = await privateSftp("x-dst");
    const { ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    await src.putSeeded("in/a.bin", 3 * MiB + 1, 81);
    const item = await scanned("a.bin");
    await closeProviders(src.provider); // the listing above was not part of the step
    await waitFor(() => src.stats(), (s) => s.openConnections === 0, "the listing's connection to close");

    const during = await withProviderScope(async () => {
      track(ctx.src, ctx.dst);
      const out = await transferWhole(ctx, item);
      return { out, src: await src.stats(), dst: await dst.stats() };
    });
    expect(during.out).toMatchObject({ status: "done" });
    expect(during.src.openConnections).toBe(1);
    expect(during.dst.openConnections).toBe(1);
    await waitFor(
      async () => [await src.stats(), await dst.stats()] as const,
      ([a, b]) => a.openConnections === 0 && b.openConnections === 0,
      "both connections to close when the step's scope ends",
    );
    const plain = await decrypted(subkeys, await readAll(dst.outside(), "out/a.bin"));
    expect(await sha256Hex(plain)).toBe(fileAt(await src.dump(), "in/a.bin")!.sha256);
  });
});

// =============================================================================================

describe("previous versions on SFTP", { timeout: 120_000 }, () => {
  const OLD = testBytes(1000, 91);
  const NEW = testBytes(1200, 92);
  const STRANGER = testBytes(777, 93);

  /** A plain job keeping 1 version, "out/a.bin" holding OLD at the destination and NEW at the source. */
  async function replacing(name: string, opts: { server?: "main" | "plain"; keepVersions?: number } = {}) {
    const src = privateS3(label(name));
    const dst = await privateSftp(name, { server: opts.server ?? "main" });
    const s = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: opts.keepVersions ?? 1 });
    await dst.putBytes("out/a.bin", OLD);
    await putS3(src, "in/a.bin", NEW);
    const item = await s.scanned("a.bin");
    const vp = versionPathFor(s.job, "out/a.bin", s.run.createdAt);
    const temp = await tempPathFor("out/a.bin", s.run.id);
    return { ...s, src, dst, item, vp, temp };
  }

  it("whole file: the old file is moved to .ecs-versions/<path>/<stamp> before the rename, and is byte-identical to what was there", async () => {
    const { job, ctx, dst, item, vp, temp } = await replacing("v1");
    expect(vp).toMatch(/^out\/\.ecs-versions\/a\.bin\/\d{8}T\d{9}Z$/);
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    expect(renamesIn(await dst.log()).map((e) => [e.op, e.path, e.to])).toEqual([
      [POSIX_RENAME, dst.abs("out/a.bin"), dst.abs(vp)],
      [POSIX_RENAME, dst.abs(temp), dst.abs("out/a.bin")],
    ]);
    const d = await dst.dump();
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
    expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(NEW));
    expect(tempFiles(d)).toEqual([]);
    expect((await listVersions(env.DB, job.id, "a.bin")).map((v) => [v.versionPath, v.size, v.reason])).toEqual([
      [vp, OLD.length, "replaced"],
    ]);
  });

  it("multipart: the old file is moved aside right before finishUpload; a failed upload costs no version", async () => {
    const src = privateS3(label("v2"));
    const dst = await privateSftp("v2");
    const { run, job, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: 1 });
    const plain = testBytes(BIG, 94);
    const old2 = testBytes(4000, 95);
    await dst.putBytes("out/big.bin", OLD);
    await dst.putBytes("out/b2.bin", old2);
    await putS3(src, "in/big.bin", plain);
    await putS3(src, "in/b2.bin", testBytes(16 * MiB + 5, 96));

    const big = await scanned("big.bin");
    await beginParts(ctx, big);
    const tmp = String((await session(big)).upload.tmp);
    expect(await allParts(ctx, big)).toEqual(["ok", "ok", "ok"]);
    expect(renamesIn(await dst.log())).toEqual([]); // the old file stays in place while the parts go up
    expect(fileAt(await dst.dump(), "out/big.bin")?.sha256).toBe(await sha256Hex(OLD));
    const since = lastSeq(await dst.log());
    expect(await finishParts(ctx, big)).toMatchObject({ status: "done" });
    const vp = versionPathFor(job, "out/big.bin", run.createdAt);
    const finishing = requests(await dst.log(since));
    expect(renamesIn(finishing).map((e) => [e.path, e.to])).toEqual([
      [dst.abs("out/big.bin"), dst.abs(vp)],
      [dst.abs(tmp), dst.abs("out/big.bin")],
    ]);
    let d = await dst.dump();
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
    expect(fileAt(d, "out/big.bin")?.sha256).toBe(await sha256Hex(plain));

    // A failed upload costs no version: the old file is never moved.
    const b2 = await scanned("b2.bin");
    await beginParts(ctx, b2);
    await dst.fault({ op: "WRITE", rel: String((await session(b2)).upload.tmp), status: "FAILURE" });
    expect(await transferPart(ctx, b2, 0)).toEqual({ failed: providerError("destination", "SftpFailure") });
    expect(await listVersions(env.DB, job.id, "b2.bin")).toEqual([]);
    d = await dst.dump();
    expect(fileAt(d, "out/b2.bin")?.sha256).toBe(await sha256Hex(old2));
    expect(versionFiles(d)).toEqual([vp]);
    expect(tempFiles(d)).toEqual([]);
  });

  it("a version is a rename: the fake's log shows no READ of the old file and no WRITE to the version path", async () => {
    const { ctx, dst, item, vp } = await replacing("v3");
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    const reqs = requests(await dst.log());
    const versions = dst.abs("out/.ecs-versions");
    expect(reqs.filter((e) => e.op === "READ")).toEqual([]);
    expect(reqs.filter((e) => e.path === dst.abs("out/a.bin") && e.op === "OPEN")).toEqual([]);
    expect(reqs.filter((e) => (e.op === "OPEN" || e.op === "WRITE") && e.path!.startsWith(`${versions}/`))).toEqual([]);
    expect(renamesIn(reqs).filter((e) => e.to === dst.abs(vp)).map((e) => e.path)).toEqual([dst.abs("out/a.bin")]);
    expect(fileAt(await dst.dump(), vp)?.sha256).toBe(await sha256Hex(OLD));
  });

  it("a version name already taken is never overwritten: the item fails and the destination file is untouched", async () => {
    const { run, job, ctx, dst, item, vp } = await replacing("v4");
    await dst.putBytes(vp, STRANGER);
    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: VERSION_PATH_TAKEN });
    const d = await dst.dump();
    expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(OLD));
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(STRANGER));
    expect(tempFiles(d)).toEqual([]);
    expect(renamesIn(await dst.log())).toEqual([]);
    expect(await listVersions(env.DB, job.id, "a.bin")).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesFailed: 1 });
  });

  it("a retried step after the move-aside does not make a version of the new file", async () => {
    const { run, job, ctx, dst, item, vp, temp } = await replacing("v5");
    // The final rename loses the connection after the old file was moved aside.
    await dst.fault({ op: POSIX_RENAME, rel: temp, status: "drop" });
    await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(Transient);
    let d = await dst.dump();
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD)); // the old copy is the version now
    expect(fileAt(d, "out/a.bin")).toBeUndefined();
    expect(tempFiles(d)).toEqual([]);
    expect(await itemOf(run.id, "a.bin")).toMatchObject({ status: "pending" });

    // The step's retry.
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    d = await dst.dump();
    expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(NEW));
    expect(versionFiles(d)).toEqual([vp]);
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
    expect(await listVersions(env.DB, job.id, "a.bin")).toHaveLength(1);
  });

  /** Version rows and files for "a.txt" (a folder at the oldest version path), all but the newest expired. */
  async function versionsToPrune(name: string) {
    const src = privateS3(label(name));
    const dst = await privateSftp(name);
    const s = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: 1 });
    const paths = [1_000, 2_000, 3_000, 4_000].map((t) => versionPathFor(s.job, "out/a.txt", t));
    await dst.putBytes(`${paths[0]!}/inside.txt`, OLD); // a folder where a version should be
    for (const p of paths.slice(1)) await dst.putBytes(p, OLD);
    for (const [i, p] of paths.entries()) {
      await insertVersionStmt(env.DB, {
        jobId: s.job.id,
        path: "a.txt",
        dstPath: "out/a.txt",
        versionPath: p,
        size: OLD.length,
        validator: null,
        reason: "replaced",
        createdAt: (i + 1) * 1_000,
        runId: crypto.randomUUID(),
      }).run();
    }
    expect(await markVersions(s.ctx, Date.now())).toEqual({ pending: true });
    return { ...s, dst, paths };
  }

  it("pruning deletes only expired version files and never a folder", async () => {
    const { job, ctx, dst, paths } = await versionsToPrune("v6");
    expect(await pruneVersions(ctx, 0)).toMatchObject({ more: false, deleted: 2 });
    expect((await listVersions(env.DB, job.id, "a.txt")).map((v) => [v.versionPath, v.expired])).toEqual([
      [paths[3], false],
      [paths[0], true],
    ]);
    const d = await dst.dump();
    expect(versionFiles(d).sort()).toEqual([`${paths[0]!}/inside.txt`, paths[3]!].sort());
    expect(d.dirs).toContain(paths[0]);
    const removed = requests(await dst.log()).filter((e) => e.op === "REMOVE" || e.op === "RMDIR");
    expect(removed.map((e) => e.path).sort()).toEqual([dst.abs(paths[1]!), dst.abs(paths[2]!)].sort());
  });

  it("(Task 4 carry-over, fixed) a changed host key while pruning is rethrown after one connect: nothing is deleted or forgotten", async () => {
    const { job, ctx, dst, paths } = await versionsToPrune("v6b");
    const bad = await dst.another({ hostKeySha256: WRONG_PIN });
    const err = await rejectionOf(pruneVersions({ ...ctx, dst: bad.provider }, 0));
    expect(isConnectFatal(err)).toBe(true);
    expect((err as ProviderError).code).toBe("HostKeyMismatch");
    expect(await listVersions(env.DB, job.id, "a.txt")).toHaveLength(4);
    expect(versionFiles(await dst.dump()).sort()).toEqual([`${paths[0]!}/inside.txt`, ...paths.slice(1)].sort());
    await closeProviders(bad.provider);
    const entries = await waitFor(() => bad.log(), (l) => ops(l).includes("close"), "the refused connection to close");
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(1);
    expect(ops(entries).filter((op) => op.startsWith("auth:"))).toEqual([]);
  });

  it("on the plain server (no posix-rename) the version move and the final rename are each one RENAME: the old file was moved aside first, so no rename-aside is needed", async () => {
    const { ctx, dst, item, vp, temp } = await replacing("v7", { server: "plain" });
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    const reqs = requests(await dst.log());
    expect(renamesIn(reqs).map((e) => [e.op, e.path, e.to])).toEqual([
      ["RENAME", dst.abs("out/a.bin"), dst.abs(vp)],
      ["RENAME", dst.abs(temp), dst.abs("out/a.bin")],
    ]);
    expect(reqs.filter((e) => e.op === "REMOVE")).toEqual([]);
    const d = await dst.dump();
    expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(NEW));
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
    expect(tempFiles(d)).toEqual([]);
  });

  it("on the plain server with versions off, replacing a file uses rename-aside and leaves no aside file behind", async () => {
    const { ctx, dst, item, temp } = await replacing("v8", { server: "plain", keepVersions: 0 });
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    const reqs = requests(await dst.log());
    const renames = renamesIn(reqs);
    const target = dst.abs("out/a.bin");
    const aside = renames[1]?.to ?? "";
    expect(renames.map((e) => [e.op, e.path, e.to])).toEqual([
      ["RENAME", dst.abs(temp), target], // FAILURE: the target exists
      ["RENAME", target, aside],
      ["RENAME", dst.abs(temp), target],
    ]);
    expect(isTempName(basename(aside))).toBe(true);
    expect(aside).not.toBe(dst.abs(temp));
    expect(reqs.filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([aside]);
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/a.bin", await sha256Hex(NEW)]]);
  });
});

// =============================================================================================

describe("the rename-aside put-back seen from the engine (ruling I-1, plain server)", { timeout: 120_000 }, () => {
  const OLD = testBytes(1000, 101);
  const NEW = testBytes(1200, 102);

  it("whole file: a connection lost between the two renames puts the old file back; the engine deletes only its own temp, and the step's retry replaces the file", async () => {
    const src = privateS3(label("i1"));
    const dst = await privateSftp("i1", { server: "plain" });
    const { run, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain" });
    await dst.putBytes("out/a.bin", OLD);
    await putS3(src, "in/a.bin", NEW);
    const item = await scanned("a.bin");
    const temp = await tempPathFor("out/a.bin", run.id);
    // The first RENAME of the temp answers FAILURE (as the server would: the target exists); the
    // second one, after the old file went aside, loses the connection.
    await dst.fault({ op: "RENAME", rel: temp, status: "FAILURE" });
    await dst.fault({ op: "RENAME", rel: temp, status: "drop" });

    await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(Transient);
    let d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/a.bin", await sha256Hex(OLD)]]); // put back, no aside, no temp
    const entries = await dst.log();
    expect(ops(entries).filter((op) => op === "connect")).toHaveLength(2);
    const renames = renamesIn(entries);
    const aside = renames[1]!.to!;
    expect(renames.map((e) => [e.path, e.to])).toEqual([
      [dst.abs(temp), dst.abs("out/a.bin")],
      [dst.abs("out/a.bin"), aside],
      [dst.abs(temp), dst.abs("out/a.bin")],
      [aside, dst.abs("out/a.bin")], // the put-back, on the second connection
    ]);
    // The engine's cleanup removed its own temp name (the new bytes, which the source still has),
    // never the aside.
    expect(requests(entries).filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([dst.abs(temp)]);
    expect(await itemOf(run.id, "a.bin")).toMatchObject({ status: "pending" });

    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/a.bin", await sha256Hex(NEW)]]);
  });

  it("whole file: when the put-back cannot reach the server, the old file waits under the aside name and the step's retry still fills the target", async () => {
    const src = privateS3(label("i2"));
    const dst = await privateSftp("i2", { server: "plain" });
    // One connect attempt per dial, so one dropped connect makes the put-back give up.
    const peer = await dst.another({}, { sleep: async () => {}, attempts: 1 });
    const { run, ctx, scanned } = await setup(src.provider, peer.provider, { transform: "plain" });
    await dst.putBytes("out/a.bin", OLD);
    await putS3(src, "in/a.bin", NEW);
    const item = await scanned("a.bin");
    const temp = await tempPathFor("out/a.bin", run.id);
    expect(await peer.provider.stat("out/a.bin")).toMatchObject({ size: OLD.length }); // connected
    await peer.fault({ op: "RENAME", rel: temp, status: "FAILURE" });
    await peer.fault({ op: "RENAME", rel: temp, status: "drop" });
    await peer.connectFault("drop", 1);

    await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(Transient);
    let d = await dst.dump();
    expect(fileAt(d, "out/a.bin")).toBeUndefined(); // empty for now…
    const asides = tempFiles(d);
    expect(asides.map((f) => f.sha256)).toEqual([await sha256Hex(OLD)]); // …the old copy is aside, not lost
    expect(asides[0]!.path).not.toBe(temp);

    // The step's retry: the target is free, one RENAME lands the new file.
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    d = await dst.dump();
    expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(NEW));
    expect(tempFiles(d).map((f) => [f.path, f.sha256])).toEqual([[asides[0]!.path, await sha256Hex(OLD)]]); // the documented leftover
  });

  it("multipart: a connection lost between the two renames of finishUpload puts the old file back; the session and its temp file are kept, and the retry finishes", async () => {
    const src = privateS3(label("i3"));
    const dst = await privateSftp("i3", { server: "plain" });
    const { run, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain" });
    const plain = testBytes(16 * MiB + 5, 103);
    await dst.putBytes("out/m.bin", OLD);
    await putS3(src, "in/m.bin", plain);
    const item = await scanned("m.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    const tmp = String((await session(item)).upload.tmp);
    const sealed = (await itemOf(run.id, "m.bin")).sessionSealed;
    await dst.fault({ op: "RENAME", rel: tmp, status: "FAILURE" });
    await dst.fault({ op: "RENAME", rel: tmp, status: "drop" });

    await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, "m.bin")).toMatchObject({ status: "pending", sessionSealed: sealed, partsDone: 2 });
    let d = await dst.dump();
    expect(fileAt(d, "out/m.bin")?.sha256).toBe(await sha256Hex(OLD));
    expect(tempFiles(d).map((f) => [f.path, f.sha256])).toEqual([[tmp, await sha256Hex(plain)]]); // only the upload's own

    expect(await finishParts(ctx, item)).toMatchObject({ status: "done" });
    d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/m.bin", await sha256Hex(plain)]]);
  });

  it("(Task 7 carry-over) a lost finishUpload answer with versions on: the retry moves nothing into versions, fails UPLOAD_GONE, and the target holds the complete new file", async () => {
    const src = privateS3(label("i4"));
    const dst = await privateSftp("i4");
    const { run, job, ctx, scanned, session } = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: 1 });
    const plain = testBytes(16 * MiB + 5, 104);
    await dst.putBytes("out/l.bin", OLD);
    await putS3(src, "in/l.bin", plain);
    const item = await scanned("l.bin");
    await beginParts(ctx, item);
    expect(await allParts(ctx, item)).toEqual(["ok", "ok"]);
    const tmp = String((await session(item)).upload.tmp);
    const vp = versionPathFor(job, "out/l.bin", run.createdAt);

    await dst.fault({ op: POSIX_RENAME, rel: tmp, status: "drop" });
    await expect(finishParts(ctx, item)).rejects.toBeInstanceOf(Transient);
    // The first attempt kept the old file as this run's version, then lost the rename's answer…
    expect((await listVersions(env.DB, job.id, "l.bin")).map((v) => v.versionPath)).toEqual([vp]);
    // …and the rename did land (made to land by the test: the fake never serves a dropped request).
    await dst.outside().move(tmp, "out/l.bin");

    const since = lastSeq(await dst.log());
    expect(await finishParts(ctx, item)).toEqual({ status: "failed", error: UPLOAD_GONE });
    // keepReplaced answered "already" (this run's version row): the landed file was not moved.
    expect(renamesIn(await dst.log(since))).toEqual([]);
    const d = await dst.dump();
    expect(fileAt(d, "out/l.bin")?.sha256).toBe(await sha256Hex(plain)); // not empty
    expect(versionFiles(d)).toEqual([vp]);
    expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
    expect(tempFiles(d)).toEqual([]);
    expect(await listVersions(env.DB, job.id, "l.bin")).toHaveLength(1);
    expect(await getEntry(env.DB, job.id, "l.bin")).toBeNull(); // the next run uploads it again
    expect(await itemOf(run.id, "l.bin")).toMatchObject({ status: "failed", error: UPLOAD_GONE, sessionSealed: null });
    expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 0 });
  });
});

// =============================================================================================

describe("mirror on SFTP", { timeout: 120_000 }, () => {
  it("encrypted names: a file removed at the source is deleted at the destination; with versions on it is moved to .ecs-versions", async () => {
    for (const keepVersions of [0, 1]) {
      const src = privateS3(label("m1"));
      const dst = await privateSftp(`m1-${keepVersions}`);
      const w = await world(src.provider, dst.provider, { transform: "encrypt", encryptNames: true, mirror: true, keepVersions });
      for (const [rel, size] of [["a", 10], ["b", 20], ["c", 30]] as const) await src.put(`in/${rel}`, size);
      await endRun(await runOnce(w));
      const entryB = await getEntry(env.DB, w.job.id, "b");
      expect(entryB).not.toBeNull();
      const dstB = entryB!.dstPath;
      expect(dstB).not.toBe("out/b"); // an encrypted name
      const copyB = fileAt(await dst.dump(), dstB);
      expect(copyB, String(keepVersions)).toBeDefined();

      await src.remove("in/b");
      const ctx = await runOnce(w);
      const since = lastSeq(await dst.log());
      await mirrorAll(ctx);
      expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0, mirrorState: "go" });
      expect(await getEntry(env.DB, w.job.id, "b")).toBeNull();
      const d = await dst.dump();
      expect(fileAt(d, dstB)).toBeUndefined();
      const reqs = requests(await dst.log(since));
      if (keepVersions === 0) {
        expect(reqs.filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([dst.abs(dstB)]);
        expect(versionFiles(d)).toEqual([]);
        expect(await listVersions(env.DB, w.job.id, "b")).toEqual([]);
      } else {
        const vp = versionPathFor(w.job, dstB, ctx.run.createdAt);
        expect(fileAt(d, vp)?.sha256).toBe(copyB!.sha256);
        expect(renamesIn(reqs).map((e) => [e.path, e.to])).toEqual([[dst.abs(dstB), dst.abs(vp)]]);
        expect(reqs.filter((e) => e.op === "REMOVE")).toEqual([]); // moved, so nothing to delete after it
        expect((await listVersions(env.DB, w.job.id, "b")).map((v) => [v.versionPath, v.reason])).toEqual([[vp, "deleted"]]);
      }
      expect(d.files.filter((f) => !f.path.includes("/.ecs-versions/"))).toHaveLength(2); // a and c
    }
  });

  it("plaintext names: the engine skips deletions with the case-sensitivity warning (defence in depth behind the API's refusal)", async () => {
    const src = privateS3(label("m2"));
    const dst = await privateSftp("m2");
    const w = await world(src.provider, dst.provider, { transform: "plain", mirror: true });
    for (const [rel, size] of [["a", 10], ["b", 20], ["c", 30]] as const) await src.put(`in/${rel}`, size);
    await endRun(await runOnce(w));
    await src.remove("in/b");
    const ctx = await runOnce(w);
    expect(await mirrorCheck(await fresh(ctx))).toEqual({ next: "none" });
    expect(await reload(ctx.run)).toMatchObject({
      mirrorState: "skipped:plain_names",
      warning: MIRROR_WARNINGS.plain_names,
      filesDeleted: 0,
    });
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(fileAt(await dst.dump(), "out/b")).toBeDefined();
    expect(await getEntry(env.DB, w.job.id, "b")).not.toBeNull();
  });

  it("a destination file whose size differs from the index is not deleted", async () => {
    const src = privateS3(label("m3"));
    const dst = await privateSftp("m3");
    const w = await world(src.provider, dst.provider, { transform: "encrypt", encryptNames: true, mirror: true });
    for (const [rel, size] of [["a", 10], ["b", 20], ["c", 30]] as const) await src.put(`in/${rel}`, size);
    await endRun(await runOnce(w));
    const dstB = (await getEntry(env.DB, w.job.id, "b"))!.dstPath;
    const other = testBytes(7, 111);
    await dst.putBytes(dstB, other); // not the copy this job made
    await src.remove("in/b");
    const ctx = await runOnce(w);
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([{ path: "b", status: "failed", error: NOT_DELETED_CHANGED }]);
    expect(fileAt(await dst.dump(), dstB)?.sha256).toBe(await sha256Hex(other));
    expect(await getEntry(env.DB, w.job.id, "b")).not.toBeNull();
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: 1 });
  });

  it("SFTP source: a backed-up file replaced by a link to a folder is skipped, and mirror does not delete its copy", async () => {
    const src = await privateSftp("m4");
    const dst = privateS3(label("m4"));
    const w = await world(src.provider, dst.provider, { transform: "plain", mirror: true });
    await src.putSeeded("in/a", 10, 1);
    await src.putSeeded("in/b", 20, 2);
    await src.putSeeded("in/c", 30, 3);
    await src.putSeeded("elsewhere/z", 5, 4);
    await endRun(await runOnce(w));
    const entryB = await getEntry(env.DB, w.job.id, "b");
    expect(entryB).not.toBeNull();

    await src.link("in/b", "elsewhere"); // replaces the file
    const ctx = await runOnce(w);
    expect(await itemOf(ctx.run.id, "b")).toMatchObject({ action: "skip", status: "skipped", error: SKIPPED_LINK });
    expect(ctx.run).toMatchObject({ filesFailed: 0, warning: skippedLinksWarning(1) });
    await mirrorAll(ctx);
    expect(await deleteItems(ctx.run.id)).toEqual([]);
    expect(await getEntry(env.DB, w.job.id, "b")).toEqual(entryB);
    expect(await files(dst.provider)).toEqual(["out/a", "out/b", "out/c"]);
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 0, filesFailed: 0 });
  });

  it("SFTP source, include glob **/*.jpg: a folder that became a folder link, a file that became a broken link and one that became a socket are skipped and counted; mirror deletes only the file really gone", async () => {
    const src = await privateSftp("m5");
    const dst = privateS3(label("m5"));
    const w = await world(src.provider, dst.provider, { transform: "plain", mirror: true, includeGlob: "**/*.jpg" });
    const names = ["photos/a.jpg", "photos/deep/b.jpg", "x.jpg", "y.jpg", "k.jpg", "m.jpg", "z.jpg", "gone.jpg"];
    for (const [i, rel] of names.entries()) await src.putSeeded(`in/${rel}`, 10 + i, 20 + i);
    await src.putSeeded("elsewhere/p.jpg", 5, 40);
    await endRun(await runOnce(w));
    expect((await files(dst.provider)).length).toBe(names.length);

    await src.remove("in/photos");
    await src.link("in/photos", "elsewhere"); // its name does not match the glob
    await src.link("in/x.jpg", "in/nothing-here"); // broken
    await src.special("in/y.jpg");
    await src.remove("in/gone.jpg");
    const ctx = await runOnce(w);
    const { items } = await listItems(env.DB, ctx.run.id, { limit: 100 });
    expect(items.filter((i) => i.error === SKIPPED_LINK).map((i) => [i.path, i.status]).sort()).toEqual(
      [
        ["photos", "skipped"],
        ["x.jpg", "skipped"],
        ["y.jpg", "skipped"],
      ].sort(),
    );
    expect(ctx.run).toMatchObject({ filesFailed: 0, warning: skippedLinksWarning(3) });

    await mirrorAll(ctx);
    expect((await deleteItems(ctx.run.id)).map((i) => [i.path, i.status])).toEqual([["gone.jpg", "done"]]);
    expect(await files(dst.provider)).toEqual(
      ["out/k.jpg", "out/m.jpg", "out/photos/a.jpg", "out/photos/deep/b.jpg", "out/x.jpg", "out/y.jpg", "out/z.jpg"].sort(),
    );
    for (const rel of ["photos/a.jpg", "photos/deep/b.jpg", "x.jpg", "y.jpg"]) {
      expect(await getEntry(env.DB, w.job.id, rel), rel).not.toBeNull();
    }
    expect(await reload(ctx.run)).toMatchObject({ filesDeleted: 1, filesFailed: 0, mirrorState: "go" });
  });
});

// =============================================================================================

describe("an SFTP destination set to whole files only (plan 2026-12-04, SFTP big files, Task 3)", { timeout: 120_000 }, () => {
  /** The test seam's whole-file limit (`maxWholeBytes`). */
  const LIMIT = 3 * MiB;
  const REFUSED = overSingleUpload("3 MiB");
  const CLAIM = "0a1b2c3d";

  /** A remote with the option on and the seam's limit, on a fake root that takes a file only in one go. */
  async function wholeDst(name: string, server: "main" | "plain" = "main") {
    const dst = await privateSftp(name, { server, config: { wholeFiles: true }, deps: { maxWholeBytes: LIMIT } });
    await dst.options({ wholeFilesOnly: true });
    expect(dst.provider.capabilities).toMatchObject({ multipartUpload: false, maxSingleUpload: LIMIT });
    return dst;
  }

  /** `plain` sealed by this app (`chunkSize`: 1 MiB unless given). */
  async function sealed(subkeys: Subkeys, plain: Uint8Array, chunkSize = DEFAULT_CHUNK_SIZE): Promise<Uint8Array> {
    const plan = await prepareFile(subkeys, { plaintextSize: plain.length, chunkSize });
    return collect(streamOf(plain).pipeThrough(encryptFile(plan)));
  }

  /**
   * `src` recording every method called on it and counting the cancels of the streams its `read`
   * returned. It has no `readWithEntry` (so the engine stats, then reads); with `adopt`, every
   * entry its `stat` answers is flagged `sizeMayDiffer` (a size settled only when the file is read,
   * as an exported Google document's: Plan 3C D19).
   */
  function observed(src: Provider, opts: { adopt?: boolean } = {}) {
    const out = { provider: src, calls: [] as string[], cancels: 0 };
    out.provider = new Proxy(src, {
      get(target, key) {
        if (key === "readWithEntry") return undefined;
        const v = Reflect.get(target, key) as unknown;
        if (typeof v !== "function") return v;
        if (key === "read") {
          return async (...args: Parameters<Provider["read"]>) => {
            out.calls.push("read");
            const reader = (await target.read(...args)).getReader();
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
          };
        }
        if (key === "stat" && opts.adopt === true) {
          return async (path: string) => {
            out.calls.push("stat");
            const e = await target.stat(path);
            return e === null ? null : { ...e, sizeMayDiffer: true as const };
          };
        }
        return (...args: unknown[]) => {
          out.calls.push(String(key));
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return out;
  }

  it("a file over the job's part size goes whole: one write into a claim-named temp from its first byte, one rename, and it decrypts", async () => {
    const src = privateS3(label("w1"));
    const dst = await wholeDst("w1");
    const { run, ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    const plain = testBytes(2 * MiB + 5, 301);
    await putS3(src, "in/a.bin", plain);
    const item = await scanned("a.bin");
    // A part size of 1 MiB, in memory (the jobs table holds 16 to 1024): with the option off the
    // same file would go in parts.
    const job = { ...ctx.job, partSizeMib: 1 };
    expect(usesMultipart(job, ctx.dst, item)).toBe(false);
    expect(usesMultipart(job, { capabilities: { ...ctx.dst.capabilities, multipartUpload: true } } as Provider, item)).toBe(true);
    await env.DB.prepare("UPDATE run_items SET status = 'active', claim = ? WHERE run_id = ? AND path = ?")
      .bind(CLAIM, run.id, item.path)
      .run();
    const size = ciphertextSize(plain.length, DEFAULT_CHUNK_SIZE);

    expect(await transferWhole({ ...ctx, job, claim: CLAIM }, item)).toEqual({ status: "done", bytes: plain.length, dstSize: size });
    const temp = dst.abs(await tempPathFor("out/a.bin", run.id, CLAIM));
    expect(temp).not.toBe(dst.abs(await tempPathFor("out/a.bin", run.id))); // the claim is in the name
    const reqs = requests(await dst.log());
    expect(reqs.filter((e) => e.op === "OPEN").map((e) => e.path)).toEqual([temp]);
    const writes = reqs.filter((e) => e.op === "WRITE");
    expect(new Set(writes.map((e) => e.path))).toEqual(new Set([temp]));
    let next = 0;
    for (const w of writes) {
      expect(w.offset).toBe(next);
      next += w.length ?? 0;
    }
    expect(next).toBe(size);
    expect(renamesIn(reqs).map((e) => [e.op, e.path, e.to])).toEqual([[POSIX_RENAME, temp, dst.abs("out/a.bin")]]);
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size])).toEqual([["out/a.bin", size]]);
    expect(await digest(await decrypted(subkeys, await readAll(dst.provider, "out/a.bin")))).toBe(await digest(plain));
  });

  it("plain: a file of exactly the limit is copied; one byte more is refused", async () => {
    const src = privateS3(label("w2"));
    const dst = await wholeDst("w2");
    const { run, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain" });
    const fits = testBytes(LIMIT, 302);
    await putS3(src, "in/fits.bin", fits);
    await putS3(src, "in/over.bin", testBytes(LIMIT + 1, 303));

    expect(await transferWhole(ctx, await scanned("fits.bin"))).toEqual({ status: "done", bytes: LIMIT, dstSize: LIMIT });
    expect(await transferWhole(ctx, await scanned("over.bin"))).toEqual({ status: "failed", error: REFUSED });
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size, f.sha256])).toEqual([["out/fits.bin", LIMIT, await sha256Hex(fits)]]);
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 1 });
  });

  it("encrypt: the limit is on the ciphertext — a file under the limit whose ciphertext is over it is refused; one whose ciphertext is exactly the limit is copied", async () => {
    const fitsSize = LIMIT - HEADER_LENGTH - 3 * TAG_LENGTH; // three 1 MiB chunks
    expect(ciphertextSize(fitsSize, DEFAULT_CHUNK_SIZE)).toBe(LIMIT);
    expect(ciphertextSize(fitsSize + 1, DEFAULT_CHUNK_SIZE)).toBe(LIMIT + 1);
    const src = privateS3(label("w3"));
    const dst = await wholeDst("w3");
    const { run, ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    const fits = testBytes(fitsSize, 304);
    await putS3(src, "in/fits.bin", fits);
    await putS3(src, "in/over.bin", testBytes(fitsSize + 1, 305));

    const over = await scanned("over.bin");
    expect(over.size).toBeLessThan(LIMIT);
    expect(await transferWhole(ctx, over)).toEqual({ status: "failed", error: REFUSED });
    expect(await transferWhole(ctx, await scanned("fits.bin"))).toEqual({ status: "done", bytes: fitsSize, dstSize: LIMIT });
    const d = await dst.dump();
    expect(d.files.map((f) => [f.path, f.size])).toEqual([["out/fits.bin", LIMIT]]);
    expect(await digest(await decrypted(subkeys, await readAll(dst.provider, "out/fits.bin")))).toBe(await digest(fits));
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 1 });
  });

  it("decrypt: the limit is on the plaintext written — a ciphertext over the limit whose plaintext is the limit is copied; one byte more is refused by place after the header was read: the source stream is cancelled and the destination gets no request", async () => {
    const src = privateS3(label("w4"));
    const dst = await wholeDst("w4");
    const { run, ctx, subkeys, scanned } = await setup(src.provider, dst.provider, { transform: "decrypt" });
    const at = testBytes(LIMIT, 306);
    await putS3(src, "in/at.bin", await sealed(subkeys, at));
    await putS3(src, "in/over.bin", await sealed(subkeys, testBytes(LIMIT + 1, 307)));

    const atItem = await scanned("at.bin");
    expect(atItem.size).toBe(LIMIT + HEADER_LENGTH + 3 * TAG_LENGTH);
    expect(await transferWhole(ctx, atItem)).toEqual({ status: "done", bytes: atItem.size, dstSize: LIMIT });
    expect(await digest(await readAll(dst.provider, "out/at.bin"))).toBe(await digest(at));

    const overItem = await scanned("over.bin");
    const counting = observed(src.provider);
    const mark = lastSeq(await dst.log());
    expect(await transferWhole({ ...ctx, src: counting.provider }, overItem)).toEqual({ status: "failed", error: REFUSED });
    // The source was opened (the header gives the plaintext size), then released.
    expect(counting.calls).toEqual(["stat", "read"]);
    expect(counting.cancels).toBeGreaterThanOrEqual(1);
    expect(requests(await dst.log(mark))).toEqual([]);
    expect(fileAt(await dst.dump(), "out/over.bin")).toBeUndefined();
    expect(await reload(run)).toMatchObject({ filesDone: 1, filesFailed: 1 });
  });

  it("decrypt of a file sealed with 64 KiB chunks: its plaintext is within the limit while the mapper's 1 MiB estimate is over it — copied (copy's early check does not run for decrypt)", async () => {
    const src = privateS3(label("w5"));
    const dst = await wholeDst("w5");
    const { ctx, subkeys, scanned } = await setup(src.provider, dst.provider, { transform: "decrypt" });
    const plain = testBytes(LIMIT, 308);
    const ct = await sealed(subkeys, plain, 64 * 1024);
    expect(readHeader(ct.subarray(0, HEADER_LENGTH)).chunkSize).toBe(64 * 1024);
    expect(ct.length).toBe(LIMIT + HEADER_LENGTH + 48 * TAG_LENGTH);
    await putS3(src, "in/c.bin", ct);
    const item = await scanned("c.bin");
    expect(ctx.mapper.expectedDstSize(item.size)).toBeGreaterThan(LIMIT);

    expect(await transferWhole(ctx, item)).toEqual({ status: "done", bytes: ct.length, dstSize: LIMIT });
    expect(await digest(await readAll(dst.provider, "out/c.bin"))).toBe(await digest(plain));
  });

  for (const transform of ["encrypt", "plain"] as const) {
    it(`${transform}: a refused file sends no request to the source and none to the destination; files_failed is 1 and bytes_total loses its size`, async () => {
      const src = await privateSftp(`w6s-${transform}`);
      const dst = await wholeDst(`w6d-${transform}`);
      const { run, ctx, scanned } = await setup(src.provider, dst.provider, { transform });
      await src.putSeeded("in/big.bin", LIMIT + 1, 309);
      const item = await scanned("big.bin");
      expect(await reload(run)).toMatchObject({ bytesTotal: LIMIT + 1 });
      const srcMark = lastSeq(await src.log());

      expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: REFUSED });
      expect(requests(await src.log(srcMark))).toEqual([]);
      expect(await dst.log()).toEqual([]); // not even a connection
      expect(await itemOf(run.id, "big.bin")).toMatchObject({ status: "failed", error: REFUSED });
      expect(await reload(run)).toMatchObject({ filesFailed: 1, filesDone: 0, bytesDone: 0, bytesTotal: 0 });
    });
  }

  it("versions on: an over-limit file whose older, smaller copy is at the target keeps no version — no row, nothing under .ecs-versions, the old copy in place", async () => {
    const src = privateS3(label("w7"));
    const dst = await wholeDst("w7");
    const { job, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: 1 });
    const old = testBytes(1000, 310);
    await dst.putBytes("out/v.bin", old);
    await putS3(src, "in/v.bin", testBytes(LIMIT + 1, 311));
    const item = await scanned("v.bin");

    expect(await transferWhole(ctx, item)).toEqual({ status: "failed", error: REFUSED });
    expect(await listVersions(env.DB, job.id, "v.bin")).toEqual([]);
    const d = await dst.dump();
    expect(versionFiles(d)).toEqual([]);
    expect(d.files.map((f) => [f.path, f.sha256])).toEqual([["out/v.bin", await sha256Hex(old)]]);
    expect(await dst.log()).toEqual([]);
  });

  it("place's check alone: a size adopted at transfer time (D19) over the limit is refused after the source was opened; its stream is cancelled and the destination gets no request, so no folder is made", async () => {
    const src = await privateSftp("w8s");
    const dst = await wholeDst("w8d");
    const { run, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain" });
    const mtime = 1_700_000_000;
    await src.putSeeded("in/g.bin", 1000, 312, mtime);
    const item = await scanned("g.bin");
    expect(item).toMatchObject({ size: 1000, validator: null });
    // Read at transfer time the file is over the limit, with the same modification time.
    await src.putSeeded("in/g.bin", LIMIT + 1, 313, mtime);
    const adopting = observed(src.provider, { adopt: true });

    expect(await transferWhole({ ...ctx, src: adopting.provider }, item)).toEqual({ status: "failed", error: REFUSED });
    expect(adopting.calls).toEqual(["stat", "read"]);
    expect(adopting.cancels).toBeGreaterThanOrEqual(1);
    expect(await dst.log()).toEqual([]);
    expect(await itemOf(run.id, "g.bin")).toMatchObject({ status: "failed", error: REFUSED });
  });

  it("a connection dropped mid-write fails the step attempt retryably; the retry lands the file whole and no temp is left", async () => {
    const src = privateS3(label("w9"));
    const dst = await wholeDst("w9");
    const { run, ctx, subkeys, scanned } = await setup(src.provider, dst.provider);
    const plain = testBytes(2 * MiB + 9, 314);
    await putS3(src, "in/d.bin", plain);
    const item = await scanned("d.bin");
    const temp = await tempPathFor("out/d.bin", run.id);
    await dst.fault({ op: "WRITE", rel: temp, status: "drop", afterBytes: MiB });

    await expect(transferWhole(ctx, item)).rejects.toBeInstanceOf(Transient);
    expect(await itemOf(run.id, "d.bin")).toMatchObject({ status: "pending" });
    expect(fileAt(await dst.dump(), "out/d.bin")).toBeUndefined();

    // The step's retry: the same temp name, written again from its first byte (create + truncate).
    const since = lastSeq(await dst.log());
    expect(await transferWhole(ctx, item)).toMatchObject({ status: "done" });
    const writes = requests(await dst.log(since)).filter((e) => e.op === "WRITE");
    expect(new Set(writes.map((e) => e.path))).toEqual(new Set([dst.abs(temp)]));
    expect(Math.min(...writes.map((e) => e.offset!))).toBe(0);
    const d = await dst.dump();
    expect(tempFiles(d)).toEqual([]);
    expect(d.files.map((f) => f.path)).toEqual(["out/d.bin"]);
    expect(await digest(await decrypted(subkeys, await readAll(dst.provider, "out/d.bin")))).toBe(await digest(plain));
  });

  for (const server of ["main", "plain"] as const) {
    const how = server === "main" ? "posix-rename" : "a server without posix-rename (plain RENAMEs)";
    it(`versions on, a file within the limit, ${how}: the old file is in .ecs-versions after the replace; after a failed write the old file is still at the target`, async () => {
      const src = privateS3(label(`w10-${server}`));
      const dst = await wholeDst(`w10-${server}`, server);
      const { run, job, ctx, scanned } = await setup(src.provider, dst.provider, { transform: "plain", keepVersions: 1 });
      const OLD = testBytes(1000, 315);
      const NEW = testBytes(2 * MiB + 11, 316);
      await dst.putBytes("out/a.bin", OLD);
      await dst.putBytes("out/b.bin", OLD);
      await putS3(src, "in/a.bin", NEW);
      await putS3(src, "in/b.bin", NEW);

      expect(await transferWhole(ctx, await scanned("a.bin"))).toMatchObject({ status: "done" });
      const vp = versionPathFor(job, "out/a.bin", run.createdAt);
      const renameOp = server === "main" ? POSIX_RENAME : "RENAME";
      expect(new Set(renamesIn(await dst.log()).map((e) => e.op))).toEqual(new Set([renameOp]));
      let d = await dst.dump();
      expect(fileAt(d, vp)?.sha256).toBe(await sha256Hex(OLD));
      expect(fileAt(d, "out/a.bin")?.sha256).toBe(await sha256Hex(NEW));
      expect(await listVersions(env.DB, job.id, "a.bin")).toHaveLength(1);

      // A write the server refuses: no version is made and the old file stays.
      const b = await scanned("b.bin");
      await dst.fault({ op: "WRITE", rel: await tempPathFor("out/b.bin", run.id), status: "FAILURE" });
      expect(await transferWhole(ctx, b)).toEqual({ status: "failed", error: providerError("destination", "SftpFailure") });
      d = await dst.dump();
      expect(fileAt(d, "out/b.bin")?.sha256).toBe(await sha256Hex(OLD));
      expect(versionFiles(d)).toEqual([vp]);
      expect(tempFiles(d)).toEqual([]);
      expect(await listVersions(env.DB, job.id, "b.bin")).toEqual([]);
    });
  }
});

// =============================================================================================

describe("a failed upload keeps its record when its abort could not reach the server (plan 2026-12-04, SFTP big files, Task 5)", { timeout: 120_000 }, () => {
  /** The run after `failItem`, as today: failed once, its counted bytes taken back, its size out of bytes_total. */
  const FAILED_ONCE = { filesFailed: 1, filesDone: 0, bytesDone: 0, bytesTotal: 0 };

  /** S3 → SFTP, plain, one multipart item one part in (16 MiB counted); its temp file (relative). */
  async function begun(name: string, seed: number) {
    const src = privateS3(label(name));
    const dst = await privateSftp(name);
    const s = await setup(src.provider, dst.provider, { transform: "plain" });
    await putS3(src, "in/k.bin", testBytes(16 * MiB + 5, seed));
    const item = await s.scanned("k.bin");
    await beginParts(s.ctx, item);
    expect(await transferPart(s.ctx, item, 0)).toBe("ok");
    const tmp = String((await s.session(item)).upload.tmp);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([tmp]);
    expect(await reload(s.run)).toMatchObject({ filesFailed: 0, bytesDone: 16 * MiB, bytesTotal: 16 * MiB + 5 });
    const sealed = (await itemOf(s.run.id, item.path)).sessionSealed;
    expect(sealed).not.toBeNull();
    return { ...s, dst, item, tmp, sealed };
  }

  /**
   * The abort's REMOVE dropped with its connection, and again on each reconnect of the adapter's
   * own retries: the first try and 3 retries (withRetry's 4 attempts).
   */
  const ABORT_LOST = { op: "REMOVE", status: "drop", times: 4 } as const;

  it("an abort that loses its connection on every attempt fails the item once and keeps its session (and its temp file); finalize does not touch it again; the next run's janitor removes the temp file and clears the session", async () => {
    const { run, job, ctx, dst, item, tmp, sealed } = await begun("k1", 401);
    const since = lastSeq(await dst.log());
    await dst.fault({ ...ABORT_LOST, rel: tmp });
    expect(await failItem(ctx, item, "given up")).toBe(true);
    const removes = requests(await dst.log(since)).filter((e) => e.op === "REMOVE");
    expect(removes.map((e) => e.path)).toEqual(Array(4).fill(dst.abs(tmp)));
    expect(new Set(removes.map((e) => e.conn)).size).toBe(4); // the adapter reconnected for each retry
    expect(await itemOf(run.id, item.path)).toMatchObject({
      status: "failed",
      error: "given up",
      sessionSealed: sealed,
      partsDone: 0,
      partInFlight: null,
    });
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([tmp]);

    // finalize (failLeftoverParts) and any later give-up: the recorded failure, nothing more.
    expect(await failItem(ctx, item, "given up")).toBe(false);
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    expect((await itemOf(run.id, item.path)).sessionSealed).toBe(sealed);

    // The next run's janitor, the server reachable again.
    expect(await setStatus(env.DB, run.id, "failed")).toBe(true);
    const next = await newRun(job.id);
    const before = lastSeq(await dst.log());
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 1 });
    expect(requests(await dst.log(before)).filter((e) => e.op === "REMOVE").map((e) => e.path)).toEqual([dst.abs(tmp)]);
    expect(tempFiles(await dst.dump())).toEqual([]);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: null });
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    expect(await reload(next)).toMatchObject({ filesFailed: 0, filesDone: 0, bytesDone: 0, bytesTotal: 0 });
  });

  it("the janitor finds the kept temp file already gone (removed by hand): the session is cleared and nothing fails", async () => {
    const { run, job, ctx, dst, item, tmp, sealed } = await begun("k2", 402);
    await dst.fault({ ...ABORT_LOST, rel: tmp });
    expect(await failItem(ctx, item, "given up")).toBe(true);
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", sessionSealed: sealed });
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    await dst.remove(tmp);
    expect(tempFiles(await dst.dump())).toEqual([]);

    expect(await setStatus(env.DB, run.id, "failed")).toBe(true);
    const next = await newRun(job.id);
    expect(await cleanUpDeadRuns({ ...ctx, run: next })).toEqual({ cleaned: 1 });
    expect(await itemOf(run.id, item.path)).toMatchObject({ status: "failed", error: "given up", sessionSealed: null });
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    expect(await reload(next)).toMatchObject({ filesFailed: 0, filesDone: 0, bytesDone: 0, bytesTotal: 0 });
  });

  it("an abort the server refuses for good (FAILURE) clears the session as today: the item fails once and the temp file stays", async () => {
    const { run, ctx, dst, item, tmp } = await begun("k3", 403);
    const since = lastSeq(await dst.log());
    await dst.fault({ op: "REMOVE", rel: tmp, status: "FAILURE" });
    expect(await failItem(ctx, item, "given up")).toBe(true);
    // Not retried: a status answer is not a lost connection.
    expect(requests(await dst.log(since)).filter((e) => e.op === "REMOVE")).toHaveLength(1);
    expect(await itemOf(run.id, item.path)).toMatchObject({
      status: "failed",
      error: "given up",
      sessionSealed: null,
      partsDone: 0,
      partInFlight: null,
    });
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
    // That server would not remove it for a later run either: the orphan of today.
    expect(tempFiles(await dst.dump()).map((f) => f.path)).toEqual([tmp]);
    expect(await failItem(ctx, item, "given up")).toBe(false);
    expect(await reload(run)).toMatchObject(FAILED_ONCE);
  });
});
