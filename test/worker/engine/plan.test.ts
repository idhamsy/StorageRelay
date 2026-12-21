// The incremental plan: what the index remembers is skipped, changed files are copied, and a
// job without an index adopts destination copies of the right size that are not older than the
// source and, for encrypt jobs, whose ECS1 header opens under this MASTER_KEY (never a folder).
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  ciphertextSize,
  deriveSubkeys,
  encryptPath,
  encryptedNameLength,
  importMasterKey,
  prepareFile,
  type Subkeys,
} from "@storagerelay/crypto";
import {
  BACKUP_FILE_UNDER_BAD_NAME,
  DUPLICATE_STORED_NAME,
  FOLDER_IN_THE_WAY,
  NAME_CHARACTER_REFUSED,
  NOT_ENCRYPTED_BY_APP,
  TOO_LARGE_FOR_DESTINATION,
  TOO_LARGE_FOR_SERVER,
  accessDenied,
  authFailed,
  emptyNativeName,
  nameClash,
  nameTooLong,
  notEncryptedWarning,
  pathTooLong,
  pathTooLongForTemp,
  providerError,
} from "../../../shared/item-messages.js";
import {
  FOLD_PENDING,
  PENDING_FOLDS_PAGE,
  backfillFoldStmts,
  copyKeyId,
  countEntries,
  getEntries,
  getEntry,
  markSeenStmts,
  upsertEntry,
  type PlannedEntry,
} from "../../../src/db/index-entries.js";
import { HELD_TWINS_SQL, clashGroup, clashLookupSql, insertScannedStmts, upsertScanned, type RunItem } from "../../../src/db/items.js";
import type { Job } from "../../../src/db/jobs.js";
import { setStatus, type Run } from "../../../src/db/runs.js";
import {
  UNSUPPORTED_NAME,
  UnmappableName,
  clashCheckApplies,
  clashKey,
  clashKeyFor,
  joinRel,
  pathMapper,
  type PathMapper,
} from "../../../src/engine/paths.js";
import { DstView } from "../../../src/engine/dst-view.js";
import { HOLDS_OURS_SQL, PLAN_PATH_BYTES, planStep, settleEnv, settleLocally, type SettleFile } from "../../../src/engine/plan.js";
import { RESERVED_NAME, VERSION_PATH_TOO_LONG } from "../../../src/engine/versions.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { createGdriveProvider } from "../../../src/providers/gdrive.js";
import { createOnedriveProvider } from "../../../src/providers/onedrive.js";
import { createPcloudProvider } from "../../../src/providers/pcloud.js";
import type { RemoteType } from "../../../src/providers/registry.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { Fatal, NotFound, Transient, type Capabilities, type Entry, type Provider } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { createFakeGraph } from "../../fakes/fake-graph.js";
import { PCLOUD_FAKE_USERID, createFakePcloud } from "../../fakes/fake-pcloud.js";
import { api, uniqueName } from "../api/jobs-helpers.js";
import { newRun, privateS3, privateWebdav, reload, storedJob } from "./helpers.js";

const subkeys = async () => (await getAppKeys(env)).subkeys;

interface Scanned {
  path: string;
  size: number;
  mtime?: number | null;
  validator?: string | null;
}

const entry = (f: Scanned): Entry => ({
  path: f.path,
  size: f.size,
  mtime: f.mtime === undefined ? 1_700_000_000_000 : f.mtime,
  isDir: false,
  validator: f.validator === undefined ? `v-${f.path}` : f.validator,
});

/**
 * A stored job and its mapper. `caps`: the destination's capabilities, as the Workflow passes them
 * (`contextFor`): an encrypt job's encrypted names longer than its name limit are split. Without
 * them no name is split.
 */
async function setup(fields: Record<string, unknown>, caps?: Pick<Capabilities, "maxNameBytes" | "maxPathBytes">) {
  const job = await storedJob({ srcPath: "photos", dstPath: "backup", ...fields });
  const mapper = await pathMapper(job, await subkeys(), caps);
  const dstOf = async (path: string) => joinRel(job.dstPath, await mapper.toDst(path));
  return { job, mapper, dstOf };
}

/**
 * Index rows as a finished earlier run of `job` would have left them: by default made under this
 * MASTER_KEY (encrypt jobs record its key id, others none); `keyId` overrides it (another key's,
 * or null as rows from before migration 0005 have).
 */
async function seedIndex(job: Job, mapper: PathMapper, files: Scanned[], opts: { keyId?: string | null } = {}): Promise<void> {
  const keyId = opts.keyId !== undefined ? opts.keyId : job.transform === "encrypt" ? (await subkeys()).fingerprint : null;
  const earlier = await newRun(job.id);
  expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
  for (const f of files) {
    const e = entry(f);
    await upsertEntry(env.DB, {
      jobId: job.id,
      path: e.path,
      size: e.size,
      mtime: e.mtime,
      validator: e.validator,
      dstPath: joinRel(job.dstPath, await mapper.toDst(e.path)),
      dstSize: mapper.expectedDstSize(e.size),
      lastRunId: earlier.id,
      keyId,
    });
  }
}

/**
 * A file of `ciphertextSize(plaintextSize)` bytes that starts with a real ECS1 header made under
 * `keys` (the rest is filler: adoption only reads the 96-byte header).
 */
async function ecs1File(keys: Subkeys, plaintextSize: number): Promise<Uint8Array> {
  const plan = await prepareFile(keys, { plaintextSize });
  plan.fileKeyRaw.fill(0);
  const bytes = new Uint8Array(plan.ciphertextSize);
  bytes.set(plan.header);
  return bytes;
}

/** Subkeys of a master key other than the Worker's MASTER_KEY. */
const otherKeys = () => deriveSubkeys(importMasterKey(btoa(String.fromCharCode(...new Uint8Array(32).fill(0x09)))));

/** `p`, recording the arguments of every `read` and every `stat`. */
function countingReads(p: Provider): { provider: Provider; reads: unknown[][]; stats: unknown[][] } {
  const reads: unknown[][] = [];
  const stats: unknown[][] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (key === "read") reads.push(args);
        if (key === "stat") stats.push(args);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, reads, stats };
}

/** Flags the job's index entries of `paths` for repair, as a verify run that found their copies damaged does. */
async function flagForRepair(job: Job, paths: readonly string[]): Promise<void> {
  for (const path of paths) {
    const res = await env.DB.prepare("UPDATE index_entries SET repair = 1 WHERE job_id = ? AND path = ?").bind(job.id, path).run();
    expect(res.meta.changes, path).toBe(1);
  }
}

/** Source scan mtime (entry's default) and destination mtimes before and after it. */
const SRC_MTIME = 1_700_000_000_000;
const OLDER = SRC_MTIME - 86_400_000;
const NEWER = SRC_MTIME + 86_400_000;

async function scanned(job: Job, files: Scanned[]): Promise<Run> {
  const run = await newRun(job.id);
  await upsertScanned(env.DB, run.id, files.map(entry));
  return run;
}

/**
 * The destination type planStep is told where a test is not about it (planAll, planToEnd): it only
 * picks the text of a destination too-large error (provider-errors.ts), which those tests never
 * meet. The too-large test passes each type itself.
 */
const ANY_DST_TYPE: RemoteType = "s3";

async function planAll(run: Run, job: Job, mapper: PathMapper, dst: Provider, maxItems = 500): Promise<number> {
  let steps = 0;
  for (;;) {
    steps++;
    if ((await planStep(env.DB, run, job, mapper, dst, { maxItems }, await subkeys(), ANY_DST_TYPE)).done) return steps;
    if (steps > 100) throw new Error("plan did not finish");
  }
}

/** `env.DB`, recording the SQL of every `prepare`. */
function recordingDb(): { db: D1Database; sql: string[] } {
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
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { db, sql };
}

async function itemsOf(run: Run): Promise<Record<string, Pick<RunItem, "action" | "status" | "dstPath" | "error">>> {
  const { results } = await env.DB.prepare("SELECT path, action, status, dst_path, error FROM run_items WHERE run_id = ?")
    .bind(run.id)
    .all<{ path: string; action: RunItem["action"]; status: RunItem["status"]; dst_path: string | null; error: string | null }>();
  return Object.fromEntries(
    results.map((r) => [r.path, { action: r.action, status: r.status, dstPath: r.dst_path, error: r.error }]),
  );
}

const copy = (dstPath: string) => ({ action: "copy", status: "pending", dstPath, error: null });
const skip = (dstPath: string) => ({ action: "skip", status: "skipped", dstPath, error: null });
const failed = (error: string) => expect.objectContaining({ status: "failed", error });
/** A decrypt job's source name that is not an encrypted name of this key (goal 5). */
const stray = { action: "skip", status: "skipped", dstPath: null, error: NOT_ENCRYPTED_BY_APP };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("planStep with an index", () => {
  it("a second run over unchanged files skips them all", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const files: Scanned[] = [
      { path: "a.jpg", size: 100 },
      { path: "b.jpg", size: 200 },
      { path: "2024/c.jpg", size: 300, mtime: null }, // no mtime, but the same validator on both sides
    ];
    await seedIndex(job, mapper, files);
    const run = await scanned(job, files);
    const steps = await planAll(run, job, mapper, privateS3("plan-unchanged").provider, 2);
    expect(steps).toBeGreaterThanOrEqual(2);

    expect(await itemsOf(run)).toEqual({
      "a.jpg": skip(await dstOf("a.jpg")),
      "b.jpg": skip(await dstOf("b.jpg")),
      "2024/c.jpg": skip(await dstOf("2024/c.jpg")),
    });
    const after = await reload(run);
    expect(after.filesSkipped).toBe(3);
    expect(after.bytesDone).toBe(600); // skipped bytes count as handled, so progress reaches 100%
  });

  it("never skips on size alone: without an mtime on both sides it needs a shared validator", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    await seedIndex(job, mapper, [
      { path: "bare.bin", size: 10, mtime: null, validator: null },
      { path: "idx-mtime-only.bin", size: 10, mtime: 5, validator: null },
      { path: "scan-mtime-only.bin", size: 10, mtime: null, validator: null },
      { path: "etag-only.bin", size: 10, mtime: null, validator: "e1" },
    ]);
    const run = await scanned(job, [
      { path: "bare.bin", size: 10, mtime: null, validator: null },
      { path: "idx-mtime-only.bin", size: 10, mtime: null, validator: null },
      { path: "scan-mtime-only.bin", size: 10, mtime: 5, validator: null },
      { path: "etag-only.bin", size: 10, mtime: 7, validator: "e1" },
    ]);
    await planAll(run, job, mapper, privateS3("plan-sizeonly").provider);
    expect(await itemsOf(run)).toEqual({
      "bare.bin": copy(await dstOf("bare.bin")),
      "idx-mtime-only.bin": copy(await dstOf("idx-mtime-only.bin")),
      "scan-mtime-only.bin": copy(await dstOf("scan-mtime-only.bin")),
      "etag-only.bin": skip(await dstOf("etag-only.bin")),
    });
  });

  it("copies an unchanged file whose recorded destination path or size no longer matches", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    await seedIndex(job, mapper, [{ path: "moved.jpg", size: 10 }, { path: "resized.jpg", size: 10 }, { path: "same.jpg", size: 10 }]);
    await env.DB.batch([
      env.DB.prepare("UPDATE index_entries SET dst_path = 'elsewhere/x' WHERE job_id = ? AND path = 'moved.jpg'").bind(job.id),
      env.DB.prepare("UPDATE index_entries SET dst_size = 10 WHERE job_id = ? AND path = 'resized.jpg'").bind(job.id),
    ]);
    const run = await scanned(job, [{ path: "moved.jpg", size: 10 }, { path: "resized.jpg", size: 10 }, { path: "same.jpg", size: 10 }]);
    await planAll(run, job, mapper, privateS3("plan-dstmoved").provider);
    expect(await itemsOf(run)).toEqual({
      "moved.jpg": copy(await dstOf("moved.jpg")),
      "resized.jpg": copy(await dstOf("resized.jpg")),
      "same.jpg": skip(await dstOf("same.jpg")),
    });
  });

  it("after the job's destination changes, the next plan copies everything; a rename keeps the index", async () => {
    const { job, mapper } = await setup({ transform: "encrypt" });
    const files: Scanned[] = [{ path: "a.jpg", size: 10 }, { path: "b.jpg", size: 20 }];
    await seedIndex(job, mapper, files);

    const renamed = await api<Job>("PUT", `/api/jobs/${job.id}`, { name: uniqueName("renamed") });
    expect(renamed.status, renamed.text).toBe(200);
    expect(await countEntries(env.DB, job.id)).toBe(2);

    const moved = await api<Job>("PUT", `/api/jobs/${job.id}`, { dstPath: "new-backup" });
    expect(moved.status, moved.text).toBe(200);
    expect(await countEntries(env.DB, job.id)).toBe(0);

    const edited = moved.json;
    const editedMapper = await pathMapper(edited, await subkeys());
    const run = await scanned(edited, files);
    await planAll(run, edited, editedMapper, privateS3("plan-moved").provider);
    const items = await itemsOf(run);
    expect(Object.values(items).map((i) => [i.action, i.status])).toEqual([
      ["copy", "pending"],
      ["copy", "pending"],
    ]);
    expect(items["a.jpg"]!.dstPath).toMatch(/^new-backup\//);
  });

  for (const [label, change] of [
    ["transform", { transform: "plain" }],
    ["encryptNames", { encryptNames: false }],
    ["srcPath", { srcPath: "other" }],
  ] as const) {
    it(`changing ${label} clears the job's index`, async () => {
      const { job, mapper } = await setup({ transform: "encrypt" });
      await seedIndex(job, mapper, [{ path: "a.jpg", size: 10 }]);
      const res = await api<Job>("PUT", `/api/jobs/${job.id}`, change);
      expect(res.status, res.text).toBe(200);
      expect(await countEntries(env.DB, job.id)).toBe(0);
    });
  }

  it("copies a file whose size, mtime or validator changed, and new files; a validator known on one side only is ignored", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    await seedIndex(job, mapper, [
      { path: "size.jpg", size: 100 },
      { path: "mtime.jpg", size: 100 },
      { path: "etag.jpg", size: 100, validator: "v1" },
      { path: "noetag.jpg", size: 100, validator: null },
    ]);
    const dst = privateS3("plan-changed");
    // Not adopted: the index is not empty, so the destination is not consulted.
    await dst.put(await dstOf("new.jpg"), mapper.expectedDstSize(7));
    const run = await scanned(job, [
      { path: "size.jpg", size: 101 },
      { path: "mtime.jpg", size: 100, mtime: 1_800_000_000_000 },
      { path: "etag.jpg", size: 100, validator: "v2" },
      { path: "noetag.jpg", size: 100, validator: "v3" },
      { path: "new.jpg", size: 7 },
    ]);
    await planAll(run, job, mapper, dst.provider);

    expect(await itemsOf(run)).toEqual({
      "size.jpg": copy(await dstOf("size.jpg")),
      "mtime.jpg": copy(await dstOf("mtime.jpg")),
      "etag.jpg": copy(await dstOf("etag.jpg")),
      "noetag.jpg": skip(await dstOf("noetag.jpg")),
      "new.jpg": copy(await dstOf("new.jpg")),
    });
    const after = await reload(run);
    expect(after.filesSkipped).toBe(1);
    expect(after.filesFailed).toBe(0);
  });
});

describe("planStep and the MASTER_KEY a copy was made under (I1)", () => {
  it("encrypt: an unchanged file whose copy was made under another MASTER_KEY is not skipped", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: false });
    const dst = privateS3("plan-skip-oldkey");
    const old = await otherKeys();
    await dst.putBytes(await dstOf("a.txt"), await ecs1File(old, 100), NEWER);
    await seedIndex(job, mapper, [{ path: "a.txt", size: 100 }], { keyId: old.fingerprint }); // an earlier run, under the old key
    const run = await scanned(job, [{ path: "a.txt", size: 100 }]);
    await planAll(run, job, mapper, dst.provider);
    expect(await itemsOf(run)).toEqual({ "a.txt": copy(await dstOf("a.txt")) });
    expect((await reload(run)).filesSkipped).toBe(0);
  });

  it("encrypt: an entry without a key id (before migration 0005) is re-proved by its header, never trusted", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: false });
    const dst = privateS3("plan-skip-nullkey");
    const keys = await subkeys();
    await dst.putBytes(await dstOf("this-key.txt"), await ecs1File(keys, 100), NEWER);
    await dst.putBytes(await dstOf("old-key.txt"), await ecs1File(await otherKeys(), 100), NEWER);
    const files: Scanned[] = [
      { path: "this-key.txt", size: 100 },
      { path: "old-key.txt", size: 100 },
      { path: "gone.txt", size: 100 }, // deleted at the destination since
    ];
    await seedIndex(job, mapper, files, { keyId: null });
    const before = await getEntry(env.DB, job.id, "this-key.txt");
    const run = await scanned(job, files);
    await planAll(run, job, mapper, dst.provider);

    expect(await itemsOf(run)).toEqual({
      "this-key.txt": skip(await dstOf("this-key.txt")),
      "old-key.txt": copy(await dstOf("old-key.txt")),
      "gone.txt": copy(await dstOf("gone.txt")),
    });
    // Re-proved: the key id is recorded; the entry still names the run that made the copy.
    expect(await getEntry(env.DB, job.id, "this-key.txt")).toEqual({ ...before, keyId: keys.fingerprint });
    expect((await getEntry(env.DB, job.id, "old-key.txt"))?.keyId).toBeNull();
    expect((await reload(run)).filesSkipped).toBe(1);

    // The next run trusts the recorded key id without reading the destination again.
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
    const { provider, reads } = countingReads(dst.provider);
    const next = await scanned(job, [{ path: "this-key.txt", size: 100 }]);
    await planAll(next, job, mapper, provider);
    expect(await itemsOf(next)).toEqual({ "this-key.txt": skip(await dstOf("this-key.txt")) });
    expect(reads).toEqual([]);
  });

  for (const transform of ["plain", "decrypt"] as const) {
    it(`${transform}: entries hold no key id and unchanged files are skipped without a destination check`, async () => {
      const { job, mapper, dstOf } = await setup({ transform, encryptNames: false });
      const size = transform === "decrypt" ? ciphertextSize(100, DEFAULT_CHUNK_SIZE) : 100;
      await seedIndex(job, mapper, [{ path: "a.txt", size }]);
      expect((await getEntry(env.DB, job.id, "a.txt"))?.keyId).toBeNull();
      // An empty destination: a re-proof would copy the file.
      const run = await scanned(job, [{ path: "a.txt", size }]);
      await planAll(run, job, mapper, privateS3(`plan-skip-${transform}`).provider);
      expect(await itemsOf(run)).toEqual({ "a.txt": skip(await dstOf("a.txt")) });
    });
  }
});

describe("planStep without an index (adoption)", () => {
  it("adopts destination copies of the expected size and records them; a wrong size is copied", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const dst = privateS3("plan-adopt");
    const keys = await subkeys();
    await dst.putBytes(await dstOf("a.txt"), await ecs1File(keys, 100), NEWER);
    await dst.putBytes(await dstOf("a2.txt"), await ecs1File(keys, 50), NEWER);
    await dst.put(await dstOf("sub/b.txt"), mapper.expectedDstSize(200) + 1, NEWER);
    const run = await scanned(job, [
      { path: "a.txt", size: 100 },
      { path: "a2.txt", size: 50 },
      { path: "sub/b.txt", size: 200 },
      { path: "c.txt", size: 5 },
    ]);
    // One item per step: entries adopted by this run do not end adoption for its later steps.
    await planAll(run, job, mapper, dst.provider, 1);

    expect(await itemsOf(run)).toEqual({
      "a.txt": skip(await dstOf("a.txt")),
      "a2.txt": skip(await dstOf("a2.txt")),
      "sub/b.txt": copy(await dstOf("sub/b.txt")),
      "c.txt": copy(await dstOf("c.txt")),
    });
    expect(await getEntry(env.DB, job.id, "a.txt")).toEqual({
      jobId: job.id,
      path: "a.txt",
      size: 100,
      mtime: 1_700_000_000_000,
      validator: "v-a.txt",
      dstPath: await dstOf("a.txt"),
      dstSize: ciphertextSize(100, DEFAULT_CHUNK_SIZE),
      lastRunId: run.id,
      keyId: keys.fingerprint,
      // Migration 0019: no run has settled the entry yet (the plan never marks one).
      seenRunId: null,
    });
    expect(await getEntry(env.DB, job.id, "a2.txt")).not.toBeNull();
    expect(await getEntry(env.DB, job.id, "sub/b.txt")).toBeNull();
    expect(await getEntry(env.DB, job.id, "c.txt")).toBeNull();
    const after = await reload(run);
    expect(after.filesSkipped).toBe(2);
    expect(after.bytesDone).toBe(150);
  });

  it("encrypt: a copy made under another MASTER_KEY, of exactly the right size, is not adopted but copied again", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: false });
    const dst = privateS3("plan-adopt-oldkey");
    const keys = await subkeys();
    await dst.putBytes(await dstOf("old-key.txt"), await ecs1File(await otherKeys(), 100), NEWER);
    await dst.putBytes(await dstOf("this-key.txt"), await ecs1File(keys, 100), NEWER);
    // The right size, but not an ECS1 file, or one whose header describes another plaintext size.
    await dst.put(await dstOf("not-ecs1.txt"), mapper.expectedDstSize(100), NEWER);
    const wrongPlain = await ecs1File(keys, 100);
    new DataView(wrongPlain.buffer).setBigUint64(85, 99n); // plaintext_size field
    await dst.putBytes(await dstOf("wrong-size-field.txt"), wrongPlain, NEWER);
    const run = await scanned(job, [
      { path: "old-key.txt", size: 100 },
      { path: "this-key.txt", size: 100 },
      { path: "not-ecs1.txt", size: 100 },
      { path: "wrong-size-field.txt", size: 100 },
    ]);
    await planAll(run, job, mapper, dst.provider);

    expect(await itemsOf(run)).toEqual({
      "old-key.txt": copy(await dstOf("old-key.txt")),
      "this-key.txt": skip(await dstOf("this-key.txt")),
      "not-ecs1.txt": copy(await dstOf("not-ecs1.txt")),
      "wrong-size-field.txt": copy(await dstOf("wrong-size-field.txt")),
    });
    expect(await getEntry(env.DB, job.id, "old-key.txt")).toBeNull();
    expect(await getEntry(env.DB, job.id, "this-key.txt")).not.toBeNull();
    expect((await reload(run)).filesSkipped).toBe(1);
  });

  it("encrypt: reads only the 96-byte header, once, and only for a candidate that passed the size and age checks", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const fake = privateS3("plan-adopt-reads");
    const keys = await subkeys();
    await fake.putBytes(await dstOf("good.txt"), await ecs1File(keys, 100), NEWER);
    await fake.putBytes(await dstOf("old.txt"), await ecs1File(keys, 100), OLDER);
    await fake.put(await dstOf("short.txt"), mapper.expectedDstSize(100) - 1, NEWER);
    const { provider, reads } = countingReads(fake.provider);
    const run = await scanned(job, [
      { path: "good.txt", size: 100 },
      { path: "old.txt", size: 100 },
      { path: "short.txt", size: 100 },
      { path: "missing.txt", size: 100 },
    ]);
    await planAll(run, job, mapper, provider);
    expect(reads).toEqual([[await dstOf("good.txt"), { start: 0, end: 96 }]]);
    expect((await itemsOf(run))["good.txt"]).toEqual(skip(await dstOf("good.txt")));
  });

  for (const transform of ["plain", "encrypt", "decrypt"] as const) {
    it(`${transform}: a same-size destination copy older than the source is copied again, never adopted`, async () => {
      const keys = await subkeys();
      const { job, mapper, dstOf } = await setup({ transform, encryptNames: false });
      const dst = privateWebdav(`plan-adopt-age-${transform}`);
      // Source sizes as the job sees them: ciphertext for decrypt, plaintext otherwise.
      const srcSize = transform === "decrypt" ? ciphertextSize(100, DEFAULT_CHUNK_SIZE) : 100;
      const content = async () =>
        transform === "encrypt" ? ecs1File(keys, 100) : new Uint8Array(mapper.expectedDstSize(srcSize));
      await dst.putBytes(await dstOf("older.bin"), await content(), OLDER);
      await dst.putBytes(await dstOf("newer.bin"), await content(), NEWER);
      await dst.putBytes(await dstOf("same-second.bin"), await content(), SRC_MTIME + 999);
      await dst.putBytes(await dstOf("no-src-mtime.bin"), await content(), OLDER);
      const run = await scanned(job, [
        { path: "older.bin", size: srcSize },
        { path: "newer.bin", size: srcSize },
        { path: "same-second.bin", size: srcSize, mtime: SRC_MTIME + 500 },
        { path: "no-src-mtime.bin", size: srcSize, mtime: null }, // unknown: size (and header) decide
      ]);
      await planAll(run, job, mapper, dst.provider);

      expect(await itemsOf(run)).toEqual({
        "older.bin": copy(await dstOf("older.bin")),
        "newer.bin": skip(await dstOf("newer.bin")),
        "same-second.bin": skip(await dstOf("same-second.bin")),
        "no-src-mtime.bin": skip(await dstOf("no-src-mtime.bin")),
      });
      expect(await getEntry(env.DB, job.id, "older.bin")).toBeNull();
    });
  }

  it("never adopts a folder at the file's destination path: the item fails", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = privateWebdav("plan-folder");
    await dst.put("backup/empty.txt/inner", 1); // a folder (size 0) where the file would go
    await dst.put("backup/b.txt", 5);
    const run = await scanned(job, [
      { path: "empty.txt", size: 0 },
      { path: "b.txt", size: 5 },
    ]);
    await planAll(run, job, mapper, dst.provider);

    expect(await itemsOf(run)).toEqual({
      "empty.txt": failed(FOLDER_IN_THE_WAY),
      "b.txt": skip("backup/b.txt"),
    });
    expect(await getEntry(env.DB, job.id, "empty.txt")).toBeNull();
    const after = await reload(run);
    expect(after.filesFailed).toBe(1);
    expect(after.filesSkipped).toBe(1);
  });
});

describe("planStep counting (M1)", () => {
  it("two concurrent attempts of one step count each skipped and failed item once", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const fake = privateWebdav("plan-concurrent");
    await fake.put("backup/kept.txt", 7, NEWER); // adopted: skipped
    await fake.put("backup/dir.txt/inner", 1); // a folder in the way: failed
    const run = await scanned(job, [
      { path: "kept.txt", size: 7 },
      { path: "dir.txt", size: 3 },
      { path: "new.txt", size: 5 },
    ]);
    // Both attempts read the same unplanned items before either records anything: each holds
    // its stats until all six (3 items × 2 attempts) have started.
    let started = 0;
    let release!: () => void;
    const all = new Promise<void>((resolve) => (release = resolve));
    const held = new Proxy(fake.provider, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (key === "stat") {
          return async (path: string) => {
            if (++started === 6) release();
            await all;
            return target.stat(path);
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const keys = await subkeys();
    await Promise.all([
      planStep(env.DB, run, job, mapper, held, { maxItems: 500 }, keys, "webdav"),
      planStep(env.DB, run, job, mapper, held, { maxItems: 500 }, keys, "webdav"),
    ]);
    expect(started).toBe(6);
    expect(await reload(run)).toMatchObject({ filesSkipped: 1, bytesDone: 7, filesFailed: 1 });
  });

  it("an item failed by the plan leaves bytes_total; a step run twice subtracts once", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const fake = privateWebdav("plan-leaves-total");
    await fake.put("backup/kept.txt", 7, NEWER); // adopted: skipped
    await fake.put("backup/dir.txt/inner", 1); // a folder in the way: failed
    const run = await scanned(job, [
      { path: "kept.txt", size: 7 },
      { path: "dir.txt", size: 300 },
      { path: "a/../b.txt", size: 40 }, // failed without a destination request
      { path: "new.txt", size: 5 },
    ]);
    // As the scan leaves it: every listed file's size in the total.
    await env.DB.prepare("UPDATE runs SET files_total = 4, bytes_total = 352 WHERE id = ?").bind(run.id).run();
    // Two attempts of the step at once, both reading the items before either records anything.
    let started = 0;
    let release!: () => void;
    const all = new Promise<void>((resolve) => (release = resolve));
    const held = new Proxy(fake.provider, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (key === "stat") {
          return async (path: string) => {
            if (++started === 6) release();
            await all;
            return target.stat(path);
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const keys = await subkeys();
    await Promise.all([
      planStep(env.DB, run, job, mapper, held, { maxItems: 500 }, keys, "webdav"),
      planStep(env.DB, run, job, mapper, held, { maxItems: 500 }, keys, "webdav"),
    ]);
    expect(started).toBe(6); // 3 stats an attempt: the poisoned path is refused before any
    expect(await itemsOf(run)).toMatchObject({
      "dir.txt": { status: "failed" },
      "a/../b.txt": { status: "failed", error: UNSUPPORTED_NAME },
    });
    // 352 − 300 − 40: the pending and the skipped file stay, the two failed ones leave.
    const once = { filesTotal: 4, filesSkipped: 1, filesFailed: 2, bytesDone: 7, bytesTotal: 12 };
    expect(await reload(run)).toMatchObject(once);
    // The step once more (a retry after both committed): nothing is unplanned, nothing moves.
    await planAll(run, job, mapper, fake.provider);
    expect(await reload(run)).toMatchObject(once);
  });
});

describe("planStep bounds (M16)", () => {
  it("plans at most PLAN_PATH_BYTES of paths per step (D1 caps a bound value), and still plans every item", async () => {
    const { job, mapper } = await setup({ transform: "plain", encryptNames: false });
    // 120 paths of about 2,700 bytes: about 320 KiB, more than one step's share.
    const long = (i: number) => `${"d".repeat(900)}/${"e".repeat(900)}/${String(i).padStart(3, "0")}${"f".repeat(900)}`;
    const files: Scanned[] = Array.from({ length: 120 }, (_, i) => ({ path: long(i), size: 1 }));
    const run = await scanned(job, files);
    const steps = await planAll(run, job, mapper, privateS3("plan-bytes").provider);
    expect(steps).toBe(2); // 96 paths of 2,705 bytes fit one step; the other 24 the next
    const items = Object.values(await itemsOf(run));
    expect(items).toHaveLength(120);
    expect(items.every((i) => i.status !== "pending" || i.action !== "pending")).toBe(true);
    expect(PLAN_PATH_BYTES).toBeLessThan(2 * 1024 * 1024 / 6);
  });
});

describe("planStep failures", () => {
  it("fails an item whose destination name is too long", async () => {
    // A mapper without the destination's limits never splits a name (the Workflow's does on
    // WebDAV: see "a long encrypted name, split on a 255 storage" below), so the whole encrypted
    // name meets the 255-byte limit here.
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const longName = `${"x".repeat(200)}.bin`;
    const run = await scanned(job, [{ path: longName, size: 1 }, { path: "ok.bin", size: 1 }]);
    await planAll(run, job, mapper, privateWebdav("plan-long").provider);

    const n = encryptedNameLength(longName.length);
    expect(await itemsOf(run)).toEqual({
      // An encrypt job with encrypted names: the message offers plain names as a remedy.
      [longName]: failed(nameTooLong(n, 255, true)),
      "ok.bin": copy(await dstOf("ok.bin")),
    });
    expect((await reload(run)).filesFailed).toBe(1);
  });

  it("decrypt: skips (never fails) a source file whose name is not an encrypted name", async () => {
    const keys = await subkeys();
    const enc = await pathMapper((await setup({ transform: "encrypt" })).job, keys);
    const { job, mapper } = await setup({ transform: "decrypt" });
    const stored = await enc.toDst("2024/ok.txt");
    const run = await scanned(job, [
      { path: stored, size: ciphertextSize(5, DEFAULT_CHUNK_SIZE) },
      { path: "2024/plain.txt", size: 5 },
    ]);
    await planAll(run, job, mapper, privateS3("plan-decrypt").provider);

    expect(await itemsOf(run)).toEqual({
      [stored]: copy("backup/2024/ok.txt"),
      "2024/plain.txt": stray,
    });
    expect(await reload(run)).toMatchObject({ filesFailed: 0, filesSkipped: 1 });
  });

  it("fails an item with an empty, . or .. segment and plans the rest", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const run = await scanned(job, [
      { path: "a/../b.txt", size: 1 },
      { path: "./c.txt", size: 1 },
      { path: "ok.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, privateS3("plan-poison").provider);
    expect(await itemsOf(run)).toEqual({
      "a/../b.txt": failed(UNSUPPORTED_NAME),
      "./c.txt": failed(UNSUPPORTED_NAME),
      "ok.txt": copy("backup/ok.txt"),
    });
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("a non-retryable destination error fails only that item with its catalogue text; the step succeeds", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = privateS3("plan-fatal");
    await dst.fault({ method: "HEAD", rel: "backup/bad.txt", status: 400, count: 10 });
    await dst.fault({ method: "HEAD", rel: "backup/denied.txt", status: 403, count: 10 });
    const run = await scanned(job, [
      { path: "bad.txt", size: 1 },
      { path: "denied.txt", size: 1 },
      { path: "good.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst.provider);
    expect(await itemsOf(run)).toEqual({
      "bad.txt": failed(providerError("destination", "HTTP 400")),
      "denied.txt": failed(accessDenied("destination")),
      "good.txt": copy("backup/good.txt"),
    });
  });

  it("a destination stat refused with 403 fails the item with accessDenied('destination'); with 401, authFailed('destination')", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = privateS3("plan-auth");
    await dst.fault({ method: "HEAD", rel: "backup/forbidden.txt", status: 403, count: 10 });
    await dst.fault({ method: "HEAD", rel: "backup/signed-out.txt", status: 401, count: 10 });
    const run = await scanned(job, [
      { path: "forbidden.txt", size: 1 },
      { path: "signed-out.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst.provider);
    expect(await itemsOf(run)).toEqual({
      "forbidden.txt": failed(accessDenied("destination")),
      "signed-out.txt": failed(authFailed("destination")),
    });
  });

  it("a destination too-large error reads as WebDAV's request limit only when the plan is told the destination is WebDAV", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const s3 = privateS3("plan-413").provider;
    const dst = new Proxy(s3, {
      get(target, key) {
        if (key === "stat") return async () => Promise.reject(new Fatal("x HEAD failed: HTTP 413", { status: 413 }));
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const onDav = await scanned(job, [{ path: "big.bin", size: 1 }]);
    await planStep(env.DB, onDav, job, mapper, dst, { maxItems: 500 }, await subkeys(), "webdav");
    expect(await itemsOf(onDav)).toEqual({ "big.bin": failed(TOO_LARGE_FOR_SERVER) });
    for (const dstType of ["s3", "onedrive", "gdrive", "sftp", "dropbox", "pcloud"] as const) {
      // A job holds one active run at a time: each destination type gets its own job.
      const other = await setup({ transform: "plain" });
      const elsewhere = await scanned(other.job, [{ path: "big.bin", size: 1 }]);
      await planStep(env.DB, elsewhere, other.job, other.mapper, dst, { maxItems: 500 }, await subkeys(), dstType);
      expect(await itemsOf(elsewhere), String(dstType)).toEqual({ "big.bin": failed(TOO_LARGE_FOR_DESTINATION) });
    }
  });

  // Review of 2a61807, M3: a WebDAV 405 at plan time (a lookup of such a name) reads like the
  // transfer's (FINDING 10). The plan tests the destination path, also for a job that records none.
  it("a WebDAV 405 at plan time for a name with an emoji reads NAME_CHARACTER_REFUSED; a plain name and another type keep the generic text", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const s3 = privateS3("plan-405").provider;
    const dst = new Proxy(s3, {
      get(target, key) {
        if (key === "stat") return async () => Promise.reject(new Fatal("webdav PROPFIND failed: HTTP 405", { status: 405 }));
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const emoji = `smile ${String.fromCodePoint(0x1f600)}.txt`;
    const onDav = await scanned(job, [
      { path: emoji, size: 1 },
      { path: "plain.txt", size: 1 },
    ]);
    await planStep(env.DB, onDav, job, mapper, dst, { maxItems: 500 }, await subkeys(), "webdav");
    const items = await itemsOf(onDav);
    expect(items).toEqual({
      [emoji]: failed(NAME_CHARACTER_REFUSED),
      "plain.txt": failed(providerError("destination", "HTTP 405")),
    });
    // A plain job still records no destination path for a failed item.
    expect(items[emoji]!.dstPath).toBeNull();
    const other = await setup({ transform: "plain" });
    const onS3 = await scanned(other.job, [{ path: emoji, size: 1 }]);
    await planStep(env.DB, onS3, other.job, other.mapper, dst, { maxItems: 500 }, await subkeys(), "s3");
    expect(await itemsOf(onS3)).toEqual({ [emoji]: failed(providerError("destination", "HTTP 405")) });
  });

  it("a retryable destination error fails the step and records nothing", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = privateS3("plan-transient");
    await dst.fault({ method: "HEAD", rel: "backup/slow.txt", status: 503, count: 1000 });
    const run = await scanned(job, [{ path: "good.txt", size: 1 }, { path: "slow.txt", size: 1 }]);
    await expect(planStep(env.DB, run, job, mapper, dst.provider, { maxItems: 500 }, await subkeys(), "s3")).rejects.toBeInstanceOf(Transient);
    expect(Object.values(await itemsOf(run)).map((i) => i.action)).toEqual(["pending", "pending"]);
  });

  it("an unexpected error (a bug) fails the step loudly, logging no path", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    const { job, mapper } = await setup({ transform: "encrypt" });
    const real = privateS3("plan-bug").provider;
    const buggy: Provider = Object.assign(Object.create(real) as Provider, {
      stat: async () => {
        throw new TypeError("cannot read properties of undefined (reading 'size')");
      },
    });
    const run = await scanned(job, [{ path: "tax-return.pdf", size: 1 }, { path: "b.txt", size: 1 }]);
    await expect(planStep(env.DB, run, job, mapper, buggy, { maxItems: 500 }, await subkeys(), "s3")).rejects.toBeInstanceOf(TypeError);
    expect(Object.values(await itemsOf(run)).map((i) => i.action)).toEqual(["pending", "pending"]);
    expect(lines.some((l) => l.includes(run.id) && l.includes("TypeError"))).toBe(true);
    expect(lines.filter((l) => l.includes("tax-return"))).toEqual([]);
  });

  it("logs no plaintext path while planning a job that encrypts names", async () => {
    const lines: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a) ?? String(a))).join(" "));
      });
    }
    const { job, mapper } = await setup({ transform: "encrypt" });
    const secret = "medical-records";
    const run = await scanned(job, [
      { path: `${secret}/scan.pdf`, size: 3 },
      { path: `${secret}/${"y".repeat(300)}`, size: 3 },
    ]);
    await planAll(run, job, mapper, privateWebdav("plan-logs").provider);
    expect(lines.filter((l) => l.includes(secret))).toEqual([]);
  });
});

describe("planStep and previous versions (.ecs-versions)", () => {
  it("a destination path starting with .ecs-versions fails RESERVED_NAME", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "plain" });
    const run = await scanned(job, [
      { path: ".ecs-versions", size: 1 }, // a file of that name at the top
      { path: ".ecs-versions/a.txt/20261111T093000123Z", size: 1 }, // never scanned, but never planned either
      { path: "sub/.ecs-versions", size: 1 }, // not the first segment: an ordinary file
      { path: ".ecs-versionsX/b.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, privateS3("plan-reserved").provider);
    expect(await itemsOf(run)).toEqual({
      ".ecs-versions": failed(RESERVED_NAME),
      ".ecs-versions/a.txt/20261111T093000123Z": failed(RESERVED_NAME),
      "sub/.ecs-versions": copy(await dstOf("sub/.ecs-versions")),
      ".ecs-versionsX/b.txt": copy(await dstOf(".ecs-versionsX/b.txt")),
    });
    expect(await itemsOf(run)).toMatchObject({ ".ecs-versions": { dstPath: null } });
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("(I-2) a first destination segment that folds to .ecs-versions (.ECS-Versions, .ecs-versions., NFKC) fails RESERVED_NAME too", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "plain" });
    const run = await scanned(job, [
      { path: ".ECS-Versions/a.txt", size: 1 },
      { path: ".ecs-versions./b.txt", size: 1 },
      { path: "\uFF0Eecs-versions/c.txt", size: 1 },
      { path: "docs/.ECS-Versions/d.txt", size: 1 }, // not the first segment
    ]);
    await planAll(run, job, mapper, privateS3("plan-reserved-folded").provider);
    expect(await itemsOf(run)).toEqual({
      ".ECS-Versions/a.txt": failed(RESERVED_NAME),
      ".ecs-versions./b.txt": failed(RESERVED_NAME),
      "\uFF0Eecs-versions/c.txt": failed(RESERVED_NAME),
      "docs/.ECS-Versions/d.txt": copy(await dstOf("docs/.ECS-Versions/d.txt")),
    });
  });

  it("with keepVersions on, a path whose version path exceeds the destination limit fails VERSION_PATH_TOO_LONG; with it off the same path is copied", async () => {
    // "backup/" + 4073 bytes = 4080 ≤ 4096 (WebDAV); its version path adds ".ecs-versions/" and
    // "/<19-character stamp>" (34 bytes): 4114 > 4096. Every segment stays under 255 bytes.
    const long = `${Array.from({ length: 20 }, () => "x".repeat(200)).join("/")}/${"y".repeat(53)}`;
    expect(long.length).toBe(4073);
    const files: Scanned[] = [{ path: long, size: 1 }, { path: "short.txt", size: 1 }];

    const on = await setup({ transform: "plain", encryptNames: false, keepVersions: 3 });
    expect(on.job.keepVersions).toBe(3);
    const runOn = await scanned(on.job, files);
    await planAll(runOn, on.job, on.mapper, privateWebdav("plan-vlong-on").provider);
    expect(await itemsOf(runOn)).toEqual({
      [long]: failed(VERSION_PATH_TOO_LONG),
      "short.txt": copy(await on.dstOf("short.txt")),
    });

    const off = await setup({ transform: "plain", encryptNames: false, keepVersions: 0 });
    const runOff = await scanned(off.job, files);
    await planAll(runOff, off.job, off.mapper, privateWebdav("plan-vlong-off").provider);
    expect(await itemsOf(runOff)).toEqual({
      [long]: copy(`backup/${long}`),
      "short.txt": copy(await off.dstOf("short.txt")),
    });
  });
});

/**
 * A pCloud destination over a private fake pCloud (test/fakes/fake-pcloud.ts): the adapter with its
 * real capabilities, and every `path` and `topath` its forms carried.
 */
function privatePcloud(): { provider: Provider; paths: string[]; seed(path: string, size: number): Promise<void> } {
  const fake = createFakePcloud({ region: "us" });
  const paths: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    if (req.method === "POST") {
      const form = new URLSearchParams(await req.clone().text());
      for (const k of ["path", "topath"]) {
        const v = form.get(k);
        if (v !== null) paths.push(v);
      }
    }
    return fake.handle(req);
  }) as typeof fetch;
  const provider = createPcloudProvider(
    { clientId: "plan-pcloud", clientSecret: "s", accessToken: "plan-token", region: "us", userId: PCLOUD_FAKE_USERID.us, account: "a@example.com" },
    { fetch: fetchFn, tokens: staticTokens("plan-token"), retry: { sleep: async () => {} } },
  );
  /** A file of `size` bytes at `path` (no leading "/"), its folders made, out of band: no `path` recorded. */
  const seed = async (path: string, size: number) => {
    const r = await fake.handle(
      new Request("https://api.pcloud.com/__seed", {
        method: "POST",
        body: JSON.stringify({ path: `/${path}`, bytes: btoa("x".repeat(size)) }),
        headers: { "content-type": "application/json" },
      }),
    );
    await r.body?.cancel();
    expect(r.status).toBe(204);
  };
  return { provider, paths, seed };
}

describe("planStep to pCloud: the long paths of Gate A step 7 (the pCloud plan of 2026-11-29, 10.1, R21; E1 set MAX_FORM_BYTES to 12,288)", () => {
  const utf8Bytes = (x: string) => new TextEncoder().encode(x).length;
  /** A source path whose destination path ("backup/" + it) is `total` bytes: `folders` folders of `unit` (padded with "x"), then `name`. */
  function relOf(total: number, folders: number, name: string, unit = "d"): string {
    let room = total - "backup/".length - utf8Bytes(name) - folders;
    const segs: string[] = [];
    for (let i = 0; i < folders; i++) {
      const bytes = Math.floor(room / (folders - i));
      segs.push(unit.repeat(Math.floor(bytes / utf8Bytes(unit))) + "x".repeat(bytes % utf8Bytes(unit)));
      room -= bytes;
    }
    const rel = [...segs, name].join("/");
    expect(utf8Bytes(`backup/${rel}`)).toBe(total);
    return rel;
  }

  it("previous versions 1: 3,966 ASCII bytes in 16 folders and the non-ASCII paths of 1,508 and 2,954 bytes are copied; 4,000 bytes ends VERSION_PATH_TOO_LONG, 4,001 the path text, a short name whose temp path is over 4,000 the temp text; none reads (Fatal) or no advice for, and the fake saw no request for those", async () => {
    // A name of 40 bytes: longer than the 34-byte temp name, so its temp's path is the shorter.
    const name = `${"f".repeat(36)}.txt`;
    const rels = {
      ascii3966: relOf(3966, 16, name, "a"),
      ascii4000: relOf(4000, 16, name, "b"),
      ascii4001: relOf(4001, 16, name, "c"),
      wide1508: relOf(1508, 6, "é.txt", "é"),
      wide2954: relOf(2954, 6, "é.txt", "ü"),
      // A name of 5 bytes in a folder of 3,990 bytes: the path is 3,996, its temp's 4,025.
      temp: `${relOf(3990, 4, "t".repeat(200))}/a.bin`,
    };
    const { job, mapper } = await setup({ transform: "plain", encryptNames: false, keepVersions: 1 });
    expect(job.dstPath).toBe("backup");
    const run = await scanned(
      job,
      Object.values(rels).map((path) => ({ path, size: 1 })),
    );
    const pc = privatePcloud();
    await planAll(run, job, mapper, pc.provider);
    const items = await itemsOf(run);
    expect(items).toEqual({
      [rels.ascii3966]: copy(`backup/${rels.ascii3966}`),
      [rels.wide1508]: copy(`backup/${rels.wide1508}`),
      [rels.wide2954]: copy(`backup/${rels.wide2954}`),
      // Its version path, 34 bytes longer, is over 4,000 (E1's third run: 3,969 bytes was refused so).
      [rels.ascii4000]: failed(VERSION_PATH_TOO_LONG),
      [rels.ascii4001]: failed(pathTooLong(4001, 4000, false)),
      [rels.temp]: failed(pathTooLongForTemp(4025, 4000, false)),
    });
    for (const item of Object.values(items)) {
      expect(item.error ?? "").not.toContain("(Fatal)");
      expect(item.error ?? "").not.toContain("no advice for");
    }
    for (const rel of [rels.ascii4000, rels.ascii4001, rels.temp]) {
      expect(pc.paths.filter((p) => p === `/backup/${rel}` || p.startsWith(`/backup/${rel}/`)), rel).toEqual([]);
    }
  });

  it("(speed plan 2026-12-18, Task 4 review F2) the same paths with the step's DstView, as the Workflow plans (one view a step), over a destination whose folders exist: the same outcomes, and still no request for a refused path", async () => {
    const name = `${"f".repeat(36)}.txt`;
    const rels = {
      ascii3966: relOf(3966, 16, name, "a"),
      ascii4000: relOf(4000, 16, name, "b"),
      ascii4001: relOf(4001, 16, name, "c"),
      wide1508: relOf(1508, 6, "é.txt", "é"),
      wide2954: relOf(2954, 6, "é.txt", "ü"),
      temp: `${relOf(3990, 4, "t".repeat(200))}/a.bin`,
    };
    const parentOf = (rel: string) => rel.slice(0, rel.lastIndexOf("/"));
    // A second file beside each copied one, so that the view lists its folder (a folder's first
    // lookup is a stat, its second a listing); a name shorter than the 40-byte one, so that its
    // own path, its temp's and its version's are all within 4,000.
    const copied = [rels.ascii3966, rels.wide1508, rels.wide2954];
    const siblings = copied.map((rel) => `${parentOf(rel)}/second.bin`);
    const { job, mapper } = await setup({ transform: "plain", encryptNames: false, keepVersions: 1 });
    expect(job.dstPath).toBe("backup");
    const run = await scanned(
      job,
      [...Object.values(rels), ...siblings].map((path) => ({ path, size: 1 })),
    );
    const pc = privatePcloud();
    // Every folder there, the refused paths' folders too (a file in each, none at a planned path).
    for (const rel of Object.values(rels)) await pc.seed(`backup/${parentOf(rel)}/seed.bin`, 2);
    await planWithViews(run, job, mapper, pc.provider, () => new DstView(pc.provider, job.dstPath), "pcloud");
    const items = await itemsOf(run);
    expect(items).toEqual({
      [rels.ascii3966]: copy(`backup/${rels.ascii3966}`),
      [rels.wide1508]: copy(`backup/${rels.wide1508}`),
      [rels.wide2954]: copy(`backup/${rels.wide2954}`),
      ...Object.fromEntries(siblings.map((rel) => [rel, copy(`backup/${rel}`)])),
      [rels.ascii4000]: failed(VERSION_PATH_TOO_LONG),
      [rels.ascii4001]: failed(pathTooLong(4001, 4000, false)),
      [rels.temp]: failed(pathTooLongForTemp(4025, 4000, false)),
    });
    for (const item of Object.values(items)) {
      expect(item.error ?? "").not.toContain("(Fatal)");
      expect(item.error ?? "").not.toContain("no advice for");
    }
    // The view listed the root and the copied files' folders (so the walk went through them).
    expect(pc.paths).toContain("/backup");
    for (const rel of copied) expect(pc.paths, rel).toContain(`/backup/${parentOf(rel)}`);
    for (const rel of [rels.ascii4000, rels.ascii4001, rels.temp]) {
      expect(pc.paths.filter((p) => p === `/backup/${rel}` || p.startsWith(`/backup/${rel}/`)), rel).toEqual([]);
    }
  });
});

describe("planStep and entries flagged for repair (a verify run found the copy missing or damaged)", () => {
  it("a file whose entry is flagged for repair is copied although the index says it is unchanged, with no destination request", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const files: Scanned[] = [{ path: "a.jpg", size: 100 }, { path: "b.jpg", size: 200 }];
    await seedIndex(job, mapper, files);
    await flagForRepair(job, ["a.jpg"]);
    const { provider, reads, stats } = countingReads(privateS3("plan-repair").provider);
    const run = await scanned(job, files);
    await planAll(run, job, mapper, provider);

    expect(await itemsOf(run)).toEqual({
      "a.jpg": copy(await dstOf("a.jpg")),
      "b.jpg": skip(await dstOf("b.jpg")),
    });
    expect(stats).toEqual([]);
    expect(reads).toEqual([]);
    const after = await reload(run);
    expect(after.filesSkipped).toBe(1); // b.jpg only
    expect(after.bytesDone).toBe(200);
    // The plan does not clear the flag: only the copy's index upsert does.
    expect((await getEntries(env.DB, job.id, ["a.jpg"])).get("a.jpg")?.repair).toBe(true);
  });

  it("a flagged entry made under another key id is copied, not re-proved", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: false });
    const dst = privateS3("plan-repair-keyid");
    // A copy that would open under this key: unflagged, the re-proof would skip it (see I1 above).
    await dst.putBytes(await dstOf("a.txt"), await ecs1File(await subkeys(), 100), NEWER);
    await seedIndex(job, mapper, [{ path: "a.txt", size: 100 }], { keyId: (await otherKeys()).fingerprint });
    await flagForRepair(job, ["a.txt"]);
    const before = (await getEntries(env.DB, job.id, ["a.txt"])).get("a.txt");
    expect(before?.repair).toBe(true);
    const { provider, reads, stats } = countingReads(dst.provider);
    const run = await scanned(job, [{ path: "a.txt", size: 100 }]);
    await planAll(run, job, mapper, provider);

    expect(await itemsOf(run)).toEqual({ "a.txt": copy(await dstOf("a.txt")) });
    expect(stats).toEqual([]);
    expect(reads).toEqual([]);
    expect((await reload(run)).filesSkipped).toBe(0);
    // Not re-proved: the entry is untouched (old key id, flag still set).
    expect((await getEntries(env.DB, job.id, ["a.txt"])).get("a.txt")).toEqual(before);
  });

  it("a flagged entry's file with an unsupported or reserved name still fails as before", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const earlier = await newRun(job.id);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    const paths = ["a/../b.txt", ".ecs-versions/a.txt", "ok.txt"];
    for (const path of paths) {
      const e = entry({ path, size: 1 });
      await upsertEntry(env.DB, {
        jobId: job.id,
        path,
        size: 1,
        mtime: e.mtime,
        validator: e.validator,
        dstPath: `backup/${path}`,
        dstSize: 1,
        lastRunId: earlier.id,
        keyId: null,
      });
    }
    await flagForRepair(job, paths);
    const run = await scanned(job, paths.map((path) => ({ path, size: 1 })));
    await planAll(run, job, mapper, privateS3("plan-repair-names").provider);
    expect(await itemsOf(run)).toEqual({
      "a/../b.txt": failed(UNSUPPORTED_NAME),
      ".ecs-versions/a.txt": failed(RESERVED_NAME),
      "ok.txt": copy("backup/ok.txt"),
    });
    expect(await itemsOf(run)).toMatchObject({ "a/../b.txt": { dstPath: null }, ".ecs-versions/a.txt": { dstPath: null } });
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("(review M5) a flagged entry whose source file is absent from the scan is left alone: flag kept, no item", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    await seedIndex(job, mapper, [{ path: "here.jpg", size: 10 }, { path: "gone.jpg", size: 20 }]);
    await flagForRepair(job, ["here.jpg", "gone.jpg"]);
    const before = (await getEntries(env.DB, job.id, ["gone.jpg"])).get("gone.jpg");
    const { provider, reads, stats } = countingReads(privateS3("plan-repair-gone").provider);
    const run = await scanned(job, [{ path: "here.jpg", size: 10 }]);
    await planAll(run, job, mapper, provider);
    expect(await itemsOf(run)).toEqual({ "here.jpg": copy(await dstOf("here.jpg")) });
    expect(stats).toEqual([]);
    expect(reads).toEqual([]);
    expect(before?.repair).toBe(true);
    expect((await getEntries(env.DB, job.id, ["gone.jpg"])).get("gone.jpg")).toEqual(before);
    expect(await reload(run)).toMatchObject({ filesFailed: 0, filesSkipped: 0 });
  });

  it("an unflagged, unchanged entry beside a flagged one is skipped", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt" });
    const files: Scanned[] = [
      { path: "flagged.jpg", size: 10 },
      { path: "plain-old.jpg", size: 20 },
      { path: "also-old.jpg", size: 30 },
    ];
    await seedIndex(job, mapper, files);
    await flagForRepair(job, ["flagged.jpg"]);
    const run = await scanned(job, files);
    // One step plans all three.
    expect(await planAll(run, job, mapper, privateS3("plan-repair-beside").provider)).toBe(1);
    expect(await itemsOf(run)).toEqual({
      "flagged.jpg": copy(await dstOf("flagged.jpg")),
      "plain-old.jpg": skip(await dstOf("plain-old.jpg")),
      "also-old.jpg": skip(await dstOf("also-old.jpg")),
    });
    const after = await reload(run);
    expect(after.filesSkipped).toBe(2);
    expect(after.bytesDone).toBe(50);
  });
});

describe("planStep and names the destination would store as empty (encodeNames on)", () => {
  /** An S3 remote's provider with `encodeNames` on and `prefix`; only its `names` are used (never called). */
  const encodedS3 = (prefix: string) =>
    createS3Provider({
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket: "t10-names",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
      prefix,
      fixedPartSize: true,
      encodeNames: true,
    });
  /** A Google Drive remote's provider with `encodeNames` on; only its `names` are used (never called). */
  const encodedDrive = () =>
    createGdriveProvider(
      {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
        account: "me@example.com",
        accountId: "00000000000000000001",
        encodeNames: true,
      },
      { tokens: staticTokens("token") },
    );
  /** `p` answering with the `names` of `named` (the storage under test); every request goes to `p`. */
  const withNamesOf = (p: Provider, named: Provider): Provider =>
    new Proxy(p, {
      get(target, key) {
        if (key === "names") return named.names;
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });

  it("S3 without a prefix: the empty key and a zero-byte key ending in / are refused before any request; others are copied", async () => {
    const { job, mapper } = await setup({ transform: "plain", dstPath: "" });
    const { provider, stats } = countingReads(withNamesOf(privateS3("plan-empty-s3").provider, encodedS3("")));
    const run = await scanned(job, [
      { path: "‛", size: 5 }, // the key "": S3 cannot hold it
      { path: "a/‛", size: 5 }, // the key "a/" holding data: listed back as the file a/‛
      { path: "b/‛", size: 0 }, // the key "b/" with no data: a folder marker, never listed as a file
      { path: "c/‛/x.txt", size: 0 }, // "c//x.txt": an empty segment inside a key is fine
      { path: "‛x", size: 1 }, // natively "‛‛x": not empty
    ]);
    await planAll(run, job, mapper, provider);

    const refused = emptyNativeName("S3");
    expect(refused).toMatch(/^not copied: this name cannot be stored on S3 \(it would become an empty name\)/);
    expect(refused).toMatch(/Rename it at the source$/);
    expect(await itemsOf(run)).toEqual({
      "‛": failed(refused),
      "a/‛": copy("a/‛"),
      "b/‛": failed(refused),
      "c/‛/x.txt": copy("c/‛/x.txt"),
      "‛x": copy("‛x"),
    });
    // Refused in the plan: no request for them (never a run failure, never a Fatal from the adapter).
    const statted = stats.map((a) => a[0]);
    expect(statted).not.toContain("‛");
    expect(statted).not.toContain("b/‛");
    expect(await reload(run)).toMatchObject({ filesFailed: 2 });
  });

  it("S3 with a prefix: a root-level ‛ holding data is stored (its key is the prefix with /), a zero-byte one is refused", async () => {
    const empty = encodedS3("base").names?.emptyNames;
    expect(empty?.storage).toBe("S3");
    expect(empty?.refuses("‛", 5)).toBe(false);
    expect(empty?.refuses("‛", 0)).toBe(true);
    expect(empty?.refuses("a/‛", 5)).toBe(false);
    expect(empty?.refuses("a/‛", 0)).toBe(true);
    expect(empty?.refuses("‛/a", 0)).toBe(false);
    // Without a prefix the root-level ‛ is the empty key whatever its size.
    expect(encodedS3("").names?.emptyNames?.refuses("‛", 5)).toBe(true);

    const { job, mapper } = await setup({ transform: "plain", dstPath: "" });
    const dst = withNamesOf(privateS3("plan-empty-s3-prefix").provider, encodedS3("base"));
    const run = await scanned(job, [
      { path: "‛", size: 5 },
      { path: "d/‛", size: 0 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({ "‛": copy("‛"), "d/‛": failed(emptyNativeName("S3")) });
  });

  it("Google Drive: a ‛ segment anywhere in the path is refused, whatever the size", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = withNamesOf(privateS3("plan-empty-drive").provider, encodedDrive());
    expect(dst.names?.emptyNames?.storage).toBe("Google Drive");
    const run = await scanned(job, [
      { path: "‛", size: 5 },
      { path: "a/‛/x.txt", size: 3 },
      { path: "‛x", size: 1 }, // natively "‛‛x"
      { path: "ok.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);

    const refused = emptyNativeName("Google Drive");
    expect(refused).toMatch(/^not copied: this name cannot be stored on Google Drive \(it would become an empty name\)/);
    expect(await itemsOf(run)).toEqual({
      "‛": failed(refused),
      "a/‛/x.txt": failed(refused),
      "‛x": copy("backup/‛x"),
      "ok.txt": copy("backup/ok.txt"),
    });
  });

  it("with the option off, ‛ is an ordinary name: nothing is refused", async () => {
    const { job, mapper } = await setup({ transform: "plain", dstPath: "" });
    expect(privateS3("plan-empty-off").provider.names).toBeUndefined();
    const run = await scanned(job, [{ path: "‛", size: 0 }]);
    await planAll(run, job, mapper, privateS3("plan-empty-off").provider);
    expect(await itemsOf(run)).toEqual({ "‛": copy("‛") });
  });
});

describe("planStep and names that differ only in case or Unicode form (goal 8a)", () => {
  /**
   * Items as the scan records them for a job copying to `dst`: with each file's clash key exactly
   * when and as the Workflow computes them (`clashCheckApplies`, `clashKeyFor`;
   * src/workflows/transfer-run.ts foldsFor).
   */
  async function scannedWithFolds(job: Job, mapper: PathMapper, dst: Provider, files: Scanned[], into?: Run): Promise<Run> {
    const run = into ?? (await newRun(job.id));
    let folds: Map<string, string> | undefined;
    if (clashCheckApplies(job, dst.capabilities)) {
      folds = new Map();
      const keyOf = clashKeyFor(job, dst.capabilities);
      for (const f of files) {
        try {
          folds.set(f.path, keyOf(await mapper.toDst(f.path)));
        } catch (err) {
          if (!(err instanceof UnmappableName)) throw err;
        }
      }
    }
    for (const group of insertScannedStmts(env.DB, run.id, files.map(entry), null, folds)) await env.DB.batch(group);
    return run;
  }

  /** A destination that may ignore case (WebDAV: caseSensitiveNames false). */
  const mayMerge = (label: string) => {
    const dst = privateWebdav(label).provider;
    expect(dst.capabilities.caseSensitiveNames).toBe(false);
    return dst;
  };

  it("of A.txt and a.txt the first in code-point order is copied and the other fails", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-case");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "Docs/a.txt", size: 1 },
      { path: "Docs/A.txt", size: 2 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "Docs/A.txt": copy("backup/Docs/A.txt"),
      "Docs/a.txt": failed(nameClash("case", "A.txt")),
    });
    expect((await reload(run)).filesFailed).toBe(1);
  });

  it("NFC and NFD forms of one name: the larger path fails naming the other form", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-form");
    const nfc = "caf\u00e9.txt";
    const nfd = "cafe\u0301.txt"; // "e" (U+0065) sorts before "é" (U+00E9): NFD is first
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: nfc, size: 1 },
      { path: nfd, size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      [nfd]: copy(`backup/${nfd}`),
      [nfc]: failed(nameClash("form", nfd)),
    });
  });

  it("a group of three: only the first is copied", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-three");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "a.txt", size: 1 },
      { path: "A.txt", size: 1 },
      { path: "A.TXT", size: 1 },
      { path: "other.txt", size: 1 },
    ]);
    // A step of one item at a time: the group's members are planned in different steps.
    await planAll(run, job, mapper, dst, 1);
    expect(await itemsOf(run)).toEqual({
      "A.TXT": copy("backup/A.TXT"),
      "A.txt": failed(nameClash("case", "A.TXT")),
      "a.txt": failed(nameClash("case", "A.TXT")),
      "other.txt": copy("backup/other.txt"),
    });
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("folders differing only in case with one file name each: the loser reads the folder variant naming the other folder", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-folders");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "docs/a.txt", size: 1 },
      { path: "Docs/a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    const items = await itemsOf(run);
    expect(items).toEqual({
      "Docs/a.txt": copy("backup/Docs/a.txt"),
      "docs/a.txt": failed(nameClash("case", "Docs", "folder")),
    });
    expect(items["docs/a.txt"]!.error).toBe(
      "not copied: a folder on this file's path differs only in upper/lower case from the folder “Docs” beside it; this destination may ignore case and would merge the two folders, overwriting files of the same name. Rename one folder, use encrypted names, or back up to S3, R2 or Google Drive",
    );
  });

  it("folders differing only in Unicode form: the folder variant of the form message", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-folders-form");
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301"; // sorts first
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: `${nfc}/a.txt`, size: 1 },
      { path: `${nfd}/a.txt`, size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      [`${nfd}/a.txt`]: copy(`backup/${nfd}/a.txt`),
      [`${nfc}/a.txt`]: failed(nameClash("form", nfd, "folder")),
    });
  });

  it("different files in folders that differ in case are both copied", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-folders-ok");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "Docs/a.txt", size: 1 },
      { path: "docs/b.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "Docs/a.txt": copy("backup/Docs/a.txt"),
      "docs/b.txt": copy("backup/docs/b.txt"),
    });
  });

  it("a decrypt job names the decrypted other name, never ciphertext", async () => {
    const keys = await subkeys();
    const enc = await pathMapper((await setup({ transform: "encrypt" })).job, keys);
    const { job, mapper } = await setup({ transform: "decrypt" });
    const dst = mayMerge("clash-decrypt");
    const upper = await enc.toDst("A.txt");
    const lower = await enc.toDst("a.txt");
    const size = ciphertextSize(5, DEFAULT_CHUNK_SIZE);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: upper, size },
      { path: lower, size },
      { path: "stray.txt", size: 5 }, // no fold (not an encrypted name): skipped (goal 5)
    ]);
    await planAll(run, job, mapper, dst);
    // The copied one is the first in code-point order of the source (encrypted) paths.
    const [first, second] = upper < lower ? [upper, lower] : [lower, upper];
    const firstName = first === upper ? "A.txt" : "a.txt";
    const items = await itemsOf(run);
    expect(items).toEqual({
      [first]: copy(`backup/${firstName}`),
      [second]: failed(nameClash("case", firstName)),
      "stray.txt": stray,
    });
    expect(items[second]!.error).not.toContain(first);
    expect(items[second]!.error).not.toContain(second);
  });

  describe("two stored forms of one name at a decrypt job's source (plan 2026-12-04 Ruling 17)", () => {
    // A 200-byte name: its encrypted name (365 characters) is split on a 255 storage. Upper and
    // lower case, so the key on a destination that may merge names (lower-cased) differs from the
    // exact path, the key where names are kept apart.
    const name = `${"N".repeat(100)}${"n".repeat(100)}`;
    const size = ciphertextSize(5, DEFAULT_CHUNK_SIZE);
    async function forms(): Promise<{ whole: string; split: string }> {
      const keys = await subkeys();
      const whole = await encryptPath(keys, name);
      const split = await encryptPath(keys, name, { splitOver: 255 });
      expect(whole.split("/")).toHaveLength(1);
      expect(split.split("/").length).toBeGreaterThan(1);
      // "0" (a piece's marker) sorts before every character of the base32 alphabet.
      expect(split < whole).toBe(true);
      return { whole, split };
    }
    const destinations = () =>
      [
        ["s3 (keeps names apart)", privateS3("two-forms-s3").provider],
        ["webdav (may merge names)", mayMerge("two-forms-dav")],
      ] as const;
    const duplicate = (dstPath: string) => ({ action: "copy", status: "failed", dstPath, error: DUPLICATE_STORED_NAME });
    const foldsOf = async (run: Run) => {
      const { results } = await env.DB.prepare("SELECT path, fold FROM run_items WHERE run_id = ?").bind(run.id).all<{ path: string; fold: string | null }>();
      return Object.fromEntries(results.map((r) => [r.path, r.fold]));
    };

    it("both forms in one run, on each kind of destination: the first source path in code-point order (the split one) is planned, the other fails DUPLICATE_STORED_NAME", async () => {
      const { whole, split } = await forms();
      for (const [label, dst] of destinations()) {
        const { job, mapper } = await setup({ transform: "decrypt", encryptNames: true });
        expect(clashCheckApplies(job, dst.capabilities), label).toBe(true);
        const run = await scannedWithFolds(job, mapper, dst, [
          { path: whole, size },
          { path: split, size },
        ]);
        // The key: the exact destination-relative path where names are kept apart, else clashKey.
        const key = dst.capabilities.caseSensitiveNames ? name : clashKey(name);
        expect(await foldsOf(run), label).toEqual({ [whole]: key, [split]: key });
        await planAll(run, job, mapper, dst);
        const items = await itemsOf(run);
        expect(items, label).toEqual({ [split]: copy(`backup/${name}`), [whole]: duplicate(`backup/${name}`) });
        // A fixed text: no name, no ciphertext.
        expect(items[whole]!.error).not.toContain(name);
        expect(items[whole]!.error).not.toContain(whole);
        expect(await reload(run), label).toMatchObject({ filesFailed: 1 });
      }
    });

    it("when the job's index already holds one of the two, that one wins, on each kind of destination", async () => {
      const { whole, split } = await forms();
      for (const [label, dst] of destinations()) {
        const { job, mapper } = await setup({ transform: "decrypt", encryptNames: true });
        // The whole form, which sorts second, was restored by an earlier run.
        await seedIndex(job, mapper, [{ path: whole, size }]);
        const run = await scannedWithFolds(job, mapper, dst, [
          { path: whole, size },
          { path: split, size },
        ]);
        await planAll(run, job, mapper, dst);
        expect(await itemsOf(run), label).toEqual({ [whole]: skip(`backup/${name}`), [split]: duplicate(`backup/${name}`) });
      }
    });

    it("two names that differ only in case: both planned where names are kept apart; on a destination that may merge names, today's case text", async () => {
      const keys = await subkeys();
      const upper = await encryptPath(keys, "A.txt");
      const lower = await encryptPath(keys, "a.txt");
      const [first, second] = upper < lower ? [upper, lower] : [lower, upper];
      const firstName = first === upper ? "A.txt" : "a.txt";
      const secondName = first === upper ? "a.txt" : "A.txt";
      const files = [
        { path: upper, size },
        { path: lower, size },
      ];
      const [[, s3], [, dav]] = destinations();
      const apart = await setup({ transform: "decrypt", encryptNames: true });
      const apartRun = await scannedWithFolds(apart.job, apart.mapper, s3, files);
      await planAll(apartRun, apart.job, apart.mapper, s3);
      expect(await itemsOf(apartRun)).toEqual({ [upper]: copy("backup/A.txt"), [lower]: copy("backup/a.txt") });
      const merging = await setup({ transform: "decrypt", encryptNames: true });
      const mergingRun = await scannedWithFolds(merging.job, merging.mapper, dav, files);
      await planAll(mergingRun, merging.job, merging.mapper, dav);
      expect(await itemsOf(mergingRun)).toEqual({
        [first]: copy(`backup/${firstName}`),
        [second]: { action: "copy", status: "failed", dstPath: `backup/${secondName}`, error: nameClash("case", firstName) },
      });
    });
  });

  it("items without a fold are never failed for a clash (encrypted names, or a case-sensitive destination)", async () => {
    const files = [
      { path: "A.txt", size: 1 },
      { path: "a.txt", size: 1 },
    ];
    // Encrypted names: no clash is possible, the scan stores no fold.
    const encrypting = await setup({ transform: "encrypt" });
    const webdav = mayMerge("clash-encrypted");
    const encRun = await scannedWithFolds(encrypting.job, encrypting.mapper, webdav, files);
    await planAll(encRun, encrypting.job, encrypting.mapper, webdav);
    expect(await itemsOf(encRun)).toEqual({
      "A.txt": copy(await encrypting.dstOf("A.txt")),
      "a.txt": copy(await encrypting.dstOf("a.txt")),
    });
    // A destination that keeps names apart (S3): no fold either.
    const plain = await setup({ transform: "plain" });
    const s3 = privateS3("clash-s3").provider;
    expect(s3.capabilities.caseSensitiveNames).toBe(true);
    const s3Run = await scannedWithFolds(plain.job, plain.mapper, s3, files);
    await planAll(s3Run, plain.job, plain.mapper, s3);
    expect(await itemsOf(s3Run)).toEqual({ "A.txt": copy("backup/A.txt"), "a.txt": copy("backup/a.txt") });
    // Items recorded without folds (a scan before this version): planned as before. Another job:
    // a job has one active run at a time.
    const older = await setup({ transform: "plain" });
    const oldRun = await scanned(older.job, files);
    const dst = mayMerge("clash-no-fold");
    await planAll(oldRun, older.job, older.mapper, dst);
    expect(await itemsOf(oldRun)).toEqual({ "A.txt": copy("backup/A.txt"), "a.txt": copy("backup/a.txt") });
  });

  it("the twin lookup uses run_items_fold", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${clashLookupSql(2)}`)
      .bind("run-x", "job-x", "a.txt", "b.txt")
      .all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    // The twins by (run_id, fold); each looked-up path by the primary key; each twin's index
    // entry by the primary key of index_entries; no scan of the run or of the index.
    expect(plan).toMatch(/SEARCH (TABLE run_items AS )?b USING (COVERING )?INDEX run_items_fold \(run_id=\? AND fold=\?\)/);
    expect(plan).toMatch(/SEARCH (TABLE run_items AS )?a USING (COVERING )?INDEX \S+ \(run_id=\? AND path=\?\)/);
    expect(plan).toMatch(/SEARCH (TABLE index_entries AS )?e USING (COVERING )?INDEX \S+ \(job_id=\? AND path=\?\)/);
    expect(plan).not.toMatch(/SCAN (TABLE run_items AS )?[ab]\b/);
    expect(plan).not.toMatch(/SCAN (TABLE index_entries AS )?e\b/);
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("(final review I-2) a backed-up a.txt keeps winning when A.txt appears beside it: A.txt fails, a.txt is skipped as unchanged", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-indexed");
    // An earlier run backed up a.txt alone; now A.txt (which sorts first) appears.
    await seedIndex(job, mapper, [{ path: "a.txt", size: 1 }]);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "a.txt": skip("backup/a.txt"),
      // A plain job's clash failure records no destination path (only a decrypt job's does).
      "A.txt": { action: "copy", status: "failed", dstPath: null, error: nameClash("case", "a.txt") },
    });
    expect((await getEntry(env.DB, job.id, "a.txt"))?.dstPath).toBe("backup/a.txt");
    expect(await getEntry(env.DB, job.id, "A.txt")).toBeNull();
  });

  it("(final review I-2) the lookup sees the winner in both directions, across plan steps of one item", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-indexed-steps");
    // The indexed member sorts last: the twins before it must name it, also when planned alone.
    await seedIndex(job, mapper, [{ path: "a.txt", size: 1 }]);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "A.TXT", size: 3 },
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst, 1);
    expect(await itemsOf(run)).toEqual({
      "A.TXT": failed(nameClash("case", "a.txt")),
      "A.txt": failed(nameClash("case", "a.txt")),
      "a.txt": skip("backup/a.txt"),
    });
  });

  it("(final review I-2) when several twins are indexed, the first in code-point order wins", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-indexed-both");
    // Both were backed up (e.g. to a destination that kept them apart before this job moved here).
    await seedIndex(job, mapper, [
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "A.txt": skip("backup/A.txt"),
      "a.txt": failed(nameClash("case", "A.txt")),
    });
  });

  // Plan 2026-12-02 "fewer D1 writes", Task 3: the clash check stays where it is in the order of
  // checks (after the mapping and the limits, before the empty-name, reserved, version-limit,
  // repair and unchanged checks). These pin today's behaviour before settleLocally is extracted.
  it("(fewer D1 writes, Task 3) an unchanged indexed file that loses its clash fails with nameClash: it is never skipped as unchanged", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-pin-unchanged");
    // Both indexed and unchanged: the first in code-point order wins, the other loses.
    await seedIndex(job, mapper, [
      { path: "Docs/A.txt", size: 2 },
      { path: "Docs/a.txt", size: 1 },
    ]);
    const before = await getEntry(env.DB, job.id, "Docs/a.txt");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "Docs/A.txt", size: 2 },
      { path: "Docs/a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "Docs/A.txt": skip("backup/Docs/A.txt"),
      "Docs/a.txt": { action: "copy", status: "failed", dstPath: null, error: nameClash("case", "A.txt") },
    });
    expect(await reload(run)).toMatchObject({ filesSkipped: 1, filesFailed: 1 });
    // The loser's entry is left as it was.
    expect(await getEntry(env.DB, job.id, "Docs/a.txt")).toEqual(before);
  });

  it("(fewer D1 writes, Task 3) a loser whose entry is flagged for repair fails with nameClash: the clash comes before the repair", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-pin-repair");
    await seedIndex(job, mapper, [
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    await flagForRepair(job, ["a.txt"]);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "A.txt", size: 2 },
      { path: "a.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "A.txt": skip("backup/A.txt"),
      "a.txt": failed(nameClash("case", "A.txt")),
    });
    // Not copied, so the flag stays for a later run.
    expect((await getEntries(env.DB, job.id, ["a.txt"])).get("a.txt")?.repair).toBe(true);
  });

  it("(fewer D1 writes, Task 3) a loser whose first segment is reserved reports the clash, not RESERVED_NAME; the winner reports RESERVED_NAME", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-pin-reserved");
    // ".ECS-VERSIONS" sorts before ".ecs-versions" ("E" < "e"): it wins, and is reserved itself.
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: ".ecs-versions/x.txt", size: 1 },
      { path: ".ECS-VERSIONS/x.txt", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      ".ECS-VERSIONS/x.txt": failed(RESERVED_NAME),
      ".ecs-versions/x.txt": failed(nameClash("case", ".ECS-VERSIONS", "folder")),
    });
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("(fewer D1 writes, Task 3, review M5) a loser whose name the destination would store as empty reports the clash; the winner reports the empty name", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    // WebDAV's capabilities (names may merge) with Google Drive's name rules: ‛ anywhere is refused.
    const dav = mayMerge("clash-pin-empty");
    const drive = createGdriveProvider(
      {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
        account: "me@example.com",
        accountId: "00000000000000000001",
        encodeNames: true,
      },
      { tokens: staticTokens("token") },
    );
    const dst = new Proxy(dav, {
      get(target, key) {
        if (key === "names") return drive.names;
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    expect(dst.names?.emptyNames?.storage).toBe("Google Drive");
    // "A" sorts before "a": A/‛ wins its group, and is itself refused.
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: "a/\u201b", size: 1 },
      { path: "A/\u201b", size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      "A/\u201b": failed(emptyNativeName("Google Drive")),
      "a/\u201b": failed(nameClash("case", "A", "folder")),
    });
  });

  it("(fewer D1 writes, Task 3, review M5) a loser whose version path is too long reports the clash; the winner reports VERSION_PATH_TOO_LONG", async () => {
    // As the version-path test: the path fits WebDAV (4080 ≤ 4096 bytes), its version path does not.
    const dir = Array.from({ length: 20 }, () => "x".repeat(200)).join("/");
    const upper = `${dir}/${"Y".repeat(53)}`;
    const lower = `${dir}/${"y".repeat(53)}`;
    const { job, mapper } = await setup({ transform: "plain", encryptNames: false, keepVersions: 3 });
    const dst = mayMerge("clash-pin-version");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: lower, size: 1 },
      { path: upper, size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      [upper]: failed(VERSION_PATH_TOO_LONG),
      [lower]: failed(nameClash("case", "Y".repeat(53))),
    });
  });

  it("(fewer D1 writes, Task 4, review M6) an entry adopted on a job whose names can clash stores its item's clash key", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dav = privateWebdav("clash-adopt-fold");
    expect(dav.provider.capabilities.caseSensitiveNames).toBe(false);
    await dav.put("backup/Docs/A.txt", 7, NEWER);
    const run = await scannedWithFolds(job, mapper, dav.provider, [{ path: "Docs/A.txt", size: 7 }]);
    await planAll(run, job, mapper, dav.provider);
    expect(await itemsOf(run)).toEqual({ "Docs/A.txt": skip("backup/Docs/A.txt") });
    const stored = await env.DB.prepare("SELECT fold, last_run_id FROM index_entries WHERE job_id = ? AND path = ?")
      .bind(job.id, "Docs/A.txt")
      .first();
    expect(stored).toEqual({ fold: "docs/a.txt", last_run_id: run.id });
  });

  // Plan 2026-12-02 "fewer D1 writes", Task 8 (Ruling 5): a file the run's scan settled has no
  // item; its index entry stores its clash key and carries the run's mark. It takes part in its
  // clash group, and a settled member always wins.

  /**
   * Settles `paths` in `run` as the scan does on a job whose names can clash: each entry stores
   * the clash key of its mapped path (the scan's backfill), then carries the run's mark and is
   * counted (`markSeenStmts`).
   */
  async function settleIn(run: Run, job: Job, mapper: PathMapper, paths: string[]): Promise<void> {
    const pairs = await Promise.all(paths.map(async (path) => ({ path, fold: clashKey(await mapper.toDst(path)) })));
    const stmts = backfillFoldStmts(env.DB, job.id, pairs);
    if (stmts.length > 0) await env.DB.batch(stmts);
    for (const g of markSeenStmts(env.DB, run.id, job.id, paths)) {
      const [, mark] = await env.DB.batch(g.stmts);
      expect(mark!.meta.changes).toBe(paths.length);
    }
  }

  const markOf = async (job: Job, path: string) => (await getEntry(env.DB, job.id, path))?.seenRunId ?? null;

  it("(fewer D1 writes, Task 8) a settled A.txt wins against a new a.txt, and a settled a.txt against a new A.txt that sorts first: the new one fails nameClash naming the settled one", async () => {
    for (const [settled, other] of [
      ["Docs/A.txt", "Docs/a.txt"],
      ["Docs/a.txt", "Docs/A.txt"],
    ] as const) {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge(`clash-settled-new-${settled === "Docs/A.txt" ? "upper" : "lower"}`);
      await seedIndex(job, mapper, [{ path: settled, size: 1 }]);
      const run = await newRun(job.id);
      await settleIn(run, job, mapper, [settled]);
      await scannedWithFolds(job, mapper, dst, [{ path: other, size: 2 }], run);
      await planAll(run, job, mapper, dst);
      const name = settled.slice("Docs/".length);
      expect(await itemsOf(run), settled).toEqual({ [other]: failed(nameClash("case", name)) });
      // The settled file stays skipped: counted, marked, no item; nothing written for the loser.
      expect(await markOf(job, settled), settled).toBe(run.id);
      expect(await reload(run), settled).toMatchObject({ filesTotal: 2, filesSkipped: 1, filesUnchanged: 1, filesFailed: 1 });
      expect(await getEntry(env.DB, job.id, other), settled).toBeNull();
    }
  });

  it("(fewer D1 writes, Task 8, Ruling 5) a settled A.txt beside an indexed a.txt that is a row (its fold was not stored yet): the settled one wins whichever sorts first; the next run, both folds stored, applies today's rule", async () => {
    for (const [settled, other] of [
      ["A.txt", "a.txt"],
      ["a.txt", "A.txt"],
    ] as const) {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge(`clash-settled-indexed-${settled === "A.txt" ? "upper" : "lower"}`);
      // Both backed up (e.g. before this job moved to a destination that may ignore case).
      await seedIndex(job, mapper, [
        { path: settled, size: 1 },
        { path: other, size: 2 },
      ]);
      const before = await getEntry(env.DB, job.id, other);
      const run = await newRun(job.id);
      await settleIn(run, job, mapper, [settled]);
      await scannedWithFolds(job, mapper, dst, [{ path: other, size: 2 }], run);
      await planAll(run, job, mapper, dst);
      // Today the first in code-point order would win; now the settled one stays unchanged and the
      // row fails (nothing is overwritten either way).
      expect(await itemsOf(run), settled).toEqual({ [other]: failed(nameClash("case", settled)) });
      expect(await markOf(job, settled), settled).toBe(run.id);
      expect(await getEntry(env.DB, job.id, other), settled).toEqual(before);

      // The next run: both entries store the fold (the scan backfills the row's), so neither
      // settles; both are rows and the first in code-point order wins, as today.
      expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
      await env.DB.batch(backfillFoldStmts(env.DB, job.id, [{ path: other, fold: clashKey(other) }]));
      const next = await scannedWithFolds(job, mapper, dst, [
        { path: settled, size: 1 },
        { path: other, size: 2 },
      ]);
      await planAll(next, job, mapper, dst);
      expect(await itemsOf(next), settled).toEqual({
        "A.txt": skip("backup/A.txt"),
        "a.txt": failed(nameClash("case", "A.txt")),
      });
    }
  });

  it("(fewer D1 writes, Task 8) a mark of an earlier run, or an entry with the fold that is not marked, never wins: today's rule", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-settled-earlier");
    await seedIndex(job, mapper, [{ path: "a.txt", size: 1 }]);
    // An earlier run settled a.txt; a.txt is gone at the source now and A.txt is new.
    const earlier = await newRun(job.id);
    await settleIn(earlier, job, mapper, ["a.txt"]);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    const run = await scannedWithFolds(job, mapper, dst, [{ path: "A.txt", size: 2 }]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({ "A.txt": copy("backup/A.txt") });
  });

  it("(fewer D1 writes, Task 8) clashGroup lists a settled member first, then the rows in code-point order; marks of another run and entries with a row are not members of their own", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-settled-group");
    await seedIndex(job, mapper, [
      { path: "x.TXT", size: 1 },
      { path: "X.txt", size: 2 },
    ]);
    const run = await newRun(job.id);
    await settleIn(run, job, mapper, ["x.TXT"]);
    await scannedWithFolds(
      job,
      mapper,
      dst,
      [
        { path: "X.txt", size: 2 },
        { path: "x.txt", size: 3 },
      ],
      run,
    );
    // X.txt has an entry with the fold and this run's mark (written here directly: the mark never
    // takes a path with a row), and a row: it is a member once, as a row.
    await env.DB.batch(backfillFoldStmts(env.DB, job.id, [{ path: "X.txt", fold: "x.txt" }]));
    await env.DB.prepare("UPDATE index_entries SET seen_run_id = ? WHERE job_id = ? AND path = 'X.txt'").bind(run.id, job.id).run();
    expect(await clashGroup(env.DB, run.id, job.id, "x.txt")).toEqual(["x.TXT", "X.txt", "x.txt"]);
    // The limit counts every member: limit + 1 at most.
    expect(await clashGroup(env.DB, run.id, job.id, "x.txt", 1)).toEqual(["x.TXT", "X.txt"]);
    // Another job's index: none of its entries is a member.
    const other = await setup({ transform: "plain" });
    expect(await clashGroup(env.DB, run.id, other.job.id, "x.txt")).toEqual(["X.txt", "x.txt"]);
  });

  it("(fewer D1 writes, Task 8) the twin lookup finds settled members through index_entries_fold, checking each for an item by the primary key", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${clashLookupSql(2)}`)
      .bind("run-x", "job-x", "a.txt", "b.txt")
      .all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    expect(plan).toMatch(/SEARCH (TABLE index_entries AS )?s USING (COVERING )?INDEX index_entries_fold \(job_id=\? AND fold=\?\)/);
    expect(plan).toMatch(/SEARCH (TABLE run_items AS )?r USING (COVERING )?INDEX \S+ \(run_id=\? AND path=\?\)/);
    expect(plan).not.toMatch(/SCAN (TABLE index_entries AS )?[es]\b/);
    expect(plan).not.toMatch(/SCAN (TABLE run_items AS )?[abr]\b/);
    expect(plan).not.toContain("TEMP B-TREE");
  });

  it("(final review I-2) a job whose names cannot clash runs no clash query", async () => {
    const files = [
      { path: "A.txt", size: 1 },
      { path: "a.txt", size: 1 },
    ];
    const lookups = (sql: string[]) => sql.filter((q) => q.includes("INDEXED BY run_items_fold"));
    // S3 keeps names apart; a job with encrypted names never clashes.
    const plain = await setup({ transform: "plain" });
    const s3 = privateS3("clash-gate-s3").provider;
    const encrypting = await setup({ transform: "encrypt" });
    const webdav = mayMerge("clash-gate-encrypted");
    for (const [{ job, mapper }, dst] of [
      [plain, s3],
      [encrypting, webdav],
    ] as const) {
      expect(clashCheckApplies(job, dst.capabilities)).toBe(false);
      const run = await scannedWithFolds(job, mapper, dst, files);
      const rec = recordingDb();
      for (let i = 0; i < 100; i++) {
        if ((await planStep(rec.db, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), dst === s3 ? "s3" : "webdav")).done) break;
      }
      expect(lookups(rec.sql)).toEqual([]);
      expect(Object.values(await itemsOf(run)).map((i) => i.status)).toEqual(["pending", "pending"]);
    }
    // A job whose names can clash does run it.
    const merging = await setup({ transform: "plain" });
    const dav = mayMerge("clash-gate-on");
    const run = await scannedWithFolds(merging.job, merging.mapper, dav, files);
    const rec = recordingDb();
    await planStep(rec.db, run, merging.job, merging.mapper, dav, { maxItems: 500 }, await subkeys(), "webdav");
    expect(lookups(rec.sql)).toHaveLength(1);
  });

  // Fix plan 2026-11-18, Task 9: the clash is judged after the limits. WebDAV: maxNameBytes 255,
  // caseSensitiveNames false; plain names.
  const nfdLong = `${"e\u0301".repeat(125)}.txt`; // 379 bytes, NFD; "e" sorts before "é" and "É": first
  const nfcLong = `${"\u00e9".repeat(125)}.txt`; // 254 bytes, NFC
  const upperLong = `${"\u00c9".repeat(125)}.txt`; // 254 bytes; "É" (U+00C9) sorts before "é" (U+00E9)
  /** The other name as a clash message quotes it: cut to 100 code points, then "…". */
  const cut = (name: string) => `${Array.from(name).slice(0, 100).join("")}…`;

  it("a too-long first twin does not fail the twin that fits", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-limits-two");
    expect(dst.capabilities.maxNameBytes).toBe(255);
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: nfcLong, size: 1 },
      { path: nfdLong, size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      [nfdLong]: failed(nameTooLong(379, 255, false)),
      [nfcLong]: copy(`backup/${nfcLong}`),
    });
    expect((await reload(run)).filesFailed).toBe(1);
  });

  it("with a third twin, the first that fits wins and the other fails against it", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-limits-three");
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: nfcLong, size: 1 },
      { path: upperLong, size: 1 },
      { path: nfdLong, size: 1 },
    ]);
    // One item per step: each member is decided in a step of its own.
    await planAll(run, job, mapper, dst, 1);
    const items = await itemsOf(run);
    expect(items).toEqual({
      [nfdLong]: failed(nameTooLong(379, 255, false)),
      [upperLong]: copy(`backup/${upperLong}`),
      [nfcLong]: failed(nameClash("case", cut(upperLong))),
    });
    expect(items[nfcLong]!.error).toContain(`“${"\u00c9".repeat(100)}…”`);
    expect((await reload(run)).filesFailed).toBe(2);
  });

  it("a loser that is itself too long gets the limit message, not the clash message", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-limits-loser");
    // KELVIN SIGN (U+212A, 3 bytes) is "K" in NFC, so it folds with "k" (1 byte), which sorts first.
    const winner = `${"k".repeat(100)}.txt`; // 104 bytes
    const loser = `${"\u212a".repeat(100)}.txt`; // 304 bytes
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: loser, size: 1 },
      { path: winner, size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    expect(await itemsOf(run)).toEqual({
      [winner]: copy(`backup/${winner}`),
      [loser]: failed(nameTooLong(304, 255, false)),
    });
    // The same for a loser beside an indexed winner (which wins whatever the order).
    const indexed = await setup({ transform: "plain" });
    const dav = mayMerge("clash-limits-loser-indexed");
    await seedIndex(indexed.job, indexed.mapper, [{ path: nfcLong, size: 1 }]);
    const run2 = await scannedWithFolds(indexed.job, indexed.mapper, dav, [
      { path: nfcLong, size: 1 },
      { path: nfdLong, size: 1 },
    ]);
    await planAll(run2, indexed.job, indexed.mapper, dav);
    expect(await itemsOf(run2)).toEqual({
      [nfcLong]: skip(`backup/${nfcLong}`),
      [nfdLong]: failed(nameTooLong(379, 255, false)),
    });
  });

  it("a name of 100 code points or fewer is quoted whole, without …", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const dst = mayMerge("clash-cut");
    const whole = `${"B".repeat(96)}.txt`; // 100 code points
    const longer = `${"C".repeat(97)}.txt`; // 101 code points
    const run = await scannedWithFolds(job, mapper, dst, [
      { path: whole, size: 1 },
      { path: whole.toLowerCase(), size: 1 },
      { path: longer, size: 1 },
      { path: longer.toLowerCase(), size: 1 },
    ]);
    await planAll(run, job, mapper, dst);
    const items = await itemsOf(run);
    expect(items).toEqual({
      [whole]: copy(`backup/${whole}`),
      [whole.toLowerCase()]: failed(nameClash("case", whole)),
      [longer]: copy(`backup/${longer}`),
      [longer.toLowerCase()]: failed(nameClash("case", `${"C".repeat(97)}.tx…`)),
    });
    expect(items[whole.toLowerCase()]!.error).not.toContain("…");
  });

  it("a group of up to 16 is read to find the first that fits; a larger group keeps the rule (every non-winner fails)", async () => {
    // Variants of nfcLong with É or é in each of its first 5 places: 32 names of 254 bytes each.
    const variants = Array.from({ length: 32 }, (_, mask) =>
      Array.from(nfcLong, (c, i) => (i < 5 && (mask & (1 << i)) !== 0 ? "\u00c9" : c)).join(""),
    );
    const kindOf = (a: string, b: string): "case" | "form" => (a.normalize("NFC") === b.normalize("NFC") ? "form" : "case");
    for (const size of [16, 17]) {
      const members = [nfdLong, ...variants.slice(0, size - 1)];
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge(`clash-group-${size}`);
      const run = await scannedWithFolds(job, mapper, dst, members.map((path) => ({ path, size: 1 })));
      await planAll(run, job, mapper, dst);
      const items = await itemsOf(run);
      expect(items[nfdLong], `${size}`).toEqual(failed(nameTooLong(379, 255, false)));
      const fitting = members.slice(1);
      if (size === 16) {
        // JS sorts by UTF-16 code units: code-point order for these (no surrogates).
        const first = [...fitting].sort()[0]!;
        for (const v of fitting) {
          expect(items[v], `${size}: ${v}`).toEqual(v === first ? copy(`backup/${v}`) : failed(nameClash("case", cut(first))));
        }
        expect((await reload(run)).filesFailed).toBe(15);
      } else {
        // More than CLASH_GROUP_LIMIT members: each fails against the winner, as before.
        for (const v of fitting) {
          expect(items[v], `${size}: ${v}`).toEqual(failed(nameClash(kindOf(v, nfdLong), cut(nfdLong))));
        }
        expect((await reload(run)).filesFailed).toBe(17);
      }
    }
  });

  it("the clash lookup still runs only when clashCheckApplies (no clashGroup query for an S3 destination)", async () => {
    const files = [
      { path: nfcLong, size: 1 },
      { path: nfdLong, size: 1 },
    ];
    const lookups = (sql: string[]) => sql.filter((q) => q.includes("INDEXED BY run_items_fold"));
    const groupReads = (sql: string[]) => lookups(sql).filter((q) => q.includes("ORDER BY b.path"));
    // S3 keeps the names apart: no lookup of either kind, and both are copied.
    const plain = await setup({ transform: "plain" });
    const s3 = privateS3("clash-group-gate-s3").provider;
    expect(clashCheckApplies(plain.job, s3.capabilities)).toBe(false);
    const s3Run = await scannedWithFolds(plain.job, plain.mapper, s3, files);
    const s3Rec = recordingDb();
    for (let i = 0; i < 100; i++) {
      if ((await planStep(s3Rec.db, s3Run, plain.job, plain.mapper, s3, { maxItems: 500 }, await subkeys(), "s3")).done) break;
    }
    expect(lookups(s3Rec.sql)).toEqual([]);
    expect(Object.values(await itemsOf(s3Run)).map((i) => i.status)).toEqual(["pending", "pending"]);
    // WebDAV: the twin lookup, and one group read, for the one item whose winner is too long.
    const merging = await setup({ transform: "plain" });
    const dav = mayMerge("clash-group-gate-on");
    const run = await scannedWithFolds(merging.job, merging.mapper, dav, files);
    const rec = recordingDb();
    await planStep(rec.db, run, merging.job, merging.mapper, dav, { maxItems: 500 }, await subkeys(), "webdav");
    expect(lookups(rec.sql)).toHaveLength(2);
    expect(groupReads(rec.sql)).toHaveLength(1);
    // The group read goes through run_items_fold (pinned), the item's fold by the primary key.
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${groupReads(rec.sql)[0]!}`)
      .bind(run.id, merging.job.id, nfcLong, 17)
      .all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    expect(plan).toMatch(/SEARCH (TABLE run_items AS )?b USING (COVERING )?INDEX run_items_fold \(run_id=\? AND fold=\?\)/);
    expect(plan).toMatch(/SEARCH (TABLE run_items AS )?a USING (COVERING )?INDEX \S+ \(run_id=\? AND path=\?\)/);
    expect(plan).not.toMatch(/SCAN (TABLE run_items AS )?[ab]\b/);
    // The settled members (plan 2026-12-02 "fewer D1 writes", Task 8) through index_entries_fold.
    expect(plan).toMatch(/SEARCH (TABLE index_entries AS )?s USING (COVERING )?INDEX index_entries_fold \(job_id=\? AND fold=\?\)/);
    expect(plan).not.toMatch(/SCAN (TABLE index_entries AS )?s\b/);
  });

  describe("F2: names that differ in the dots or spaces at a segment's end, on WebDAV and SFTP", () => {
    /** Entries for `files` as the Worker writes them: each with its clash key on `dst`. */
    async function seedKeyed(job: Job, mapper: PathMapper, dst: Provider, files: Scanned[]): Promise<void> {
      await seedIndex(job, mapper, files);
      const keyOf = clashKeyFor(job, dst.capabilities);
      for (const f of files) {
        await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ? AND path = ?")
          .bind(keyOf(await mapper.toDst(f.path)), job.id, f.path)
          .run();
      }
    }

    it("WebDAV declares the capability; of contract.pdf and contract.pdf. in one run, the second fails with the end text", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-in-run");
      expect(dst.capabilities.trailingDotsSpacesMayFold).toBe(true);
      const run = await scannedWithFolds(job, mapper, dst, [
        { path: "contract.pdf.", size: 2 },
        { path: "contract.pdf", size: 1 },
      ]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({
        "contract.pdf": copy("backup/contract.pdf"),
        "contract.pdf.": failed(nameClash("end", "contract.pdf")),
      });
    });

    it("a folder that differs in a space or a dot at its end: the folder variant, naming the other folder", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-folder");
      const run = await scannedWithFolds(job, mapper, dst, [
        { path: "dir/a.txt", size: 1 },
        { path: "dir. /a.txt", size: 1 },
      ]);
      await planAll(run, job, mapper, dst);
      // "dir. " sorts before "dir/" (a space and a dot are below "/").
      expect(await itemsOf(run)).toEqual({
        "dir. /a.txt": copy("backup/dir. /a.txt"),
        "dir/a.txt": failed(nameClash("end", "dir. ", "folder")),
      });
    });

    it("a backed-up file deleted at the source holds its name: a new contract.pdf. fails, the copy of contract.pdf is never overwritten", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-held");
      await seedKeyed(job, mapper, dst, [{ path: "contract.pdf", size: 1 }]);
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "contract.pdf.", size: 9 }]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({ "contract.pdf.": failed(nameClash("end", "contract.pdf")) });
    });

    it("the same when the new name also differs in case (Contract.pdf backed up, contract.pdf. new)", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-held-case");
      await seedKeyed(job, mapper, dst, [{ path: "Contract.pdf", size: 1 }]);
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "contract.pdf.", size: 9 }]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({ "contract.pdf.": failed(nameClash("end", "Contract.pdf")) });
    });

    it("case in one segment and a dot in another: the message names the segment that differs beyond case (review 5)", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-mixed");
      // Held: the copy of A/x. (deleted at the source); new: a/x.
      await seedKeyed(job, mapper, dst, [{ path: "A/x.", size: 1 }]);
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "a/x", size: 9 }]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({ "a/x": failed(nameClash("end", "x.")) });
      // Both in one run: A/x. sorts first and is copied; a/x fails the same way.
      const both = await setup({ transform: "plain" });
      const twoRun = await scannedWithFolds(both.job, both.mapper, dst, [
        { path: "a/x", size: 1 },
        { path: "A/x.", size: 1 },
      ]);
      await planAll(twoRun, both.job, both.mapper, dst);
      expect(await itemsOf(twoRun)).toEqual({ "A/x.": copy("backup/A/x."), "a/x": failed(nameClash("end", "x.")) });
    });

    it("a deleted twin that differs only in case keeps today's rule: the new file is copied", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-held-caseonly");
      await seedKeyed(job, mapper, dst, [{ path: "Report.pdf", size: 1 }]);
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "report.pdf", size: 9 }]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({ "report.pdf": copy("backup/report.pdf") });
    });

    it("an entry migration 0020 marked PENDING (written before 0019) gets its key first, and then holds its name", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-pending");
      await seedIndex(job, mapper, [{ path: "contract.pdf", size: 1 }]);
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ?").bind(FOLD_PENDING, job.id).run();
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "contract.pdf.", size: 9 }]);
      await planAll(run, job, mapper, dst);
      expect(await itemsOf(run)).toEqual({ "contract.pdf.": failed(nameClash("end", "contract.pdf")) });
      const stored = await env.DB.prepare("SELECT fold FROM index_entries WHERE job_id = ? AND path = ?")
        .bind(job.id, "contract.pdf")
        .first<{ fold: string }>();
      expect(stored?.fold).toBe("contract.pdf");
    });

    it("a full page of PENDING entries is keyed before anything is planned; the next page plans", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const dst = mayMerge("f2-pending-page");
      const many = Array.from({ length: PENDING_FOLDS_PAGE + 1 }, (_, i) => ({ path: `old/${String(i).padStart(4, "0")}.txt`, size: 1 }));
      await seedIndex(job, mapper, many);
      await env.DB.prepare("UPDATE index_entries SET fold = ? WHERE job_id = ?").bind(FOLD_PENDING, job.id).run();
      const run = await scannedWithFolds(job, mapper, dst, [{ path: "new.txt", size: 1 }]);
      const keys = await subkeys();
      expect(await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, keys, "webdav")).toEqual({ done: false });
      expect(await itemsOf(run)).toEqual({ "new.txt": { action: "pending", status: "pending", dstPath: null, error: null } });
      expect(await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, keys, "webdav")).toEqual({ done: true });
      expect(await itemsOf(run)).toEqual({ "new.txt": copy("backup/new.txt") });
      const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM index_entries WHERE job_id = ? AND fold = ?")
        .bind(job.id, FOLD_PENDING)
        .first<{ n: number }>();
      expect(left?.n).toBe(0);
    });

    it("S3 keeps x and x. apart: both are copied, and no held-twin lookup is made", async () => {
      const { job, mapper } = await setup({ transform: "plain" });
      const s3 = privateS3("f2-s3").provider;
      expect(s3.capabilities.trailingDotsSpacesMayFold).toBeUndefined();
      const run = await scannedWithFolds(job, mapper, s3, [
        { path: "x", size: 1 },
        { path: "x.", size: 1 },
      ]);
      const rec = recordingDb();
      for (let i = 0; i < 10; i++) if ((await planStep(rec.db, run, job, mapper, s3, { maxItems: 500 }, await subkeys(), "s3")).done) break;
      expect(await itemsOf(run)).toEqual({ x: copy("backup/x"), "x.": copy("backup/x.") });
      expect(rec.sql.filter((q) => q === HELD_TWINS_SQL)).toEqual([]);
    });

    it("the held-twin lookup finds the item by the primary key and the entries through index_entries_fold", async () => {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${HELD_TWINS_SQL}`)
        .bind("run-x", "job-x", JSON.stringify(["a.txt", "b.txt"]))
        .all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join("; ");
      expect(plan).toMatch(/SEARCH (TABLE run_items AS )?a USING (COVERING )?INDEX \S+ \(run_id=\? AND path=\?\)/);
      expect(plan).toMatch(/SEARCH (TABLE index_entries AS )?h USING (COVERING )?INDEX index_entries_fold \(job_id=\? AND fold=\?\)/);
      expect(plan).not.toMatch(/SCAN (TABLE run_items AS )?a\b/);
      expect(plan).not.toMatch(/SCAN (TABLE index_entries AS )?h\b/);
      // No range of the fold index (nearly every entry of the job), and the run's items by path.
      expect(plan).not.toMatch(/fold>\?|fold<\?/);
      expect(plan).not.toMatch(/(TABLE run_items AS )?a USING (COVERING )?INDEX run_items_fold/);
      // The order: the list, then the item, then the entries.
      expect(plan.indexOf(" a ")).toBeLessThan(plan.indexOf(" h "));
    });
  });
});

describe("planStep: decrypt jobs skip what this app did not encrypt (goal 5, §5.3.14)", () => {
  /** The source path of `plain` under this MASTER_KEY's names (what an encrypt job writes). */
  const enc = async (plain: string) => encryptPath(await subkeys(), plain);
  const sealed = (plaintextSize: number) => ciphertextSize(plaintextSize, DEFAULT_CHUNK_SIZE);

  /** planStep until done; the last step's answer. */
  async function planToEnd(run: Run, job: Job, mapper: PathMapper, dst: Provider, maxItems = 500) {
    for (let steps = 1; steps <= 100; steps++) {
      const r = await planStep(env.DB, run, job, mapper, dst, { maxItems }, await subkeys(), ANY_DST_TYPE);
      if (r.done) return r;
    }
    throw new Error("plan did not finish");
  }

  it("decrypt: a name this key did not encrypt is skipped, not failed", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    expect(job.encryptNames).toBe(true);
    const ours = await enc("a.txt");
    const inOurFolder = `${await enc("dir")}/Thumbs.db`;
    const underStrayFolder = `README.txt/${await enc("x")}`;
    const run = await scanned(job, [
      { path: ours, size: sealed(5) },
      { path: ".DS_Store", size: 6148 },
      { path: inOurFolder, size: 20 },
      { path: underStrayFolder, size: sealed(1) },
    ]);
    // One item per step: the strays are decided in several steps, the warning written at the end.
    const r = await planToEnd(run, job, mapper, privateS3("strays").provider, 1);
    expect(r).toEqual({ done: true });

    expect(await itemsOf(run)).toEqual({
      [ours]: copy("backup/a.txt"),
      ".DS_Store": stray,
      [inOurFolder]: stray,
      [underStrayFolder]: stray,
    });
    const after = await reload(run);
    expect(after).toMatchObject({ filesSkipped: 3, filesFailed: 0, bytesDone: 6148 + 20 + sealed(1) });
    expect(after.warning).toBe("skipped 3 files that this app did not encrypt");
    expect(after.warning).toBe(notEncryptedWarning(3));
  });

  it("decrypt: when nothing was encrypted by this key the step says so", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const run = await scanned(job, [
      { path: ".DS_Store", size: 6148 },
      { path: "Thumbs.db", size: 10 },
      { path: "docs/desktop.ini", size: 3 },
    ]);
    expect(await planToEnd(run, job, mapper, privateS3("strays-only").provider)).toEqual({ done: true, noneOurs: true });
    expect(Object.values(await itemsOf(run))).toEqual([stray, stray, stray]);
    expect(await reload(run)).toMatchObject({ filesSkipped: 3, filesFailed: 0, warning: notEncryptedWarning(3) });
  });

  it("decrypt: names encrypted under another key trip the guard", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const other = await otherKeys();
    const a = await encryptPath(other, "a.txt");
    const b = await encryptPath(other, "2024/b.txt");
    const run = await scanned(job, [
      { path: a, size: sealed(5) },
      { path: b, size: sealed(7) },
    ]);
    expect(await planToEnd(run, job, mapper, privateS3("other-key").provider)).toEqual({ done: true, noneOurs: true });
    expect(await itemsOf(run)).toEqual({ [a]: stray, [b]: stray });
    expect(await reload(run)).toMatchObject({ filesSkipped: 2, filesFailed: 0, warning: notEncryptedWarning(2) });
  });

  it("(fewer D1 writes, Task 5) a stray beside files the scan settled (no item, files_unchanged > 0) does not trip the guard", async () => {
    const { job, mapper } = await setup({ transform: "decrypt", encryptNames: true });
    const run = await scanned(job, [{ path: "README.txt", size: 10 }]);
    // Two files of this key settled by the scan: counted on the run, no item (Task 4's counter).
    await env.DB.prepare("UPDATE runs SET files_total = files_total + 2, files_skipped = files_skipped + 2, files_unchanged = 2 WHERE id = ?")
      .bind(run.id)
      .run();
    expect(await planToEnd(run, job, mapper, privateS3("plan-stray-settled").provider)).toEqual({ done: true });
    expect((await reload(run)).warning).toBe(notEncryptedWarning(1));
    expect(await itemsOf(run)).toEqual({ "README.txt": stray });
  });

  it("decrypt: a run with no files does not trip the guard", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const run = await scanned(job, []);
    expect(await planToEnd(run, job, mapper, privateS3("no-files").provider)).toEqual({ done: true });
    expect((await reload(run)).warning).toBeNull();
  });

  it("decrypt: a name that decrypts but is too long counts as ours", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const longName = `${"x".repeat(300)}.txt`;
    const tooLong = await enc(longName);
    const dst = privateWebdav("decrypt-too-long").provider;
    expect(dst.capabilities.maxNameBytes).toBe(255);
    const run = await scanned(job, [
      { path: tooLong, size: sealed(5) },
      { path: ".DS_Store", size: 6148 },
    ]);
    expect(await planToEnd(run, job, mapper, dst)).toEqual({ done: true });
    expect(await itemsOf(run)).toEqual({
      // A decrypt job's failure after the name mapped records the mapped path (a name of this key).
      [tooLong]: { action: "copy", status: "failed", dstPath: `backup/${longName}`, error: nameTooLong(304, 255, false) },
      ".DS_Store": stray,
    });
    expect(await reload(run)).toMatchObject({ filesSkipped: 1, filesFailed: 1, warning: notEncryptedWarning(1) });
  });

  it("decrypt: a reserved name that decrypts counts as ours too", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const reserved = await enc(".ecs-versions/a.txt");
    const run = await scanned(job, [
      { path: reserved, size: sealed(5) },
      { path: ".DS_Store", size: 6148 },
    ]);
    expect(await planToEnd(run, job, mapper, privateS3("decrypt-reserved").provider)).toEqual({ done: true });
    expect(await itemsOf(run)).toEqual({
      [reserved]: { action: "copy", status: "failed", dstPath: "backup/.ecs-versions/a.txt", error: RESERVED_NAME },
      ".DS_Store": stray,
    });
  });

  it("(final wave, Task 9) a name of this key whose destination check fails non-retryably keeps its mapped path: one stray beside it does not trip the guard", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const ours = await enc("a.txt");
    const run = await scanned(job, [
      { path: ours, size: sealed(5) },
      { path: ".DS_Store", size: 6148 },
    ]);
    // The job's index is empty: the plan stats the destination to adopt, and the stat fails Fatal.
    const s3 = privateS3("decrypt-stat-fatal").provider;
    const dst = new Proxy(s3, {
      get(target, key) {
        if (key === "stat") return async () => Promise.reject(new Fatal("s3 HeadObject failed: HTTP 400"));
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    expect(await planToEnd(run, job, mapper, dst)).toEqual({ done: true });
    const items = await itemsOf(run);
    expect(items[ours]).toMatchObject({ action: "copy", status: "failed", dstPath: "backup/a.txt" });
    // The message ("… HTTP 400") is never read: the error carries no status, so none is shown.
    expect(items[ours]!.error).toBe(providerError("destination", "no HTTP status"));
    expect(items[".DS_Store"]).toEqual(stray);
    expect(await reload(run)).toMatchObject({ filesSkipped: 1, filesFailed: 1, warning: notEncryptedWarning(1) });
  });

  it("the warning is written once when the last step runs twice", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const ours = await enc("a.txt");
    const run = await scanned(job, [
      { path: ours, size: sealed(5) },
      { path: ".DS_Store", size: 6148 },
    ]);
    // A warning the scan left: the skip's warning goes after it.
    await env.DB.prepare("UPDATE runs SET warning = ? WHERE id = ?").bind("an earlier warning", run.id).run();
    const dst = privateS3("warning-once").provider;
    expect(await planToEnd(run, job, mapper, dst)).toEqual({ done: true });
    const expected = `an earlier warning; also ${notEncryptedWarning(1)}`;
    expect((await reload(run)).warning).toBe(expected);
    // The last step again (a Workflow retry whose result was lost): nothing left to plan, nothing added.
    expect(await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), "s3")).toEqual({ done: true });
    expect(await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), "s3")).toEqual({ done: true });
    expect(await reload(run)).toMatchObject({ warning: expected, filesSkipped: 1, filesFailed: 0 });
  });

  it("decrypt without encrypted names: nothing is skipped", async () => {
    const { job, mapper } = await setup({ transform: "decrypt", encryptNames: false });
    expect(job.encryptNames).toBe(false);
    const run = await scanned(job, [
      { path: ".DS_Store", size: 6148 },
      { path: "a.txt", size: sealed(5) },
    ]);
    expect(await planToEnd(run, job, mapper, privateS3("decrypt-plain-names").provider)).toEqual({ done: true });
    expect(await itemsOf(run)).toEqual({
      ".DS_Store": copy("backup/.DS_Store"),
      "a.txt": copy("backup/a.txt"),
    });
    expect(await reload(run)).toMatchObject({ filesSkipped: 0, filesFailed: 0, warning: null });
  });

  it("encrypt and plain jobs: unchanged", async () => {
    const longName = `${"x".repeat(300)}.txt`;
    for (const fields of [{ transform: "encrypt" }, { transform: "encrypt", encryptNames: false }, { transform: "plain" }]) {
      // A job per run: a job has one active run at a time.
      const { job, mapper, dstOf } = await setup(fields);
      const dst = privateWebdav(`unchanged-${job.transform}-${job.encryptNames}`).provider;
      const run = await scanned(job, [
        { path: ".DS_Store", size: 6148 },
        { path: longName, size: 1 },
      ]);
      expect(await planToEnd(run, job, mapper, dst), JSON.stringify(fields)).toEqual({ done: true });
      const items = await itemsOf(run);
      expect(items[".DS_Store"], JSON.stringify(fields)).toEqual(copy(await dstOf(".DS_Store")));
      // A failure after the name mapped records no destination path on these jobs, as before.
      expect(items[longName], JSON.stringify(fields)).toMatchObject({ status: "failed", dstPath: null });
      expect(await reload(run), JSON.stringify(fields)).toMatchObject({ filesSkipped: 0, filesFailed: 1, warning: null });
    }
  });
});

// ------------------------------------------------------------------ the step's DstView (Task 4)

/** `p`, counting its `list`, `stat` and `read` calls. */
function countingCalls(p: Provider): { provider: Provider; calls: { list: number; stat: number; read: number } } {
  const calls = { list: 0, stat: 0, read: 0 };
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (key === "list" || key === "stat" || key === "read") calls[key]++;
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, calls };
}

/** Plans `run` to its end, every step on a view of its own made by `view` (as the Workflow does). */
async function planWithViews(run: Run, job: Job, mapper: PathMapper, dst: Provider, view: () => DstView, dstType: RemoteType = ANY_DST_TYPE) {
  for (let steps = 1; steps <= 100; steps++) {
    if ((await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), dstType, view())).done) return;
  }
  throw new Error("plan did not finish");
}

/** A private fake OneDrive (names fold without case) and a provider over it. */
function privateOnedrive(): { provider: Provider; put(path: string, size: number): Promise<void> } {
  const driveId = "f00dfacade123456";
  const fake = createFakeGraph({ driveId });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;
  const provider = createOnedriveProvider(
    {
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-token",
      tenant: "consumers",
      driveId,
      driveType: "personal",
      account: "someone@example.com",
    },
    { fetch: fetchFn, tokens: staticTokens("token"), retry: { sleep: async () => {} }, sleep: async () => {} },
  );
  return {
    provider,
    async put(path, size) {
      const r = await fake.handle(
        new Request("https://graph.microsoft.com/__mutate", {
          method: "POST",
          body: JSON.stringify({ path: `/${path}`, bytes: btoa("x".repeat(size)) }),
          headers: { "content-type": "application/json" },
        }),
      );
      await r.body?.cancel();
      expect(r.status).toBe(204);
    },
  };
}

describe("planStep: a decrypt job's strays that start like ECS1 (audit 2, C L-2, the owner's middle way)", () => {
  const enc = async (plain: string) => encryptPath(await subkeys(), plain);
  const sealed = (plaintextSize: number) => ciphertextSize(plaintextSize, DEFAULT_CHUNK_SIZE);
  const bytes = (text: string) => new TextEncoder().encode(text);
  const ecs1Of = (size: number) => {
    const b = new Uint8Array(size);
    b.set(bytes("ECS1"));
    return b;
  };
  const badName = { action: "copy", status: "failed", dstPath: null, error: BACKUP_FILE_UNDER_BAD_NAME };

  /** A source that only reads, from `files` (full paths), recording every read; `fail` throws for a path. */
  function fakeSource(files: Record<string, Uint8Array>, fail: Record<string, Error> = {}) {
    const reads: { path: string; range: { start: number; end: number } | undefined }[] = [];
    const src: Pick<Provider, "read"> = {
      async read(path, range) {
        reads.push({ path, range });
        const err = fail[path];
        if (err !== undefined) throw err;
        const all = files[path];
        if (all === undefined) throw new NotFound("no such file");
        return new Response(range === undefined ? all : all.slice(range.start, range.end)).body!;
      },
    };
    return { src, reads };
  }

  /** The fold the scan stores for a path that maps (`foldsFor`): the run holds names of this key. */
  async function scannedAsOurs(run: Run, paths: readonly string[]): Promise<void> {
    for (const path of paths) {
      const res = await env.DB.prepare("UPDATE run_items SET fold = ? WHERE run_id = ? AND path = ?").bind(`k:${path}`, run.id, path).run();
      expect(res.meta.changes, path).toBe(1);
    }
  }

  const step = async (run: Run, job: Job, mapper: PathMapper, src: Pick<Provider, "read">, maxItems = 500) =>
    planStep(env.DB, run, job, mapper, privateS3("bad-name").provider, { maxItems }, await subkeys(), ANY_DST_TYPE, undefined, src);

  async function planToEnd(run: Run, job: Job, mapper: PathMapper, src: Pick<Provider, "read">, maxItems = 500) {
    for (let steps = 1; steps <= 100; steps++) {
      const r = await step(run, job, mapper, src, maxItems);
      if (r.done) return r;
    }
    throw new Error("plan did not finish");
  }

  it("beside names of this key: only strays not of encrypted-name shape are read; ECS1 content fails, anything else is skipped; the counts", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    expect(job.encryptNames).toBe(true);
    const ours = await enc("a.txt");
    const otherKey = await encryptPath(await otherKeys(), "b.txt");
    const underStrayFolder = `README.txt/${await enc("x")}`;
    const ecs1 = ecs1Of(sealed(3));
    const { src, reads } = fakeSource({
      "photos/renamed.bin": ecs1,
      [`photos/${underStrayFolder}`]: ecs1,
      "photos/short": bytes("EC"),
      "photos/.DS_Store": bytes("\u0000\u0000\u0000\u0001Bud1"),
      "photos/notes.txt": bytes("ECS2 is not the magic"),
    });
    const run = await scanned(job, [
      { path: ours, size: sealed(5) },
      { path: "renamed.bin", size: ecs1.length },
      { path: underStrayFolder, size: ecs1.length },
      { path: "short", size: 2 },
      { path: ".DS_Store", size: 8 },
      { path: "notes.txt", size: 21 },
      { path: "empty", size: 0 },
      { path: otherKey, size: sealed(7) },
    ]);
    await scannedAsOurs(run, [ours]);
    // One item per step: the reads and the failures are decided across several steps.
    expect(await planToEnd(run, job, mapper, src, 1)).toEqual({ done: true });

    expect(await itemsOf(run)).toEqual({
      [ours]: copy("backup/a.txt"),
      "renamed.bin": badName,
      [underStrayFolder]: badName,
      // A file shorter than the magic that starts like it fails too (the CLI's startsLikeEcs1).
      short: badName,
      ".DS_Store": stray,
      "notes.txt": stray,
      // Empty: never read, never ECS1.
      empty: stray,
      // Of encrypted-name shape but another key's: never read, a stray (the guard's case).
      [otherKey]: stray,
    });
    // One read each, of at most the magic's length from the start, at the job's source folder.
    expect(reads.map((r) => r.path).sort()).toEqual(
      ["photos/.DS_Store", "photos/notes.txt", "photos/renamed.bin", "photos/short", `photos/${underStrayFolder}`].sort(),
    );
    for (const r of reads) expect(r.range, r.path).toEqual({ start: 0, end: r.path === "photos/short" ? 2 : 4 });
    expect(await reload(run)).toMatchObject({ filesSkipped: 4, filesFailed: 3, warning: notEncryptedWarning(4) });
  });

  it("beside names of this key: a stray gone or refused stays a stray; a retryable read error fails the step before anything is recorded", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const ours = await enc("a.txt");
    const { src } = fakeSource({}, { "photos/refused": new Fatal("refused") });
    const run = await scanned(job, [
      { path: ours, size: sealed(5) },
      { path: "gone", size: 10 },
      { path: "refused", size: 10 },
    ]);
    await scannedAsOurs(run, [ours]);
    expect(await planToEnd(run, job, mapper, src)).toEqual({ done: true });
    expect(await itemsOf(run)).toEqual({ [ours]: copy("backup/a.txt"), gone: stray, refused: stray });

    // Another job: one active run per job.
    const second = await setup({ transform: "decrypt" });
    const busy = fakeSource({}, { "photos/busy": new Transient("try later") });
    const run2 = await scanned(second.job, [
      { path: ours, size: sealed(5) },
      { path: "busy", size: 10 },
    ]);
    await scannedAsOurs(run2, [ours]);
    await expect(planToEnd(run2, second.job, second.mapper, busy.src)).rejects.toBeInstanceOf(Transient);
    // Nothing was recorded: the retried step decides both again.
    for (const item of Object.values(await itemsOf(run2))) expect(item).toMatchObject({ action: "pending", status: "pending" });
  });

  it("files the scan settled alone count as names of this key: a renamed ECS1 stray beside them fails on its own", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const ecs1 = ecs1Of(sealed(4));
    const { src, reads } = fakeSource({ "photos/renamed.bin": ecs1 });
    // A later restore run: every file of this key was settled by the scan (no item, no fold).
    const run = await scanned(job, [{ path: "renamed.bin", size: ecs1.length }]);
    await env.DB.prepare("UPDATE runs SET files_total = files_total + 2, files_skipped = files_skipped + 2, files_unchanged = 2 WHERE id = ?")
      .bind(run.id)
      .run();
    const folds = await env.DB.prepare("SELECT COUNT(*) AS n FROM run_items WHERE run_id = ? AND fold IS NOT NULL").bind(run.id).first<{ n: number }>();
    expect(folds?.n).toBe(0);
    expect(await planToEnd(run, job, mapper, src)).toEqual({ done: true });
    expect(await itemsOf(run)).toEqual({ "renamed.bin": badName });
    expect(reads.map((r) => r.path)).toEqual(["photos/renamed.bin"]);
    expect(await reload(run)).toMatchObject({ filesSkipped: 2, filesFailed: 1, warning: null });
  });

  it("runHoldsOurs's query seeks run_items_fold (pinned) and the runs row, never a scan", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${HOLDS_OURS_SQL}`).bind("no-such-run").all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join("; ");
    expect(plan).toMatch(/SEARCH (TABLE )?run_items USING (COVERING )?INDEX run_items_fold \(run_id=\?( AND fold>\?)?\)/);
    expect(plan).toMatch(/SEARCH (TABLE )?runs USING (COVERING )?(INDEX \S+|INTEGER PRIMARY KEY|PRIMARY KEY) \((id|rowid)=\?\)/);
    expect(plan).not.toMatch(/SCAN (TABLE )?(run_items|runs)\b/);
  });

  it("the run's answer is asked once per step, not once per page", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const ours = await enc("a.txt");
    const strays = ["s1", "s2", "s3"];
    const { src } = fakeSource(Object.fromEntries(strays.map((p) => [`photos/${p}`, bytes("not ECS1")])));
    const run = await scanned(job, [{ path: ours, size: sealed(5) }, ...strays.map((path) => ({ path, size: 8 }))]);
    await scannedAsOurs(run, [ours]);
    const rec = recordingDb();
    const dst = privateS3("bad-name-once").provider;
    // One step's view shared by its pages, as planPages does: one item per page.
    const view = new DstView(dst, job.dstPath);
    for (let pages = 0; pages < 10; pages++) {
      if ((await planStep(rec.db, run, job, mapper, dst, { maxItems: 1 }, await subkeys(), ANY_DST_TYPE, view, src)).done) break;
    }
    expect(rec.sql.filter((q) => q === HOLDS_OURS_SQL)).toHaveLength(1);
    expect(await itemsOf(run)).toMatchObject({ s1: stray, s2: stray, s3: stray });
  });

  it("no name of this key and the largest stray starts like ECS1: every stray is skipped unread, one read decides, the step answers plainNames", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const { src, reads } = fakeSource({
      "photos/a.txt": ecs1Of(sealed(1)),
      "photos/docs/b.txt": ecs1Of(sealed(9)),
      "photos/.DS_Store": bytes("\u0000\u0000\u0000\u0001Bud1"),
    });
    const run = await scanned(job, [
      { path: "a.txt", size: sealed(1) },
      { path: "docs/b.txt", size: sealed(9) },
      // The largest file, but one a system adds: it never decides (isSystemFile).
      { path: ".DS_Store", size: 6148 },
    ]);
    expect(await planToEnd(run, job, mapper, src, 1)).toEqual({ done: true, noneOurs: true, plainNames: true });
    // No file fails on its own: the run fails with NAMES_NOT_ENCRYPTED (the Workflow).
    expect(await itemsOf(run)).toEqual({ "a.txt": stray, "docs/b.txt": stray, ".DS_Store": stray });
    expect(await reload(run)).toMatchObject({ filesSkipped: 3, filesFailed: 0, warning: notEncryptedWarning(3) });
    // One read, of the largest stray that is not a system file.
    expect(reads).toEqual([{ path: "photos/docs/b.txt", range: { start: 0, end: 4 } }]);
  });

  it("no name of this key and the largest stray is not ECS1 (or gone): NONE_ENCRYPTED_BY_THIS_KEY stays the run's error; names of encrypted shape are never read", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const notEcs1 = fakeSource({ "photos/big.bin": bytes("PK\u0003\u0004 a zip file"), "photos/small.bin": ecs1Of(200) });
    const run = await scanned(job, [
      { path: "big.bin", size: 5000 },
      { path: "small.bin", size: 200 },
    ]);
    expect(await planToEnd(run, job, mapper, notEcs1.src)).toEqual({ done: true, noneOurs: true });
    expect(notEcs1.reads.map((r) => r.path)).toEqual(["photos/big.bin"]);

    // Other jobs: one active run per job.
    const second = await setup({ transform: "decrypt" });
    const gone = fakeSource({});
    const run2 = await scanned(second.job, [{ path: "gone.bin", size: 300 }]);
    expect(await planToEnd(run2, second.job, second.mapper, gone.src)).toEqual({ done: true, noneOurs: true });

    // A wrong key: every name has the shape of an encrypted name, so nothing is read.
    const other = await otherKeys();
    const third = await setup({ transform: "decrypt" });
    const wrongKey = fakeSource({});
    const run3 = await scanned(third.job, [
      { path: await encryptPath(other, "a.txt"), size: sealed(5) },
      { path: await encryptPath(other, "2024/b.txt"), size: sealed(7) },
    ]);
    expect(await planToEnd(run3, third.job, third.mapper, wrongKey.src)).toEqual({ done: true, noneOurs: true });
    expect(wrongKey.reads).toEqual([]);
  });

  it("no name of this key: a retryable error of the deciding read fails the step; the step run again decides", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const run = await scanned(job, [{ path: "a.txt", size: sealed(1) }]);
    const busy = fakeSource({}, { "photos/a.txt": new Transient("try later") });
    await expect(planToEnd(run, job, mapper, busy.src)).rejects.toBeInstanceOf(Transient);
    const ok = fakeSource({ "photos/a.txt": ecs1Of(sealed(1)) });
    expect(await step(run, job, mapper, ok.src)).toEqual({ done: true, noneOurs: true, plainNames: true });
    expect(await reload(run)).toMatchObject({ filesSkipped: 1, filesFailed: 0, warning: notEncryptedWarning(1) });
  });

  it("without a source (tests about other rules) a stray is skipped unread and plainNames is never answered", async () => {
    const { job, mapper } = await setup({ transform: "decrypt" });
    const run = await scanned(job, [{ path: "renamed.bin", size: 200 }]);
    const dst = privateS3("bad-name-no-src").provider;
    expect(await planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), ANY_DST_TYPE)).toEqual({
      done: true,
      noneOurs: true,
    });
    expect(await itemsOf(run)).toEqual({ "renamed.bin": stray });
  });
});

describe("planStep with the step's DstView (plan 2026-11-23 Task 4, R12)", () => {
  /** 40 files in 8 folders. */
  const forty = (): Scanned[] => Array.from({ length: 40 }, (_, i) => ({ path: `d${i % 8}/f${i}.bin`, size: 10 + i }));

  for (const where of ["missing", "there and empty"] as const) {
    it(`(10) encrypt with encrypted names, the destination folder ${where}: every item is copied, the destination got 1 request`, async () => {
      const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: true });
      const fake = privateWebdav(`plan-view-${where.replace(/ /g, "-")}`);
      if (where !== "missing") {
        // An empty "backup": the fake creates the remote's base folder and "backup" with the file
        // (a MKCOL would get 409, the private fake has no base folder), then the file goes.
        await fake.put("backup/seed.bin", 1);
        await fake.remove("backup/seed.bin");
      }
      const { provider, calls } = countingCalls(fake.provider);
      const files = forty();
      const run = await scanned(job, files);
      const view = new DstView(provider, job.dstPath);
      expect(await planStep(env.DB, run, job, mapper, provider, { maxItems: 500 }, await subkeys(), "webdav", view)).toEqual({ done: true });

      const expected: Record<string, unknown> = {};
      for (const f of files) expected[f.path] = copy(await dstOf(f.path));
      expect(await itemsOf(run)).toEqual(expected);
      expect(calls).toEqual({ list: 1, stat: 0, read: 0 });
      expect(view.requests).toBe(1);
      expect(await countEntries(env.DB, job.id)).toBe(0);
    });
  }

  /**
   * One tree at the destination, decided twice, by two jobs of one kind: once with views that list
   * nothing (today's plan: a stat per file) and once with listing views. Root-level and nested: an
   * adoptable copy, a wrong size, an older copy, a folder at a file's name, a missing file.
   */
  for (const kind of ["webdav", "s3"] as const) {
    for (const transform of ["plain", "encrypt"] as const) {
      it(`(11) ${kind}, ${transform}: the adoption trees decide the same through the listing as through a stat per file, with fewer requests`, async () => {
        const keys = await subkeys();
        const today = await setup({ transform, encryptNames: false });
        const listed = await setup({ transform, encryptNames: false });
        const fake = kind === "webdav" ? privateWebdav(`plan-view-eq-${transform}`) : privateS3(`plan-view-eq-${transform}`);
        const content = async (size: number) =>
          transform === "encrypt" ? ecs1File(keys, size) : new Uint8Array(today.mapper.expectedDstSize(size));
        for (const base of ["", "sub/"]) {
          await fake.putBytes(`backup/${base}adopt.bin`, await content(100), NEWER);
          await fake.put(`backup/${base}wrong.bin`, today.mapper.expectedDstSize(100) + 1, NEWER);
          await fake.putBytes(`backup/${base}old.bin`, await content(100), OLDER);
          await fake.put(`backup/${base}dir.bin/inner`, 1);
        }
        if (transform === "encrypt") await fake.putBytes("backup/other-key.bin", await ecs1File(await otherKeys(), 100), NEWER);
        const files: Scanned[] = [];
        for (const base of ["", "sub/"]) {
          for (const name of ["adopt.bin", "wrong.bin", "old.bin", "dir.bin", "new.bin"]) files.push({ path: `${base}${name}`, size: 100 });
        }
        files.push({ path: "other-key.bin", size: 100 }, { path: "nowhere/x.bin", size: 100 });

        const a = countingCalls(fake.provider);
        const runA = await scanned(today.job, files);
        await planWithViews(runA, today.job, today.mapper, a.provider, () => new DstView(a.provider, today.job.dstPath, { listNothing: true }), kind);
        const b = countingCalls(fake.provider);
        const runB = await scanned(listed.job, files);
        await planWithViews(runB, listed.job, listed.mapper, b.provider, () => new DstView(b.provider, listed.job.dstPath), kind);

        const decisionsA = await itemsOf(runA);
        expect(await itemsOf(runB)).toEqual(decisionsA);
        // The trees mean what they say (WebDAV: a folder fails the item; S3: no object, so a copy).
        expect(decisionsA["adopt.bin"]).toEqual(skip("backup/adopt.bin"));
        expect(decisionsA["sub/adopt.bin"]).toEqual(skip("backup/sub/adopt.bin"));
        expect(decisionsA["dir.bin"]).toEqual(kind === "webdav" ? failed(FOLDER_IN_THE_WAY) : copy("backup/dir.bin"));
        for (const f of files) {
          const ea = await getEntry(env.DB, today.job.id, f.path);
          const eb = await getEntry(env.DB, listed.job.id, f.path);
          expect(eb === null ? null : { ...eb, jobId: "", lastRunId: "" }, f.path).toEqual(ea === null ? null : { ...ea, jobId: "", lastRunId: "" });
        }
        expect(await reload(runB)).toMatchObject({
          filesSkipped: (await reload(runA)).filesSkipped,
          filesFailed: (await reload(runA)).filesFailed,
          bytesDone: (await reload(runA)).bytesDone,
        });
        // Header reads only for the same candidates; far fewer destination requests overall.
        expect(b.calls.read).toBe(a.calls.read);
        // The root, and sub/ on its second lookup (Task 8 of the 2026-11-23 plan; this read 1
        // while only the root was listed).
        expect(b.calls.list).toBe(2);
        expect(b.calls.stat + b.calls.list).toBeLessThan(a.calls.stat);
        expect(a.calls.list).toBe(0);
        expect(a.calls.stat).toBe(files.length);
      });
    }
  }

  it("(12) an adoptable file directly in the root: adopted from the listing, its index entry written, one header read, no stat", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: true });
    const keys = await subkeys();
    const fake = privateWebdav("plan-view-adopt-root");
    await fake.putBytes(await dstOf("a.txt"), await ecs1File(keys, 100), NEWER);
    const { provider, calls } = countingCalls(fake.provider);
    const run = await scanned(job, [{ path: "a.txt", size: 100 }]);
    const view = new DstView(provider, job.dstPath);
    await planStep(env.DB, run, job, mapper, provider, { maxItems: 500 }, keys, "webdav", view);
    expect(await itemsOf(run)).toEqual({ "a.txt": skip(await dstOf("a.txt")) });
    expect(await getEntry(env.DB, job.id, "a.txt")).toMatchObject({
      dstPath: await dstOf("a.txt"),
      dstSize: ciphertextSize(100, DEFAULT_CHUNK_SIZE),
      lastRunId: run.id,
      keyId: keys.fingerprint,
    });
    expect(calls).toEqual({ list: 1, stat: 0, read: 1 });
    expect(view.requests).toBe(2); // the listing and the header read (`note`)
  });

  it("(13) a folder where a root-level file would go: FOLDER_IN_THE_WAY, as today", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const fake = privateWebdav("plan-view-folder");
    await fake.put("backup/empty.txt/inner", 1);
    await fake.put("backup/b.txt", 5, NEWER);
    const run = await scanned(job, [
      { path: "empty.txt", size: 0 },
      { path: "b.txt", size: 5 },
      { path: "c.txt", size: 5 },
    ]);
    const { provider, calls } = countingCalls(fake.provider);
    await planWithViews(run, job, mapper, provider, () => new DstView(provider, job.dstPath), "webdav");
    expect(await itemsOf(run)).toEqual({
      "empty.txt": failed(FOLDER_IN_THE_WAY),
      "b.txt": skip("backup/b.txt"),
      "c.txt": copy("backup/c.txt"),
    });
    expect(calls).toEqual({ list: 1, stat: 1, read: 0 }); // the folder's name is asked with stat
  });

  it("(14) a run with an index (not adopting): no list and no stat, as today", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const files: Scanned[] = [
      { path: "a.txt", size: 1 },
      { path: "d/b.txt", size: 2 },
    ];
    await seedIndex(job, mapper, files);
    const run = await scanned(job, files);
    const { provider, calls } = countingCalls(privateWebdav("plan-view-indexed").provider);
    const view = new DstView(provider, job.dstPath);
    await planStep(env.DB, run, job, mapper, provider, { maxItems: 500 }, await subkeys(), "webdav", view);
    expect(await itemsOf(run)).toEqual({ "a.txt": skip("backup/a.txt"), "d/b.txt": skip("backup/d/b.txt") });
    expect(calls).toEqual({ list: 0, stat: 0, read: 0 });
    expect(view.requests).toBe(0);
  });

  it("an entry made under no key id is re-proved through the listing: the root-level copy's header opens, skipped and its key id recorded", async () => {
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: false });
    const keys = await subkeys();
    const fake = privateS3("plan-view-reprove");
    await fake.putBytes(await dstOf("a.txt"), await ecs1File(keys, 100), NEWER);
    await seedIndex(job, mapper, [{ path: "a.txt", size: 100 }], { keyId: null });
    const run = await scanned(job, [{ path: "a.txt", size: 100 }]);
    const { provider, calls } = countingCalls(fake.provider);
    await planStep(env.DB, run, job, mapper, provider, { maxItems: 500 }, keys, "s3", new DstView(provider, job.dstPath));
    expect(await itemsOf(run)).toEqual({ "a.txt": skip(await dstOf("a.txt")) });
    expect((await getEntry(env.DB, job.id, "a.txt"))?.keyId).toBe(keys.fingerprint);
    expect(calls).toEqual({ list: 1, stat: 0, read: 1 });
  });

  it("(15) OneDrive, plain names: Report.txt of the expected size at the root and the source's report.txt: the decision equals today's (adopted), never a copy because the listing spells it otherwise", async () => {
    const od = privateOnedrive();
    await od.put("backup/Report.txt", 6);
    const decisions: unknown[] = [];
    const calls: { list: number; stat: number; read: number }[] = [];
    for (const listNothing of [true, false]) {
      const { job, mapper } = await setup({ transform: "plain" });
      const run = await scanned(job, [{ path: "report.txt", size: 6 }]);
      const counted = countingCalls(od.provider);
      await planWithViews(run, job, mapper, counted.provider, () => new DstView(counted.provider, job.dstPath, { listNothing }), "onedrive");
      decisions.push(await itemsOf(run));
      calls.push(counted.calls);
    }
    expect(decisions[0]).toEqual({ "report.txt": skip("backup/report.txt") });
    expect(decisions[1]).toEqual(decisions[0]);
    expect(calls[0]).toEqual({ list: 0, stat: 1, read: 0 });
    expect(calls[1]).toEqual({ list: 1, stat: 1, read: 0 }); // fold-doubtful: asked with stat
  });

  it("a Transient root listing fails the step and records nothing (as a Transient stat does today)", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const real = privateWebdav("plan-view-transient").provider;
    const dst = new Proxy(real, {
      get(target, key) {
        if (key === "list") return async () => Promise.reject(new Transient("webdav PROPFIND failed: HTTP 503", { status: 503 }));
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const run = await scanned(job, [{ path: "a.txt", size: 1 }, { path: "b.txt", size: 1 }]);
    await expect(
      planStep(env.DB, run, job, mapper, dst, { maxItems: 500 }, await subkeys(), "webdav", new DstView(dst, job.dstPath)),
    ).rejects.toBeInstanceOf(Transient);
    expect(Object.values(await itemsOf(run)).map((i) => i.action)).toEqual(["pending", "pending"]);
  });

  it("without a view argument nothing is listed: every destination check is one stat (today's sequence)", async () => {
    const { job, mapper } = await setup({ transform: "plain" });
    const fake = privateWebdav("plan-view-default");
    await fake.put("backup/a.txt", 1, NEWER);
    const { provider, calls } = countingCalls(fake.provider);
    const run = await scanned(job, [{ path: "a.txt", size: 1 }, { path: "d/b.txt", size: 1 }]);
    await planAll(run, job, mapper, provider);
    expect(await itemsOf(run)).toEqual({ "a.txt": skip("backup/a.txt"), "d/b.txt": copy("backup/d/b.txt") });
    expect(calls).toEqual({ list: 0, stat: 2, read: 0 });
  });
});

/** `p`, recording the folder of every `list` call (each page) and the path of every `stat` call. */
function recordingPaths(p: Provider): { provider: Provider; lists: string[]; stats: string[] } {
  const lists: string[] = [];
  const stats: string[] = [];
  const provider = new Proxy(p, {
    get(target, key) {
      const v = Reflect.get(target, key) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (key === "list") lists.push(args[0] as string);
        if (key === "stat") stats.push(args[0] as string);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { provider, lists, stats };
}

const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

describe("planStep with the step's DstView: folders below the root (plan 2026-11-23 Task 8)", () => {
  /**
   * One tree in nested folders (12 files a folder), decided twice, by two jobs of one kind: once
   * with views that list nothing (a stat per file) and once with listing views. Each folder: seven
   * adoptable copies, a wrong size, an older copy, a folder at a file's name, a copy under
   * another MASTER_KEY (encrypt; else adoptable too) and a missing file.
   */
  for (const kind of ["webdav", "s3"] as const) {
    for (const transform of ["plain", "encrypt"] as const) {
      it(`(9) ${kind}, ${transform}: the adoption trees, 12 files a folder, decide the same through the listings as through a stat per file, with fewer requests`, async () => {
        const keys = await subkeys();
        const today = await setup({ transform, encryptNames: false });
        const listed = await setup({ transform, encryptNames: false });
        const fake = kind === "webdav" ? privateWebdav(`plan-view-sub-${transform}`) : privateS3(`plan-view-sub-${transform}`);
        const content = async (size: number) =>
          transform === "encrypt" ? ecs1File(keys, size) : new Uint8Array(today.mapper.expectedDstSize(size));
        const files: Scanned[] = [];
        for (const base of ["a/", "a/b/", "c/"]) {
          for (let i = 0; i < 7; i++) {
            await fake.putBytes(`backup/${base}adopt${i}.bin`, await content(100), NEWER);
            files.push({ path: `${base}adopt${i}.bin`, size: 100 });
          }
          await fake.put(`backup/${base}wrong.bin`, today.mapper.expectedDstSize(100) + 1, NEWER);
          await fake.putBytes(`backup/${base}old.bin`, await content(100), OLDER);
          await fake.put(`backup/${base}dir.bin/inner`, 1);
          await fake.putBytes(`backup/${base}key.bin`, transform === "encrypt" ? await ecs1File(await otherKeys(), 100) : await content(100), NEWER);
          for (const name of ["wrong.bin", "old.bin", "dir.bin", "key.bin", "new.bin"]) files.push({ path: `${base}${name}`, size: 100 });
        }
        expect(files.filter((f) => f.path.startsWith("c/"))).toHaveLength(12);

        const a = countingCalls(fake.provider);
        const runA = await scanned(today.job, files);
        await planWithViews(runA, today.job, today.mapper, a.provider, () => new DstView(a.provider, today.job.dstPath, { listNothing: true }), kind);
        const b = countingCalls(fake.provider);
        const runB = await scanned(listed.job, files);
        await planWithViews(runB, listed.job, listed.mapper, b.provider, () => new DstView(b.provider, listed.job.dstPath), kind);

        const decisionsA = await itemsOf(runA);
        expect(await itemsOf(runB)).toEqual(decisionsA);
        expect(decisionsA["a/b/adopt3.bin"]).toEqual(skip("backup/a/b/adopt3.bin"));
        expect(decisionsA["c/wrong.bin"]).toEqual(copy("backup/c/wrong.bin"));
        expect(decisionsA["a/old.bin"]).toEqual(copy("backup/a/old.bin"));
        expect(decisionsA["a/b/dir.bin"]).toEqual(kind === "webdav" ? failed(FOLDER_IN_THE_WAY) : copy("backup/a/b/dir.bin"));
        expect(decisionsA["c/key.bin"]).toEqual(transform === "encrypt" ? copy("backup/c/key.bin") : skip("backup/c/key.bin"));
        for (const f of files) {
          const ea = await getEntry(env.DB, today.job.id, f.path);
          const eb = await getEntry(env.DB, listed.job.id, f.path);
          expect(eb === null ? null : { ...eb, jobId: "", lastRunId: "" }, f.path).toEqual(ea === null ? null : { ...ea, jobId: "", lastRunId: "" });
        }
        expect(await reload(runB)).toMatchObject({
          filesSkipped: (await reload(runA)).filesSkipped,
          filesFailed: (await reload(runA)).filesFailed,
          bytesDone: (await reload(runA)).bytesDone,
        });
        expect(b.calls.read).toBe(a.calls.read);
        expect(a.calls).toMatchObject({ list: 0, stat: files.length });
        expect(b.calls.stat + b.calls.list).toBeLessThan(a.calls.stat / 2);
      });
    }
  }

  it("(10) encrypt with encrypted names, the destination holding an earlier backup's files (no index): every file adopted, at most one stat per folder", async () => {
    const keys = await subkeys();
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: true });
    const fake = privateWebdav("plan-view-sub-enc");
    const files: Scanned[] = [];
    for (const dir of ["", "photos/", "photos/2024/", "docs/"]) {
      for (let i = 0; i < 6; i++) files.push({ path: `${dir}f${i}.jpg`, size: 100 + i });
    }
    for (const f of files) await fake.putBytes(await dstOf(f.path), await ecs1File(keys, f.size), NEWER);
    const counted = countingCalls(fake.provider);
    const rec = recordingPaths(counted.provider);
    const run = await scanned(job, files);
    await planWithViews(run, job, mapper, rec.provider, () => new DstView(rec.provider, job.dstPath), "webdav");

    const expected: Record<string, unknown> = {};
    for (const f of files) expected[f.path] = skip(await dstOf(f.path));
    expect(await itemsOf(run)).toEqual(expected);
    expect(await countEntries(env.DB, job.id)).toBe(files.length);
    expect(counted.calls.read).toBe(files.length); // one header read per file, as a stat per file has
    const statted = rec.stats.map(folderOf);
    expect(new Set(statted).size, "at most one stat per folder").toBe(statted.length);
    expect(rec.stats.length).toBeLessThanOrEqual(3); // the three folders below the root
  });

  it("(12) a destination made by a job with long encrypted names (a name split over extra folder levels): every file adopted, no folder listed twice, the folder of a long folder name's files listed once", async () => {
    const keys = await subkeys();
    const fake = privateWebdav("plan-view-sub-long");
    expect(fake.provider.capabilities.maxNameBytes).toBe(255);
    const { job, mapper, dstOf } = await setup({ transform: "encrypt", encryptNames: true }, fake.provider.capabilities);
    // 140-byte plaintext names: their encrypted forms pass 255 bytes and are split (plan 2026-12-04).
    const longDir = `docs/${"d".repeat(140)}`;
    const files: Scanned[] = [
      ...Array.from({ length: 12 }, (_, i) => ({ path: `${longDir}/f${i}.txt`, size: 50 + i })),
      ...Array.from({ length: 4 }, (_, i) => ({ path: `docs/${i}${"n".repeat(140)}`, size: 60 + i })),
      ...Array.from({ length: 4 }, (_, i) => ({ path: `docs/short${i}.txt`, size: 70 + i })),
    ];
    const deep = await dstOf(files[0]!.path);
    expect(deep.split("/").length).toBeGreaterThan(`backup/${files[0]!.path}`.split("/").length);
    for (const f of files) await fake.putBytes(await dstOf(f.path), await ecs1File(keys, f.size), NEWER);
    const rec = recordingPaths(fake.provider);
    const run = await scanned(job, files);
    await planWithViews(run, job, mapper, rec.provider, () => new DstView(rec.provider, job.dstPath), "webdav");

    const expected: Record<string, unknown> = {};
    for (const f of files) expected[f.path] = skip(await dstOf(f.path));
    expect(await itemsOf(run)).toEqual(expected);
    expect(await countEntries(env.DB, job.id)).toBe(files.length);
    expect(new Set(rec.lists).size, "no folder listed twice").toBe(rec.lists.length);
    expect(rec.lists.filter((d) => d === folderOf(deep))).toHaveLength(1);
    const statted = rec.stats.map(folderOf);
    expect(new Set(statted).size, "at most one stat per folder").toBe(statted.length);
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 3: the checks of the plan that need no destination
// request, in today's order, as one function the plan and (later) the scan share. It is given
// the destination's capabilities and name rules only: it cannot make a request.
describe("settleLocally (plan 2026-12-02 \"fewer D1 writes\", Task 3)", () => {
  /**
   * A job and the settle context for `dst` (WebDAV by default: 255-byte names, may ignore case).
   * settleEnv keeps only its capabilities and name rules; no test here makes a request.
   */
  async function world(fields: Record<string, unknown>, dst: Pick<Provider, "capabilities" | "names"> = privateWebdav("settle").provider) {
    const { job, mapper, dstOf } = await setup(fields, dst.capabilities);
    const keys = await subkeys();
    return { job, mapper, dstOf, keys, env: settleEnv(job, mapper, dst, keys) };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const file = (path: string, size = 100, over: Partial<SettleFile> = {}): SettleFile => ({
    path,
    size,
    mtime: SRC_MTIME,
    validator: `v-${path}`,
    ...over,
  });
  /** The index entry an earlier run of `w`'s job left for `f`, as it is now; `over` changes it. */
  async function entryOf(w: World, f: SettleFile, over: Partial<PlannedEntry> = {}): Promise<PlannedEntry> {
    return {
      jobId: w.job.id,
      path: f.path,
      size: f.size,
      mtime: f.mtime,
      validator: f.validator,
      dstPath: await w.dstOf(f.path),
      dstSize: w.mapper.expectedDstSize(f.size),
      lastRunId: "an-earlier-run",
      keyId: copyKeyId(w.job.transform, w.keys),
      repair: false,
      seenRunId: null,
      fold: null,
      ...over,
    };
  }

  it("unchanged: plain, encrypt with encrypted names, and decrypt with encrypted names", async () => {
    const plain = await world({ transform: "plain" });
    const a = file("docs/a.txt");
    expect(await settleLocally(a, await entryOf(plain, a), plain.env)).toEqual({
      stage: "after-clash",
      kind: "unchanged",
      rel: "docs/a.txt",
      dstPath: "backup/docs/a.txt",
    });

    const enc = await world({ transform: "encrypt", encryptNames: true });
    const sealedRel = await encryptPath(enc.keys, "docs/a.txt");
    expect(await settleLocally(a, await entryOf(enc, a), enc.env)).toEqual({
      stage: "after-clash",
      kind: "unchanged",
      rel: sealedRel,
      dstPath: `backup/${sealedRel}`,
    });

    const dec = await world({ transform: "decrypt", encryptNames: true });
    const sealed = file(await encryptPath(dec.keys, "docs/a.txt"), ciphertextSize(100, DEFAULT_CHUNK_SIZE));
    const decEntry = await entryOf(dec, sealed);
    expect(decEntry).toMatchObject({ dstPath: "backup/docs/a.txt", dstSize: 100, keyId: null });
    expect(await settleLocally(sealed, decEntry, dec.env)).toEqual({
      stage: "after-clash",
      kind: "unchanged",
      rel: "docs/a.txt",
      dstPath: "backup/docs/a.txt",
    });
  });

  it("before the clash check: an unsupported segment, a name that does not map, a stray of a decrypt job, a path over the limits", async () => {
    const plain = await world({ transform: "plain" });
    const bad = file("a/../b.txt");
    expect(await settleLocally(bad, await entryOf(plain, bad, { dstPath: "backup/b.txt" }), plain.env)).toEqual({
      stage: "before-clash",
      kind: "fail",
      error: UNSUPPORTED_NAME,
      dstPath: null,
    });

    const refusing: PathMapper = {
      toDst: async () => {
        throw new UnmappableName("file name cannot be encrypted");
      },
      expectedDstSize: (size) => size,
    };
    const unmapped = { ...plain.env, mapper: refusing };
    const a = file("a.txt");
    expect(await settleLocally(a, await entryOf(plain, a), unmapped)).toEqual({
      stage: "before-clash",
      kind: "fail",
      error: "file name cannot be encrypted",
      dstPath: null,
    });

    const dec = await world({ transform: "decrypt", encryptNames: true });
    expect(await settleLocally(file(".DS_Store"), undefined, dec.env)).toEqual({ stage: "before-clash", kind: "stray" });

    const long = file("x".repeat(300));
    expect(await settleLocally(long, await entryOf(plain, long), plain.env)).toEqual({
      stage: "before-clash",
      kind: "fail",
      error: nameTooLong(300, 255, false),
      dstPath: `backup/${"x".repeat(300)}`,
    });
  });

  it("after the clash check: a name the destination would store as empty, a reserved first segment, a version path too long", async () => {
    const emptyNamed = createS3Provider({
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket: "settle-names",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
      prefix: "",
      fixedPartSize: true,
      encodeNames: true,
    });
    const s3 = await world({ transform: "plain", dstPath: "" }, emptyNamed);
    const quote = file("\u201b", 5);
    expect(await settleLocally(quote, await entryOf(s3, quote), s3.env)).toEqual({
      stage: "after-clash",
      kind: "fail",
      error: emptyNativeName(emptyNamed.names!.emptyNames!.storage),
      rel: "\u201b",
      dstPath: "\u201b",
    });

    const plain = await world({ transform: "plain" });
    const reserved = file(".ecs-versions/a.txt");
    expect(await settleLocally(reserved, await entryOf(plain, reserved), plain.env)).toEqual({
      stage: "after-clash",
      kind: "fail",
      error: RESERVED_NAME,
      rel: ".ecs-versions/a.txt",
      dstPath: "backup/.ecs-versions/a.txt",
    });

    const long = file(`${Array.from({ length: 20 }, () => "x".repeat(200)).join("/")}/${"y".repeat(53)}`, 1);
    const versions = await world({ transform: "plain", keepVersions: 3 });
    expect(await settleLocally(long, await entryOf(versions, long), versions.env)).toMatchObject({
      stage: "after-clash",
      kind: "fail",
      error: VERSION_PATH_TOO_LONG,
    });
    // Without versions the same file is unchanged.
    expect(await settleLocally(long, await entryOf(plain, long), plain.env)).toMatchObject({ stage: "after-clash", kind: "unchanged" });
  });

  it("an entry flagged for repair: repair, whatever the rest of the entry says", async () => {
    const plain = await world({ transform: "plain" });
    const a = file("a.txt");
    expect(await settleLocally(a, await entryOf(plain, a, { repair: true }), plain.env)).toEqual({
      stage: "after-clash",
      kind: "repair",
      rel: "a.txt",
      dstPath: "backup/a.txt",
    });
  });

  it("each index condition false alone leaves the file open (the plan goes on as today): size, mtime, validator, no shared proof, destination path, destination size, an unknown expected size, no entry", async () => {
    const plain = await world({ transform: "plain" });
    const a = file("a.txt");
    const open = (expected: number | null, indexed: PlannedEntry | null) => ({
      stage: "after-clash",
      kind: "open",
      rel: "a.txt",
      dstPath: "backup/a.txt",
      expected,
      indexed,
    });
    for (const [label, over] of [
      ["size", { size: 99 }],
      ["mtime", { mtime: SRC_MTIME + 1000 }],
      ["validator", { validator: "v-other" }],
      ["no mtime and no validator on the entry", { mtime: null, validator: null }],
      ["destination path", { dstPath: "backup/elsewhere/a.txt" }],
      ["destination size", { dstSize: 101 }],
    ] as const) {
      expect(await settleLocally(a, await entryOf(plain, a, over), plain.env), label).toEqual(open(100, null));
    }
    expect(await settleLocally(a, undefined, plain.env)).toEqual(open(100, null));

    // A decrypt job's source size that no ECS1 file has: the expected size is unknown.
    const dec = await world({ transform: "decrypt", encryptNames: false });
    const tiny = file("a.txt", 5);
    expect(() => dec.mapper.expectedDstSize(5)).toThrow();
    // The entry as a plain job would hold it (no key id, the same destination path): only the size is unknown.
    const tinyEntry = { ...(await entryOf(plain, tiny)), jobId: dec.job.id };
    expect(await settleLocally(tiny, tinyEntry, dec.env)).toEqual(open(null, null));
  });

  it("encrypt: an entry made under another key id (or none) is open with the entry, for the plan to re-prove; under this key it is unchanged", async () => {
    const enc = await world({ transform: "encrypt", encryptNames: false });
    const a = file("a.txt");
    const expected = ciphertextSize(100, DEFAULT_CHUNK_SIZE);
    for (const keyId of ["0000000000000000", null]) {
      const e = await entryOf(enc, a, { keyId });
      expect(await settleLocally(a, e, enc.env), String(keyId)).toEqual({
        stage: "after-clash",
        kind: "open",
        rel: "a.txt",
        dstPath: "backup/a.txt",
        expected,
        indexed: e,
      });
    }
    expect(await settleLocally(a, await entryOf(enc, a), enc.env)).toMatchObject({ kind: "unchanged" });
  });

  describe("a long encrypted name, split on a 255 storage (plan 2026-12-04)", () => {
    // 132 bytes: an encrypted name of 256 characters, stored as two segments (259 bytes).
    const long = `docs/${"n".repeat(132)}`;

    it("with no entry it is open; with an entry at the split path and the same snapshot it is unchanged", async () => {
      const enc = await world({ transform: "encrypt", encryptNames: true });
      const rel = await encryptPath(enc.keys, long, { splitOver: 255 });
      expect(rel.split("/")).toHaveLength(3);
      expect(rel).not.toBe(await encryptPath(enc.keys, long));
      const f = file(long);
      expect(await settleLocally(f, undefined, enc.env)).toEqual({
        stage: "after-clash",
        kind: "open",
        rel,
        dstPath: `backup/${rel}`,
        expected: ciphertextSize(100, DEFAULT_CHUNK_SIZE),
        indexed: null,
      });
      const e = await entryOf(enc, f);
      expect(e.dstPath).toBe(`backup/${rel}`);
      expect(await settleLocally(f, e, enc.env)).toEqual({ stage: "after-clash", kind: "unchanged", rel, dstPath: `backup/${rel}` });
      // An entry at the whole path (written without the split) does not describe this copy.
      const whole = { ...e, dstPath: `backup/${await encryptPath(enc.keys, long)}` };
      expect(await settleLocally(f, whole, enc.env)).toMatchObject({ stage: "after-clash", kind: "open", indexed: null });
    });

    it("with previous versions kept, the version path is measured on the split path", async () => {
      // The version path is the split path plus 34 bytes: backup/.ecs-versions/<259 bytes>/<19> = 300.
      // WebDAV's limits (it has no name set), with the path limit lowered.
      const base = privateWebdav("settle-long").provider;
      expect(base.names).toBeUndefined();
      const limited = (maxPathBytes: number) => ({ capabilities: { ...base.capabilities, maxPathBytes } });
      const f = file("n".repeat(132));
      for (const [maxPathBytes, kind] of [
        [300, "unchanged"],
        [299, "fail"],
      ] as const) {
        const w = await world({ transform: "encrypt", encryptNames: true, keepVersions: 3 }, limited(maxPathBytes));
        const rel = await encryptPath(w.keys, f.path, { splitOver: 255 });
        expect(`backup/.ecs-versions/${rel}/20261111T093000123Z`).toHaveLength(300);
        const settled = await settleLocally(f, await entryOf(w, f), w.env);
        expect(settled, String(maxPathBytes)).toMatchObject({ stage: "after-clash", kind, rel, dstPath: `backup/${rel}` });
        if (kind === "fail") expect(settled).toMatchObject({ error: VERSION_PATH_TOO_LONG });
      }
    });
  });
});
