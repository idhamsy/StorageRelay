// The resumable scan: directories queue in `scan_queue` with their list cursor, files become
// run items (paths relative to the job's source folder), and a retried step neither duplicates
// items nor counts them twice.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { Job } from "../../../src/db/jobs.js";
import type { Run } from "../../../src/db/runs.js";
import * as messages from "../../../shared/item-messages.js";
import { UNSUPPORTED_NAME } from "../../../src/engine/paths.js";
import { scanStep } from "../../../src/engine/scan.js";
import { tempPathFor } from "../../../src/engine/streams.js";
import { Fatal, NotFound, type ListPage, type Provider } from "../../../src/providers/types.js";
import { createWebdavProvider } from "../../../src/providers/webdav.js";
import {
  ANY_PENDING_SQL,
  DUPLICATE_FOLDER,
  DUPLICATE_NAME,
  EXPORT_FAILED,
  EXPORT_TOO_LARGE,
  FOLDER_NOT_FOUND,
  INVALID_SIZE,
  LINK_LOOP,
  LINK_LOOP_CODE,
  MAX_TOO_DEEP_FOLDERS,
  NOT_DOWNLOADABLE,
  NEXT_PENDING_SQL,
  PCLOUD_CRYPTO_FOLDER,
  SCAN_GAP_PLACEHOLDERS,
  SKIPPED_LINK,
  SKIPPED_VERSIONS_FOLDER,
  TOO_DEEP_FOLDER,
  TRAILING_SLASH,
  UNADDRESSABLE_FOLDER,
  UNADDRESSABLE_NAME,
  UNDESCRIBED_FILE,
  UNDESCRIBED_FOLDER,
  UNSUPPORTED_FOLDER,
  UNSUPPORTED_FOLDER_ENCODABLE,
  UNUSABLE_CURSOR,
  endsInCycle,
  exportTooLargeWarning,
  skippedLinksWarning,
} from "../../../src/engine/scan.js";
import { RESERVED_NAME } from "../../../src/engine/versions.js";
import { newRun, privateS3, privateWebdav, reload, storedJob } from "./helpers.js";
import { DEFAULT_CHUNK_SIZE, ciphertextSize, encryptName, isPieceSegment, splitStoredName } from "@storagerelay/crypto";
import { SCAN_LOOKUP_SQL, SEEN_PATHS, SEEN_PATH_BYTES, copyKeyId, markSeenStmts } from "../../../src/db/index-entries.js";
import { setStatus } from "../../../src/db/runs.js";
import { clashKey, joinRel, pathMapper } from "../../../src/engine/paths.js";
import { settleEnv, settleLocally } from "../../../src/engine/plan.js";
import type { ScanSettle } from "../../../src/engine/scan.js";
import type { Entry } from "../../../src/providers/types.js";
import { getAppKeys } from "../../../src/secrets.js";
import { hookedDb } from "../d1-hooks.js";

const BIG = 2503;
const big = Array.from({ length: BIG }, (_, i) => ({ path: `src/big/f${String(i).padStart(4, "0")}.bin`, size: (i % 7) + 1 }));
const small = [
  { path: "src/a.jpg", size: 10 },
  { path: "src/a.png", size: 11 },
  { path: "src/l1/b.jpg", size: 12 },
  { path: "src/l1/l2/c.jpg", size: 13 },
  { path: "src/l1/l2/skip.tmp", size: 14 },
];
const outside = [
  { path: "outside/x.jpg", size: 15 },
  { path: "srcx/y.jpg", size: 16 },
];
const inSrc = [...big, ...small];
const rel = (p: string) => p.slice("src/".length);

let src: Provider;

beforeAll(async () => {
  const fake = privateS3("scan");
  await fake.putMany([...inSrc, ...outside]);
  src = fake.provider;
});

async function items(runId: string): Promise<{ path: string; size: number; mtime: number | null; validator: string | null }[]> {
  const { results } = await env.DB.prepare("SELECT path, size, mtime, validator FROM run_items WHERE run_id = ? ORDER BY path")
    .bind(runId)
    .all<{ path: string; size: number; mtime: number | null; validator: string | null }>();
  return results;
}

async function scanAll(run: Run, job: Job, maxEntries = 1000, provider: Provider = src): Promise<number> {
  let steps = 0;
  for (;;) {
    steps++;
    if ((await scanStep(env.DB, run, job, provider, { maxEntries })).done) return steps;
    if (steps > 100) throw new Error("scan did not finish");
  }
}

const sorted = (paths: string[]) => [...paths].sort();

/** A source whose `list` answers `pages[dir][cursor ?? ""]` (an empty page when absent). */
function paged(pages: Record<string, Record<string, ListPage>>): Provider {
  return { list: async (dir: string, cursor?: string) => pages[dir]?.[cursor ?? ""] ?? { entries: [] } } as unknown as Provider;
}

const file = (path: string, size = 1) => ({ path, size, mtime: null, isDir: false, validator: null });
const link = (path: string, isDir = false) => ({ path, isDir, reason: "link" as const });

interface ItemRow {
  path: string;
  size: number;
  action: string;
  status: string;
  error: string | null;
}

async function itemRows(runId: string): Promise<ItemRow[]> {
  const { results } = await env.DB.prepare("SELECT path, size, action, status, error FROM run_items WHERE run_id = ? ORDER BY path")
    .bind(runId)
    .all<ItemRow>();
  return results;
}

const skippedLink = (path: string): ItemRow => ({ path, size: 0, action: "skip", status: "skipped", error: SKIPPED_LINK });

describe("scanStep", () => {
  it("reports its subrequests: at least the next-folder query, the list call and the page batch per page", async () => {
    const job = await storedJob({ srcPath: "src" });
    const run = await newRun(job.id);
    let lists = 0;
    const counting = new Proxy(src, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (key === "list") {
          return (...args: Parameters<Provider["list"]>) => {
            lists++;
            return target.list(...args);
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    let reported = 0;
    for (let steps = 0; ; steps++) {
      if (steps > 100) throw new Error("scan did not finish");
      const r = await scanStep(env.DB, run, job, counting, { maxEntries: 500 });
      reported += r.subrequests;
      if (r.done) break;
    }
    expect(lists).toBeGreaterThan(3);
    // Every file checked for existence (≤ 99 a query) on top of 3 calls per page.
    expect(reported).toBeGreaterThanOrEqual(3 * lists + Math.ceil(inSrc.length / 99));
  });

  it("scans a 3-level tree with 2,503 files in one folder in several steps, each file once", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const steps = await scanAll(run, job);
    expect(steps).toBeGreaterThanOrEqual(2);

    const got = await items(run.id);
    expect(got.map((i) => i.path)).toEqual(sorted(inSrc.map((f) => rel(f.path))));
    const c = got.find((i) => i.path === "l1/l2/c.jpg")!;
    expect(c.size).toBe(13);
    expect(c.mtime).toEqual(expect.any(Number));
    expect(c.validator).toMatch(/^[0-9a-f]{32}$/);

    const after = await reload(run);
    expect(after.filesTotal).toBe(inSrc.length);
    expect(after.bytesTotal).toBe(inSrc.reduce((n, f) => n + f.size, 0));

    // Finished: another call does nothing.
    expect((await scanStep(env.DB, run, job, src, { maxEntries: 1000 })).done).toBe(true);
    expect((await items(run.id)).length).toBe(inSrc.length);
    expect((await reload(run)).filesTotal).toBe(inSrc.length);
  });

  it("applies include and exclude to paths relative to the source folder", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup", includeGlob: "**/*.jpg,*.png", excludeGlob: "l1/l2/**" });
    const run = await newRun(job.id);
    await scanAll(run, job);
    expect((await items(run.id)).map((i) => i.path)).toEqual(["a.jpg", "a.png", "l1/b.jpg"]);
    const after = await reload(run);
    expect(after.filesTotal).toBe(3);
    expect(after.bytesTotal).toBe(10 + 11 + 12);
  });

  it("scans the whole remote when the source folder is the root", async () => {
    const job = await storedJob({ srcPath: "", dstPath: "backup", includeGlob: "**/*.jpg", excludeGlob: "src/big/**" });
    const run = await newRun(job.id);
    await scanAll(run, job);
    expect((await items(run.id)).map((i) => i.path)).toEqual(["outside/x.jpg", "src/a.jpg", "src/l1/b.jpg", "src/l1/l2/c.jpg", "srcx/y.jpg"]);
  });

  it("a step retried after a crash (the same page listed twice) inserts and counts nothing twice", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const budget = { maxEntries: 1000 };

    expect((await scanStep(env.DB, run, job, src, budget)).done).toBe(false);
    // The crash: step 2 writes its items, then its queue progress is lost.
    const { results: queue } = await env.DB.prepare("SELECT dir, cursor FROM scan_queue WHERE run_id = ?")
      .bind(run.id)
      .all<{ dir: string; cursor: string | null }>();
    expect((await scanStep(env.DB, run, job, src, budget)).done).toBe(false);
    const afterStep2 = (await items(run.id)).length;
    expect(afterStep2).toBeGreaterThan(1000);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM scan_queue WHERE run_id = ?").bind(run.id),
      ...queue.map((q) => env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, ?)").bind(run.id, q.dir, q.cursor)),
    ]);

    // The retry lists the same page again.
    await scanStep(env.DB, run, job, src, budget);
    expect((await items(run.id)).length).toBe(afterStep2);
    expect((await reload(run)).filesTotal).toBe(afterStep2);

    await scanAll(run, job);
    const got = await items(run.id);
    expect(got.map((i) => i.path)).toEqual(sorted(inSrc.map((f) => rel(f.path))));
    const after = await reload(run);
    expect(after.filesTotal).toBe(inSrc.length);
    expect(after.bytesTotal).toBe(inSrc.reduce((n, f) => n + f.size, 0));
  });

  it("(M5) records a large page in several batches; a step that dies between them counts nothing twice", async () => {
    const fake = privateWebdav("scan-batches");
    const many = Array.from({ length: 130 }, (_, i) => ({ path: `src/f${String(i).padStart(3, "0")}.bin`, size: (i % 5) + 1 }));
    await fake.putMany([...many, { path: "src/sub/x.bin", size: 9 }]);
    const job = await storedJob({ srcPath: "src" });
    const run = await newRun(job.id);
    // 130 files = 7 insert groups (20 rows each, the last 10) of 2 statements, + the subfolder,
    // + the cursor: with 4 statements a batch, 5 batches. The third fails once, after two
    // batches (2 groups, 40 rows each) have committed.
    let batches = 0;
    let failed = false;
    const sizes: number[] = [];
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            sizes.push(stmts.length);
            if (++batches === 3 && !failed) {
              failed = true;
              throw new Error("D1_ERROR: the isolate died");
            }
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const budget = { maxEntries: 1000, batchStatements: 4 };
    await expect(scanStep(db, run, job, fake.provider, budget)).rejects.toThrow("the isolate died");
    expect(Math.max(...sizes)).toBeLessThanOrEqual(4);
    expect((await items(run.id)).length).toBe(80);
    expect((await reload(run)).filesTotal).toBe(80);

    for (let steps = 0; !(await scanStep(db, run, job, fake.provider, budget)).done; steps++) {
      if (steps > 10) throw new Error("scan did not finish");
    }
    expect((await items(run.id)).length).toBe(131);
    const after = await reload(run);
    expect(after.filesTotal).toBe(131);
    expect(after.bytesTotal).toBe(many.reduce((n, f) => n + f.size, 0) + 9);
  });

  it("(M1) two concurrent attempts listing the same page count its files once", async () => {
    const fake = privateS3("scan-concurrent");
    await fake.putMany([
      { path: "src/a.bin", size: 3 },
      { path: "src/b.bin", size: 4 },
      { path: "src/../bad.bin", size: 5 }, // folder "..": a failed placeholder item "../"
    ]);
    const job = await storedJob({ srcPath: "src" });
    const run = await newRun(job.id);
    // The queue row exists before both attempts read it, so both list the same page; each holds
    // its listing until the other has listed too, so neither sees the other's rows.
    await env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, NULL)").bind(run.id, "src").run();
    let lists = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const held = new Proxy(fake.provider, {
      get(target, key) {
        const v = Reflect.get(target, key) as unknown;
        if (key === "list") {
          return async (...args: Parameters<Provider["list"]>) => {
            const page = await target.list(...args);
            if (++lists === 2) release();
            await both;
            return page;
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await Promise.all([
      scanStep(env.DB, run, job, held, { maxEntries: 1 }),
      scanStep(env.DB, run, job, held, { maxEntries: 1 }),
    ]);
    expect(lists).toBe(2);
    expect((await items(run.id)).map((i) => i.path)).toEqual(["../", "a.bin", "b.bin"]);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, bytesTotal: 7, filesFailed: 1 });
  });

  it("a file the scan records as failed adds to files_total and files_failed but not to bytes_total", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    // "src/.." is a file with a ".." segment: recorded failed with its listed size.
    const src = paged({ src: { "": { entries: [file("src/ok.txt", 4), file("src/..", 900)] } } });
    await scanAll(run, job, 1000, src);
    expect(await itemRows(run.id)).toEqual([
      { path: "..", size: 900, action: "copy", status: "failed", error: UNSUPPORTED_NAME },
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 2, filesFailed: 1, bytesTotal: 4 });
    // The page listed again (a retried step) records and counts nothing twice.
    const relist = await env.DB.prepare("UPDATE scan_queue SET cursor = NULL WHERE run_id = ? AND dir = ?").bind(run.id, "src").run();
    expect(relist.meta.changes).toBe(1);
    await scanAll(run, job, 1000, src);
    expect(await reload(run)).toMatchObject({ filesTotal: 2, filesFailed: 1, bytesTotal: 4 });
  });

  it("fails files with an empty, . or .. segment, never lists such folders, and scans the rest", async () => {
    const fake = privateS3("scan-poison");
    await fake.putMany([
      { path: "src/..", size: 1 },
      { path: "src/sub/.", size: 2 },
      { path: "src/./hidden.txt", size: 3 },
      { path: "src/../escape.txt", size: 4 },
      { path: "src/ok.txt", size: 5 },
      { path: "src/sub/fine.txt", size: 6 },
    ]);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);

    const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(run.id)
      .all<{ path: string; status: string; error: string | null }>();
    const unsupported = UNSUPPORTED_NAME;
    const notScanned = UNSUPPORTED_FOLDER;
    expect(results).toEqual([
      { path: "..", status: "failed", error: unsupported },
      { path: "../", status: "failed", error: notScanned },
      { path: "./", status: "failed", error: notScanned },
      { path: "ok.txt", status: "pending", error: null },
      { path: "sub/.", status: "failed", error: unsupported },
      { path: "sub/fine.txt", status: "pending", error: null },
    ]);
    const after = await reload(run);
    expect(after.filesTotal).toBe(6);
    expect(after.filesFailed).toBe(4);
  });

  it("(M11) records a file listed without a valid size as a failed item, never a NULL size", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const listing = {
      list: async () => ({
        entries: [{ path: "src/ok.txt", size: 4, mtime: null, isDir: false, validator: null }],
        unsupported: [{ path: "src/bad.txt", isDir: false, reason: "size" as const }],
      }),
    } as unknown as Provider;
    await scanAll(run, job, 1000, listing);
    const { results } = await env.DB.prepare("SELECT path, size, status, error FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(run.id)
      .all<{ path: string; size: number; status: string; error: string | null }>();
    expect(results).toEqual([
      { path: "bad.txt", size: 0, status: "failed", error: INVALID_SIZE },
      { path: "ok.txt", size: 4, status: "pending", error: null },
    ]);
  });

  it("records S3 folders with empty names and data-holding '/' keys as failed placeholders", async () => {
    const fake = privateS3("scan-s3-odd");
    await fake.putMany([
      { path: "src//x.txt", size: 1 },
      { path: "src/a//y.txt", size: 2 },
      { path: "src/a/fine.txt", size: 3 },
      { path: "src/ok.txt", size: 4 },
      { path: "src/data/", size: 5 },
      { path: "src/data/in.txt", size: 6 },
      { path: "src/marker/", size: 0 },
      { path: "src/marker/m.txt", size: 7 },
    ]);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);

    const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(run.id)
      .all<{ path: string; status: string; error: string | null }>();
    // S3 folders with an empty name: the option (off) would carry them, so the message offers it.
    const notScanned = UNSUPPORTED_FOLDER_ENCODABLE;
    expect(results).toEqual([
      { path: "/", status: "failed", error: notScanned },
      { path: "a//", status: "failed", error: notScanned },
      { path: "a/fine.txt", status: "pending", error: null },
      { path: "data/", status: "failed", error: TRAILING_SLASH },
      { path: "data/in.txt", status: "pending", error: null },
      { path: "marker/m.txt", status: "pending", error: null },
      { path: "ok.txt", status: "pending", error: null },
    ]);
    const after = await reload(run);
    expect(after.filesTotal).toBe(7);
    expect(after.filesFailed).toBe(3);
  });

  it("records WebDAV children the server would not describe with their own message, not as bad names", async () => {
    const ok = (props: string) => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const refused = (status: string) =>
      `<d:propstat><d:prop><d:getcontentlength/><d:resourcetype/></d:prop><d:status>HTTP/1.1 ${status}</d:status></d:propstat>`;
    const multistatus =
      `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">` +
      `<d:response><d:href>/dav/src/</d:href>${ok("<d:resourcetype><d:collection/></d:resourcetype>")}</d:response>` +
      `<d:response><d:href>/dav/src/fine.txt</d:href>${ok("<d:resourcetype/><d:getcontentlength>3</d:getcontentlength>")}</d:response>` +
      `<d:response><d:href>/dav/src/secret%20file.txt</d:href>${refused("403 Forbidden")}</d:response>` +
      `<d:response><d:href>/dav/src/locked%20dir/</d:href>${refused("404 Not Found")}</d:response>` +
      `</d:multistatus>`;
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      await req.body?.cancel();
      if (req.method === "PROPFIND" && new URL(req.url).pathname === "/dav/src/") {
        return new Response(multistatus, { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const provider = createWebdavProvider(
      { baseUrl: "https://dav.fake.test/dav/", username: "user", password: "pass" },
      { fetch: f, retry: { sleep: async () => {} } },
    );
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, provider);

    const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(run.id)
      .all<{ path: string; status: string; error: string | null }>();
    expect(results).toEqual([
      { path: "fine.txt", status: "pending", error: null },
      { path: "locked dir/", status: "failed", error: UNDESCRIBED_FOLDER },
      { path: "secret file.txt", status: "failed", error: UNDESCRIBED_FILE },
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 2 });
  });

  it("(mirror) an undescribed name is a placeholder whatever the globs and the temp-name test say: it may be a folder", async () => {
    const ok = (props: string) => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const multistatus =
      `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">` +
      `<d:response><d:href>/dav/src/</d:href>${ok("<d:resourcetype><d:collection/></d:resourcetype>")}</d:response>` +
      `<d:response><d:href>/dav/src/fine.jpg</d:href>${ok("<d:resourcetype/><d:getcontentlength>3</d:getcontentlength>")}</d:response>` +
      // Status-only answers: no trailing slash, so the adapter guesses "file" for each.
      `<d:response><d:href>/dav/src/album</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>` +
      `<d:response><d:href>/dav/src/excluded</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>` +
      `<d:response><d:href>/dav/src/.ecs-tmp-0123abcd-0123456789abcdef</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>` +
      `<d:response><d:href>/dav/src/locked/</d:href><d:status>HTTP/1.1 403 Forbidden</d:status></d:response>` +
      `</d:multistatus>`;
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      await req.body?.cancel();
      if (req.method === "PROPFIND" && new URL(req.url).pathname === "/dav/src/") {
        return new Response(multistatus, { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    const provider = createWebdavProvider(
      { baseUrl: "https://dav.fake.test/dav/", username: "user", password: "pass" },
      { fetch: f, retry: { sleep: async () => {} } },
    );
    // Neither "album" nor "excluded" matches the include glob, and "excluded" also matches the exclude glob.
    const job = await storedJob({ srcPath: "src", dstPath: "backup", includeGlob: "**/*.jpg", excludeGlob: "excluded,locked/**" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, provider);

    const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(run.id)
      .all<{ path: string; status: string; error: string | null }>();
    expect(results).toEqual([
      { path: ".ecs-tmp-0123abcd-0123456789abcdef", status: "failed", error: UNDESCRIBED_FILE },
      { path: "album", status: "failed", error: UNDESCRIBED_FILE },
      { path: "excluded", status: "failed", error: UNDESCRIBED_FILE },
      { path: "fine.jpg", status: "pending", error: null },
      { path: "locked/", status: "failed", error: UNDESCRIBED_FOLDER },
    ]);
  });

  it("never makes items of .ecs-tmp- files (temp uploads of an interrupted transfer)", async () => {
    const fake = privateWebdav("scan-temp");
    const runId = crypto.randomUUID();
    await fake.put(`src/${await tempPathFor("out/a.bin", runId)}`, 5); // root level
    await fake.put(`src/${await tempPathFor("sub/b.bin", runId)}`, 6); // in "sub"
    await fake.put("src/sub/real.txt", 7);
    await fake.put("src/x.ecs-tmp-not-a-prefix", 8);
    await fake.put("src/.ecs-tmp-folder/inside.txt", 9); // folders are scanned as usual
    await fake.put("src/.ecs-tmp-notes.txt", 10); // a user's file that only looks similar
    await fake.put("src/.ecs-tmp-0123abcd-0123456789ABCDEF", 11); // upper-case hex: not ours
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);
    expect((await items(run.id)).map((i) => i.path)).toEqual([
      ".ecs-tmp-0123abcd-0123456789ABCDEF",
      ".ecs-tmp-folder/inside.txt",
      ".ecs-tmp-notes.txt",
      "sub/real.txt",
      "x.ecs-tmp-not-a-prefix",
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 5, bytesTotal: 45 });
  });

  it("a file and a folder with the same name are both scanned", async () => {
    const fake = privateS3("scan-samename");
    await fake.putMany([
      { path: "src/photos", size: 1 },
      { path: "src/photos/a.jpg", size: 2 },
    ]);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);
    expect((await items(run.id)).map((i) => i.path)).toEqual(["photos", "photos/a.jpg"]);
  });

  it("(M1) a folder that answers 404 when its turn comes is a failed placeholder, never silently empty", async () => {
    const fake = privateWebdav("scan-gone");
    await fake.put("src/a.txt", 1);
    await fake.put("src/gone/b.txt", 2);
    await fake.put("src/keep/c.txt", 3);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    expect((await scanStep(env.DB, run, job, fake.provider, { maxEntries: 1 })).done).toBe(false);
    await fake.remove("src/gone");
    await scanAll(run, job, 1000, fake.provider);
    expect((await items(run.id)).map((i) => i.path)).toEqual(["a.txt", "gone/", "keep/c.txt"]);
    const placeholder = await env.DB.prepare("SELECT status, error FROM run_items WHERE run_id = ? AND path = 'gone/'")
      .bind(run.id)
      .first<{ status: string; error: string | null }>();
    expect(placeholder).toEqual({ status: "failed", error: FOLDER_NOT_FOUND });
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1 });
    // Scanning again (a retried step) records and counts nothing twice.
    await scanAll(run, job, 1000, fake.provider);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1 });
  });

  it("still fails when the source folder itself does not exist", async () => {
    const fake = privateWebdav("scan-noroot");
    await fake.put("elsewhere/a.txt", 1);
    const job = await storedJob({ srcPath: "missing", dstPath: "backup" });
    const run = await newRun(job.id);
    await expect(scanStep(env.DB, run, job, fake.provider, { maxEntries: 1000 })).rejects.toBeInstanceOf(NotFound);
  });

  it("a folder at depth 65 becomes a failed placeholder and the scan goes on", async () => {
    expect(TOO_DEEP_FOLDER).toBe(messages.TOO_DEEP_FOLDER);
    const deep = (levels: number) => Array.from({ length: levels }, (_, i) => `d${i + 1}`).join("/");
    // 64 levels below the source folder are followed.
    const ok = privateWebdav("scan-depth-ok");
    await ok.put(`src/${deep(64)}/f.txt`, 1);
    const okJob = await storedJob({ srcPath: "src", dstPath: "backup" });
    const okRun = await newRun(okJob.id);
    await scanAll(okRun, okJob, 1000, ok.provider);
    expect((await items(okRun.id)).map((i) => i.path)).toEqual([`${deep(64)}/f.txt`]);

    // The 65th is not: it fails alone, and the rest of the tree is scanned.
    const loop = privateWebdav("scan-depth-loop");
    await loop.put(`src/${deep(65)}/f.txt`, 1);
    await loop.put("src/top.txt", 2);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    let steps = 0;
    for (;;) {
      if (++steps > 100) throw new Error("scan did not finish");
      if ((await scanStep(env.DB, run, job, loop.provider, { maxEntries: 1000 })).done) break;
    }
    expect(await itemRows(run.id)).toEqual([
      { path: `${deep(65)}/`, size: 0, action: "copy", status: "failed", error: TOO_DEEP_FOLDER },
      { path: "top.txt", size: 2, action: "pending", status: "pending", error: null },
    ]);
    // Nothing below the 65th level was queued.
    const { results } = await env.DB.prepare("SELECT dir FROM scan_queue WHERE run_id = ?").bind(run.id).all<{ dir: string }>();
    expect(results.filter((r) => r.dir.split("/").length > 65)).toEqual([]);
    expect(await reload(run)).toMatchObject({ filesTotal: 2, filesFailed: 1 });
  });

  // Fix round 1 (controller's ruling): a link loop fails the run instead of being scanned 64 times
  // over (or, with two links, forever). A WebDAV server that follows a symbolic link to a folder
  // above it lists that folder again under the link's name, at every level.
  /** A WebDAV source at /dav/ whose folder "src" holds a.txt and the links `links`, each to "src" itself. */
  function selfLinkedDav(links: string[]) {
    const methods: string[] = [];
    const level = new RegExp(`^/dav/src/((${links.join("|")})/)*$`);
    const ok = (props: string) => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const dir = ok("<d:resourcetype><d:collection/></d:resourcetype>");
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      await req.body?.cancel();
      methods.push(req.method);
      const path = new URL(req.url).pathname;
      if (req.method !== "PROPFIND" || !level.test(path)) return new Response(null, { status: 404 });
      const body =
        `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">` +
        `<d:response><d:href>${path}</d:href>${dir}</d:response>` +
        `<d:response><d:href>${path}a.txt</d:href>${ok("<d:resourcetype/><d:getcontentlength>1</d:getcontentlength>")}</d:response>` +
        links.map((l) => `<d:response><d:href>${path}${l}/</d:href>${dir}</d:response>`).join("") +
        `</d:multistatus>`;
      return new Response(body, { status: 207, headers: { "content-type": "application/xml; charset=utf-8" } });
    }) as typeof fetch;
    const provider = createWebdavProvider(
      { baseUrl: "https://dav.fake.test/dav/", username: "user", password: "pass" },
      { fetch: f, retry: { sleep: async () => {} } },
    );
    return { provider, methods };
  }

  const tooDeepCount = async (runId: string) =>
    (await itemRows(runId)).filter((r) => r.error === TOO_DEEP_FOLDER).length;

  it("endsInCycle: the last 32 segments repeat with a period of 1 to 8", () => {
    const seq = (n: number, name: (i: number) => string) => Array.from({ length: n }, (_, i) => name(i));
    for (let p = 1; p <= 8; p++) expect(endsInCycle(["a", "b", ...seq(63, (i) => `x${i % p}`)]), `period ${p}`).toBe(true);
    expect(endsInCycle(seq(65, (i) => `x${i % 9}`))).toBe(false); // period 9
    expect(endsInCycle(seq(65, (i) => `d${i + 1}`))).toBe(false); // no period
    expect(endsInCycle(seq(31, () => "l"))).toBe(false); // shorter than the window
    // Periodic only before the last 32 segments: not a cycle at the end.
    expect(endsInCycle([...seq(33, () => "l"), ...seq(32, (i) => `d${i}`)])).toBe(false);
  });

  it("a single self-loop (a folder listing itself as a child) fails the scan fast with the loop text; nothing is read", async () => {
    expect(LINK_LOOP).toBe(messages.LINK_LOOP);
    const { provider, methods } = selfLinkedDav(["l"]);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const err = await scanAll(run, job, 1000, provider).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    expect((err as Fatal).code).toBe(LINK_LOOP_CODE);
    // src, then l, l/l, … down to 64 levels: its child at 65 is the loop. Only listings, no read.
    expect(methods.length).toBeLessThanOrEqual(66);
    expect(new Set(methods)).toEqual(new Set(["PROPFIND"]));
    expect(await tooDeepCount(run.id)).toBe(0);
    // A retried step fails the same way, and writes nothing more.
    const before = await itemRows(run.id);
    await expect(scanStep(env.DB, run, job, provider, { maxEntries: 1000 })).rejects.toThrow(LINK_LOOP);
    expect(await itemRows(run.id)).toEqual(before);
  });

  it("two self-links in one folder fail the scan fast", async () => {
    const { provider, methods } = selfLinkedDav(["l1", "l2"]);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const err = await scanAll(run, job, 1000, provider).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    // Depth-first down l1/l1/…: about as many listings as the single loop, never 2^64.
    expect(methods.length).toBeLessThanOrEqual(70);
    expect(new Set(methods)).toEqual(new Set(["PROPFIND"]));
  });

  it("more than 16 too-deep folders fail the scan as a link loop, also when no path repeats; a retried step fails the same way", async () => {
    expect(MAX_TOO_DEEP_FOLDERS).toBe(16);
    // Every folder holds two subfolders whose names are new at each level (no cycle to see).
    let lists = 0;
    const branching = {
      list: async (d: string) => {
        lists++;
        const depth = d.split("/").length; // "src" is 1: its children are at depth 1 below it
        return {
          entries: [
            { path: `${d}/x${depth}a`, size: 0, mtime: null, isDir: true, validator: null },
            { path: `${d}/x${depth}b`, size: 0, mtime: null, isDir: true, validator: null },
          ],
        };
      },
    } as unknown as Provider;
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const err = await scanAll(run, job, 1000, branching).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Fatal).message).toBe(LINK_LOOP);
    // Two placeholders a folder at depth 64: the page that would make 18 is refused whole.
    expect(await tooDeepCount(run.id)).toBe(16);
    expect(lists).toBeLessThan(100);
    await expect(scanStep(env.DB, run, job, branching, { maxEntries: 1000 })).rejects.toThrow(LINK_LOOP);
    expect(await tooDeepCount(run.id)).toBe(16);
  });

  it("a folder named .ecs-versions is never followed, at any depth, and leaves no item; a file of that name is an item", async () => {
    const files = [
      { path: "src/.ecs-versions/a.txt/20261111T093000123Z", size: 1 }, // at the top
      { path: "src/sub/.ecs-versions/b.txt/20261111T093000123Z", size: 2 }, // deeper
      { path: "src/sub/deeper/.ecs-versions/c/d.txt", size: 3 },
      { path: "src/sub/real.txt", size: 4 },
      { path: "src/notes/.ecs-versions", size: 5 }, // a file of that name: ordinary data
      { path: "src/.ecs-versionsX/e.txt", size: 6 }, // only the exact name is reserved
    ];
    for (const fake of [privateS3("scan-versions"), privateWebdav("scan-versions")]) {
      await fake.putMany(files);
      const job = await storedJob({ srcPath: "src", dstPath: "backup" });
      const run = await newRun(job.id);
      await scanAll(run, job, 1000, fake.provider);
      expect((await items(run.id)).map((i) => i.path)).toEqual([".ecs-versionsX/e.txt", "notes/.ecs-versions", "sub/real.txt"]);
      // (owner's ruling) visible, without failing anything.
      expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 0, bytesTotal: 15, warning: SKIPPED_VERSIONS_FOLDER });
      const { results } = await env.DB.prepare("SELECT dir FROM scan_queue WHERE run_id = ?").bind(run.id).all<{ dir: string }>();
      expect(results.filter((r) => r.dir.split("/").includes(".ecs-versions"))).toEqual([]);
    }
  });

  it("(owner's ruling) skipping a .ecs-versions folder sets the fixed warning once, even when pages are listed again; a scan that skips none sets no warning", async () => {
    expect(SKIPPED_VERSIONS_FOLDER).toBe("skipped a folder named .ecs-versions: previous versions are not copied");
    const fake = privateWebdav("scan-versions-warning");
    await fake.put("src/.ecs-versions/a.txt/20261111T093000123Z", 1);
    await fake.put("src/b.txt", 2);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);
    await env.DB.prepare("UPDATE scan_queue SET cursor = NULL WHERE run_id = ?").bind(run.id).run(); // a step that died
    await scanAll(run, job, 1000, fake.provider);
    expect(await reload(run)).toMatchObject({ filesTotal: 1, filesFailed: 0, warning: SKIPPED_VERSIONS_FOLDER });

    const plain = privateWebdav("scan-versions-none");
    await plain.put("src/b.txt", 2);
    await plain.put("src/.ecs-versionsX/c.txt", 3);
    const job2 = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run2 = await newRun(job2.id);
    await scanAll(run2, job2, 1000, plain.provider);
    expect((await reload(run2)).warning).toBeNull();
  });

  it("(I-2) a folder whose name only folds to .ecs-versions (.ECS-Versions, .ecs-versions.) is a visible failed item, never followed", async () => {
    const files = [
      { path: "src/.ECS-Versions/a.txt", size: 1 },
      { path: "src/sub/.ecs-versions./b.txt", size: 2 },
      { path: "src/.ecs-versions/c.txt", size: 3 }, // the exact name: skipped silently
      { path: "src/sub/real.txt", size: 4 },
    ];
    for (const fake of [privateS3("scan-folded"), privateWebdav("scan-folded")]) {
      await fake.putMany(files);
      const job = await storedJob({ srcPath: "src", dstPath: "backup" });
      const run = await newRun(job.id);
      await scanAll(run, job, 1000, fake.provider);
      const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? ORDER BY path")
        .bind(run.id)
        .all<{ path: string; status: string; error: string | null }>();
      expect(results).toEqual([
        { path: ".ECS-Versions/", status: "failed", error: RESERVED_NAME },
        { path: "sub/.ecs-versions./", status: "failed", error: RESERVED_NAME },
        { path: "sub/real.txt", status: "pending", error: null },
      ]);
      expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 2 });
    }
  });

  it("a job whose source folder is inside .ecs-versions scans it", async () => {
    const fake = privateWebdav("scan-in-versions");
    await fake.put("bk/.ecs-versions/docs/a.txt/20261111T093000123Z", 7);
    await fake.put("bk/.ecs-versions/docs/a.txt/20261112T093000123Z", 8);
    await fake.put("bk/live.txt", 9);
    const job = await storedJob({ srcPath: "bk/.ecs-versions", dstPath: "restore" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, fake.provider);
    expect((await items(run.id)).map((i) => i.path)).toEqual([
      "docs/a.txt/20261111T093000123Z",
      "docs/a.txt/20261112T093000123Z",
    ]);
    expect((await reload(run)).warning).toBeNull(); // nothing below the source folder was skipped
  });

  it("a name listed with reason 'link' becomes a skipped item SKIPPED_LINK: files_total and files_skipped each +1, files_failed unchanged", async () => {
    expect(SKIPPED_LINK).toBe(messages.SKIPPED_LINK);
    expect(skippedLinksWarning(3)).toBe("skipped 3 links or special files");
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    // A link to a folder is recorded at its own path ("to-dir", never "to-dir/").
    const src = paged({ src: { "": { entries: [file("src/ok.txt", 4)], unsupported: [link("src/to-dir", true)] } } });
    await scanAll(run, job, 1000, src);
    expect(await itemRows(run.id)).toEqual([
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
      skippedLink("to-dir"),
    ]);
    expect(await reload(run)).toMatchObject({
      filesTotal: 2,
      filesSkipped: 1,
      filesFailed: 0,
      bytesTotal: 4,
      warning: skippedLinksWarning(1),
    });
  });

  it("three links over two pages, one page listed twice: three items, and the warning is 'skipped 3 links or special files'", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const src = paged({
      src: {
        "": { entries: [file("src/a.txt")], unsupported: [link("src/l1"), link("src/l2", true)], cursor: "p2" },
        p2: { entries: [file("src/b.txt")], unsupported: [link("src/l3")] },
      },
    });
    // One page a step: the first step lists page 1 only and is not done (no warning yet).
    expect((await scanStep(env.DB, run, job, src, { maxEntries: 1 })).done).toBe(false);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesSkipped: 2, warning: null });
    // The step died before its cursor moved: page 1 is listed again.
    await env.DB.prepare("UPDATE scan_queue SET cursor = NULL WHERE run_id = ?").bind(run.id).run();
    await scanAll(run, job, 1, src);
    expect(await itemRows(run.id)).toEqual([
      { path: "a.txt", size: 1, action: "pending", status: "pending", error: null },
      { path: "b.txt", size: 1, action: "pending", status: "pending", error: null },
      skippedLink("l1"),
      skippedLink("l2"),
      skippedLink("l3"),
    ]);
    expect(await reload(run)).toMatchObject({
      filesTotal: 5,
      filesSkipped: 3,
      filesFailed: 0,
      warning: "skipped 3 links or special files",
    });
  });

  it("with a skipped .ecs-versions folder too, the warning is 'skipped 2 links or special files; also <SKIPPED_VERSIONS_FOLDER>', and a retried last step leaves it unchanged", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const versions = { path: "src/.ecs-versions", size: 0, mtime: null, isDir: true, validator: null };
    const src = paged({
      src: { "": { entries: [file("src/a.txt"), versions], unsupported: [link("src/l1"), link("src/l2")] } },
    });
    const expected = `skipped 2 links or special files; also ${SKIPPED_VERSIONS_FOLDER}`;
    await scanAll(run, job, 1000, src);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesSkipped: 2, filesFailed: 0, warning: expected });
    // The last step again (its answer was lost): the same warning, nothing appended.
    expect((await scanStep(env.DB, run, job, src, { maxEntries: 1000 })).done).toBe(true);
    expect((await scanStep(env.DB, run, job, src, { maxEntries: 1000 })).done).toBe(true);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesSkipped: 2, warning: expected });
  });

  it("(fix 2) a link the job's globs exclude, or with a temp name, is still a skipped item and counts in the warning: it may stand where a backed-up folder was", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup", includeGlob: "**/*.jpg", excludeGlob: "private/**" });
    const run = await newRun(job.id);
    const src = paged({
      src: {
        "": {
          entries: [file("src/ok.jpg"), file("src/skip.txt")],
          // Excluded by the globs, and named like a temp upload: both recorded all the same.
          unsupported: [link("src/private/l", true), link("src/.ecs-tmp-0123abcd-0123456789abcdef", true)],
        },
      },
    });
    await scanAll(run, job, 1000, src);
    expect(await itemRows(run.id)).toEqual([
      skippedLink(".ecs-tmp-0123abcd-0123456789abcdef"),
      { path: "ok.jpg", size: 1, action: "pending", status: "pending", error: null },
      skippedLink("private/l"),
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesSkipped: 2, filesFailed: 0, warning: skippedLinksWarning(2) });
  });

  it("unsupported reasons duplicate / native / export_too_large become failed items with their messages", async () => {
    // Re-exported from the shared catalogue (the texts the Limits guide, docs/limits.md, documents).
    expect(PCLOUD_CRYPTO_FOLDER).toBe(messages.PCLOUD_CRYPTO_FOLDER);
    expect(DUPLICATE_NAME).toBe(messages.DUPLICATE_NAME);
    expect(DUPLICATE_FOLDER).toBe(messages.DUPLICATE_FOLDER);
    expect(NOT_DOWNLOADABLE).toBe(messages.NOT_DOWNLOADABLE);
    expect(EXPORT_TOO_LARGE).toBe(messages.EXPORT_TOO_LARGE);
    // The file placeholders follow the job's globs (their path is known); a duplicate folder is
    // a placeholder whatever they say, and is never listed.
    const job = await storedJob({ srcPath: "src", dstPath: "backup", excludeGlob: "skipped-*" });
    const run = await newRun(job.id);
    const unsupported = (path: string, reason: "duplicate" | "native" | "export_too_large", isDir = false) => ({ path, isDir, reason });
    const src = paged({
      src: {
        "": {
          entries: [file("src/ok.txt", 4)],
          unsupported: [
            unsupported("src/twin.txt", "duplicate"),
            unsupported("src/twin.txt", "duplicate"), // both twins listed: one item
            unsupported("src/twins", "duplicate", true),
            unsupported("src/skipped-twins", "duplicate", true),
            unsupported("src/skipped-twin.txt", "duplicate"),
            unsupported("src/form", "native"),
            // A folder with reason "native" (only a pCloud Crypto folder): its own text, never
            // listed, and not the name text of UNSUPPORTED_FOLDER.
            unsupported("src/vault", "native", true),
            unsupported("src/huge report", "export_too_large"),
          ],
        },
      },
      "src/twins": { "": { entries: [file("src/twins/inside.txt")] } },
    });
    await scanAll(run, job, 1000, src);
    const failed = (path: string, error: string): ItemRow => ({ path, size: 0, action: "copy", status: "failed", error });
    expect(await itemRows(run.id)).toEqual([
      failed("form", NOT_DOWNLOADABLE),
      failed("huge report", EXPORT_TOO_LARGE),
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
      failed("skipped-twins/", DUPLICATE_FOLDER),
      failed("twin.txt", DUPLICATE_NAME),
      failed("twins/", DUPLICATE_FOLDER),
      failed("vault/", PCLOUD_CRYPTO_FOLDER),
    ]);
    // As UNSUPPORTED_FOLDER, which it had before it had its own text: not a scan gap, so mirror
    // is not blocked on every account that has one. An app's token never reads a Crypto folder;
    // the index holds entries under it only when a plain folder of that name was backed up before
    // a Crypto folder took its place, and mirror deleting those copies is then still right.
    expect(SCAN_GAP_PLACEHOLDERS).not.toContain(PCLOUD_CRYPTO_FOLDER);
    // The one document too large to export is also the run's warning (Plan 3C Task 10).
    expect(await reload(run)).toMatchObject({ filesTotal: 7, filesFailed: 6, bytesTotal: 4, warning: exportTooLargeWarning(1) });
  });

  it("(Plan 3C Task 10) documents too large to export are the third scan warning: after the links, before the versions folder; a retried last step leaves it unchanged", async () => {
    expect(exportTooLargeWarning(2)).toBe("not copied: 2 documents too large to export");
    const tooLarge = (path: string) => ({ path, isDir: false, reason: "export_too_large" as const });
    const versions = { path: "src/.ecs-versions", size: 0, mtime: null, isDir: true, validator: null };
    const cases = [
      {
        unsupported: [tooLarge("src/a.docx"), tooLarge("src/b.xlsx")],
        entries: [file("src/ok.txt")],
        expected: exportTooLargeWarning(2),
      },
      {
        unsupported: [tooLarge("src/a.docx"), link("src/l1")],
        entries: [file("src/ok.txt")],
        expected: `${skippedLinksWarning(1)}; also ${exportTooLargeWarning(1)}`,
      },
      {
        unsupported: [tooLarge("src/a.docx"), link("src/l1"), link("src/l2")],
        entries: [file("src/ok.txt"), versions],
        expected: `${skippedLinksWarning(2)}; also ${exportTooLargeWarning(1)}; also ${SKIPPED_VERSIONS_FOLDER}`,
      },
      {
        unsupported: [tooLarge("src/a.docx")],
        entries: [file("src/ok.txt"), versions],
        expected: `${exportTooLargeWarning(1)}; also ${SKIPPED_VERSIONS_FOLDER}`,
      },
    ];
    for (const c of cases) {
      const job = await storedJob({ srcPath: "src", dstPath: "backup" });
      const run = await newRun(job.id);
      const src = paged({ src: { "": { entries: c.entries, unsupported: [...c.unsupported] } } });
      await scanAll(run, job, 1000, src);
      expect((await reload(run)).warning).toBe(c.expected);
      expect((await scanStep(env.DB, run, job, src, { maxEntries: 1000 })).done).toBe(true);
      expect((await reload(run)).warning).toBe(c.expected);
    }
  });

  it("(Plan 3C Task 10, review I2) a document whose export failed is a failed EXPORT_FAILED item at its exported name, not in the run's warning", async () => {
    expect(EXPORT_FAILED).toBe(messages.EXPORT_FAILED);
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const src = paged({
      src: { "": { entries: [file("src/ok.txt", 2)], unsupported: [{ path: "src/Report.docx", isDir: false, reason: "export_failed" }] } },
    });
    await scanAll(run, job, 1000, src);
    expect(await itemRows(run.id)).toEqual([
      { path: "Report.docx", size: 0, action: "copy", status: "failed", error: EXPORT_FAILED },
      { path: "ok.txt", size: 2, action: "pending", status: "pending", error: null },
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 2, filesFailed: 1, warning: null });
  });

  it("a subfolder whose listing fails duplicate_name becomes a DUPLICATE_FOLDER placeholder; the run goes on", async () => {
    const dir = (path: string) => ({ path, size: 0, mtime: null, isDir: true, validator: null });
    const listed = paged({
      src: { "": { entries: [file("src/a.txt", 1), dir("src/dup"), dir("src/keep"), dir("src/other")] } },
      "src/dup": { "": { entries: [file("src/dup/hidden.txt")] } },
      "src/keep": { "": { entries: [file("src/keep/c.txt", 3)] } },
    });
    const failing = (dirs: Record<string, Error>): Provider =>
      ({
        list: async (d: string, cursor?: string) => {
          const err = dirs[d];
          if (err !== undefined) throw err;
          return listed.list(d, cursor);
        },
      }) as unknown as Provider;
    const duplicate = () => new Fatal("gdrive files.list failed: two items share a name", { code: "duplicate_name" });

    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, failing({ "src/dup": duplicate() }));
    expect(await itemRows(run.id)).toEqual([
      { path: "a.txt", size: 1, action: "pending", status: "pending", error: null },
      { path: "dup/", size: 0, action: "copy", status: "failed", error: DUPLICATE_FOLDER },
      { path: "keep/c.txt", size: 3, action: "pending", status: "pending", error: null },
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1 });
    // Scanning again (a retried step) records and counts nothing twice.
    await scanAll(run, job, 1000, failing({ "src/dup": duplicate() }));
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1 });

    // At the job's source folder it fails the run, as any fatal listing error does.
    // (Each further run on a job of its own: a job has one active run at a time.)
    const rootJob = await storedJob({ srcPath: "src", dstPath: "backup" });
    const rootRun = await newRun(rootJob.id);
    const err = duplicate();
    await expect(scanStep(env.DB, rootRun, rootJob, failing({ src: err }), { maxEntries: 1000 })).rejects.toBe(err);
    // Another Fatal code on a subfolder still fails the scan (only duplicate_name is a placeholder).
    const otherJob = await storedJob({ srcPath: "src", dstPath: "backup" });
    const otherRun = await newRun(otherJob.id);
    const other = new Fatal("gdrive files.list failed (403)", { code: "insufficientPermissions" });
    await expect(scanAll(otherRun, otherJob, 1000, failing({ "src/other": other }))).rejects.toBe(other);
  });

  // Audit C L-3 (ruling R10): names with U+0000 or an unpaired surrogate, from any listing. The
  // source is a `paged` provider (a stand-in for a WebDAV href with %00 or an XML &#0;).
  const dirEntry = (path: string) => ({ path, size: 0, mtime: null, isDir: true, validator: null });
  const nulRows = async (runId: string) => {
    const items = await env.DB.prepare("SELECT count(*) AS n FROM run_items WHERE run_id = ? AND instr(path, char(0)) > 0")
      .bind(runId)
      .first<{ n: number }>();
    const queued = await env.DB.prepare("SELECT count(*) AS n FROM scan_queue WHERE run_id = ? AND instr(dir, char(0)) > 0")
      .bind(runId)
      .first<{ n: number }>();
    return { items: items!.n, queued: queued!.n };
  };

  it("a file named with U+0000 becomes one failed placeholder recorded with U+FFFD; no row of the run holds U+0000", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: {
        "": {
          entries: [file("src/a\u0000b.txt", 3), file("src/ok.txt", 4)],
          // A link holding U+0000 is still a skipped item, recorded the same way.
          unsupported: [link("src/l\u0000k")],
        },
      },
    });
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toEqual([
      { path: "a\uFFFDb.txt", size: 3, action: "copy", status: "failed", error: UNSUPPORTED_NAME },
      skippedLink("l\uFFFDk"),
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
    expect(await nulRows(run.id)).toEqual({ items: 0, queued: 0 });
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1, filesSkipped: 1 });
    // Listed again (a retried step): nothing is inserted or counted twice.
    await env.DB.prepare("UPDATE scan_queue SET cursor = NULL WHERE run_id = ?").bind(run.id).run();
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toHaveLength(3);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 1, filesSkipped: 1 });
  });

  it("a folder named with U+0000 is not followed: one failed folder placeholder, nothing listed under it", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const listedDirs: string[] = [];
    const inner = paged({
      src: { "": { entries: [dirEntry("src/d\u0000x"), file("src/ok.txt", 4)] } },
      "src/d\u0000x": { "": { entries: [file("src/d\u0000x/in.txt", 5)] } },
    });
    const source = {
      list: async (d: string, cursor?: string) => {
        listedDirs.push(d);
        return inner.list(d, cursor);
      },
    } as unknown as Provider;
    await scanAll(run, job, 1000, source);
    expect(listedDirs).toEqual(["src"]);
    expect(await itemRows(run.id)).toEqual([
      { path: "d\uFFFDx/", size: 0, action: "copy", status: "failed", error: UNSUPPORTED_FOLDER },
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
    expect(await nulRows(run.id)).toEqual({ items: 0, queued: 0 });
  });

  it("a file named with an unpaired surrogate becomes a failed placeholder", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: { "": { entries: [file("src/hi\uD800.txt", 2), file("src/lo\uDC00.txt", 3), file("src/😀.txt", 4)] } },
    });
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toEqual([
      { path: "hi\uFFFD.txt", size: 2, action: "copy", status: "failed", error: UNSUPPORTED_NAME },
      { path: "lo\uFFFD.txt", size: 3, action: "copy", status: "failed", error: UNSUPPORTED_NAME },
      { path: "😀.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
  });

  it("an adapter-reported unsupported name holding U+0000 is recorded with U+FFFD; no row holds U+0000", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: {
        "": {
          entries: [file("src/ok.txt", 4)],
          unsupported: [
            { path: "src/n\u0000ame", isDir: false, reason: "name" as const },
            { path: "src/f\u0000old", isDir: true, reason: "name" as const },
          ],
        },
      },
    });
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toEqual([
      { path: "f\uFFFDold/", size: 0, action: "copy", status: "failed", error: UNSUPPORTED_FOLDER },
      { path: "n\uFFFDame", size: 0, action: "copy", status: "failed", error: UNSUPPORTED_NAME },
      { path: "ok.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
    expect(await nulRows(run.id)).toEqual({ items: 0, queued: 0 });
  });

  it("a listing cursor holding U+0000 fails the scan Fatal and the folder is not marked finished", async () => {
    expect(UNUSABLE_CURSOR).toBe("the source returned an unusable listing cursor");
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({ src: { "": { entries: [file("src/a.txt", 1)], cursor: "\u0000done" } } });
    const err = await scanStep(env.DB, run, job, source, { maxEntries: 1000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Fatal);
    expect((err as Error).message).toBe(UNUSABLE_CURSOR);
    expect(await itemRows(run.id)).toEqual([]); // nothing of the page was written
    const queue = await env.DB.prepare("SELECT dir, cursor FROM scan_queue WHERE run_id = ?")
      .bind(run.id)
      .all<{ dir: string; cursor: string | null }>();
    expect(queue.results).toEqual([{ dir: "src", cursor: null }]);
    expect(await env.DB.prepare(ANY_PENDING_SQL).bind(run.id).first()).not.toBeNull();
  });

  it("a name with a tab or newline is still copied", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({ src: { "": { entries: [file("src/a\tb.txt", 2), file("src/c\nd.txt", 3), file("src/e\u001f.txt", 4)] } } });
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toEqual([
      { path: "a\tb.txt", size: 2, action: "pending", status: "pending", error: null },
      { path: "c\nd.txt", size: 3, action: "pending", status: "pending", error: null },
      { path: "e\u001f.txt", size: 4, action: "pending", status: "pending", error: null },
    ]);
    expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 0 });
  });

  // Name encoding, Task 7: names the server sends in a form the app cannot address, empty
  // folders and temp-named files (counted on the run, never items).
  const TEMP = ".ecs-tmp-1a2b3c4d-0123456789abcdef";
  const folder = (path: string) => ({ path, size: 0, mtime: null, isDir: true, validator: null });
  const counters = async (runId: string) =>
    env.DB.prepare("SELECT scan_empty_folders AS emptyFolders, scan_temp_files AS tempFiles FROM runs WHERE id = ?")
      .bind(runId)
      .first<{ emptyFolders: number; tempFiles: number }>();

  it("an unaddressable name becomes a failed placeholder", async () => {
    expect(UNADDRESSABLE_NAME).toBe(messages.UNADDRESSABLE_NAME);
    expect(UNADDRESSABLE_FOLDER).toBe(messages.UNADDRESSABLE_FOLDER);
    const unaddressable = [
      { path: "src/caf%E9.txt", isDir: false, reason: "unaddressable" as const },
      { path: "src/bad%2Fdir", isDir: true, reason: "unaddressable" as const },
    ];
    const failed = (path: string, error: string): ItemRow => ({ path, size: 0, action: "copy", status: "failed", error });
    // Without globs, and with globs that exclude both names: the same two placeholders.
    for (const globs of [{}, { includeGlob: "**/*.jpg", excludeGlob: "caf*,bad*" }]) {
      const job = await storedJob({ srcPath: "src", dstPath: "backup", ...globs });
      const run = await newRun(job.id);
      const source = paged({ src: { "": { entries: [file("src/ok.jpg", 4)], unsupported: unaddressable } } });
      await scanAll(run, job, 1000, source);
      expect(await itemRows(run.id)).toEqual([
        failed("bad%2Fdir/", UNADDRESSABLE_FOLDER),
        failed("caf%E9.txt", UNADDRESSABLE_NAME),
        { path: "ok.jpg", size: 4, action: "pending", status: "pending", error: null },
      ]);
      expect(await reload(run)).toMatchObject({ filesTotal: 3, filesFailed: 2, warning: null });
    }
  });

  it("empty folders are counted in the warning and make no item", async () => {
    expect(messages.emptyFoldersWarning(2)).toBe("2 empty folders were not recreated (the app copies files only)");
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: { "": { entries: [folder("src/empty"), folder("src/full"), folder("src/nested")] } },
      "src/full": { "": { entries: [file("src/full/a.txt", 3)] } },
      "src/nested": { "": { entries: [folder("src/nested/empty2")] } }, // holds a folder: not empty
      // "src/empty" and "src/nested/empty2" answer an empty page.
    });
    await scanAll(run, job, 1000, source);
    expect((await itemRows(run.id)).map((r) => r.path)).toEqual(["full/a.txt"]);
    expect(await counters(run.id)).toEqual({ emptyFolders: 2, tempFiles: 0 });
    expect(await reload(run)).toMatchObject({
      filesTotal: 1,
      filesFailed: 0,
      warning: "2 empty folders were not recreated (the app copies files only)",
    });
  });

  it("an empty folder listed over several pages, or with only an unsupported name, is not counted", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: { "": { entries: [folder("src/paged"), folder("src/odd")] } },
      "src/paged": { "": { entries: [], cursor: "p2" }, p2: { entries: [] } },
      "src/odd": { "": { entries: [], unsupported: [link("src/odd/l")] } },
    });
    await scanAll(run, job, 1000, source);
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 0 });
    expect(await reload(run)).toMatchObject({ warning: skippedLinksWarning(1) });
  });

  it("the job's own empty source folder is not counted", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    await scanAll(run, job, 1000, paged({ src: { "": { entries: [] } } }));
    expect(await itemRows(run.id)).toEqual([]);
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 0 });
    expect(await reload(run)).toMatchObject({ filesTotal: 0, warning: null });
    // The remote's root as the source folder, too.
    const rootJob = await storedJob({ srcPath: "", dstPath: "backup" });
    const rootRun = await newRun(rootJob.id);
    await scanAll(rootRun, rootJob, 1000, paged({ "": { "": { entries: [] } } }));
    expect(await counters(rootRun.id)).toEqual({ emptyFolders: 0, tempFiles: 0 });
    expect(await reload(rootRun)).toMatchObject({ warning: null });
  });

  it("an empty piece folder of a long encrypted name is not an empty folder on a decrypt job with encrypted names (plan 2026-12-04 Ruling 18)", async () => {
    const keys = (await getAppKeys(env)).subkeys;
    // Two long names split as on a 255 storage: an emptied piece folder (what a mirror deletion
    // leaves), and a piece folder whose last-piece folder is empty.
    const [emptied] = splitStoredName(await encryptName(keys, "e".repeat(132)));
    const [piece, last] = splitStoredName(await encryptName(keys, "f".repeat(132)));
    for (const s of [emptied!, piece!]) expect(isPieceSegment(s)).toBe(true);
    const source = paged({
      src: { "": { entries: [folder(`src/${emptied!}`), folder(`src/${piece!}`), folder("src/ordinary")] } },
      [`src/${piece!}`]: { "": { entries: [folder(`src/${piece!}/${last!}`)] } },
      // `src/<emptied>`, `src/<piece>/<last>` and "src/ordinary" answer an empty page.
    });
    const expectCount = async (fields: Record<string, unknown>, emptyFolders: number) => {
      const job = await storedJob({ srcPath: "src", dstPath: "backup", ...fields });
      const run = await newRun(job.id);
      await scanAll(run, job, 1000, source);
      expect(await itemRows(run.id)).toEqual([]);
      expect(await counters(run.id), JSON.stringify(fields)).toEqual({ emptyFolders, tempFiles: 0 });
      expect(await reload(run)).toMatchObject({ filesTotal: 0, warning: messages.emptyFoldersWarning(emptyFolders) });
    };
    // The last-piece folder and the ordinary one count; the emptied piece folder does not.
    await expectCount({ transform: "decrypt", encryptNames: true }, 2);
    // Without encrypted names a folder named so is an ordinary folder: counted.
    await expectCount({ transform: "decrypt", encryptNames: false }, 3);
    await expectCount({ transform: "plain" }, 3);
    await expectCount({ transform: "encrypt", encryptNames: true }, 3);
  });

  it("a page listed again counts an empty folder once", async () => {
    const inner = paged({
      src: { "": { entries: [file("src/a.txt"), file(`src/${TEMP}`), folder("src/empty")] } },
    });
    const expected = `${messages.emptyFoldersWarning(1)}; also ${messages.tempFilesWarning(1)}`;

    // Two attempts list the same page at once: each holds its listing until the other has listed
    // too, so both write the page; only the first moves the folder's cursor and counts.
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const race = async () => {
      let lists = 0;
      let release!: () => void;
      const both = new Promise<void>((resolve) => (release = resolve));
      const held = {
        list: async (d: string, cursor?: string) => {
          const page = await inner.list(d, cursor);
          if (++lists === 2) release();
          await both;
          return page;
        },
      } as unknown as Provider;
      await Promise.all([scanStep(env.DB, run, job, held, { maxEntries: 1 }), scanStep(env.DB, run, job, held, { maxEntries: 1 })]);
      expect(lists).toBe(2);
    };
    await env.DB.prepare("INSERT INTO scan_queue (run_id, dir, cursor) VALUES (?, ?, NULL)").bind(run.id, "src").run();
    await race(); // the source folder: a.txt, the temp file, "empty" queued
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 1 });
    await race(); // "empty"
    expect(await counters(run.id)).toEqual({ emptyFolders: 1, tempFiles: 1 });
    await scanAll(run, job, 1000, inner); // nothing left; a retried last step
    expect(await counters(run.id)).toEqual({ emptyFolders: 1, tempFiles: 1 });
    expect(await reload(run)).toMatchObject({ filesTotal: 1, warning: expected });

    // A step that dies on the empty folder's batch commits nothing of it; the retry counts it once.
    const crashJob = await storedJob({ srcPath: "src", dstPath: "backup" });
    const crashRun = await newRun(crashJob.id);
    let batches = 0;
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (++batches === 2) throw new Error("D1_ERROR: the isolate died"); // "empty"'s page
            return target.batch(stmts);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    await expect(scanStep(db, crashRun, crashJob, inner, { maxEntries: 1000 })).rejects.toThrow("the isolate died");
    expect(await counters(crashRun.id)).toEqual({ emptyFolders: 0, tempFiles: 1 });
    for (let steps = 0; !(await scanStep(db, crashRun, crashJob, inner, { maxEntries: 1000 })).done; steps++) {
      if (steps > 10) throw new Error("scan did not finish");
    }
    expect(await counters(crashRun.id)).toEqual({ emptyFolders: 1, tempFiles: 1 });
    expect(await reload(crashRun)).toMatchObject({ filesTotal: 1, warning: expected });
  });

  it("temp-named files are counted", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({ src: { "": { entries: [file(`src/${TEMP}`, 5), file("src/ok.txt", 2)] } } });
    await scanAll(run, job, 1000, source);
    expect((await itemRows(run.id)).map((r) => r.path)).toEqual(["ok.txt"]);
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 1 });
    expect(await reload(run)).toMatchObject({
      filesTotal: 1,
      warning: "skipped 1 files with the app's temporary upload name (.ecs-tmp-…)",
    });
  });

  it("a file with the app's temporary upload name reported through unsupported is counted once in scan_temp_files and makes no item", async () => {
    const TEMP2 = ".ecs-tmp-0a0b0c0d-fedcba9876543210";
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: {
        "": {
          entries: [file("src/ok.txt", 2), file(`src/${TEMP2}`, 3)],
          unsupported: [
            // Two files of one temp name (Drive reports each twin): one name, counted once.
            { path: `src/${TEMP}`, isDir: false, reason: "duplicate" as const },
            { path: `src/${TEMP}`, isDir: false, reason: "duplicate" as const },
            // A temp name both listed as an entry and reported as unsupported: counted once.
            { path: `src/${TEMP2}`, isDir: false, reason: "name" as const },
          ],
        },
      },
    });
    await scanAll(run, job, 1000, source);
    expect(await itemRows(run.id)).toEqual([{ path: "ok.txt", size: 2, action: "pending", status: "pending", error: null }]);
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 2 });
    expect(await reload(run)).toMatchObject({ filesTotal: 1, filesFailed: 0, warning: messages.tempFilesWarning(2) });
    // The last step again (its answer was lost): nothing counted twice.
    expect((await scanStep(env.DB, run, job, source, { maxEntries: 1000 })).done).toBe(true);
    expect(await counters(run.id)).toEqual({ emptyFolders: 0, tempFiles: 2 });
    expect(await reload(run)).toMatchObject({ filesTotal: 1, warning: messages.tempFilesWarning(2) });
  });

  it("the parts keep their order", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(job.id);
    const source = paged({
      src: {
        "": {
          entries: [file("src/ok.txt"), folder("src/empty"), file(`src/${TEMP}`), folder("src/.ecs-versions")],
          unsupported: [link("src/l1")],
        },
      },
    });
    await scanAll(run, job, 1000, source);
    const expected =
      "skipped 1 links or special files; also 1 empty folders were not recreated (the app copies files only); also skipped 1 files with the app's temporary upload name (.ecs-tmp-…); also skipped a folder named .ecs-versions: previous versions are not copied";
    expect(await reload(run)).toMatchObject({ warning: expected });
    // The last step again (its answer was lost): the same warning, nothing appended.
    expect((await scanStep(env.DB, run, job, source, { maxEntries: 1000 })).done).toBe(true);
    expect(await reload(run)).toMatchObject({ warning: expected });
  });

  it("fold is stored only when foldOf is given, and never for placeholders", async () => {
    const job = await storedJob({ srcPath: "src", dstPath: "backup" });
    const pages = {
      src: {
        "": {
          entries: [file("src/A.txt", 1), file("src/a\u0000b.txt", 2), file("src/stray.bin", 3), dirEntry("src/sub")],
          unsupported: [{ path: "src/x\u0000y", isDir: true, reason: "name" as const }],
        },
      },
      "src/sub": { "": { entries: [file("src/sub/b.txt", 4)] } },
    };
    const folds = async (runId: string) => {
      const { results } = await env.DB.prepare("SELECT path, fold FROM run_items WHERE run_id = ? ORDER BY path")
        .bind(runId)
        .all<{ path: string; fold: string | null }>();
      return results;
    };

    const without = await newRun(job.id);
    await scanAll(without, job, 1000, paged(pages));
    expect((await folds(without.id)).every((r) => r.fold === null)).toBe(true);
    expect(await folds(without.id)).toHaveLength(5);

    // A job has one active run at a time: the second scan is another job's (same folders).
    const folding = await storedJob({ srcPath: "src", dstPath: "backup" });
    const run = await newRun(folding.id);
    const seen: string[] = [];
    const foldOf = async (rel: string) => {
      seen.push(rel);
      return rel === "stray.bin" ? null : `fold:${rel.toLowerCase()}`;
    };
    for (let steps = 0; !(await scanStep(env.DB, run, folding, paged(pages), { maxEntries: 1000 }, foldOf)).done; steps++) {
      if (steps > 10) throw new Error("scan did not finish");
    }
    expect(await folds(run.id)).toEqual([
      { path: "A.txt", fold: "fold:a.txt" },
      { path: "a\uFFFDb.txt", fold: null }, // a failed placeholder: no fold, never asked
      { path: "stray.bin", fold: null }, // foldOf answered null
      { path: "sub/b.txt", fold: "fold:sub/b.txt" },
      { path: "x\uFFFDy/", fold: null },
    ]);
    // Asked with paths relative to the source folder, only for files that become items.
    expect(sorted(seen)).toEqual(["A.txt", "stray.bin", "sub/b.txt"]);
  });

  it("finds the next pending folder through the scan_queue_pending index", async () => {
    for (const sql of [NEXT_PENDING_SQL, ANY_PENDING_SQL]) {
      const binds = sql === NEXT_PENDING_SQL ? ["run-x", 6] : ["run-x"]; // NEXT_PENDING_SQL's ?2: how many
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
      const plan = results.map((r) => r.detail).join("; ");
      expect(plan).toContain("scan_queue_pending");
      expect(plan).not.toContain("TEMP B-TREE");
    }
  });
});

// Plan 2026-12-02 "fewer D1 writes", Task 6: scanStep can settle unchanged files (`settle`). Not
// used by the Workflow yet (Task 7). The settle here is made in the test: unchanged when the
// listed size and mtime are the entry's and the entry is not flagged for repair.
describe("scanStep with settle (plan 2026-12-02, Task 6)", () => {
  const M = 1_700_000_000_000;
  const f = (path: string, size: number, mtime = M): Entry => ({ path, size, mtime, isDir: false, validator: null });

  /** Seeds `rows` (path relative to "src", size, mtime, repair) as index entries of `jobId` left by `lastRunId`, many per statement. */
  async function seedEntries(jobId: string, lastRunId: string, rows: readonly { path: string; size: number; mtime?: number; repair?: boolean; dstPath?: string; dstSize?: number; keyId?: string | null; fold?: string | null }[]) {
    for (let i = 0; i < rows.length; i += 2000) {
      const chunk = rows.slice(i, i + 2000).map((r) => [
        r.path,
        r.size,
        r.mtime ?? M,
        r.dstPath ?? `out/${r.path}`,
        r.dstSize ?? r.size,
        r.keyId ?? null,
        r.repair === true ? 1 : 0,
        r.fold ?? null,
      ]);
      await env.DB.prepare(
        `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, repair, fold)
         SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), NULL,
                json_extract(value, '$[3]'), json_extract(value, '$[4]'), ?2, json_extract(value, '$[5]'), json_extract(value, '$[6]'),
                json_extract(value, '$[7]')
           FROM json_each(?3)`,
      )
        .bind(jobId, lastRunId, JSON.stringify(chunk))
        .run();
    }
  }

  /** A job "src" → "out" whose index holds `indexed` (an earlier finished run's), and its new run, scanning. */
  async function world(indexed: Parameters<typeof seedEntries>[2], fields: Record<string, unknown> = {}) {
    const job = await storedJob({ srcPath: "src", dstPath: "out", ...fields });
    const earlier = await newRun(job.id);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    await seedEntries(job.id, earlier.id, indexed);
    const run = await newRun(job.id);
    expect(await setStatus(env.DB, run.id, "scanning")).toBe(true);
    return { job, run };
  }

  const settleFor = (job: Job): ScanSettle => ({
    jobId: job.id,
    decide: async (file, e) => !e.repair && file.size === e.size && file.mtime === e.mtime,
  });

  async function scanSettling(
    run: Run,
    job: Job,
    provider: Provider,
    db: D1Database = env.DB,
    budget = { maxEntries: 1000 },
    foldOf?: (rel: string) => Promise<string | null>,
  ): Promise<number> {
    let subrequests = 0;
    for (let steps = 0; ; steps++) {
      if (steps > 100) throw new Error("scan did not finish");
      const r = await scanStep(db, run, job, provider, budget, foldOf, settleFor(job));
      subrequests += r.subrequests;
      if (r.done) return subrequests;
    }
  }

  const counters = (runId: string) =>
    env.DB.prepare(
      `SELECT files_total, files_skipped, files_failed, files_unchanged, bytes_total, bytes_unchanged, bytes_done, mirror_state
         FROM runs WHERE id = ?`,
    )
      .bind(runId)
      .first();

  async function marksOf(jobId: string, runId: string): Promise<string[]> {
    const { results } = await env.DB.prepare("SELECT path FROM index_entries WHERE job_id = ? AND seen_run_id = ? ORDER BY path")
      .bind(jobId, runId)
      .all<{ path: string }>();
    return results.map((r) => r.path);
  }

  /** Every path of `paths` has exactly one of a row and this run's mark. */
  async function rowOrMark(jobId: string, runId: string, paths: readonly string[]) {
    const rows = new Set((await itemRows(runId)).map((r) => r.path));
    const marks = new Set(await marksOf(jobId, runId));
    for (const p of paths) expect(Number(rows.has(p)) + Number(marks.has(p)), p).toBe(1);
  }

  const fourUnchanged = () =>
    paged({ src: { "": { entries: [f("src/a", 1), f("src/b", 2), f("src/c", 3), f("src/d", 4)] } } });
  const four = [
    { path: "a", size: 1 },
    { path: "b", size: 2 },
    { path: "c", size: 3 },
    { path: "d", size: 4 },
  ];

  it("all files unchanged: no run item; every counter as the fixture says; bytes_done 0; the sentinel set", async () => {
    const { job, run } = await world(four);
    await scanSettling(run, job, fourUnchanged());
    expect(await itemRows(run.id)).toEqual([]);
    expect(await marksOf(job.id, run.id)).toEqual(["a", "b", "c", "d"]);
    expect(await counters(run.id)).toEqual({
      files_total: 4,
      files_skipped: 4,
      files_failed: 0,
      files_unchanged: 4,
      bytes_total: 10,
      bytes_unchanged: 10,
      bytes_done: 0,
      mirror_state: "settled",
    });
  });

  it("a scan step that finds no folder left to list answers idle: it changed nothing (a resumed instance does not count it as progress)", async () => {
    const { job, run } = await world(four);
    const first = await scanStep(env.DB, run, job, fourUnchanged(), { maxEntries: 1000 }, undefined, settleFor(job));
    expect(first).toMatchObject({ done: true });
    expect(first.idle).toBeUndefined();
    const again = await scanStep(env.DB, run, job, fourUnchanged(), { maxEntries: 1000 }, undefined, settleFor(job));
    expect(again).toMatchObject({ done: true, idle: true });
    // Without settle too.
    expect(await scanStep(env.DB, run, job, fourUnchanged(), { maxEntries: 1000 })).toMatchObject({ done: true, idle: true });
  });

  it("without settle the scan is today's: every file a row, no mark", async () => {
    const { job, run } = await world(four);
    for (let i = 0; i < 10; i++) if ((await scanStep(env.DB, run, job, fourUnchanged(), { maxEntries: 1000 })).done) break;
    expect((await itemRows(run.id)).map((r) => r.path)).toEqual(["a", "b", "c", "d"]);
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await counters(run.id)).toMatchObject({ files_total: 4, files_unchanged: 0, mirror_state: null });
  });

  it("a mix: only the unchanged files are settled; changed size or mtime, a repair flag, no entry, a link, a failed placeholder get their rows; a temp name is dropped", async () => {
    const { job, run } = await world([
      { path: "same", size: 1 },
      { path: "size", size: 2 },
      { path: "mtime", size: 3 },
      { path: "repair", size: 4, repair: true },
      { path: "l", size: 9 }, // a link now stands where a backed-up file was
    ]);
    const source = paged({
      src: {
        "": {
          entries: [
            f("src/same", 1),
            f("src/size", 22),
            f("src/mtime", 3, M + 1000),
            f("src/repair", 4),
            f("src/new", 5),
            f("src/.ecs-tmp-0123abcd-0123456789abcdef", 6),
          ],
          unsupported: [link("src/l"), { path: "src/bad", isDir: false, reason: "size" }],
        },
      },
    });
    await scanSettling(run, job, source);
    expect(await marksOf(job.id, run.id)).toEqual(["same"]);
    expect((await itemRows(run.id)).map((r) => [r.path, r.status, r.error])).toEqual([
      ["bad", "failed", INVALID_SIZE],
      ["l", "skipped", SKIPPED_LINK],
      ["mtime", "pending", null],
      ["new", "pending", null],
      ["repair", "pending", null],
      ["size", "pending", null],
    ]);
    expect(await counters(run.id)).toMatchObject({ files_total: 7, files_skipped: 2, files_failed: 1, files_unchanged: 1, bytes_unchanged: 1 });
    expect((await reload(run)).filesUnchanged).toBe(1);
  });

  it("a page recorded, then listed again: nothing counted twice", async () => {
    const { job, run } = await world(four.slice(0, 2));
    const source = paged({ src: { "": { entries: [f("src/a", 1), f("src/b", 2), f("src/new", 7)] } } });
    await scanSettling(run, job, source);
    const once = await counters(run.id);
    await env.DB.prepare("UPDATE scan_queue SET cursor = NULL WHERE run_id = ?").bind(run.id).run();
    await scanSettling(run, job, source);
    expect(await counters(run.id)).toEqual(once);
    expect(once).toMatchObject({ files_total: 3, files_unchanged: 2 });
    await rowOrMark(job.id, run.id, ["a", "b", "new"]);
  });

  it("a step that fails after the marks' batch: the retry leaves every file with a row or a mark, each counted once", async () => {
    const { job, run } = await world(four.slice(0, 2));
    const source = paged({ src: { "": { entries: [f("src/a", 1), f("src/b", 2), f("src/new", 7)] } } });
    let batches = 0;
    const dying = hookedDb(env.DB, {
      beforeBatch: () => {
        if (++batches === 2) throw new Error("D1_ERROR: Network connection lost.");
      },
    });
    await expect(scanStep(dying, run, job, source, { maxEntries: 1000 }, undefined, settleFor(job))).rejects.toThrow(/Network connection lost/);
    // The marks and the new file's row committed; the cursor did not move.
    expect(await marksOf(job.id, run.id)).toEqual(["a", "b"]);
    await scanSettling(run, job, source);
    await rowOrMark(job.id, run.id, ["a", "b", "new"]);
    expect(await counters(run.id)).toMatchObject({ files_total: 3, files_unchanged: 2, bytes_total: 10, bytes_unchanged: 3 });
  });

  it("(I1) an entry removed between the lookup and the batch: the file gets a row before the folder's cursor moves; the cursor goes in a batch after the marks and the repair", async () => {
    const { job, run } = await world(four);
    const seen: { cursor: string | null; marks: number; rows: number }[] = [];
    let first = true;
    const db = hookedDb(env.DB, {
      beforeBatch: async () => {
        if (first) {
          first = false;
          await env.DB.prepare("DELETE FROM index_entries WHERE job_id = ? AND path = 'b'").bind(job.id).run();
        }
        const cursor = await env.DB.prepare("SELECT cursor FROM scan_queue WHERE run_id = ? AND dir = 'src'").bind(run.id).first<string | null>("cursor");
        seen.push({ cursor, marks: (await marksOf(job.id, run.id)).length, rows: (await itemRows(run.id)).length });
      },
    });
    await scanSettling(run, job, fourUnchanged(), db);
    // Batch 1: the marks (b's falls short); batch 2: b's row; batch 3: the cursor.
    expect(seen).toEqual([
      { cursor: null, marks: 0, rows: 0 },
      { cursor: null, marks: 3, rows: 0 },
      { cursor: null, marks: 3, rows: 1 },
    ]);
    expect((await itemRows(run.id)).map((r) => r.path)).toEqual(["b"]);
    expect(await marksOf(job.id, run.id)).toEqual(["a", "c", "d"]);
    expect(await counters(run.id)).toMatchObject({ files_total: 4, files_unchanged: 3, bytes_total: 10, bytes_unchanged: 8 });
  });

  it("(N5) I1's repair on a run that is no longer active writes no row", async () => {
    const { job, run } = await world(four);
    let first = true;
    const db = hookedDb(env.DB, {
      beforeBatch: async () => {
        if (first) {
          first = false;
          await env.DB.prepare("UPDATE runs SET status = 'cancelled' WHERE id = ?").bind(run.id).run();
        }
      },
    });
    for (let i = 0; i < 10; i++) if ((await scanStep(db, run, job, fourUnchanged(), { maxEntries: 1000 }, undefined, settleFor(job))).done) break;
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await itemRows(run.id)).toEqual([]);
    expect(await counters(run.id)).toMatchObject({ files_total: 0, files_unchanged: 0, mirror_state: null });
  });

  it("(M1) two attempts that list a file differently count it once, as a mark or a row, never both; so does a refused placeholder at a settled file's path", async () => {
    // Attempt 1 lists `a` unchanged and dies before its cursor; attempt 2 lists it changed.
    const one = await world(four.slice(0, 1));
    let batches = 0;
    const dying = hookedDb(env.DB, {
      beforeBatch: () => {
        if (++batches === 2) throw new Error("D1_ERROR: Network connection lost.");
      },
    });
    const unchanged = paged({ src: { "": { entries: [f("src/a", 1)] } } });
    const changed = paged({ src: { "": { entries: [f("src/a", 99)] } } });
    await expect(scanStep(dying, one.run, one.job, unchanged, { maxEntries: 1000 }, undefined, settleFor(one.job))).rejects.toThrow();
    await scanSettling(one.run, one.job, changed);
    await rowOrMark(one.job.id, one.run.id, ["a"]);
    expect(await counters(one.run.id)).toMatchObject({ files_total: 1, files_unchanged: 1 });

    // The other way round: a row first, then listed unchanged: the row stays, no mark.
    const two = await world(four.slice(0, 1));
    batches = 0;
    await expect(scanStep(dying, two.run, two.job, changed, { maxEntries: 1000 }, undefined, settleFor(two.job))).rejects.toThrow();
    await scanSettling(two.run, two.job, unchanged);
    await rowOrMark(two.job.id, two.run.id, ["a"]);
    expect(await counters(two.run.id)).toMatchObject({ files_total: 1, files_unchanged: 0 });

    // Settled, then listed as a name the source cannot hand over: no placeholder row at its path.
    const three = await world(four.slice(0, 1));
    batches = 0;
    await expect(scanStep(dying, three.run, three.job, unchanged, { maxEntries: 1000 }, undefined, settleFor(three.job))).rejects.toThrow();
    const refusedNow = paged({ src: { "": { entries: [], unsupported: [{ path: "src/a", isDir: false, reason: "size" }] } } });
    await scanSettling(three.run, three.job, refusedNow);
    await rowOrMark(three.job.id, three.run.id, ["a"]);
    expect(await counters(three.run.id)).toMatchObject({ files_total: 1, files_failed: 0, files_unchanged: 1 });
  });

  it("(review M1 of Tasks 5-7) settled, then listed as a link by the retry: the mark stays and the link row is recorded beside it (it shields the entries below it from mirror); counted one too many, on purpose", async () => {
    const { job, run } = await world(four.slice(0, 1));
    let batches = 0;
    const dying = hookedDb(env.DB, {
      beforeBatch: () => {
        if (++batches === 2) throw new Error("D1_ERROR: Network connection lost.");
      },
    });
    const unchanged = paged({ src: { "": { entries: [f("src/a", 1)] } } });
    await expect(scanStep(dying, run, job, unchanged, { maxEntries: 1000 }, undefined, settleFor(job))).rejects.toThrow();
    const linked = paged({ src: { "": { entries: [], unsupported: [link("src/a", true)] } } });
    await scanSettling(run, job, linked);
    expect(await marksOf(job.id, run.id)).toEqual(["a"]);
    expect(await itemRows(run.id)).toEqual([skippedLink("a")]);
    expect(await counters(run.id)).toMatchObject({ files_total: 2, files_skipped: 2, files_unchanged: 1 });
  });

  it("(review M2 of Tasks 5-7) settled, then listed as a name the server would not describe: the gap placeholder is recorded beside the mark, so mirror's scan_incomplete guard sees it; an ordinary placeholder is not", async () => {
    const { job, run } = await world(four.slice(0, 1));
    let batches = 0;
    const dying = hookedDb(env.DB, {
      beforeBatch: () => {
        if (++batches === 2) throw new Error("D1_ERROR: Network connection lost.");
      },
    });
    const unchanged = paged({ src: { "": { entries: [f("src/a", 1)] } } });
    await expect(scanStep(dying, run, job, unchanged, { maxEntries: 1000 }, undefined, settleFor(job))).rejects.toThrow();
    const undescribed = paged({ src: { "": { entries: [], unsupported: [{ path: "src/a", isDir: false, reason: "undescribed" }] } } });
    await scanSettling(run, job, undescribed);
    expect(await marksOf(job.id, run.id)).toEqual(["a"]);
    expect((await itemRows(run.id)).map((r) => [r.path, r.status, r.error])).toEqual([["a", "failed", UNDESCRIBED_FILE]]);
    expect(await counters(run.id)).toMatchObject({ files_total: 2, files_failed: 1, files_unchanged: 1 });
    expect(SCAN_GAP_PLACEHOLDERS).toContain(UNDESCRIBED_FILE);
    expect(SCAN_GAP_PLACEHOLDERS).not.toContain(INVALID_SIZE);
  });

  it("two waves racing on one page count each file once", async () => {
    const { job, run } = await world(four);
    const source = paged({ src: { "": { entries: [f("src/a", 1), f("src/b", 2), f("src/c", 3), f("src/d", 4), f("src/new", 5)] } } });
    const step = () => scanStep(env.DB, run, job, source, { maxEntries: 1000 }, undefined, settleFor(job));
    await Promise.allSettled([step(), step()]);
    await scanSettling(run, job, source);
    await rowOrMark(job.id, run.id, ["a", "b", "c", "d", "new"]);
    expect(await counters(run.id)).toMatchObject({ files_total: 5, files_unchanged: 4, bytes_total: 15, bytes_unchanged: 10 });
  });

  it("a run whose earlier pages were scanned without settle: the later pages settle, the totals are right", async () => {
    const { job, run } = await world(four);
    const source = paged({
      src: {
        "": { entries: [f("src/a", 1), f("src/b", 2)], cursor: "p2" },
        p2: { entries: [f("src/c", 3), f("src/d", 4)] },
      },
    });
    expect((await scanStep(env.DB, run, job, source, { maxEntries: 1 })).done).toBe(false);
    await scanSettling(run, job, source);
    expect((await itemRows(run.id)).map((r) => r.path)).toEqual(["a", "b"]);
    expect(await marksOf(job.id, run.id)).toEqual(["c", "d"]);
    expect(await counters(run.id)).toMatchObject({ files_total: 4, files_unchanged: 2, bytes_total: 10, bytes_unchanged: 7 });
  });

  it("a 5,000-file page: the lookup and the marks are chunked at SEEN_PATH_BYTES; subrequests count the lookups and the batches", async () => {
    const rels = Array.from({ length: 5000 }, (_, i) => `f-${String(i).padStart(5, "0")}-${"x".repeat(51)}`);
    expect(rels.reduce((n, r) => n + r.length, 0)).toBeGreaterThan(SEEN_PATH_BYTES);
    expect(rels.reduce((n, r) => n + r.length, 0)).toBeLessThan(2 * SEEN_PATH_BYTES);
    const { job, run } = await world(rels.map((path) => ({ path, size: 1 })));
    expect(markSeenStmts(env.DB, run.id, job.id, rels)).toHaveLength(2);
    const source = paged({ src: { "": { entries: rels.map((r) => f(`src/${r}`, 1)) } } });
    const subrequests = await scanSettling(run, job, source);
    // The queue insert; the next folder and its list call; 2 lookups; 1 batch of marks (4
    // statements); the cursor batch; the pending check and the warning.
    expect(subrequests).toBe(1 + 2 + 2 + 1 + 1 + 2);
    expect(await itemRows(run.id)).toEqual([]);
    expect((await marksOf(job.id, run.id)).length).toBe(5000);
    expect(await counters(run.id)).toMatchObject({ files_total: 5000, files_unchanged: 5000 });
  });

  it("(final review I2) a 6,000-file page of short names: the lookup and the marks are also cut at SEEN_PATHS paths, whatever their bytes", async () => {
    expect(SEEN_PATHS).toBe(5000);
    const rels = Array.from({ length: SEEN_PATHS + 1000 }, (_, i) => `s${i}`);
    // Far under one chunk's bytes: only the count cuts.
    expect(rels.reduce((n, r) => n + r.length, 0)).toBeLessThan(SEEN_PATH_BYTES / 4);
    const { job, run } = await world(rels.map((path) => ({ path, size: 1 })));
    expect(markSeenStmts(env.DB, run.id, job.id, rels).map((g) => g.paths.length)).toEqual([SEEN_PATHS, 1000]);
    const source = paged({ src: { "": { entries: rels.map((r) => f(`src/${r}`, 1)) } } });
    const subrequests = await scanSettling(run, job, source);
    // The queue insert; the next folder and its list call; 2 lookups; 1 batch of marks (4
    // statements); the cursor batch; the pending check and the warning.
    expect(subrequests).toBe(1 + 2 + 2 + 1 + 1 + 2);
    expect(await itemRows(run.id)).toEqual([]);
    expect((await marksOf(job.id, run.id)).length).toBe(SEEN_PATHS + 1000);
    expect(await counters(run.id)).toMatchObject({ files_total: SEEN_PATHS + 1000, files_unchanged: SEEN_PATHS + 1000 });
  });

  it("rows written for a 500-file unchanged page: 500 marks (each as one plain row update) plus a small fixed overhead", async () => {
    const rels = Array.from({ length: 500 }, (_, i) => `g${String(i).padStart(3, "0")}`);
    const { job, run } = await world(rels.map((path) => ({ path, size: 2 })));
    let written = 0;
    const db = hookedDb(env.DB, {
      meta: (m) => {
        if (typeof m.rows_written === "number") written += m.rows_written;
      },
    });
    // One row update of a column in no index, measured here.
    await db.prepare("UPDATE index_entries SET mtime = mtime WHERE job_id = ? AND path = ?").bind(job.id, rels[0]).run();
    const perEntry = written;
    expect(perEntry).toBeGreaterThan(0);
    written = 0;
    await scanSettling(run, job, paged({ src: { "": { entries: rels.map((r) => f(`src/${r}`, 2)) } } }), db);
    expect(await marksOf(job.id, run.id)).toHaveLength(500);
    // The overhead: the queue row, the counter, the cursor (and their index entries).
    expect(written).toBeGreaterThanOrEqual(500 * perEntry);
    expect(written).toBeLessThanOrEqual(500 * perEntry + 10);
  });

  it("the lookup's query plan: each path's item and entry by primary key, no scan", async () => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${SCAN_LOOKUP_SQL}`).bind("run", "job", '["a","b"]').all<{ detail: string }>();
    const details = results.map((r) => r.detail);
    expect(details.some((d) => /SEARCH e USING INDEX sqlite_autoindex_index_entries_\d+ \(job_id=\? AND path=\?\)/.test(d)), details.join(" | ")).toBe(true);
    expect(details.some((d) => /SEARCH i USING COVERING INDEX sqlite_autoindex_run_items_\d+ \(run_id=\? AND path=\?\)/.test(d)), details.join(" | ")).toBe(true);
    expect(details.filter((d) => /^SCAN (e|i|index_entries|run_items)\b/.test(d)), details.join(" | ")).toEqual([]);
    // (final review I2) The scan reads neither the entry's job id (the caller's) nor its last run.
    const selected = SCAN_LOOKUP_SQL.slice(0, SCAN_LOOKUP_SQL.indexOf("FROM json_each"));
    expect(selected).not.toMatch(/job_id|last_run_id/);
  });

  // Task 8: a job whose names can clash (the Workflow gives `foldOf`; plain names: the key of
  // the path itself). Rule 4: settled only when the entry stores the file's key and no other
  // entry of the job does; a differing stored key is backfilled and the file takes the slow path.
  const folding = async (rel: string) => clashKey(rel);
  const scanFolding = (run: Run, job: Job, provider: Provider, db: D1Database = env.DB) =>
    scanSettling(run, job, provider, db, { maxEntries: 1000 }, folding);

  async function foldsOf(jobId: string): Promise<Record<string, string | null>> {
    const { results } = await env.DB.prepare("SELECT path, fold FROM index_entries WHERE job_id = ? ORDER BY path")
      .bind(jobId)
      .all<{ path: string; fold: string | null }>();
    return Object.fromEntries(results.map((r) => [r.path, r.fold]));
  }

  async function rowFolds(runId: string): Promise<Record<string, string | null>> {
    const { results } = await env.DB.prepare("SELECT path, fold FROM run_items WHERE run_id = ? ORDER BY path")
      .bind(runId)
      .all<{ path: string; fold: string | null }>();
    return Object.fromEntries(results.map((r) => [r.path, r.fold]));
  }

  /** `db`, recording the SQL of every `prepare`. */
  function recording(db: D1Database): { db: D1Database; sql: string[] } {
    const sql: string[] = [];
    const proxy = new Proxy(db, {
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
    return { db: proxy, sql };
  }

  it("(Task 8) clash check: A.txt indexed with its key, unchanged, its key stored by no other entry: settled; a new a.txt beside it is a row with its key; one more query (the shared keys) than without the check", async () => {
    const { job, run } = await world([{ path: "A.txt", size: 1, fold: "a.txt" }]);
    const source = paged({ src: { "": { entries: [f("src/A.txt", 1), f("src/a.txt", 2)] } } });
    const subrequests = await scanFolding(run, job, source);
    expect(await marksOf(job.id, run.id)).toEqual(["A.txt"]);
    expect(await rowFolds(run.id)).toEqual({ "a.txt": "a.txt" });
    expect(await counters(run.id)).toMatchObject({ files_total: 2, files_unchanged: 1, bytes_unchanged: 1 });
    // The same world without the check: the same marks, one query fewer.
    const plain = await world([{ path: "A.txt", size: 1, fold: "a.txt" }]);
    expect(await scanSettling(plain.run, plain.job, source)).toBe(subrequests - 1);
    expect(await marksOf(plain.job.id, plain.run.id)).toEqual(["A.txt"]);
  });

  it("(Task 8) clash check: an entry whose key is not stored yet (first run after the upgrade): a row, the key is stored, nothing else is written to the entry; the next run settles it", async () => {
    const { job, run } = await world([{ path: "Docs/A.txt", size: 1 }]);
    const before = await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ?").bind(job.id).first();
    const source = paged({ src: { "": { entries: [f("src/Docs/A.txt", 1)] } } });
    await scanFolding(run, job, source);
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await rowFolds(run.id)).toEqual({ "Docs/A.txt": "docs/a.txt" });
    expect(await env.DB.prepare("SELECT * FROM index_entries WHERE job_id = ?").bind(job.id).first()).toEqual({
      ...before,
      fold: "docs/a.txt",
    });
    // The next run of the job.
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
    const next = await newRun(job.id);
    expect(await setStatus(env.DB, next.id, "scanning")).toBe(true);
    await scanFolding(next, job, source);
    expect(await marksOf(job.id, next.id)).toEqual(["Docs/A.txt"]);
    expect(await itemRows(next.id)).toEqual([]);
  });

  it("(Task 8) clash check: a stored key that differs from the file's (a changed clashKey) is replaced, and the file takes the slow path this run", async () => {
    const { job, run } = await world([{ path: "A.txt", size: 1, fold: "stale" }]);
    await scanFolding(run, job, paged({ src: { "": { entries: [f("src/A.txt", 1)] } } }));
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await foldsOf(job.id)).toEqual({ "A.txt": "a.txt" });
    expect(Object.keys(await rowFolds(run.id))).toEqual(["A.txt"]);
  });

  it("(Task 8) clash check: A.txt and a.txt both indexed with their keys, both unchanged: neither is settled (today's rule decides in the plan)", async () => {
    const { job, run } = await world([
      { path: "A.txt", size: 1, fold: "a.txt" },
      { path: "a.txt", size: 2, fold: "a.txt" },
    ]);
    await scanFolding(run, job, paged({ src: { "": { entries: [f("src/A.txt", 1), f("src/a.txt", 2)] } } }));
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await rowFolds(run.id)).toEqual({ "A.txt": "a.txt", "a.txt": "a.txt" });
    expect(await counters(run.id)).toMatchObject({ files_total: 2, files_unchanged: 0, mirror_state: null });
  });

  it("(Task 8) clash check, a rename by case: A.txt gone at the source, its entry left; a.txt indexed beside it, unchanged: a row on every run (the old entry shares its key; today's cost)", async () => {
    const { job, run } = await world([
      { path: "A.txt", size: 1, fold: "a.txt" },
      { path: "a.txt", size: 2, fold: "a.txt" },
    ]);
    await scanFolding(run, job, paged({ src: { "": { entries: [f("src/a.txt", 2)] } } }));
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(Object.keys(await rowFolds(run.id))).toEqual(["a.txt"]);
  });

  it("(Task 8, Ruling 5) clash check: A.txt with its key and a.txt without one, both indexed and unchanged, in one wave: A.txt is settled, a.txt gets its key and a row (the plan then fails it against A.txt); the next scan settles neither", async () => {
    const { job, run } = await world([
      { path: "A.txt", size: 1, fold: "a.txt" },
      { path: "a.txt", size: 2 },
    ]);
    const source = paged({ src: { "": { entries: [f("src/A.txt", 1), f("src/a.txt", 2)] } } });
    await scanFolding(run, job, source);
    expect(await marksOf(job.id, run.id)).toEqual(["A.txt"]);
    expect(await rowFolds(run.id)).toEqual({ "a.txt": "a.txt" });
    expect(await foldsOf(job.id)).toEqual({ "A.txt": "a.txt", "a.txt": "a.txt" });
    expect(await setStatus(env.DB, run.id, "succeeded")).toBe(true);
    const next = await newRun(job.id);
    expect(await setStatus(env.DB, next.id, "scanning")).toBe(true);
    await scanFolding(next, job, source);
    expect(await marksOf(job.id, next.id)).toEqual([]);
    expect(Object.keys(await rowFolds(next.id))).toEqual(["A.txt", "a.txt"]);
  });

  it("(Task 8) clash check: a name that does not map (foldOf answers null) is never settled and its entry's key is left", async () => {
    const { job, run } = await world([{ path: "stray", size: 1, fold: "kept" }]);
    const noMap = async (rel: string) => (rel === "stray" ? null : clashKey(rel));
    await scanSettling(run, job, paged({ src: { "": { entries: [f("src/stray", 1)] } } }), env.DB, { maxEntries: 1000 }, noMap);
    expect(await marksOf(job.id, run.id)).toEqual([]);
    expect(await rowFolds(run.id)).toEqual({ stray: null });
    expect(await foldsOf(job.id)).toEqual({ stray: "kept" });
  });

  it("(Task 8) a job where the check does not apply (no foldOf): no shared-key query and no backfill; an entry without a key is settled", async () => {
    const { job, run } = await world([
      { path: "A.txt", size: 1 },
      { path: "a.txt", size: 2, fold: "a.txt" },
    ]);
    const rec = recording(env.DB);
    await scanSettling(run, job, paged({ src: { "": { entries: [f("src/A.txt", 1), f("src/a.txt", 2)] } } }), rec.db);
    expect(rec.sql.filter((q) => q.includes("index_entries_fold") || q.includes("SET fold"))).toEqual([]);
    expect(await marksOf(job.id, run.id)).toEqual(["A.txt", "a.txt"]);
    expect(await foldsOf(job.id)).toEqual({ "A.txt": null, "a.txt": "a.txt" });
    // With the check, the shared-key query is made.
    const other = await world([{ path: "A.txt", size: 1, fold: "a.txt" }]);
    const rec2 = recording(env.DB);
    await scanSettling(other.run, other.job, paged({ src: { "": { entries: [f("src/A.txt", 1)] } } }), rec2.db, { maxEntries: 1000 }, folding);
    expect(rec2.sql.filter((q) => q.includes("INDEXED BY index_entries_fold"))).toHaveLength(1);
  });

  it("(M7) a 50,000-file single page with encrypted names, every file unchanged: settled in one step; the wave's time is reported, not asserted", { timeout: 600_000 }, async () => {
    const N = 50_000;
    const job = await storedJob({ srcPath: "src", dstPath: "out", transform: "encrypt", encryptNames: true });
    const keys = (await getAppKeys(env)).subkeys;
    const mapper = await pathMapper(job, keys);
    const rels = Array.from({ length: N }, (_, i) => `d${i % 50}/file-${String(i).padStart(6, "0")}.dat`);
    const rows: Parameters<typeof seedEntries>[2][number][] = [];
    for (const r of rels) {
      rows.push({
        path: r,
        size: 100,
        dstPath: joinRel(job.dstPath, await mapper.toDst(r)),
        dstSize: ciphertextSize(100, DEFAULT_CHUNK_SIZE),
        keyId: copyKeyId(job.transform, keys),
      });
    }
    const earlier = await newRun(job.id);
    expect(await setStatus(env.DB, earlier.id, "succeeded")).toBe(true);
    await seedEntries(job.id, earlier.id, rows);
    const run = await newRun(job.id);
    expect(await setStatus(env.DB, run.id, "scanning")).toBe(true);
    const env0 = settleEnv(job, mapper, privateS3("scan-m7-dst").provider, keys);
    const settle: ScanSettle = {
      jobId: job.id,
      decide: async (file, entry) => (await settleLocally(file, entry, env0)).kind === "unchanged",
    };
    const source = paged({ src: { "": { entries: rels.map((r) => f(`src/${r}`, 100)) } } });
    const started = Date.now();
    const r = await scanStep(env.DB, run, job, source, { maxEntries: 2000 }, undefined, settle);
    const ms = Date.now() - started;
    console.log(`M7 (fewer D1 writes, Task 6): ${N} files on one page, encrypted names, settled in one scan step: ${ms} ms wall time (workerd's clock moves across I/O only); subrequests ${r.subrequests}`);
    expect(r.done).toBe(true);
    // The queue insert; the next folder and its list call; one lookup per SEEN_PATHS files (the
    // names are 18 or 19 bytes, so the count cuts first: 5,000 paths are about 95 KB, under
    // SEEN_PATH_BYTES; final review I2); 1 batch of marks (10 groups, 20 statements); the cursor
    // batch; the pending check and the warning. By bytes alone it made 4 lookups.
    expect(r.subrequests).toBe(1 + 2 + N / SEEN_PATHS + 1 + 1 + 2);
    expect(await counters(run.id)).toMatchObject({ files_total: N, files_unchanged: N });
    expect(await itemRows(run.id)).toEqual([]);
  });
});
