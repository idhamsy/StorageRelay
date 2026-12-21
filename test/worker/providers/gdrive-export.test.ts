// Google Docs export (Plan 3C Task 10, D19): the Drive adapter lists Docs, Sheets, Slides and
// Drawings under their exported names with cached export sizes, exports them in `stat` and serves
// `read` from the held bytes. Every case drives a private fake Drive (test/fakes/fake-gdrive.ts)
// through an injected fetch that records the requests; the size cache is in memory, except in the
// d1ExportSizes case.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createFakeGdrive, type FakeGdriveOptions } from "../../fakes/fake-gdrive.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { MIN_PART_SIZE_MIB } from "../../../src/api/jobs.js";
import { createGdriveProvider, type GdriveConfig, type GdriveDeps } from "../../../src/providers/gdrive.js";
import {
  EXPORT_PARALLEL,
  EXPORTS,
  HeldExports,
  MAX_EXPORT_BYTES,
  d1ExportSizes,
  streamExport,
  type ExportSizeCache,
} from "../../../src/providers/gdrive-export.js";
import { Fatal, RateLimited, Transient, type Entry, type Provider, type UnsupportedName } from "../../../src/providers/types.js";
import { EXPORT_FAILED, scanStep } from "../../../src/engine/scan.js";
import { newRun, storedJob } from "../engine/helpers.js";
import { collect, streamOf, testBytes } from "./contract.js";

const ORIGIN = "https://www.googleapis.com";
const TOKEN = "live-token-export-1c9e";
const GOOGLE = "application/vnd.google-apps.";
const DOC = `${GOOGLE}document`;
const SHEET = `${GOOGLE}spreadsheet`;
const SLIDES = `${GOOGLE}presentation`;
const DRAWING = `${GOOGLE}drawing`;
const FORM = `${GOOGLE}form`;
const SITE = `${GOOGLE}site`;
const SHORTCUT = `${GOOGLE}shortcut`;
const MiB = 1024 * 1024;
const CFG: GdriveConfig = {
  clientId: "client-id",
  clientSecret: "client-secret",
  refreshToken: "refresh-token",
  account: "me@example.com",
  accountId: "00000000000000000001",
};
const noSleep = { sleep: async (_ms: number) => {} };
const T1 = "2026-11-01T10:00:00.000Z";
const T2 = "2026-11-02T10:00:00.000Z";

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const sortedEntries = (es: Entry[]) => [...es].sort(byPath);
const sortedUnsupported = (us: UnsupportedName[] | undefined) => [...(us ?? [])].sort(byPath);

/** An in-memory size cache that records its writes. */
function memoryCache() {
  const rows = new Map<string, { modifiedTime: string; size: number }>();
  const puts: [string, string, number][] = [];
  const cache: ExportSizeCache = {
    get: async (fileId) => rows.get(fileId) ?? null,
    put: async (fileId, modifiedTime, size) => {
      puts.push([fileId, modifiedTime, size]);
      rows.set(fileId, { modifiedTime, size });
    },
  };
  return { rows, puts, cache };
}

type Answer = (req: Request) => Promise<Response> | null;

/**
 * A private fake, a recording fetch into it (`answer` may replace the fake's answer to a request),
 * its control endpoints, a provider factory with a memory cache, and the export requests seen.
 */
function setup(opts: FakeGdriveOptions & { delayExportsMs?: number; answer?: Answer } = {}) {
  const fake = createFakeGdrive({ isLive: (t) => t === TOKEN, ...opts });
  const seen: { method: string; url: string }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, url: req.url });
    const isExport = new URL(req.url).pathname.endsWith("/export");
    if (!isExport) return fake.handle(req);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (opts.delayExportsMs !== undefined) await sleep(opts.delayExportsMs);
      return (await opts.answer?.(req)) ?? (await fake.handle(req));
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  const mutate = async (body: Record<string, unknown>): Promise<string> => {
    const r = await fake.handle(
      new Request(`${ORIGIN}/__mutate`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    );
    expect(r.status).toBe(200);
    return ((await r.json()) as { id: string }).id;
  };
  const dump = async () =>
    (await fake.handle(new Request(`${ORIGIN}/__dump`))).json<{
      files: { id: string; path: string; mimeType: string; trashed: boolean; modifiedTime: string }[];
    }>();
  const mem = memoryCache();
  const provider = (deps: Partial<GdriveDeps> = {}): Provider =>
    createGdriveProvider(CFG, { fetch: fetchFn, tokens: staticTokens(TOKEN), retry: noSleep, exportSizes: mem.cache, ...deps });
  /** A provider without an export-size cache: documents are not exported. */
  const bare = (): Provider => createGdriveProvider(CFG, { fetch: fetchFn, tokens: staticTokens(TOKEN), retry: noSleep });
  /** Export requests sent so far, as the file ids they name. */
  const exports = () =>
    seen.filter((r) => new URL(r.url).pathname.endsWith("/export")).map((r) => decodeURIComponent(new URL(r.url).pathname.split("/")[4]!));
  return { fake, seen, mutate, dump, provider, bare, exports, cache: mem, maxInFlight: () => maxInFlight };
}

/** A document of kind `mimeType` with these export bytes; its stored bytes (and Drive's `size`) are 7 unrelated bytes. */
const doc = (parent: string, name: string, mimeType: string, exportBytes: Uint8Array, modifiedTime = T1) => ({
  parent,
  name,
  mimeType,
  bytes: b64(testBytes(7, 99)),
  exportBytes: b64(exportBytes),
  modifiedTime,
});

const docEntry = (path: string, size: number, modifiedTime = T1): Entry => ({
  path,
  size,
  mtime: Date.parse(modifiedTime),
  isDir: false,
  validator: null,
  sizeMayDiffer: true,
});

describe("Google documents in listings", () => {
  it("a Doc, a Sheet, a Slides file and a Drawing are listed with .docx/.xlsx/.pptx/.pdf, their export size and no validator", async () => {
    const { mutate, provider, exports, cache } = setup();
    expect(EXPORTS[DOC]?.ext).toBe("docx");
    const ids = [
      await mutate(doc("/d", "Report", DOC, testBytes(1000, 1))),
      await mutate(doc("/d", "Budget", SHEET, testBytes(2000, 2))),
      await mutate(doc("/d", "Deck", SLIDES, testBytes(3000, 3))),
      await mutate(doc("/d", "Sketch", DRAWING, testBytes(4000, 4))),
    ];
    await mutate({ parent: "/d", name: "plain.bin", bytes: b64(testBytes(9, 5)) });
    const page = await provider().list("d");
    expect(sortedEntries(page.entries)).toEqual([
      docEntry("d/Budget.xlsx", 2000),
      docEntry("d/Deck.pptx", 3000),
      docEntry("d/Report.docx", 1000),
      docEntry("d/Sketch.pdf", 4000),
      expect.objectContaining({ path: "d/plain.bin", size: 9, validator: expect.stringMatching(/^[0-9a-f]{32}$/) }),
    ]);
    expect(page.entries.find((e) => e.path === "d/plain.bin")?.sizeMayDiffer).toBeUndefined();
    expect(page.unsupported).toBeUndefined();
    expect(exports().sort()).toEqual([...ids].sort());
    expect([...cache.rows.entries()].sort()).toEqual(
      [
        [ids[0], { modifiedTime: T1, size: 1000 }],
        [ids[1], { modifiedTime: T1, size: 2000 }],
        [ids[2], { modifiedTime: T1, size: 3000 }],
        [ids[3], { modifiedTime: T1, size: 4000 }],
      ].sort(),
    );
  });

  it("an unchanged document is not exported again on the second listing (one export request in total)", async () => {
    const { mutate, provider, exports } = setup();
    await mutate(doc("/u", "Report", DOC, testBytes(500, 6)));
    const p = provider();
    expect((await p.list("u")).entries).toEqual([docEntry("u/Report.docx", 500)]);
    expect((await p.list("u")).entries).toEqual([docEntry("u/Report.docx", 500)]);
    expect((await provider().list("u")).entries).toEqual([docEntry("u/Report.docx", 500)]); // another instance, same cache
    expect(exports()).toHaveLength(1);
  });

  it("a changed modifiedTime exports again and updates the cache", async () => {
    const { mutate, provider, exports, cache } = setup();
    const id = await mutate(doc("/c", "Report", DOC, testBytes(500, 7)));
    const p = provider();
    expect((await p.list("c")).entries).toEqual([docEntry("c/Report.docx", 500)]);
    await mutate({ id, exportBytes: b64(testBytes(800, 8)), modifiedTime: T2 });
    expect((await p.list("c")).entries).toEqual([docEntry("c/Report.docx", 800, T2)]);
    expect(exports()).toEqual([id, id]);
    expect(cache.rows.get(id)).toEqual({ modifiedTime: T2, size: 800 });
  });

  it("a Form and a Site stay unsupported 'native'; a shortcut to a Doc stays 'link' and is not exported", async () => {
    const { mutate, provider, exports } = setup();
    await mutate({ parent: "/n", name: "Survey", mimeType: FORM });
    await mutate({ parent: "/n", name: "Home", mimeType: SITE });
    const target = await mutate(doc("/elsewhere", "Target", DOC, testBytes(10, 9)));
    await mutate({ parent: "/n", name: "to-doc", mimeType: SHORTCUT, targetId: target });
    const page = await provider().list("n");
    expect(page.entries).toEqual([]);
    expect(sortedUnsupported(page.unsupported)).toEqual([
      { path: "n/Home", isDir: false, reason: "native" },
      { path: "n/Survey", isDir: false, reason: "native" },
      { path: "n/to-doc", isDir: false, reason: "link" },
    ]);
    expect(exports()).toEqual([]);
  });

  it("two Docs named 'Report', and a Doc 'Report' next to a file 'Report.docx', are 'duplicate' under the exported name within a page", async () => {
    const { mutate, provider, exports } = setup();
    await mutate(doc("/two", "Report", DOC, testBytes(10, 10)));
    await mutate(doc("/two", "Report", DOC, testBytes(11, 11)));
    await mutate(doc("/two", "Report", SHEET, testBytes(12, 12))); // "Report.xlsx": a different name
    await mutate(doc("/mixed", "Report", DOC, testBytes(13, 13)));
    await mutate({ parent: "/mixed", name: "Report.docx", bytes: b64(testBytes(14, 14)) });
    const p = provider();
    const two = await p.list("two");
    expect(two.entries).toEqual([docEntry("two/Report.xlsx", 12)]);
    expect(sortedUnsupported(two.unsupported)).toEqual([
      { path: "two/Report.docx", isDir: false, reason: "duplicate" },
      { path: "two/Report.docx", isDir: false, reason: "duplicate" },
    ]);
    const mixed = await p.list("mixed");
    expect(mixed.entries).toEqual([]);
    expect(sortedUnsupported(mixed.unsupported)).toEqual([
      { path: "mixed/Report.docx", isDir: false, reason: "duplicate" },
      { path: "mixed/Report.docx", isDir: false, reason: "duplicate" },
    ]);
    expect(exports()).toHaveLength(1); // only the Sheet
  });

  it("a page of 10 uncached documents never has more than 3 exports in flight", async () => {
    const { mutate, provider, exports, maxInFlight } = setup({ delayExportsMs: 5 });
    for (let i = 0; i < 10; i++) await mutate(doc("/many", `Doc ${i}`, DOC, testBytes(100 + i, 20 + i)));
    const page = await provider().list("many");
    expect(page.entries).toHaveLength(10);
    expect(exports()).toHaveLength(10);
    expect(EXPORT_PARALLEL).toBe(3);
    expect(maxInFlight()).toBe(3);
  });

  it("without exportSizes a document stays unsupported 'native' at its own name", async () => {
    const { mutate, bare, exports } = setup();
    await mutate(doc("/off", "Report", DOC, testBytes(10, 15)));
    const page = await bare().list("off");
    expect(page.unsupported).toEqual([{ path: "off/Report", isDir: false, reason: "native" }]);
    expect(exports()).toEqual([]);
  });
});

describe("Google documents too large to export", () => {
  it("a document over the export limit is unsupported 'export_too_large' under its exported name (Report.docx) and Fatal on read", async () => {
    const { mutate, provider, exports, cache } = setup({ exportLimit: 100 });
    const id = await mutate(doc("/big", "Report", DOC, testBytes(101, 16)));
    await mutate(doc("/big", "Small", DOC, testBytes(100, 17)));
    const p = provider();
    const page = await p.list("big");
    expect(page.entries).toEqual([docEntry("big/Small.docx", 100)]);
    expect(page.unsupported).toEqual([{ path: "big/Report.docx", isDir: false, reason: "export_too_large" }]);
    // Remembered: the next listing does not ask again.
    expect(cache.rows.get(id)).toEqual({ modifiedTime: T1, size: MAX_EXPORT_BYTES + 1 });
    expect((await p.list("big")).unsupported).toEqual([{ path: "big/Report.docx", isDir: false, reason: "export_too_large" }]);
    expect(exports().filter((x) => x === id)).toHaveLength(1);
    for (const op of [() => p.read("big/Report.docx"), () => p.stat("big/Report.docx")]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("export_too_large");
      expect((e as Fatal).message).toBe("gdrive export: the document is too large to export");
    }
  });

  it("a document Drive refuses to export for another reason keeps its exported name too: unsupported 'export_failed' at Report.docx", async () => {
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith("/export")) return null;
      const error = { code: 403, message: "No.", errors: [{ domain: "global", reason: "cannotExportFile", message: "No." }] };
      return Promise.resolve(new Response(JSON.stringify({ error }), { status: 403, headers: { "content-type": "application/json" } }));
    };
    const { mutate, provider, cache } = setup({ answer });
    const id = await mutate(doc("/refused", "Report", DOC, testBytes(10, 19)));
    const page = await provider().list("refused");
    expect(page.entries).toEqual([]);
    expect(page.unsupported).toEqual([{ path: "refused/Report.docx", isDir: false, reason: "export_failed" }]);
    expect(cache.rows.get(id)).toBeUndefined(); // nothing to remember: the next listing asks again
  });

  it("(review I2) an export that keeps answering 500 is unsupported 'export_failed' at Report.docx after the retries; the rest of the page is listed", async () => {
    let failing = "";
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith(`/${failing}/export`)) return null;
      const error = { code: 500, message: "Boom.", errors: [{ domain: "global", reason: "backendError", message: "Boom." }] };
      return Promise.resolve(new Response(JSON.stringify({ error }), { status: 500, headers: { "content-type": "application/json" } }));
    };
    const { mutate, provider, exports, cache } = setup({ answer });
    failing = await mutate(doc("/five", "Report", DOC, testBytes(10, 36)));
    await mutate(doc("/five", "Other", DOC, testBytes(20, 37)));
    await mutate({ parent: "/five", name: "plain.bin", bytes: b64(testBytes(9, 38)) });
    const page = await provider().list("five");
    expect(sortedEntries(page.entries).map((e) => [e.path, e.size])).toEqual([
      ["five/Other.docx", 20],
      ["five/plain.bin", 9],
    ]);
    expect(page.unsupported).toEqual([{ path: "five/Report.docx", isDir: false, reason: "export_failed" }]);
    expect(exports().filter((x) => x === failing)).toHaveLength(4); // the adapter's retries (withRetry: 4 attempts)
    expect(cache.rows.get(failing)).toBeUndefined();
  });

  it("(review I2) a 429 or a network error on an export fails the listing (the step retries)", async () => {
    let mode: "429" | "network" = "429";
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith("/export")) return null;
      if (mode === "network") return Promise.reject(new TypeError("connection reset"));
      const error = { code: 429, message: "Slow down.", errors: [{ domain: "usageLimits", reason: "rateLimitExceeded", message: "Slow down." }] };
      return Promise.resolve(new Response(JSON.stringify({ error }), { status: 429, headers: { "content-type": "application/json" } }));
    };
    const { mutate, provider } = setup({ answer });
    await mutate(doc("/slow", "Report", DOC, testBytes(10, 39)));
    expect(await caught(provider().list("slow"))).toBeInstanceOf(RateLimited);
    mode = "network";
    expect(await caught(provider().list("slow"))).toBeInstanceOf(Transient);
  });

  it("(fix wave N1) an account-wide quota 403 on an export is RateLimited with Retry-After (the step backs off); a 403 userRateLimitExceeded and a 408 are thrown too", async () => {
    let status = 403;
    let body = "";
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith("/export")) return null;
      return Promise.resolve(new Response(body, { status, headers: { "content-type": "application/json", "retry-after": "7" } }));
    };
    const reason = (r: string) =>
      JSON.stringify({ error: { code: 403, message: "No.", errors: [{ domain: "usageLimits", reason: r, message: "No." }] } });
    const { mutate, provider, cache, exports } = setup({ answer });
    const id = await mutate(doc("/quota", "Report", DOC, testBytes(10, 40)));
    for (const r of ["dailyLimitExceeded", "quotaExceeded"]) {
      body = reason(r);
      const before = exports().length;
      const e = await caught(provider().list("quota"));
      expect(e, r).toBeInstanceOf(RateLimited);
      expect((e as RateLimited).code, r).toBe(r);
      expect((e as RateLimited).status, r).toBe(403);
      expect((e as RateLimited).retryAfterMs, r).toBe(7000);
      expect(exports().length - before, r).toBe(4); // withRetry's 4 attempts; then the step retries
    }
    body = reason("userRateLimitExceeded");
    expect(await caught(provider().list("quota"))).toBeInstanceOf(RateLimited);
    status = 408;
    body = "";
    expect(await caught(provider().list("quota"))).toBeInstanceOf(Transient);
    expect(cache.rows.get(id)).toBeUndefined();
  });

  it("(fix wave N1) a per-file downloadQuotaExceeded, and a 403 whose body cannot be read, are one 'export_failed' entry; the rest of the listing goes on", async () => {
    let body = "";
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith("/export")) return null;
      return Promise.resolve(new Response(body, { status: 403, headers: { "content-type": "application/json" } }));
    };
    const { mutate, provider, cache } = setup({ answer });
    const id = await mutate(doc("/dq", "Report", DOC, testBytes(10, 42)));
    await mutate({ parent: "/dq", name: "plain.bin", bytes: b64(testBytes(9, 43)) });
    for (const b of [
      JSON.stringify({ error: { code: 403, message: "No.", errors: [{ domain: "global", reason: "downloadQuotaExceeded", message: "No." }] } }),
      "<html>Forbidden</html>",
    ]) {
      body = b;
      const page = await provider().list("dq");
      expect(page.entries.map((e) => [e.path, e.size])).toEqual([["dq/plain.bin", 9]]);
      expect(page.unsupported).toEqual([{ path: "dq/Report.docx", isDir: false, reason: "export_failed" }]);
    }
    expect(cache.rows.get(id)).toBeUndefined();
  });

  it("(final review B M-1) MAX_EXPORT_BYTES is below the smallest part size a job may have: an export never goes up in parts", () => {
    expect(MAX_EXPORT_BYTES).toBeLessThan(MIN_PART_SIZE_MIB * MiB);
  });

  it("an export body over MAX_EXPORT_BYTES is cut off unread past the limit; a declared length over it plus 1 MiB is not read at all", async () => {
    let pulled = 0;
    let declare: string | null = null;
    const answer: Answer = (req) => {
      if (!new URL(req.url).pathname.endsWith("/export")) return null;
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 40 * MiB) return controller.close();
          controller.enqueue(new Uint8Array(MiB));
          sent += MiB;
          pulled += MiB;
        },
      });
      const headers: Record<string, string> = declare === null ? {} : { "content-length": declare };
      return Promise.resolve(new Response(body, { status: 200, headers }));
    };
    const { mutate, provider } = setup({ answer });
    await mutate(doc("/huge", "Report", DOC, testBytes(10, 18)));
    const p = provider();
    expect((await p.list("huge")).unsupported).toEqual([{ path: "huge/Report.docx", isDir: false, reason: "export_too_large" }]);
    expect(pulled).toBeLessThanOrEqual(MAX_EXPORT_BYTES + 4 * MiB); // stopped right after the limit, far from 40 MiB

    pulled = 0;
    declare = String(MAX_EXPORT_BYTES + 2 * MiB);
    const e = await caught(provider().stat("huge/Report.docx"));
    expect((e as Fatal).code).toBe("export_too_large");
    expect(pulled).toBeLessThanOrEqual(2 * MiB); // at most what the stream had queued before the cancel
  });
});

describe("Google documents in transfers (D19)", () => {
  it("stat exports once and read serves the buffer: one export request per transferred document", async () => {
    const { mutate, provider, exports } = setup();
    const bytes = testBytes(3 * MiB + 17, 30);
    const id = await mutate(doc("/s", "Report", DOC, bytes));
    const p = provider();
    expect(await p.stat("s/Report.docx")).toEqual(docEntry("s/Report.docx", bytes.length));
    expect(await p.stat("s/Report.docx")).toEqual(docEntry("s/Report.docx", bytes.length)); // still held
    expect(exports()).toEqual([id]);
    expect(await collect(await p.read("s/Report.docx"))).toEqual(bytes);
    expect(exports()).toEqual([id]);
    // Read to the end: dropped. Another read exports again.
    expect(await collect(await p.read("s/Report.docx"))).toEqual(bytes);
    expect(exports()).toEqual([id, id]);
  });

  it("read returns the export; a range read returns that slice", async () => {
    const { mutate, provider, exports } = setup();
    const bytes = testBytes(5000, 31);
    const id = await mutate(doc("/r", "Report", DOC, bytes));
    const p = provider();
    expect(await collect(await p.read("r/Report.docx"))).toEqual(bytes);
    // Partial reads keep the export for the next range; the one reaching the end drops it.
    expect(await collect(await p.read("r/Report.docx", { start: 10, end: 50 }))).toEqual(bytes.slice(10, 50));
    expect(await collect(await p.read("r/Report.docx", { start: 50, end: 4000 }))).toEqual(bytes.slice(50, 4000));
    expect(await collect(await p.read("r/Report.docx", { start: 4000, end: 5000 }))).toEqual(bytes.slice(4000));
    expect(await collect(await p.read("r/Report.docx", { start: 7, end: 7 }))).toEqual(new Uint8Array(0));
    expect(exports()).toEqual([id, id]);
    expect(await collect(await p.read("r/Report.docx", { start: 4990, end: 5000 }))).toEqual(bytes.slice(4990));
    expect(exports()).toEqual([id, id, id]);
  });

  it("a stat whose export size differs from the cached one updates the cache", async () => {
    const { mutate, provider, cache } = setup();
    const id = await mutate(doc("/st", "Report", DOC, testBytes(640, 32)));
    cache.rows.set(id, { modifiedTime: T1, size: 600 }); // an earlier export of the same version
    const p = provider();
    expect((await p.list("st")).entries).toEqual([docEntry("st/Report.docx", 600)]); // the cached size
    expect(await p.stat("st/Report.docx")).toEqual(docEntry("st/Report.docx", 640));
    expect(cache.rows.get(id)).toEqual({ modifiedTime: T1, size: 640 });
    expect(cache.puts).toEqual([[id, T1, 640]]);
  });

  it("'Report' (a Doc) next to a file 'Report.docx' is duplicate_name", async () => {
    const { mutate, provider } = setup();
    await mutate(doc("/q", "Report", DOC, testBytes(10, 33)));
    await mutate({ parent: "/q", name: "Report.docx", bytes: b64(testBytes(11, 34)) });
    const p = provider();
    const ops = [
      () => p.stat("q/Report.docx"),
      () => p.read("q/Report.docx"),
      () => p.write("q/Report.docx", streamOf(testBytes(3)), 3),
    ];
    for (const op of ops) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("duplicate_name");
    }
  });

  it("(review I1) nothing writes, moves or deletes a Google-native item: write, move and delete at its listed name are Fatal native; its own title is not its path", async () => {
    const { mutate, provider, dump } = setup();
    const plan = await mutate(doc("/w", "Plan", DOC, testBytes(10, 35)));
    const titled = await mutate(doc("/w", "Titled.docx", DOC, testBytes(11, 36))); // listed as Titled.docx.docx
    const form = await mutate({ parent: "/w", name: "Survey", mimeType: FORM });
    const p = provider();
    const native = async (op: () => Promise<unknown>) => {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("native");
    };
    expect(await caught(p.write("w/Plan.docx", streamOf(testBytes(3)), 3))).toBeInstanceOf(Fatal);
    await native(() => p.move("w/Plan.docx", "w/Other.docx"));
    await native(() => p.move("w/Survey", "w/Other"));
    await native(() => p.delete("w/Plan.docx"));
    await native(() => p.delete("w/Survey"));
    await native(() => p.delete("w/Titled.docx.docx"));
    // A document is found at its exported name only (review M3): its own title names nothing.
    await p.delete("w/Plan");
    await p.delete("w/Titled.docx");
    expect(await p.stat("w/Plan")).toBeNull();
    expect(await p.stat("w/Titled.docx")).toBeNull();
    const files = (await dump()).files.filter((f) => f.path.startsWith("/w/"));
    expect(files.map((f) => [f.id, f.path, f.trashed]).sort()).toEqual(
      [
        [plan, "/w/Plan", false],
        [titled, "/w/Titled.docx", false],
        [form, "/w/Survey", false],
      ].sort(),
    );
  });

  it("(Task 10 leftovers) a shortcut is never moved or deleted: Fatal link, and it stays", async () => {
    const { mutate, provider, dump } = setup();
    const target = await mutate({ parent: "/sc", name: "real.bin", bytes: b64(testBytes(9, 41)) });
    const shortcut = await mutate({ parent: "/sc", name: "to-real", mimeType: SHORTCUT, targetId: target });
    const p = provider();
    for (const op of [() => p.move("sc/to-real", "sc/moved"), () => p.delete("sc/to-real")]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("link");
    }
    const files = (await dump()).files.filter((f) => f.path.startsWith("/sc/"));
    expect(files.map((f) => [f.id, f.path, f.trashed]).sort()).toEqual(
      [
        [target, "/sc/real.bin", false],
        [shortcut, "/sc/to-real", false],
      ].sort(),
    );
  });

  it("(review M3) a file 'Report.docx' next to a Doc titled 'Report.docx': listing and resolution agree (Report.docx and Report.docx.docx)", async () => {
    const { mutate, provider } = setup();
    const fileBytes = testBytes(11, 37);
    const exported = testBytes(300, 38);
    await mutate({ parent: "/m3", name: "Report.docx", bytes: b64(fileBytes) });
    await mutate(doc("/m3", "Report.docx", DOC, exported));
    const p = provider();
    const page = await p.list("m3");
    expect(page.unsupported).toBeUndefined();
    expect(sortedEntries(page.entries).map((e) => [e.path, e.size, e.sizeMayDiffer ?? false])).toEqual([
      ["m3/Report.docx", 11, false],
      ["m3/Report.docx.docx", 300, true],
    ]);
    expect(await p.stat("m3/Report.docx")).toMatchObject({ size: 11, validator: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await collect(await p.read("m3/Report.docx"))).toEqual(fileBytes);
    expect(await p.stat("m3/Report.docx.docx")).toEqual(docEntry("m3/Report.docx.docx", 300));
    expect(await collect(await p.read("m3/Report.docx.docx"))).toEqual(exported);
  });

  it("held exports stay within the budget: the oldest unread one is evicted, and its read exports it again", async () => {
    const { mutate, provider, exports } = setup();
    const a = testBytes(1000, 40);
    const b = testBytes(1000, 41);
    const c = testBytes(1000, 42);
    const ida = await mutate(doc("/cap", "A", DOC, a));
    const idb = await mutate(doc("/cap", "B", DOC, b));
    const idc = await mutate(doc("/cap", "C", DOC, c));
    const p = provider({ exportBudget: 2500 });
    for (const name of ["A", "B", "C"]) await p.stat(`cap/${name}.docx`);
    expect(exports()).toEqual([ida, idb, idc]);
    // B and C are still held; A was evicted when C came in.
    expect(await collect(await p.read("cap/B.docx"))).toEqual(b);
    expect(await collect(await p.read("cap/C.docx"))).toEqual(c);
    expect(exports()).toEqual([ida, idb, idc]);
    expect(await collect(await p.read("cap/A.docx"))).toEqual(a);
    expect(exports()).toEqual([ida, idb, idc, ida]);
  });
});

describe("HeldExports and streamExport", () => {
  const bytesOf = (n: number, seed: number) => ({ chunks: [testBytes(n, seed)], size: n });

  it("counts held and served bytes against the budget and evicts the oldest held first", () => {
    const h = new HeldExports(2500);
    h.keep("a", bytesOf(1000, 1));
    h.keep("b", bytesOf(1000, 2));
    expect(h.bytes).toBe(2000);
    h.keep("c", bytesOf(1000, 3));
    expect([h.get("a"), h.bytes]).toEqual([undefined, 2000]);
    const taken = h.take("b"); // being served: still counted, no longer evictable
    expect(taken?.size).toBe(1000);
    expect([h.get("b"), h.bytes]).toEqual([undefined, 2000]);
    h.keep("d", bytesOf(1000, 4)); // evicts c (b cannot be)
    expect([h.get("c"), h.get("d")?.size, h.bytes]).toEqual([undefined, 1000, 2000]);
    h.release(1000); // b's read ended
    expect(h.bytes).toBe(1000);
    h.drop("d");
    expect(h.bytes).toBe(0);
  });

  it("a download in progress counts a third of the budget and evicts the oldest held export first", () => {
    const h = new HeldExports(3000);
    h.keep("a", bytesOf(1000, 5));
    h.keep("b", bytesOf(1000, 6));
    const done = h.reserve(); // 2000 + 1000 fits
    expect([h.get("a")?.size, h.bytes]).toEqual([1000, 3000]);
    const more = h.reserve(); // 3000 + 1000 does not: a goes
    expect([h.get("a"), h.get("b")?.size, h.bytes]).toEqual([undefined, 1000, 3000]);
    done();
    done(); // once only
    more();
    expect(h.bytes).toBe(1000);
  });

  it("the default budget is three exports", () => {
    const h = new HeldExports();
    for (const k of ["a", "b", "c", "d"]) h.keep(k, { chunks: [], size: MAX_EXPORT_BYTES });
    expect(h.bytes).toBe(3 * MAX_EXPORT_BYTES);
    expect(h.get("a")).toBeUndefined();
  });

  it("streamExport serves a range across pieces as copies; without release it drops nothing", async () => {
    const whole = testBytes(3000, 50);
    const b = { chunks: [whole.slice(0, 1000), whole.slice(1000, 1001), whole.slice(1001)], size: 3000 };
    expect(await collect(streamExport(b, 500, 2500))).toEqual(whole.slice(500, 2500));
    const reader = streamExport(b, 0, 3000).getReader();
    const first = (await reader.read()).value!;
    first.fill(0); // the consumer's copy, never the held piece
    expect(b.chunks[0]).toEqual(whole.slice(0, 1000));
    await reader.cancel();
    expect(await collect(streamExport(b, 0, 3000))).toEqual(whole); // still whole
  });

  it("(review M1) with release, each piece is released once it is passed and the rest at the end or on a cancel: b.size in all", async () => {
    const whole = testBytes(3000, 51);
    const pieces = () => ({ chunks: [whole.slice(0, 1000), whole.slice(1000, 1001), whole.slice(1001)], size: 3000 });
    const sum = (xs: number[]) => xs.reduce((a, x) => a + x, 0);

    // Read to the end: every piece released exactly once, in order.
    const released: number[] = [];
    expect(await collect(streamExport(pieces(), 0, 3000, (n) => released.push(n)))).toEqual(whole);
    expect(released).toEqual([1000, 1, 1999]);

    // Before the end, what was passed is released already (a stream may read one piece ahead).
    const partial: number[] = [];
    const reader = streamExport(pieces(), 0, 3000, (n) => partial.push(n)).getReader();
    expect((await reader.read()).value).toEqual(whole.slice(0, 1000));
    expect((await reader.read()).value).toEqual(whole.slice(1000, 1001)); // serving it passed piece 0
    expect(sum(partial)).toBeGreaterThanOrEqual(1000);
    expect(sum(partial)).toBeLessThan(3000);
    await reader.cancel();
    expect(sum(partial)).toBe(3000);

    // Through HeldExports: a taken export's count reaches 0 when its stream ends.
    const h = new HeldExports(10_000);
    h.keep("k", pieces());
    const taken = h.take("k")!;
    expect(h.bytes).toBe(3000);
    expect(await collect(streamExport(taken, 0, taken.size, (n) => h.release(n)))).toEqual(whole);
    expect(h.bytes).toBe(0);
  });
});

describe("d1ExportSizes", () => {
  it("reads and replaces the remote's rows in gdoc_export_sizes", async () => {
    const remoteId = `t10-export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await env.DB.prepare(
      `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
       VALUES (?1, ?1, 'gdrive', 'sealed-config', 'seed', 1, 1)`,
    )
      .bind(remoteId)
      .run();
    const cache = d1ExportSizes(env.DB, remoteId);
    expect(await cache.get("file-1")).toBeNull();
    await cache.put("file-1", T1, 123);
    expect(await cache.get("file-1")).toEqual({ modifiedTime: T1, size: 123 });
    await cache.put("file-1", T2, 456);
    expect(await cache.get("file-1")).toEqual({ modifiedTime: T2, size: 456 });
    expect(await d1ExportSizes(env.DB, `${remoteId}-other`).get("file-1")).toBeNull();
  });
});

describe("(C2 L-2) a document whose export answers 404", () => {
  const notFound = () =>
    new Response(JSON.stringify({ error: { code: 404, message: "File not found.", errors: [{ domain: "global", reason: "notFound", message: "File not found." }] } }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  /** Every export answers 404; the document itself stays as it is. */
  const export404: Answer = (req) => (new URL(req.url).pathname.endsWith("/export") ? Promise.resolve(notFound()) : null);
  /** The files.get requests sent for `id`, as their `fields`. */
  const getsOf = (seen: { method: string; url: string }[], id: string) =>
    seen
      .filter((r) => r.method === "GET" && new URL(r.url).pathname === `/drive/v3/files/${encodeURIComponent(id)}`)
      .map((r) => new URL(r.url).searchParams.get("fields"));

  it("a document whose export answers 404 but which files.get still finds is listed as export_failed, not left out", async () => {
    const { mutate, provider, cache, seen, exports } = setup({ answer: export404 });
    const id = await mutate(doc("/e404", "Report", DOC, testBytes(10, 60)));
    await mutate({ parent: "/e404", name: "plain.bin", bytes: b64(testBytes(9, 61)) });
    const page = await provider().list("e404");
    expect(page.entries.map((e) => [e.path, e.size])).toEqual([["e404/plain.bin", 9]]);
    expect(page.unsupported).toEqual([{ path: "e404/Report.docx", isDir: false, reason: "export_failed" }]);
    expect(exports()).toEqual([id]); // a 404 is not retried
    expect(getsOf(seen, id)).toEqual(["id,trashed"]); // one read by id, of these two fields only
    expect(cache.rows.get(id)).toBeUndefined(); // nothing to remember: the next listing asks again
  });

  it("a document whose export answers 404 and which files.get answers 404 (or trashed) is left out", async () => {
    let mode: "deleted" | "trashed" = "deleted";
    let s!: ReturnType<typeof setup>;
    const answer: Answer = (req) => {
      const m = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(new URL(req.url).pathname);
      if (m === null) return null;
      const id = decodeURIComponent(m[1]!);
      return (async () => {
        // Removed between the listing and its export, as another client would.
        if (mode === "trashed") {
          await s.mutate({ id, trashed: true });
          return notFound();
        }
        const r = await s.fake.handle(
          new Request(`${ORIGIN}/drive/v3/files/${encodeURIComponent(id)}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } }),
        );
        expect(r.status).toBe(204);
        return s.fake.handle(req); // the fake's own 404
      })();
    };
    s = setup({ answer });
    const deleted = await s.mutate(doc("/g404", "Report", DOC, testBytes(10, 62)));
    await s.mutate({ parent: "/g404", name: "plain.bin", bytes: b64(testBytes(9, 63)) });
    let page = await s.provider().list("g404");
    expect(page.entries.map((e) => [e.path, e.size])).toEqual([["g404/plain.bin", 9]]);
    expect(page.unsupported).toBeUndefined();
    expect(getsOf(s.seen, deleted)).toEqual(["id,trashed"]);

    mode = "trashed";
    const trashed = await s.mutate(doc("/g404", "Report", DOC, testBytes(10, 64)));
    page = await s.provider().list("g404");
    expect(page.entries.map((e) => [e.path, e.size])).toEqual([["g404/plain.bin", 9]]);
    expect(page.unsupported).toBeUndefined();
    expect(getsOf(s.seen, trashed)).toEqual(["id,trashed"]);
  });

  it("export_failed keeps the path out of the mirror's deletion candidates", async () => {
    const { mutate, provider } = setup({ answer: export404 });
    await mutate(doc("/m404", "Report", DOC, testBytes(10, 65)));
    await mutate({ parent: "/m404", name: "plain.bin", bytes: b64(testBytes(9, 66)) });
    const job = await storedJob({ srcPath: "m404", dstPath: "backup" });
    const run = await newRun(job.id);
    for (let steps = 0; !(await scanStep(env.DB, run, job, provider(), { maxEntries: 1000 })).done; steps++) {
      if (steps > 10) throw new Error("scan did not finish");
    }
    // The run has an item at the document's path (scan.ts's EXPORT_FAILED placeholder), so the
    // mirror plan (mirror.ts PLAN_SQL, `present`) never makes its index entry a deletion candidate.
    const { results } = await env.DB.prepare("SELECT path, status, error FROM run_items WHERE run_id = ? AND path = ?")
      .bind(run.id, "Report.docx")
      .all<{ path: string; status: string; error: string | null }>();
    expect(results).toEqual([{ path: "Report.docx", status: "failed", error: EXPORT_FAILED }]);
  });
});
