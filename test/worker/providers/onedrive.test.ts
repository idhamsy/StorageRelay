// The OneDrive adapter (Microsoft Graph v1.0) against private instances of the fake Graph
// (test/fakes/fake-graph.ts), its `handle` injected as fetch behind a recorder: the shared
// provider contract for a personal and a business drive, then the Graph-specific cases. The
// fake answers 401 to a data URL (download, upload session, copy monitor) that carries an
// Authorization header, and to an API request without a live bearer token.
import { describe, expect, it, vi } from "vitest";
import { LOCKED_AT_STORAGE, NAME_CASE_CONFLICT_HELP } from "../../../shared/item-messages.js";
import { persistedItemError } from "../../../src/engine/provider-errors.js";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { sha256Hex } from "../../fakes/common.js";
import { createFakeGraph, type FakeGraphOptions } from "../../fakes/fake-graph.js";
import { quickXorBase64 } from "../../fakes/graph-helpers.js";
import { staticTokens, type AccessTokens } from "../../../src/oauth/tokens.js";
import { withEncodedNames } from "../../../src/providers/encoded-names.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import {
  BODY_HEADERS_TIMEOUT_MS,
  classifyGraph,
  createOnedriveProvider,
  HEADERS_TIMEOUT_MS,
  ONEDRIVE_ALIGN,
  ONEDRIVE_CASE_SENSITIVE_NAMES,
  SIMPLE_UPLOAD_MAX,
  type OnedriveConfig,
  type OnedriveDeps,
} from "../../../src/providers/onedrive.js";
import { DEFAULT_FRAGMENT_UNITS } from "../../../src/providers/resumable.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  RateLimited,
  Transient,
  type ListPage,
  type PartReceipt,
  type Provider,
  type UploadSession,
} from "../../../src/providers/types.js";
import { ONEDRIVE_ENCODED_CAPABILITIES } from "../../../src/providers/registry.js";
import { collect, providerContract, streamOf, testBytes } from "./contract.js";

const PERSONAL_DRIVE = "f00dfacade123456";
const BUSINESS_DRIVE = "b!FakeBusinessDrive0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
const TOKEN = "eyJ0eXAi.onedrive-access-token.SIG";
const API_HOST = "graph.microsoft.com";
const DATA_HOST = "data.graph.fake.test";
const MiB = 1024 * 1024;
/** The `$select` of the adapter's write-target check (name, parent path and kind; R19). */
const NAME_SELECT = "id,name,parentReference,file,folder,package,remoteItem";

function config(driveId: string, driveType: "personal" | "business"): OnedriveConfig {
  return {
    clientId: "client-id",
    clientSecret: "client-secret",
    refreshToken: "refresh-token",
    tenant: "consumers",
    driveId,
    driveType,
    account: "someone@example.com",
  };
}

interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  redirect: string;
  range: string | null;
  contentRange: string | null;
  /** The status the request was answered with (0 while unanswered or when fetch threw). */
  status: number;
  /** The cache mode the adapter asked for (bug 2026-11-30: never Cloudflare's cache). */
  cache: string | undefined;
}

/** The cache mode a fetch call asked for: its init's, else its Request's (the adapter's own arguments). */
const cacheOf = (input: RequestInfo | URL, init?: RequestInit): string | undefined =>
  init?.cache ?? (input instanceof Request ? input.cache : undefined);

/** Answers a request instead of the fake (null: let the fake answer). */
type Hook = (req: Request, url: URL) => Promise<Response | null> | Response | null;

interface Dump {
  items: { path: string; id: string; kind: string; size: number }[];
  sessions: { path: string; uploadUrl: string; expired: boolean }[];
  copies: { monitorUrl: string; from: string; to: string; status: string; polls: number }[];
}

interface HarnessOptions {
  fake?: FakeGraphOptions;
  tokens?: AccessTokens;
  copyWaitMs?: number;
  /** withRetry attempts (default 4). */
  attempts?: number;
  /** The adapter's response-header timeouts (default: the production ones). */
  timeouts?: OnedriveDeps["timeouts"];
  /** The bound of the session cancel after a failed write (default 10 s). */
  cancelTimeoutMs?: number;
}

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A private fake drive, a recording fetch, and providers over it. */
function harness(o: HarnessOptions = {}) {
  const driveType = o.fake?.driveType ?? "personal";
  const driveId = o.fake?.driveId ?? (driveType === "business" ? BUSINESS_DRIVE : PERSONAL_DRIVE);
  const fake = createFakeGraph({ ...o.fake, driveId });
  const seen: Seen[] = [];
  /** Copy-monitor waits (deps.sleep). */
  const sleeps: number[] = [];
  /** withRetry backoff waits. */
  const retrySleeps: number[] = [];
  let hook: Hook | null = null;

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const entry: Seen = {
      method: req.method,
      url,
      auth: req.headers.get("authorization"),
      redirect: req.redirect,
      range: req.headers.get("range"),
      contentRange: req.headers.get("content-range"),
      status: 0,
      cache: cacheOf(input, init),
    };
    seen.push(entry);
    const h = hook;
    const hooked = h === null ? null : await h(req, url);
    const res = hooked ?? (await fake.handle(req));
    entry.status = res.status;
    return res;
  }) as typeof fetch;

  const make = (extra: { copyWaitMs?: number; tokens?: AccessTokens } = {}): Provider => {
    const deps: OnedriveDeps = {
      fetch: fetchFn,
      tokens: extra.tokens ?? o.tokens ?? staticTokens(TOKEN),
      retry: {
        sleep: async (ms: number) => {
          retrySleeps.push(ms);
        },
        ...(o.attempts === undefined ? {} : { attempts: o.attempts }),
      },
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    };
    const wait = extra.copyWaitMs ?? o.copyWaitMs;
    if (wait !== undefined) deps.copyWaitMs = wait;
    if (o.timeouts !== undefined) deps.timeouts = o.timeouts;
    if (o.cancelTimeoutMs !== undefined) deps.cancelTimeoutMs = o.cancelTimeoutMs;
    return createOnedriveProvider(config(driveId, driveType), deps);
  };

  const ctl = async (name: string, body: unknown): Promise<number> => {
    const r = await fake.handle(
      new Request(`https://${API_HOST}/${name}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
    );
    await r.body?.cancel();
    return r.status;
  };

  return {
    fake,
    driveId,
    seen,
    sleeps,
    retrySleeps,
    make,
    provider: make(),
    setHook(h: Hook | null) {
      hook = h;
    },
    ctl,
    /** Creates or replaces "/dir/name" out of band (parents created). */
    async mutate(path: string, bytes: Uint8Array | null, extra: Record<string, unknown> = {}) {
      const body: Record<string, unknown> = { path, ...extra };
      if (bytes !== null) body.bytes = b64(bytes);
      expect(await ctl("__mutate", body)).toBe(204);
    },
    async fault(spec: Record<string, unknown>) {
      expect(await ctl("__fault", spec)).toBe(204);
    },
    async dump(prefix = ""): Promise<Dump> {
      const r = await fake.handle(new Request(`https://${API_HOST}/__dump?prefix=${encodeURIComponent(prefix)}`));
      return (await r.json()) as Dump;
    },
    async pendingUploads(): Promise<number> {
      const r = await fake.handle(new Request(`https://${API_HOST}/__dump`));
      return ((await r.json()) as Dump).sessions.filter((s) => !s.expired).length;
    },
    /** Deletes "/dir/name" through the API (as another client would). */
    async apiDelete(path: string) {
      const r = await fake.handle(
        new Request(`https://${API_HOST}/v1.0/me/drive/root:${path}`, { method: "DELETE", headers: { authorization: "Bearer other" } }),
      );
      await r.body?.cancel();
      expect(r.status).toBe(204);
    },
    /** Polls a copy monitor out of band (as the fake counts polls, this lets a copy land). */
    async pollMonitor(url: string) {
      const r = await fake.handle(new Request(url));
      await r.body?.cancel();
    },
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function put(p: Provider, path: string, bytes: Uint8Array): Promise<void> {
  await p.write(path, streamOf(bytes), bytes.length);
}

/** Holds every request of `h` 5 ms before the fake answers it, counting how many are held at once. */
function holdRequests(h: { setHook(hook: Hook | null): void }) {
  let inFlight = 0;
  let peak = 0;
  h.setHook(async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await sleep(5);
    } finally {
      inFlight--;
    }
    return null;
  });
  return { peak: () => peak };
}

/**
 * Plan 2026-11-23 Task 1: `n` small files (1 to 64 KiB) written at once on one instance, as a batch
 * step's small lane sends them: `mkdirs(parent)`, then `write(temp)` and `move(temp, final)` on an
 * adapter with atomic moves, else `write(final)`. Three folders: `lane/old` (made beforehand by
 * `other`, with a file in it), `lane/new` and `lane/new/deeper` (both new). Then every file reads
 * back byte for byte, and no folder lists a temp name.
 */
async function smallFilesAtOnce(p: Provider, other: Provider, n: number): Promise<void> {
  await other.mkdirs("lane/old");
  await other.write("lane/old/keep.bin", streamOf(testBytes(10, 9)), 10);
  const dirs = ["lane/old", "lane/new", "lane/new/deeper"];
  const files = Array.from({ length: n }, (_, i) => ({
    path: `${dirs[i % dirs.length]}/f${i}.bin`,
    bytes: testBytes(1024 * (1 + ((i * 37) % 64)), 200 + i),
  }));
  await Promise.all(
    files.map(async ({ path, bytes }) => {
      await p.mkdirs(path.slice(0, path.lastIndexOf("/")));
      if (p.capabilities.atomicMove) {
        const temp = await tempPathFor(path, "0123abcd-small-lane", "5e1ec7ed");
        await p.write(temp, streamOf(bytes), bytes.length);
        await p.move(temp, path);
      } else {
        await p.write(path, streamOf(bytes), bytes.length);
      }
    }),
  );
  for (const { path, bytes } of files) {
    const got = await collect(await p.read(path));
    expect(got.length, path).toBe(bytes.length);
    expect(got.findIndex((b, i) => b !== bytes[i]), path).toBe(-1);
  }
  for (const dir of dirs) {
    const listed = (await p.list(dir)).entries.filter((e) => !e.isDir).map((e) => e.path);
    expect(listed.filter((x) => isTempName(x.slice(x.lastIndexOf("/") + 1))), dir).toEqual([]);
    const mine = files.filter((f) => f.path.slice(0, f.path.lastIndexOf("/")) === dir).map((f) => f.path);
    expect(listed, dir).toEqual(expect.arrayContaining(mine));
  }
}

/** Plan 2026-11-23 Task 1: `n` small files (written one at a time by `writer`) read at once through `p`. */
async function smallReadsAtOnce(p: Provider, writer: Provider, n: number): Promise<void> {
  const files = Array.from({ length: n }, (_, i) => ({
    path: `reads/d${i % 2}/r${i}.bin`,
    bytes: testBytes(1024 * (1 + ((i * 29) % 64)), 300 + i),
  }));
  for (const { path, bytes } of files) {
    await writer.mkdirs(path.slice(0, path.lastIndexOf("/")));
    await writer.write(path, streamOf(bytes), bytes.length);
  }
  const got = await Promise.all(files.map(async ({ path }) => collect(await p.read(path))));
  for (const [i, { path, bytes }] of files.entries()) {
    expect(got[i]!.length, path).toBe(bytes.length);
    expect(got[i]!.findIndex((b, j) => b !== bytes[j]), path).toBe(-1);
  }
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Compare without handing vitest megabytes to diff. */
function expectSame(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.length).toBe(expected.length);
  let first = -1;
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== expected[i]) {
      first = i;
      break;
    }
  }
  expect(first, "index of the first differing byte").toBe(-1);
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

const isMonitor = (url: URL) => url.host === DATA_HOST && url.pathname.startsWith("/__data/monitor/");
const isUpload = (url: URL) => url.host === DATA_HOST && url.pathname.startsWith("/__data/upload/");
const jsonAnswer = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// ------------------------------------------------------------------------------------- contract

for (const driveType of ["personal", "business"] as const) {
  const h = harness({ fake: { driveType } });
  providerContract(`onedrive (${driveType})`, () => h.make(), {
    reset: async () => h.fake.reset(),
    multipart: true,
    copy: true,
    partSize: MiB,
    restrictedNames: true,
    pendingUploads: () => h.pendingUploads(),
  });
}

// ------------------------------------------------------------------------------------- adapter

describe("onedrive adapter", () => {
  it("declares the Graph capabilities; the provider defines no close()", () => {
    const { provider } = harness();
    expect(provider.capabilities).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: false,
      minPartSize: 327_680,
      maxParts: 10_000,
      maxSingleUpload: 5 * 1024 ** 3,
      maxRequestBody: Number.MAX_SAFE_INTEGER,
      maxNameBytes: 255,
      maxPathBytes: 400,
      atomicMove: false,
      backslashInNames: false,
      caseSensitiveNames: false,
      uploadCarryBytes: 327_680,
      secretSession: true,
      restrictedNames: true,
      scanConcurrency: 6,
      // Plan 2026-11-23 Task 5b (R2): reads 6 wide, writes 4.
      smallReads: 6,
      smallWrites: 4,
    });
    expect(ONEDRIVE_CASE_SENSITIVE_NAMES).toBe(false);
    expect(ONEDRIVE_ALIGN).toBe(327_680);
    expect(SIMPLE_UPLOAD_MAX).toBe(4 * MiB);
    expect(provider.close).toBeUndefined();
  });

  it("is not capped per request: it sends 10 MiB fragments or a simple upload of 4 MiB, under Cloudflare's limit (plan 2026-11-22, R12)", () => {
    expect(harness().provider.capabilities.maxRequestBody).toBe(Number.MAX_SAFE_INTEGER);
    expect(ONEDRIVE_ALIGN * DEFAULT_FRAGMENT_UNITS).toBe(10 * MiB);
    expect(ONEDRIVE_ALIGN * DEFAULT_FRAGMENT_UNITS).toBeLessThanOrEqual(MAX_REQUEST_BODY);
    expect(SIMPLE_UPLOAD_MAX).toBeLessThanOrEqual(MAX_REQUEST_BODY);
  });

  it("the bearer token goes only to graph.microsoft.com: upload, download and monitor requests carry no Authorization", async () => {
    const h = harness();
    const p = h.provider;
    const big = testBytes(SIMPLE_UPLOAD_MAX + 1, 3);
    await put(p, "auth/big.bin", big); // an upload session
    expectSame(await collect(await p.read("auth/big.bin", { start: 10, end: 20 })), big.subarray(10, 20));
    await p.copy("auth/big.bin", "auth/copy.bin"); // a copy monitor
    const size = MiB + 16;
    const s = await p.beginUpload("auth/mp.bin", { partSize: size, totalSize: 2 * size });
    const r1 = await p.uploadPart(s, 1, streamOf(testBytes(size, 1)), size);
    const r2 = await p.uploadPart(s, 2, streamOf(testBytes(size, 2)), size, r1.carry);
    await p.finishUpload(s, [r1, r2], r2.carry);
    await p.abortUpload(await p.beginUpload("auth/aborted.bin", { partSize: size, totalSize: 2 * size }));

    const kinds = new Set(h.seen.filter((r) => r.url.host === DATA_HOST).map((r) => r.url.pathname.split("/")[2]));
    expect([...kinds].sort()).toEqual(["download", "monitor", "upload"]);
    for (const r of h.seen) {
      expect(r.url.protocol).toBe("https:");
      expect(r.redirect).toBe("manual");
      expect([API_HOST, DATA_HOST]).toContain(r.url.host);
      if (r.url.host === API_HOST) {
        expect(r.auth).toBe(`Bearer ${TOKEN}`);
        expect(r.url.pathname.startsWith(`/v1.0/drives/${encodeURIComponent(h.driveId)}`)).toBe(true);
      } else {
        expect(r.auth).toBeNull();
      }
      expect(r.status).not.toBe(401);
      // No GET or HEAD through Cloudflare's cache, the data host's too (bug 2026-11-30); no cache
      // mode on the others (review 2026-12-01, I1).
      expect(r.cache, `${r.method} ${r.url.href}`).toBe(r.method === "GET" || r.method === "HEAD" ? "no-store" : undefined);
    }
  });

  it("a 401 refreshes once and retries; a second 401 → AuthExpired", async () => {
    let current = "stale-token";
    const rejected: string[] = [];
    const tokens: AccessTokens = {
      get: async () => current,
      reject: (t) => {
        rejected.push(t);
        current = "fresh-token";
      },
    };
    const h = harness({ fake: { isLive: (t) => t === "fresh-token" }, tokens });
    await h.mutate("/tok/f.txt", testBytes(3));
    expect((await h.provider.stat("tok/f.txt"))?.size).toBe(3);
    expect(rejected).toEqual(["stale-token"]);
    expect(h.seen.map((r) => r.auth)).toEqual(["Bearer stale-token", "Bearer fresh-token"]);

    const dead = harness({ fake: { isLive: () => false } });
    const e = await caught(dead.provider.stat("tok/f.txt"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect(dead.seen).toHaveLength(2); // the first try and one retry, nothing more
  });

  it("the list cursor is a skip token; a cursor that is a URL is never fetched", async () => {
    const h = harness({ fake: { maxPageSize: 2 } });
    for (const n of ["a", "b", "c", "d", "e"]) await h.mutate(`/pages/${n}.txt`, testBytes(1));
    const paths: string[] = [];
    const cursors: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.provider.list("pages", cursor);
      paths.push(...page.entries.map((e) => e.path));
      cursor = page.cursor;
      if (cursor !== undefined) cursors.push(cursor);
    } while (cursor !== undefined);
    expect(paths).toEqual(["pages/a.txt", "pages/b.txt", "pages/c.txt", "pages/d.txt", "pages/e.txt"]);
    expect(cursors).toHaveLength(2);
    for (const c of cursors) {
      expect(c).not.toContain("://");
      expect(c).not.toContain(API_HOST);
    }
    const lists = h.seen.filter((r) => r.url.pathname.endsWith("/children"));
    expect(lists).toHaveLength(3);
    for (const r of lists) {
      // Every page is asked for on the fixed origin, by the folder's path (never the next link's URL).
      expect(r.url.host).toBe(API_HOST);
      expect(decodeURIComponent(r.url.pathname)).toBe(`/v1.0/drives/${h.driveId}/root:/pages:/children`);
    }
    expect(lists[0]!.url.searchParams.get("$skiptoken")).toBeNull();
    expect(lists[1]!.url.searchParams.get("$skiptoken")).toBe(cursors[0]);
    expect(lists[2]!.url.searchParams.get("$skiptoken")).toBe(cursors[1]);

    const before = h.seen.length;
    const e = await caught(h.provider.list("pages", "https://evil.example/steal?$skiptoken=x"));
    expect(e).toBeInstanceOf(Fatal);
    expect(h.seen.length).toBe(before); // nothing sent anywhere

    // A next link that spells the parameter "$skipToken" gives the same cursor (its value only).
    h.setHook(async (req, url) => {
      if (!url.pathname.endsWith("/children")) return null;
      const body = (await (await h.fake.handle(req)).json()) as Record<string, unknown>;
      const next = body["@odata.nextLink"];
      if (typeof next === "string") body["@odata.nextLink"] = next.replace("$skiptoken=", "$skipToken=");
      return jsonAnswer(body);
    });
    const first = await h.provider.list("pages");
    expect(first.cursor).toBe(cursors[0]);
    const second = await h.provider.list("pages", first.cursor);
    expect(second.entries.map((x) => x.path)).toEqual(["pages/c.txt", "pages/d.txt"]);
  });

  it("lists several folders at once: the same pages as one at a time (scan-parallel, R2)", async () => {
    const h = harness({ fake: { maxPageSize: 2 } });
    const dirs = Array.from({ length: 8 }, (_, i) => `par/f${i}`);
    for (const [i, dir] of dirs.entries()) {
      await h.mutate(`/${dir}/a.txt`, testBytes(i + 1, i));
      await h.mutate(`/${dir}/b.txt`, testBytes(i + 2, i + 10));
      // f5: three files, so two pages of at most 2; f2 also holds a folder (two pages too).
      if (i === 5) await h.mutate(`/${dir}/c.txt`, testBytes(3, 99));
      if (i === 2) await h.mutate(`/${dir}/sub/z.txt`, testBytes(3, 98));
    }
    /** Every page of `dir`, the cursor followed. */
    const pages = async (p: Provider, dir: string) => {
      const out: ListPage[] = [];
      let cursor: string | undefined;
      do {
        const page = await p.list(dir, cursor);
        out.push(page);
        cursor = page.cursor;
      } while (cursor !== undefined);
      return out;
    };
    // Each children request waits a few ms before the fake answers, so the lists of one instance
    // are in flight together.
    let inFlight = 0;
    let peak = 0;
    h.setHook(async (_req, url) => {
      if (!url.pathname.endsWith("/children")) return null;
      inFlight++;
      peak = Math.max(peak, inFlight);
      await sleep(5);
      inFlight--;
      return null;
    });
    const shared = h.make();
    const together = await Promise.all(dirs.map((d) => pages(shared, d)));
    h.setHook(null);
    expect(peak).toBeGreaterThan(1); // the lists did run at the same time

    const alone: ListPage[][] = [];
    for (const d of dirs) alone.push(await pages(h.make(), d));
    expect(alone.map((p) => p.length)).toEqual([1, 1, 2, 1, 1, 2, 1, 1]);
    expect(alone[2]!.flatMap((p) => p.entries).find((e) => e.path === "par/f2/sub")?.isDir).toBe(true);
    expect(together).toEqual(alone);
  });

  it("writes smallWrites (4) small files at once: the same bytes as one at a time, each new folder created once (plan 2026-11-23, Task 1)", async () => {
    const h = harness();
    const p = h.make();
    expect(p.capabilities.smallWrites).toBe(4);
    const other = h.make();
    await other.mkdirs("lane/old");
    const before = h.seen.length;
    const held = holdRequests(h);
    await smallFilesAtOnce(p, other, p.capabilities.smallWrites);
    expect(held.peak()).toBeGreaterThan(1); // the files did run at the same time
    // lane/new and lane/new/deeper: one folder create each, though two files start in lane/new's tree at once.
    const creates = h.seen.slice(before).filter((r) => r.method === "POST" && r.url.pathname.endsWith("/children"));
    expect(creates).toHaveLength(2);
    expect((await h.dump("/lane")).items.filter((i) => i.kind === "folder").map((i) => i.path).sort()).toEqual([
      "/lane",
      "/lane/new",
      "/lane/new/deeper",
      "/lane/old",
    ]);
  });

  it("reads smallReads (6) small files at once: each the bytes written (plan 2026-11-23, Task 1; 6 since Task 5b)", async () => {
    const h = harness();
    const p = h.make();
    expect(p.capabilities.smallReads).toBe(6);
    const writer = h.make();
    const held = holdRequests(h);
    await smallReadsAtOnce(p, writer, p.capabilities.smallReads);
    expect(held.peak()).toBeGreaterThan(1);
  });

  it("a download URL or upload URL that is not https is Fatal and not fetched", async () => {
    const h = harness();
    await h.mutate("/plain/f.bin", testBytes(10));
    h.setHook(async (req, url) => {
      if (url.host !== API_HOST) return null;
      if (req.method === "GET" && url.pathname.endsWith("/content")) {
        const real = await h.fake.handle(req);
        const loc = real.headers.get("location") ?? "";
        return new Response(null, { status: 302, headers: { location: loc.replace(`https://${DATA_HOST}`, "http://data.example.com") } });
      }
      if (url.pathname.endsWith("/createUploadSession")) {
        const real = (await (await h.fake.handle(req)).json()) as { uploadUrl: string };
        return jsonAnswer({ ...real, uploadUrl: real.uploadUrl.replace(`https://${DATA_HOST}`, "http://data.example.com") });
      }
      return null;
    });
    expect(await caught(h.provider.read("plain/f.bin"))).toBeInstanceOf(Fatal);
    expect(await caught(put(h.provider, "plain/big.bin", testBytes(SIMPLE_UPLOAD_MAX + 1)))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.beginUpload("plain/mp.bin", { partSize: MiB, totalSize: 2 * MiB }))).toBeInstanceOf(Fatal);
    // A persisted session whose URL is not https (a tampered or stale value) is refused too.
    const stub: UploadSession = {
      kind: "onedrive",
      path: "plain/x.bin",
      url: "http://data.example.com/__data/upload/abc",
      total: 2 * ONEDRIVE_ALIGN,
      partSize: ONEDRIVE_ALIGN,
    };
    expect(await caught(h.provider.uploadPart(stub, 1, streamOf(testBytes(ONEDRIVE_ALIGN)), ONEDRIVE_ALIGN))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.finishUpload(stub, [], testBytes(5)))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.abortUpload(stub))).toBeInstanceOf(Fatal);
    expect(h.seen.some((r) => r.url.host !== API_HOST && r.url.host !== DATA_HOST)).toBe(false);
    expect(h.seen.some((r) => r.url.protocol !== "https:")).toBe(false);
  });

  it("validator is quickxor:<b64> whenever quickXorHash is present (personal and business), sha256:<hex> only without it, null without hashes; listing and stat agree", async () => {
    const bytes = testBytes(1000, 9);
    const quickxor = `quickxor:${quickXorBase64(bytes)}`;
    const sha256 = `sha256:${await sha256Hex(bytes)}`;
    const cases: { fake: FakeGraphOptions; expected: string | null }[] = [
      { fake: { driveType: "personal" }, expected: quickxor }, // reports quickXorHash and sha256Hash
      { fake: { driveType: "business" }, expected: quickxor },
      { fake: { driveType: "personal", hashes: "sha256-only" }, expected: sha256 },
      { fake: { driveType: "personal", hashes: "none" }, expected: null },
    ];
    for (const c of cases) {
      const h = harness({ fake: c.fake });
      await h.mutate("/v/f.bin", bytes);
      const page = await h.provider.list("v");
      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]!.validator).toBe(c.expected);
      expect((await h.provider.stat("v/f.bin"))?.validator).toBe(c.expected);
    }
    expect(sha256).toBe(sha256.toLowerCase());
  });

  it("read follows the 302 of …/content without Authorization and never asks for @microsoft.graph.downloadUrl", async () => {
    const h = harness();
    const bytes = testBytes(5000, 4);
    await h.mutate("/r/f.bin", bytes);
    expectSame(await collect(await h.provider.read("r/f.bin", { start: 100, end: 4000 })), bytes.subarray(100, 4000));
    const content = h.seen.filter((r) => r.url.pathname.endsWith("/content"));
    expect(content).toHaveLength(1);
    expect(content[0]!.url.host).toBe(API_HOST);
    expect(content[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(content[0]!.status).toBe(302);
    const downloads = h.seen.filter((r) => r.url.host === DATA_HOST);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.auth).toBeNull();
    expect(downloads[0]!.range).toBe("bytes=100-3999");
    for (const r of h.seen) expect(decodeURIComponent(r.url.search)).not.toContain("downloadUrl");

    // A download URL that ignores Range (200 with the whole body) is cut to the range.
    await h.fault({ method: "GET", pathPrefix: "/__data/download/r/f.bin", status: 200, count: 1 });
    expectSame(await collect(await h.provider.read("r/f.bin", { start: 4990, end: 5000 })), bytes.subarray(4990));
    // A whole read, and an empty range (nothing to fetch).
    expectSame(await collect(await h.provider.read("r/f.bin")), bytes);
    expectSame(await collect(await h.provider.read("r/f.bin", { start: 7, end: 7 })), new Uint8Array(0));

    // A 206 whose Content-Range ends elsewhere than asked is refused.
    h.setHook(async (req, url) => {
      if (url.host !== DATA_HOST) return null;
      const real = await h.fake.handle(req);
      const headers = new Headers(real.headers);
      headers.set("content-range", (real.headers.get("content-range") ?? "").replace(/-(\d+)\//, (_m, b: string) => `-${Number(b) + 1}/`));
      return new Response(real.body, { status: real.status, headers });
    });
    expect(await caught(h.provider.read("r/f.bin", { start: 0, end: 100 }))).toBeInstanceOf(Fatal);
    h.setHook(null);
  });

  it("an expired download URL is asked for again", async () => {
    const h = harness();
    const bytes = testBytes(300, 12);
    await h.mutate("/dl/f.bin", bytes);
    await h.fault({ method: "GET", pathPrefix: "/__data/download/dl/f.bin", status: 401, count: 1 });
    expectSame(await collect(await h.provider.read("dl/f.bin")), bytes);
    expect(h.seen.filter((r) => r.url.pathname.endsWith("/content"))).toHaveLength(2);
  });

  it("read with ifMatch of a replaced file → PreconditionFailed, before any download", async () => {
    const h = harness();
    await h.mutate("/im/f.bin", testBytes(100, 1));
    const st = await h.provider.stat("im/f.bin");
    expect(st?.validator).toMatch(/^quickxor:/);
    expectSame(await collect(await h.provider.read("im/f.bin", undefined, { ifMatch: st!.validator! })), testBytes(100, 1));
    await h.mutate("/im/f.bin", testBytes(100, 2));
    const from = h.seen.length;
    const e = await caught(h.provider.read("im/f.bin", { start: 0, end: 10 }, { ifMatch: st!.validator! }));
    expect(e).toBeInstanceOf(PreconditionFailed);
    expect(h.seen.slice(from).some((r) => r.url.pathname.endsWith("/content") || r.url.host === DATA_HOST)).toBe(false);
    expect(await caught(h.provider.read("im/missing.bin", undefined, { ifMatch: st!.validator! }))).toBeInstanceOf(NotFound);
  });

  it("a copy retried after 'still running' whose first copy landed meanwhile is taken as done; a target of another size is replaced", async () => {
    const src = testBytes(3000, 11);

    // 1. The first copy outlasts copyWaitMs, then lands; the retry finds the target already holding
    // the source's size and validator and starts no second copy.
    const a = harness({ fake: { copyPolls: 4 }, copyWaitMs: 1000 });
    await a.mutate("/cp/src.bin", src);
    const slow = await caught(a.provider.copy("cp/src.bin", "cp/dst.bin"));
    expect(slow).toBeInstanceOf(Transient);
    const first = (await a.dump()).copies[0]!;
    for (let i = 0; i < 4 && (await a.dump()).copies[0]!.status === "inProgress"; i++) await a.pollMonitor(first.monitorUrl);
    expect((await a.dump()).copies[0]!.status).toBe("completed");
    await a.make({ copyWaitMs: 60_000 }).copy("cp/src.bin", "cp/dst.bin");
    expect((await a.dump()).copies).toHaveLength(1);
    expectSame(await collect(await a.provider.read("cp/dst.bin")), src);

    // 2. The retry starts while the first copy still runs; the first lands during the retry's
    // polling, so the retry's own copy fails nameAlreadyExists: the target has the source's size,
    // so the copy is done.
    const b = harness({ fake: { copyPolls: 3 }, copyWaitMs: 1000 });
    await b.mutate("/cp/src.bin", src);
    expect(await caught(b.provider.copy("cp/src.bin", "cp/dst.bin"))).toBeInstanceOf(Transient);
    const firstB = (await b.dump()).copies[0]!.monitorUrl;
    b.setHook(async (req, url) => {
      if (isMonitor(url) && req.url !== firstB) {
        b.setHook(null);
        await b.pollMonitor(firstB); // the first copy lands now
      }
      return null;
    });
    await b.make({ copyWaitMs: 60_000 }).copy("cp/src.bin", "cp/dst.bin");
    const dumpB = await b.dump();
    expect(dumpB.copies.map((c) => c.status)).toEqual(["completed", "failed"]);
    expect(dumpB.items.filter((i) => i.path.startsWith("/cp/")).map((i) => i.path).sort()).toEqual(["/cp/dst.bin", "/cp/src.bin"]);
    expectSame(await collect(await b.provider.read("cp/dst.bin")), src);

    // 3. Something of another size takes the target name while the copy runs: it is deleted and
    // the copy made once more.
    const c = harness();
    await c.mutate("/cp/src.bin", src);
    c.setHook(async (_req, url) => {
      if (isMonitor(url)) {
        c.setHook(null);
        await c.mutate("/cp/dst.bin", testBytes(10, 99));
      }
      return null;
    });
    await c.provider.copy("cp/src.bin", "cp/dst.bin");
    expect((await c.dump()).copies.map((x) => x.status)).toEqual(["failed", "completed"]);
    expectSame(await collect(await c.provider.read("cp/dst.bin")), src);

    // 4. Something of the same size but another hash takes the target name while the copy runs:
    // it is not taken for the copy (the sizes match, the validators differ) and is replaced.
    const d = harness();
    await d.mutate("/cp/src.bin", src);
    d.setHook(async (_req, url) => {
      if (isMonitor(url)) {
        d.setHook(null);
        await d.mutate("/cp/dst.bin", testBytes(src.length, 98));
      }
      return null;
    });
    await d.provider.copy("cp/src.bin", "cp/dst.bin");
    expect((await d.dump()).copies.map((x) => x.status)).toEqual(["failed", "completed"]);
    expectSame(await collect(await d.provider.read("cp/dst.bin")), src);
  });

  it("write of 0 bytes and of 4 MiB uses PUT content; 4 MiB + 1 uses an upload session with 320 KiB-aligned fragments", async () => {
    const h = harness();
    for (const size of [0, SIMPLE_UPLOAD_MAX]) {
      const from = h.seen.length;
      const data = testBytes(size, 5);
      await put(h.provider, `w/f${size}.bin`, data);
      const reqs = h.seen.slice(from);
      expect(reqs.some((r) => r.url.pathname.endsWith("/createUploadSession"))).toBe(false);
      const puts = reqs.filter((r) => r.method === "PUT");
      expect(puts).toHaveLength(1);
      expect(puts[0]!.url.host).toBe(API_HOST);
      expect(decodeURIComponent(puts[0]!.url.pathname)).toBe(`/v1.0/drives/${h.driveId}/root:/w/f${size}.bin:/content`);
      expect((await h.provider.stat(`w/f${size}.bin`))?.size).toBe(size);
      expectSame(await collect(await h.provider.read(`w/f${size}.bin`)), data);
    }

    const big = testBytes(SIMPLE_UPLOAD_MAX + 1, 6);
    const from = h.seen.length;
    await put(h.provider, "w/big.bin", big);
    const reqs = h.seen.slice(from);
    expect(reqs.filter((r) => r.url.pathname.endsWith("/createUploadSession"))).toHaveLength(1);
    expect(reqs.some((r) => r.method === "PUT" && r.url.host === API_HOST)).toBe(false);
    const frags = reqs.filter((r) => r.method === "PUT" && isUpload(r.url));
    expect(frags.length).toBeGreaterThan(0);
    let next = 0;
    for (const [i, r] of frags.entries()) {
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.contentRange ?? "");
      expect(m).not.toBeNull();
      const [start, end, total] = [Number(m![1]), Number(m![2]), Number(m![3])];
      expect(total).toBe(big.length);
      expect(start).toBe(next);
      if (i < frags.length - 1) expect((end + 1 - start) % ONEDRIVE_ALIGN).toBe(0);
      else expect(end).toBe(big.length - 1);
      next = end + 1;
    }
    expect(await h.pendingUploads()).toBe(0);
    expectSame(await collect(await h.provider.read("w/big.bin")), big);

    // A body that is not the size declared fails SIZE_CHANGED and writes nothing.
    const short = await caught(h.provider.write("w/short.bin", streamOf(testBytes(10)), 11));
    expect(short).toBeInstanceOf(Fatal);
    expect((short as Fatal).message).toBe("source size changed during upload");
    expect(await h.provider.stat("w/short.bin")).toBeNull();
  });

  it("multipart of 3 parts of 1 MiB + 16 replaces the old file only at finishUpload and keeps its item id", async () => {
    const h = harness();
    const old = testBytes(1234, 1);
    await put(h.provider, "mp/f.bin", old);
    const idBefore = (await h.dump()).items.find((i) => i.path === "/mp/f.bin")!.id;
    const size = MiB + 16;
    const parts = [testBytes(size, 2), testBytes(size, 3), testBytes(size, 4)];
    const from = h.seen.length;
    const s = JSON.parse(JSON.stringify(await h.provider.beginUpload("mp/f.bin", { partSize: size, totalSize: 3 * size }))) as UploadSession;
    expect(s).toMatchObject({ kind: "onedrive", path: "mp/f.bin", total: 3 * size, partSize: size });
    const receipts: PartReceipt[] = [];
    let carry: Uint8Array | undefined;
    for (const [i, part] of parts.entries()) {
      const { carry: left, ...receipt } = await h.provider.uploadPart(s, i + 1, streamOf(part), size, carry);
      expect(receipt.partNumber).toBe(i + 1);
      expect(left).toBeDefined();
      expect(left!.length).toBeLessThanOrEqual(ONEDRIVE_ALIGN);
      receipts.push(receipt);
      carry = left!.length > 0 ? left!.slice() : undefined;
      // Nothing has replaced the old file yet.
      expect((await h.provider.stat("mp/f.bin"))?.size).toBe(old.length);
      expectSame(await collect(await h.provider.read("mp/f.bin")), old);
    }
    expect(carry).toBeDefined();
    await h.provider.finishUpload(s, receipts, carry);
    expectSame(await collect(await h.provider.read("mp/f.bin")), joined(parts));
    expect((await h.dump()).items.find((i) => i.path === "/mp/f.bin")!.id).toBe(idBefore);
    expect(await h.pendingUploads()).toBe(0);
    // Every fragment but the last is a whole number of 320 KiB units.
    const frags = h.seen.slice(from).filter((r) => r.method === "PUT" && isUpload(r.url));
    for (const r of frags.slice(0, -1)) {
      const m = /^bytes (\d+)-(\d+)\//.exec(r.contentRange ?? "")!;
      expect((Number(m[2]) + 1 - Number(m[1])) % ONEDRIVE_ALIGN).toBe(0);
    }
    expect(frags[frags.length - 1]!.contentRange).toBe(`bytes ${ONEDRIVE_ALIGN * Math.floor((3 * size - 1) / ONEDRIVE_ALIGN)}-${3 * size - 1}/${3 * size}`);
  });

  it("uploadPart retried after a 416 resumes from nextExpectedRanges", async () => {
    const h = harness();
    const size = MiB + 16;
    const p1 = testBytes(size, 7);
    const p2 = testBytes(size, 8);
    const s = await h.provider.beginUpload("r416/f.bin", { partSize: size, totalSize: 2 * size });
    const r1 = await h.provider.uploadPart(s, 1, streamOf(p1), size);
    // The engine sends part 1 again (its answer was lost). The session's first status answer is
    // stale (read before part 1 landed), so the part goes again from 0: Graph answers 416, and
    // the adapter asks the session again and resumes from its nextExpectedRanges.
    let stale = true;
    h.setHook((req, url) => {
      if (stale && req.method === "GET" && isUpload(url)) {
        stale = false;
        return jsonAnswer({ expirationDateTime: new Date(Date.now() + 3600_000).toISOString(), nextExpectedRanges: [`0-${2 * size - 1}`] });
      }
      return null;
    });
    const from = h.seen.length;
    const again = await h.provider.uploadPart(s, 1, streamOf(p1), size);
    expect(h.seen.slice(from).some((r) => r.status === 416)).toBe(true);
    expect(again.partNumber).toBe(1);
    expectSame(again.carry!, r1.carry!);
    const r2 = await h.provider.uploadPart(s, 2, streamOf(p2), size, again.carry);
    await h.provider.finishUpload(s, [again, r2], r2.carry);
    expectSame(await collect(await h.provider.read("r416/f.bin")), joined([p1, p2]));
  });

  it("an expired session → NotFound; abortUpload of one is success", async () => {
    const h = harness();
    const size = MiB + 16;
    const s = await h.provider.beginUpload("exp/f.bin", { partSize: size, totalSize: 2 * size });
    const r1 = await h.provider.uploadPart(s, 1, streamOf(testBytes(size, 1)), size);
    expect(await h.ctl("__expire-session", { uploadUrl: s["url"] })).toBe(204);
    const e = await caught(h.provider.uploadPart(s, 2, streamOf(testBytes(size, 2)), size, r1.carry));
    expect(e).toBeInstanceOf(NotFound);
    expect((e as Error).message).toBe("onedrive upload session expired");
    expect(await caught(h.provider.finishUpload(s, [r1], r1.carry))).toBeInstanceOf(NotFound);
    await expect(h.provider.abortUpload(s)).resolves.toBeUndefined();
    expect(await h.provider.stat("exp/f.bin")).toBeNull();
    // The clear stub of a secret session (kind and path only) is nothing to abort: no request.
    const from = h.seen.length;
    await h.provider.abortUpload({ kind: "onedrive", path: "exp/f.bin" });
    expect(h.seen.length).toBe(from);
  });

  it("a lost commit answer: finishUpload sent again finds the session gone → NotFound, the new file in place", async () => {
    const h = harness();
    const size = MiB + 16;
    const s = await h.provider.beginUpload("lost/f.bin", { partSize: size, totalSize: 2 * size });
    const r1 = await h.provider.uploadPart(s, 1, streamOf(testBytes(size, 1)), size);
    const r2 = await h.provider.uploadPart(s, 2, streamOf(testBytes(size, 2)), size, r1.carry);
    let lose = true;
    h.setHook(async (req, url) => {
      if (lose && req.method === "PUT" && isUpload(url)) {
        lose = false;
        await (await h.fake.handle(req)).body?.cancel(); // the commit lands, its answer is lost
        throw new TypeError("network connection lost");
      }
      return null;
    });
    expect(await caught(h.provider.finishUpload(s, [r1, r2], r2.carry))).toBeInstanceOf(NotFound);
    expectSame(await collect(await h.provider.read("lost/f.bin")), joined([testBytes(size, 1), testBytes(size, 2)]));
  });

  it("copy deletes an existing target, polls the monitor and returns when completed; a failed copy is Fatal; a slow one is Transient after copyWaitMs", async () => {
    const src = testBytes(300, 5);
    for (const monitorStatus of ["202", "200", "303-on-complete"] as const) {
      const h = harness({ fake: { monitorStatus } });
      await h.mutate("/c/src.bin", src);
      await h.mutate("/c/dst.bin", testBytes(10, 6));
      await h.provider.copy("c/src.bin", "c/dst.bin");
      expectSame(await collect(await h.provider.read("c/dst.bin")), src);
      expectSame(await collect(await h.provider.read("c/src.bin")), src);
      expect(h.seen.filter((r) => r.method === "DELETE")).toHaveLength(1);
      const monitors = h.seen.filter((r) => isMonitor(r.url));
      expect(monitors).toHaveLength(2); // the fake lands the copy at the second poll
      for (const m of monitors) expect(m.auth).toBeNull();
      expect(h.sleeps).toEqual([1000]);
      // The 303's Location (the new item's API URL) is never requested: the target is checked by path.
      expect(h.seen.some((r) => r.method === "GET" && r.url.host === API_HOST && r.url.pathname.includes("/items/"))).toBe(false);
    }

    // 303: any file at the target is the copy, whatever size it reports (Business may report Office
    // files at another size): no size comparison, no loop.
    const o = harness({ fake: { monitorStatus: "303-on-complete" } });
    await o.mutate("/c/src.bin", src);
    o.setHook(async (req, url) => {
      if (!isMonitor(url)) return null;
      const res = await o.fake.handle(req);
      if (res.status === 303) await o.mutate("/c/dst.bin", testBytes(src.length + 7, 1));
      return res;
    });
    await o.provider.copy("c/src.bin", "c/dst.bin");
    expect(o.seen.filter((r) => isMonitor(r.url))).toHaveLength(2);

    // Failed: the source disappears while the copy runs.
    const f = harness();
    await f.mutate("/c/src.bin", testBytes(50));
    f.setHook(async (_req, url) => {
      if (isMonitor(url)) {
        f.setHook(null);
        await f.apiDelete("/c/src.bin");
      }
      return null;
    });
    const failed = await caught(f.provider.copy("c/src.bin", "c/dst.bin"));
    expect(failed).toBeInstanceOf(Fatal);
    expect((failed as Fatal).code).toBe("itemNotFound");

    // Slow: still running after copyWaitMs of one-second polls.
    const s = harness({ fake: { copyPolls: 100 }, copyWaitMs: 3000 });
    await s.mutate("/c/src.bin", src);
    const slow = await caught(s.provider.copy("c/src.bin", "c/dst.bin"));
    expect(slow).toBeInstanceOf(Transient);
    expect((slow as Error).message).toBe("onedrive copy is still running");
    expect(s.sleeps).toEqual([1000, 1000, 1000]);
    expect(s.seen.filter((r) => isMonitor(r.url))).toHaveLength(4);
  });

  it("move onto an existing name replaces it", async () => {
    const h = harness();
    const a = testBytes(300, 3);
    await put(h.provider, "mv/a.bin", a);
    await put(h.provider, "mv/b.bin", testBytes(10, 4));
    await h.provider.move("mv/a.bin", "mv/b.bin");
    expect(await h.provider.stat("mv/a.bin")).toBeNull();
    expectSame(await collect(await h.provider.read("mv/b.bin")), a);
    expect(h.seen.filter((r) => r.method === "PATCH").map((r) => r.status)).toEqual([409, 200]);
    // Into another folder (created as needed).
    await h.provider.move("mv/b.bin", "mv/sub/c.bin");
    expect(await h.provider.stat("mv/b.bin")).toBeNull();
    expectSame(await collect(await h.provider.read("mv/sub/c.bin")), a);
    expect(await caught(h.provider.move("mv/missing.bin", "mv/x.bin"))).toBeInstanceOf(NotFound);
  });

  it("a 423 is a Transient with the code resourceLocked whatever Graph names, or none: after the retries it reads LOCKED_AT_STORAGE (final review, A5)", async () => {
    const op = "onedrive test";
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 423, headers: { "content-type": "application/json", "retry-after": "2" } });
    const cases: [string, Response][] = [
      ["resourceLocked", json({ error: { code: "resourceLocked", message: "about /Private/name.txt" } })],
      ["no code", json({ error: { message: "about /Private/name.txt" } })],
      ["another code", json({ error: { code: "notAllowed", message: "about /Private/name.txt" } })],
      ["an empty body", new Response(null, { status: 423 })],
      ["a body that is not JSON", new Response("locked: /Private/name.txt", { status: 423 })],
    ];
    for (const [what, res] of cases) {
      const e = await classifyGraph(res, op);
      expect(e, what).toBeInstanceOf(Transient);
      expect(e!.status, what).toBe(423);
      expect(e!.code, what).toBe("resourceLocked");
      expect(e!.message, what).not.toContain("Private");
      // The step persists the code of a temporary error that outlasted its retries (Task 5).
      expect(persistedItemError(e!.code!), what).toBe(LOCKED_AT_STORAGE);
    }
  });

  it("429 with Retry-After → RateLimited with that delay; 507 → Fatal(quota); 403 accessDenied → Fatal, not AuthExpired", async () => {
    const graphError = (status: number, code: string, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ error: { code, message: "about /Private/name.txt", innerError: { "request-id": "x" } } }), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
    const op = "onedrive test";
    const r429 = await classifyGraph(graphError(429, "activityLimitReached", { "retry-after": "7" }), op);
    expect(r429).toBeInstanceOf(RateLimited);
    expect(r429!.retryAfterMs).toBe(7000);
    const r507 = await classifyGraph(graphError(507, "quotaLimitReached"), op);
    expect(r507).toBeInstanceOf(Fatal);
    expect(r507!.code).toBe("quota");
    const r403 = await classifyGraph(graphError(403, "accessDenied"), op);
    expect(r403).toBeInstanceOf(Fatal);
    expect(r403).not.toBeInstanceOf(AuthExpired);
    expect(r403!.code).toBe("accessDenied");
    expect(r403!.message).toBe("onedrive test failed: HTTP 403 (accessDenied)");
    const r503 = await classifyGraph(graphError(503, "serviceNotAvailable", { "retry-after": "2" }), op);
    expect(r503).toBeInstanceOf(Transient);
    expect(r503!.retryAfterMs).toBe(2000);
    const r509 = await classifyGraph(graphError(509, "bandwidthLimitExceeded", { "retry-after": "3" }), op);
    expect(r509).toBeInstanceOf(RateLimited);
    expect(r509!.retryAfterMs).toBe(3000);
    expect(await classifyGraph(graphError(404, "itemNotFound"), op)).toBeInstanceOf(NotFound);
    expect(await classifyGraph(graphError(401, "InvalidAuthenticationToken"), op)).toBeInstanceOf(AuthExpired);
    expect(await classifyGraph(graphError(500, "generalException"), op)).toBeInstanceOf(Transient);
    expect(await classifyGraph(new Response(null, { status: 302, headers: { location: "https://x.example/" } }), op)).toBeInstanceOf(Fatal);
    expect(await classifyGraph(graphError(409, "nameAlreadyExists"), op)).toBeInstanceOf(Fatal);
    expect(await classifyGraph(new Response("{}", { status: 200 }), op)).toBeNull();
    for (const e of [r429, r507, r403, r503, r509]) expect(e!.message).not.toContain("Private");

    // Through the adapter: a 429 is retried after its Retry-After.
    const h = harness();
    await h.mutate("/rl/f.txt", testBytes(3));
    await h.fault({ method: "GET", pathPrefix: `/v1.0/drives/${h.driveId}/root:/rl/f.txt:`, status: 429, count: 1, retryAfter: 7 });
    expect((await h.provider.stat("rl/f.txt"))?.size).toBe(3);
    expect(h.retrySleeps).toEqual([7000]);

    // With one attempt, each surfaces as it is.
    const one = harness({ attempts: 1 });
    await one.mutate("/rl/f.txt", testBytes(3));
    await one.fault({ method: "GET", pathPrefix: `/v1.0/drives/${one.driveId}/root:/rl/f.txt:`, status: 429, count: 1, retryAfter: 7 });
    const limited = await caught(one.provider.stat("rl/f.txt"));
    expect(limited).toBeInstanceOf(RateLimited);
    expect((limited as RateLimited).retryAfterMs).toBe(7000);
    await one.fault({ method: "PUT", pathPrefix: `/v1.0/drives/${one.driveId}/root:/rl/full.txt:/content`, status: 507, count: 1 });
    const full = await caught(put(one.provider, "rl/full.txt", testBytes(5)));
    expect(full).toBeInstanceOf(Fatal);
    expect((full as Fatal).code).toBe("quota");
    await one.fault({ method: "GET", pathPrefix: `/v1.0/drives/${one.driveId}/root:/rl/f.txt:`, status: 403, count: 1 });
    const denied = await caught(one.provider.stat("rl/f.txt"));
    expect(denied).toBeInstanceOf(Fatal);
    expect(denied).not.toBeInstanceOf(AuthExpired);
    expect((denied as Fatal).code).toBe("accessDenied");
  });

  it("'A.txt' is found when 'a.txt' is asked for, and the entry's path is the one asked for", async () => {
    const h = harness();
    await h.mutate("/case/A.txt", testBytes(4, 2));
    const st = await h.provider.stat("case/a.txt");
    expect(st).toMatchObject({ path: "case/a.txt", size: 4, isDir: false });
    expectSame(await collect(await h.provider.read("case/a.txt")), testBytes(4, 2));
    expect((await h.provider.stat("CASE"))).toMatchObject({ path: "CASE", isDir: true, size: 0, validator: null });
    // The listing keeps the server's spelling.
    expect((await h.provider.list("case")).entries.map((e) => e.path)).toEqual(["case/A.txt"]);
  });

  it("(final review B I-1) a write onto a name differing only in case is Fatal name_case_conflict and sends nothing; the exact name replaces", async () => {
    const h = harness();
    const first = testBytes(300, 21);
    await put(h.provider, "cc/Report.txt", first);
    const sent = (from: number) =>
      h.seen.slice(from).filter((r) => (r.method === "PUT" && r.url.host === API_HOST) || r.url.pathname.endsWith("/createUploadSession") || isUpload(r.url));
    const from = h.seen.length;
    const conflicts: unknown[] = [
      await caught(put(h.provider, "cc/report.txt", testBytes(200, 22))), // simple PUT
      await caught(put(h.provider, "cc/REPORT.TXT", testBytes(SIMPLE_UPLOAD_MAX + 1, 23))), // whole file, upload session
      await caught(h.provider.beginUpload("cc/report.TXT", { partSize: MiB, totalSize: 2 * MiB })), // multipart
    ];
    for (const e of conflicts) {
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("name_case_conflict");
      expect((e as Fatal).message).toContain("differs only in upper/lower case");
      expect((e as Fatal).message).not.toMatch(/report|cc\//i);
      // (final wave, Task 6) what to do: the catalogue's own sentence closes the message.
      expect((e as Fatal).message.endsWith(` ${NAME_CASE_CONFLICT_HELP}`)).toBe(true);
    }
    expect(sent(from)).toEqual([]);
    expect(await h.pendingUploads()).toBe(0);
    expectSame(await collect(await h.provider.read("cc/Report.txt")), first);
    expect((await h.dump("/cc")).items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual(["/cc/Report.txt"]);

    // The exact name replaces as before: simple PUT, whole-file session, multipart.
    const second = testBytes(250, 24);
    await put(h.provider, "cc/Report.txt", second);
    expectSame(await collect(await h.provider.read("cc/Report.txt")), second);
    const third = testBytes(SIMPLE_UPLOAD_MAX + 5, 25);
    await put(h.provider, "cc/Report.txt", third);
    expectSame(await collect(await h.provider.read("cc/Report.txt")), third);
    const s = await h.provider.beginUpload("cc/Report.txt", { partSize: MiB, totalSize: MiB });
    const fourth = testBytes(MiB, 26);
    const r = await h.provider.uploadPart(s, 1, streamOf(fourth), MiB);
    await h.provider.finishUpload(s, [r], r.carry);
    expectSame(await collect(await h.provider.read("cc/Report.txt")), fourth);
    expect((await h.dump("/cc")).items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual(["/cc/Report.txt"]);
  });

  it("(I-1) a case variant committed by another write meanwhile is not replaced: the 409 of a `fail` write becomes name_case_conflict", async () => {
    // Simple PUT: the variant lands between the check and the PUT.
    const h = harness();
    const theirs = testBytes(40, 31);
    h.setHook(async (req, url) => {
      if (req.method === "PUT" && url.host === API_HOST && url.pathname.endsWith("/content")) {
        h.setHook(null);
        expect(url.searchParams.get("@microsoft.graph.conflictBehavior")).toBe("fail");
        await h.mutate("/race/Notes.txt", theirs);
      }
      return null;
    });
    const e = await caught(put(h.provider, "race/notes.txt", testBytes(50, 32)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("name_case_conflict");
    expectSame(await collect(await h.provider.read("race/Notes.txt")), theirs);

    // Multipart: nothing there at beginUpload (a `fail` session); the variant lands before the commit.
    const m = harness();
    const s = await m.provider.beginUpload("race/big.bin", { partSize: MiB, totalSize: MiB });
    const r = await m.provider.uploadPart(s, 1, streamOf(testBytes(MiB, 33)), MiB);
    await m.mutate("/race/BIG.bin", theirs);
    const f = await caught(m.provider.finishUpload(s, [r], r.carry));
    expect(f).toBeInstanceOf(Fatal);
    expect((f as Fatal).code).toBe("name_case_conflict");
    expectSame(await collect(await m.provider.read("race/BIG.bin")), theirs);

    // A `fail` PUT whose answer was lost (it landed): the exact name is there, so it is replaced.
    const l = harness();
    const mine = testBytes(60, 34);
    let lose = true;
    l.setHook(async (req, url) => {
      if (lose && req.method === "PUT" && url.host === API_HOST) {
        lose = false;
        await (await l.fake.handle(req)).body?.cancel();
        throw new TypeError("network connection lost");
      }
      return null;
    });
    await put(l.provider, "race/mine.txt", mine);
    expectSame(await collect(await l.provider.read("race/mine.txt")), mine);
    expect(l.seen.filter((x) => x.method === "PUT").map((x) => x.url.searchParams.get("@microsoft.graph.conflictBehavior"))).toEqual([
      "fail",
      "fail",
      "replace",
    ]);
  });

  it("(I-1) a name stored in another Unicode normalization than sent is not a clash", async () => {
    const h = harness();
    // Graph answers the check with the composed form of the decomposed name asked for.
    h.setHook((req, url) => {
      if (req.method === "GET" && url.host === API_HOST && url.searchParams.get("$select") === NAME_SELECT) {
        return jsonAnswer({ id: "ITEM1", name: "caf\u00e9.txt", parentReference: { path: "/drive/root:/nf" }, file: {} });
      }
      return null;
    });
    await put(h.provider, "nf/cafe\u0301.txt", testBytes(10, 41));
    expect(h.seen.filter((r) => r.method === "PUT").map((r) => r.url.searchParams.get("@microsoft.graph.conflictBehavior"))).toEqual(["replace"]);
  });

  it("(I-1, folders) a path whose folder differs only in case is refused, new file or replacement; the exact path replaces; the check spans every folder from the drive's root", async () => {
    const h = harness();
    const first = testBytes(120, 71);
    await put(h.provider, "fc/Docs/a.txt", first);
    const from = h.seen.length;
    const refused: unknown[] = [
      await caught(put(h.provider, "fc/docs/a.txt", testBytes(130, 72))), // resolves to the existing Docs/a.txt
      await caught(put(h.provider, "fc/DOCS/a.txt", testBytes(SIMPLE_UPLOAD_MAX + 1, 73))), // whole-file session
      await caught(h.provider.beginUpload("fc/docs/a.txt", { partSize: MiB, totalSize: 2 * MiB })), // multipart
      // A new file under the folder of another case would land in Docs/ as Docs/b.txt, which a
      // source file Docs/b.txt would later replace as its own: refused too.
      await caught(put(h.provider, "fc/docs/b.txt", testBytes(10, 74))),
      await caught(h.provider.beginUpload("fc/docs/c.bin", { partSize: MiB, totalSize: 2 * MiB })),
      // A folder far above the file (the job's folder in another case) counts the same.
      await caught(put(h.provider, "FC/Docs/a.txt", testBytes(10, 75))),
    ];
    for (const e of refused) {
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("name_case_conflict");
      expect((e as Fatal).message).toContain("path differs only in upper/lower case");
    }
    expect(
      h.seen.slice(from).filter((r) => (r.method === "PUT" && r.url.host === API_HOST) || r.url.pathname.endsWith("/createUploadSession") || isUpload(r.url)),
    ).toEqual([]);
    expectSame(await collect(await h.provider.read("fc/Docs/a.txt")), first);
    expect((await h.dump("/fc")).items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual(["/fc/Docs/a.txt"]);

    // The exact path replaces; a new file under the exact folder is written.
    const second = testBytes(140, 76);
    await put(h.provider, "fc/Docs/a.txt", second);
    expectSame(await collect(await h.provider.read("fc/Docs/a.txt")), second);
    await put(h.provider, "fc/Docs/b.txt", testBytes(11, 77));
    expect((await h.dump("/fc")).items.filter((i) => i.kind === "file").map((i) => i.path).sort()).toEqual(["/fc/Docs/a.txt", "/fc/Docs/b.txt"]);

    // Graph sends the parent path percent-encoded: a folder with a space and a non-ASCII name.
    const spaced = testBytes(12, 78);
    await put(h.provider, "fc/My Docs/\u00c9t\u00e9/r\u00e9sum\u00e9.txt", spaced);
    await put(h.provider, "fc/My Docs/\u00c9t\u00e9/r\u00e9sum\u00e9.txt", spaced); // the exact path: replaced
    const e = await caught(put(h.provider, "fc/my docs/\u00c9t\u00e9/r\u00e9sum\u00e9.txt", testBytes(13, 79)));
    expect((e as Fatal).code).toBe("name_case_conflict");

    // In the drive's root (parent path `/drives/<id>/root:` and nothing after it).
    await put(h.provider, "Top.txt", testBytes(5, 80));
    await put(h.provider, "Top.txt", testBytes(6, 81));
    expect((await caught(put(h.provider, "top.txt", testBytes(7, 82))) as Fatal).code).toBe("name_case_conflict");
    expect((await h.provider.stat("Top.txt"))?.size).toBe(6);
  });

  it("(I-1, folders) without a parent path in a known form only the name is checked; the `/drive/root:` form is read too", async () => {
    const h = harness();
    await put(h.provider, "pp/Docs/a.txt", testBytes(20, 83));
    const answer = (path: unknown) =>
      h.setHook((req, url) => {
        if (req.method === "GET" && url.host === API_HOST && url.searchParams.get("$select") === NAME_SELECT) {
          return jsonAnswer(
            path === undefined ? { id: "ITEM2", name: "a.txt", file: {} } : { id: "ITEM2", name: "a.txt", parentReference: { path }, file: {} },
          );
        }
        return null;
      });
    // No parent path, or one in an unknown form: the name matches, so the write goes on (replace).
    for (const path of [undefined, "/sites/x/lists/y:/docs", 42]) {
      answer(path);
      await put(h.provider, "pp/docs/a.txt", testBytes(21, 84));
    }
    // The documented `/drive/root:` form is understood: Docs is not docs.
    answer("/drive/root:/pp/Docs");
    const e = await caught(put(h.provider, "pp/docs/a.txt", testBytes(22, 85)));
    expect((e as Fatal).code).toBe("name_case_conflict");
    answer("/drive/root:/pp/docs");
    await put(h.provider, "pp/docs/a.txt", testBytes(23, 86));
  });

  it("(I-1) copy and move never delete or take a target whose name differs only in case; (B M-5) move refuses what is not a file", async () => {
    const h = harness();
    const src = testBytes(300, 51);
    const other = testBytes(77, 52);
    await h.mutate("/cm/src.bin", src);
    await h.mutate("/cm/V.bin", other);
    const from = h.seen.length;
    const c = await caught(h.provider.copy("cm/src.bin", "cm/v.bin"));
    expect(c).toBeInstanceOf(Fatal);
    expect((c as Fatal).code).toBe("name_case_conflict");
    expect(h.seen.slice(from).some((r) => r.method === "DELETE" || r.method === "POST")).toBe(false);
    expectSame(await collect(await h.provider.read("cm/V.bin")), other);

    const m = await caught(h.provider.move("cm/src.bin", "cm/v.bin"));
    expect(m).toBeInstanceOf(Fatal);
    expect((m as Fatal).code).toBe("name_case_conflict");
    expect(h.seen.some((r) => r.method === "DELETE")).toBe(false);
    expectSame(await collect(await h.provider.read("cm/V.bin")), other);
    expectSame(await collect(await h.provider.read("cm/src.bin")), src);

    // The target's folder differs only in case: refused the same way, nothing deleted.
    await h.mutate("/cm/Sub/t.bin", other);
    for (const op of [() => h.provider.copy("cm/src.bin", "cm/sub/t.bin"), () => h.provider.move("cm/src.bin", "cm/sub/t.bin")]) {
      const e = await caught(op());
      expect((e as Fatal).code).toBe("name_case_conflict");
    }
    expect(h.seen.some((r) => r.method === "DELETE")).toBe(false);
    expectSame(await collect(await h.provider.read("cm/Sub/t.bin")), other);

    // (fix wave V) A copy never reads from a source of another case, nor makes a new file in a
    // folder of another case; delete never removes the file of another path.
    const before = h.seen.length;
    for (const op of [
      () => h.provider.copy("cm/SRC.bin", "cm/x.bin"),
      () => h.provider.copy("cm/src.bin", "cm/sub/new.bin"),
      () => h.provider.move("cm/SRC.bin", "cm/y.bin"),
      () => h.provider.delete("cm/sub/t.bin"),
      () => h.provider.delete("cm/V.BIN"),
    ]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("name_case_conflict");
    }
    expect(h.seen.slice(before).some((r) => r.method === "DELETE" || r.method === "POST" || r.method === "PATCH")).toBe(false);
    expect(await h.provider.stat("cm/x.bin")).toBeNull();
    expectSame(await collect(await h.provider.read("cm/Sub/t.bin")), other);
    expectSame(await collect(await h.provider.read("cm/V.bin")), other);
    // The exact path is deleted as before.
    await h.provider.delete("cm/Sub/t.bin");
    expect(await h.provider.stat("cm/Sub/t.bin")).toBeNull();

    // A folder, a notebook or a shortcut is never moved.
    await h.provider.mkdirs("cm/dir");
    await h.mutate("/cm/Notebook", testBytes(10), { kind: "package" });
    for (const what of ["cm/dir", "cm/Notebook"]) {
      const before = h.seen.length;
      const e = await caught(h.provider.move(what, "cm/elsewhere"));
      expect(e, what).toBeInstanceOf(Fatal);
      expect((e as Fatal).code, what).toBe("not_a_file");
      expect(h.seen.slice(before).some((r) => r.method === "PATCH"), what).toBe(false);
    }
    expect((await h.provider.stat("cm/dir"))?.isDir).toBe(true);
  });

  it("OneNote packages are unsupported 'native'; remote items are 'link'", async () => {
    const h = harness();
    await h.mutate("/n/plain.txt", testBytes(2));
    await h.mutate("/n/Notebook", testBytes(10), { kind: "package" });
    await h.mutate("/n/shared-file", testBytes(5), { kind: "remoteItem" });
    await h.mutate("/n/shared-folder", null, { kind: "remoteItem" });
    await h.mutate("/n/shared-folder-facet", null, { kind: "remoteItem", facet: true });
    await h.mutate("/n/shared-file-facet", testBytes(5), { kind: "remoteItem", facet: true });
    const page = await h.provider.list("n");
    expect(page.entries.map((e) => e.path)).toEqual(["n/plain.txt"]);
    const unsupported = [...(page.unsupported ?? [])].sort((x, y) => (x.path < y.path ? -1 : 1));
    expect(unsupported).toEqual([
      { path: "n/Notebook", isDir: false, reason: "native" },
      { path: "n/shared-file", isDir: false, reason: "link" },
      { path: "n/shared-file-facet", isDir: false, reason: "link" },
      { path: "n/shared-folder", isDir: true, reason: "link" },
      { path: "n/shared-folder-facet", isDir: true, reason: "link" },
    ]);
    // Never treated as a file or a folder elsewhere either.
    expect(await caught(h.provider.stat("n/shared-file"))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.delete("n/Notebook"))).toBeInstanceOf(Fatal);
  });

  it("beginUpload without a hint is Fatal and sends nothing", async () => {
    const h = harness();
    expect(await caught(h.provider.beginUpload("bh/f.bin"))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.beginUpload("bh/f.bin", { partSize: 0, totalSize: 10 }))).toBeInstanceOf(Fatal);
    expect(await caught(h.provider.beginUpload("bh/f.bin", { partSize: MiB, totalSize: Number.NaN }))).toBeInstanceOf(Fatal);
    expect(h.seen).toHaveLength(0);
    // Two uploads of one path are two sessions: nothing is reused across beginUpload calls.
    const one = await h.provider.beginUpload("bh/f.bin", { partSize: MiB, totalSize: 2 * MiB });
    const two = await h.provider.beginUpload("bh/f.bin", { partSize: MiB, totalSize: 2 * MiB });
    expect(one["url"]).not.toBe(two["url"]);
  });

  it("mkdirs creates missing folders once and refuses a file in the way; delete refuses a folder", async () => {
    const h = harness();
    await h.provider.mkdirs("md/a/b");
    await Promise.all([h.provider.mkdirs("md/a/b/c"), h.provider.mkdirs("md/a/b/c"), h.provider.mkdirs("md/a/b/c")]);
    expect((await h.dump("/md")).items.filter((i) => i.kind === "folder").map((i) => i.path)).toEqual([
      "/md",
      "/md/a",
      "/md/a/b",
      "/md/a/b/c",
    ]);
    await h.mutate("/md/file", testBytes(1));
    const e = await caught(h.provider.mkdirs("md/file/sub"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_folder");
    expect(await caught(h.provider.delete("md/a"))).toBeInstanceOf(Fatal);
    await h.provider.delete("md/missing.bin"); // nothing there: success
  });

  it("testConnection reads the drive and checks it is the configured one", async () => {
    const h = harness();
    expect(await h.provider.testConnection()).toEqual({ ok: true });
    expect(h.seen[0]!.url.search).toBe("?$select=id,driveType");
    const other = createOnedriveProvider(config("0000000000000000", "personal"), {
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => h.fake.handle(new Request(input, init))) as typeof fetch,
      tokens: staticTokens(TOKEN),
    });
    expect(await other.testConnection()).toMatchObject({ ok: false });
    const dead = harness({ fake: { isLive: () => false } });
    const r = await dead.provider.testConnection();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.detail).toContain("reconnect");
  });

  it("no error message contains a path, a token or a provider URL", async () => {
    const dir = "Secret-Folder-x7";
    const h = harness({ attempts: 1, fake: { copyPolls: 100 }, copyWaitMs: 1000 });
    await h.mutate(`/${dir}/name-q9.bin`, testBytes(100));
    const errors: unknown[] = [];
    const grab = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        errors.push(e);
        return;
      }
      throw new Error("expected a rejection");
    };
    await grab(h.provider.read(`${dir}/missing-z3.bin`));
    await grab(h.provider.list(`${dir}/missing-z3`));
    await grab(h.provider.copy(`${dir}/name-q9.bin`, `${dir}/copy-w2.bin`)); // still running
    await grab(h.provider.copy(`${dir}/missing-z3.bin`, `${dir}/copy-w2.bin`));
    await grab(h.provider.mkdirs(`${dir}/name-q9.bin/sub`));
    await grab(h.provider.delete(dir));
    await grab(h.provider.move(`${dir}/missing-z3.bin`, `${dir}/copy-w2.bin`));
    const s = await h.provider.beginUpload(`${dir}/up-k4.bin`, { partSize: ONEDRIVE_ALIGN, totalSize: 3 * ONEDRIVE_ALIGN });
    expect(await h.ctl("__expire-session", { uploadUrl: s["url"] })).toBe(204);
    await grab(h.provider.uploadPart(s, 1, streamOf(testBytes(ONEDRIVE_ALIGN)), ONEDRIVE_ALIGN));
    await grab(h.provider.finishUpload(s, [], testBytes(3)));
    await h.fault({ method: "GET", pathPrefix: `/v1.0/drives/${h.driveId}/root:/${dir}/`, status: 403, count: 1 });
    await grab(h.provider.stat(`${dir}/name-q9.bin`));
    await h.fault({ method: "GET", pathPrefix: `/__data/download/${dir}/`, status: 500, count: 1 });
    await grab(h.provider.read(`${dir}/name-q9.bin`));
    h.setHook(async (req, url) => {
      if (url.host === API_HOST && url.pathname.endsWith("/content")) {
        await req.body?.cancel();
        return new Response(null, { status: 302, headers: { location: `http://evil.example/${dir}/name-q9.bin?token=${TOKEN}` } });
      }
      return null;
    });
    await grab(h.provider.read(`${dir}/name-q9.bin`));
    h.setHook(null);
    const dead = harness({ fake: { isLive: () => false } });
    await grab(dead.provider.stat(`${dir}/name-q9.bin`));
    await grab(h.provider.list(dir, "https://evil.example/next?$skiptoken=abc"));

    expect(errors).toHaveLength(14);
    const forbidden = [dir, "name-q9", "missing-z3", "copy-w2", "up-k4", TOKEN, "://", API_HOST, DATA_HOST, "__data", "evil", h.driveId, h.driveId.toUpperCase()];
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      const text = `${(e as ProviderError).message} ${String((e as ProviderError).code)}`;
      for (const bad of forbidden) expect(text, text).not.toContain(bad);
    }
  });
});

// ------------------------------------------------------------------------- R23: readWithEntry

describe("onedrive readWithEntry: the item's own download address, two requests a file (plan 2026-11-23 Task 5, R23)", () => {
  /** Every download URL of the files made by `drive` carries it, in its path and its query (the fake's `downloadTag`). */
  const MARK = "tok7zq";
  const DL = "@microsoft.graph.downloadUrl";
  const ELSEWHERE = "elsewhere.fake.test";
  type H = ReturnType<typeof harness>;

  /** An item request: a GET on the API origin that is neither `…/content` nor a listing. */
  const isItemRequest = (method: string, url: URL) =>
    url.host === API_HOST && method === "GET" && !url.pathname.endsWith("/content") && !url.pathname.endsWith("/children");
  const isItemGet = (r: Seen) => isItemRequest(r.method, r.url);
  /**
   * `readWithEntry`'s item request (Task 5b, R23 revision 4): the item asked for without `$select`
   * (Graph left the address out when it was named in `$select`: Gate 2).
   */
  const wholeItem = (method: string, url: URL) => isItemRequest(method, url) && !url.searchParams.has("$select");
  const asksWholeItem = (r: Seen) => wholeItem(r.method, r.url);
  const isContent = (r: Seen) => r.url.host === API_HOST && r.url.pathname.endsWith("/content");
  const isData = (r: Seen) => r.url.host === DATA_HOST;

  /** A private drive holding `files` under "/rw/", each with download URLs marked MARK. */
  async function drive(files: Record<string, Uint8Array>, o: HarnessOptions = {}): Promise<H> {
    const h = harness(o);
    for (const [name, bytes] of Object.entries(files)) await h.mutate(`/rw/${name}`, bytes, { downloadTag: MARK });
    return h;
  }

  /** Every whole-item answer (the request without `$select`) answers `value` for the address instead (`undefined`: left out). */
  function addressAnswered(h: H, value: unknown): void {
    h.setHook(async (req, url) => {
      if (!wholeItem(req.method, url)) return null;
      const real = (await (await h.fake.handle(req)).json()) as Record<string, unknown>;
      const body = Object.fromEntries(Object.entries(real).filter(([k]) => k !== DL));
      if (value !== undefined) body[DL] = value;
      return jsonAnswer(body);
    });
  }

  /** The first request to the data origin is answered by `answer` (which may throw) instead of the fake. */
  function firstDataRequest(h: H, answer: () => Response): void {
    let done = false;
    h.setHook((_req, url) => {
      if (url.host !== DATA_HOST || done) return null;
      done = true;
      return answer();
    });
  }

  /** Each makes the first file's address unusable or failing; today's `…/content` path must follow. */
  const FALLBACKS: [string, (h: H) => Promise<void> | void][] = [
    ["the item answered without the address", (h) => addressAnswered(h, undefined)],
    ["an http address", (h) => addressAnswered(h, `http://data.example.com/__data/download/${MARK}?tempauth=${MARK}`)],
    ["an address at a private host", (h) => addressAnswered(h, `https://10.0.0.1/__data/download/${MARK}`)],
    ["an address at a link-local host", (h) => addressAnswered(h, `https://169.254.169.254/latest/${MARK}`)],
    ["an address with credentials", (h) => addressAnswered(h, `https://user:pw@${DATA_HOST}/__data/download/${MARK}`)],
    ["an address that is a number", (h) => addressAnswered(h, 42)],
    ["an address that is no URL", (h) => addressAnswered(h, `not a url ${MARK}`)],
    ...[401, 403, 404, 410, 429, 503].map((status): [string, (h: H) => Promise<void>] => [
      `the address answering ${status}`,
      (h) => h.fault({ method: "GET", pathPrefix: "/__data/download/rw/", status, count: 1, retryAfter: 0 }),
    ]),
    ...[401, 410].map((status): [string, (h: H) => void] => [
      `the address expired (/__expire-download, ${status}) before it is used`,
      (h) =>
        h.setHook(async (req, url) => {
          if (!wholeItem(req.method, url)) return null;
          const body = (await (await h.fake.handle(req)).json()) as Record<string, unknown>;
          expect(await h.ctl("__expire-download", { url: body[DL], status })).toBe(204);
          return jsonAnswer(body);
        }),
    ]),
    [
      "the address answering 302 to another host",
      (h) => firstDataRequest(h, () => new Response(null, { status: 302, headers: { location: `https://${ELSEWHERE}/steal?${MARK}` } })),
    ],
    [
      "the request to the address throwing",
      (h) =>
        firstDataRequest(h, () => {
          throw new TypeError(`Network connection lost (${MARK})`);
        }),
    ],
  ];

  it("(1, 2; Task 5b 10) a 70 KiB and a 0-byte file, with quickXor, with sha256 only and with no hash: the item with the bearer token and no $select, then one GET of the address it answered, without Authorization; no …/content, no 302; the entry is stat's, the bytes read's", async () => {
    const hashCases: { fake: FakeGraphOptions; validator: RegExp | null }[] = [
      { fake: { driveType: "personal" }, validator: /^quickxor:/ },
      { fake: { driveType: "personal", hashes: "sha256-only" }, validator: /^sha256:[0-9a-f]{64}$/ },
      { fake: { driveType: "personal", hashes: "none" }, validator: null },
    ];
    for (const hc of hashCases) {
      const files = { "big.bin": testBytes(70 * 1024, 41), "zero.bin": new Uint8Array(0) };
      const h = await drive(files, { fake: hc.fake });
      const p = h.make();
      for (const [name, bytes] of Object.entries(files)) {
        const at = `${name} (${hc.fake.hashes ?? "quickxor"})`;
        const from = h.seen.length;
        const got = await p.readWithEntry!(`rw/${name}`);
        expectSame(await collect(got.body), bytes);
        const reqs = h.seen.slice(from);
        expect(reqs.map((r) => `${r.url.host} ${r.method} ${r.status}`), at).toEqual([`${API_HOST} GET 200`, `${DATA_HOST} GET 200`]);
        expect(asksWholeItem(reqs[0]!), at).toBe(true);
        expect(reqs[0]!.url.search, at).toBe("");
        expect(reqs[0]!.auth, at).toBe(`Bearer ${TOKEN}`);
        expect(reqs[1]!.auth, at).toBeNull();
        expect(reqs[1]!.redirect, at).toBe("manual");
        expect(reqs[1]!.url.href, at).toContain(MARK); // the address that item answered
        expect(reqs.some(isContent), at).toBe(false);
        expect(reqs.some((r) => r.status === 302), at).toBe(false);
        // The entry `stat` builds: path, size, mtime, isDir and validator.
        const st = await p.stat(`rw/${name}`);
        expect(got.entry, at).toEqual(st);
        expect(got.entry, at).toMatchObject({ path: `rw/${name}`, size: bytes.length, isDir: false });
        if (hc.validator === null) expect(got.entry?.validator, at).toBeNull();
        else expect(got.entry?.validator, at).toMatch(hc.validator);
        expectSame(await collect(await p.read(`rw/${name}`)), bytes);
      }
    }
  });

  it("(3) stat, list and read (whole, ranged, with ifMatch) still send their $select, never ask for the address and never receive it", async () => {
    const bytes = testBytes(5000, 42);
    const h = await drive({ "f.bin": bytes });
    const p = h.make();
    // Every item and listing answer, as the adapter receives it: its keys (a listing's entries too).
    const answered: string[][] = [];
    h.setHook(async (req, url) => {
      if (url.host !== API_HOST || req.method !== "GET" || url.pathname.endsWith("/content")) return null;
      const res = await h.fake.handle(req);
      const text = await res.text();
      const body = JSON.parse(text) as Record<string, unknown> & { value?: Record<string, unknown>[] };
      for (const o of [body, ...(body.value ?? [])]) answered.push(Object.keys(o));
      return new Response(text, { status: res.status, headers: res.headers });
    });
    const st = await p.stat("rw/f.bin");
    expect((await p.list("rw")).entries.map((e) => e.path)).toEqual(["rw/f.bin"]);
    expectSame(await collect(await p.read("rw/f.bin")), bytes);
    expectSame(await collect(await p.read("rw/f.bin", { start: 10, end: 90 })), bytes.subarray(10, 90));
    expectSame(await collect(await p.read("rw/f.bin", undefined, { ifMatch: st!.validator! })), bytes);
    expect(h.seen.filter(isItemGet).length).toBeGreaterThanOrEqual(2);
    for (const r of h.seen) expect(decodeURIComponent(r.url.search), r.url.pathname).not.toContain("downloadUrl");
    const asked = h.seen.filter((r) => r.url.host === API_HOST && r.method === "GET" && !isContent(r));
    expect(asked.length).toBeGreaterThanOrEqual(3);
    for (const r of asked) expect(r.url.searchParams.has("$select"), r.url.pathname).toBe(true);
    expect(answered.length).toBeGreaterThanOrEqual(3);
    for (const keys of answered) expect(keys).not.toContain(DL);
  });

  for (const [what, arm] of FALLBACKS) {
    it(`(4) for that file only, today's …/content by the item's id: ${what}`, async () => {
      const f = testBytes(3000, 43);
      const g = testBytes(2000, 44);
      const h = await drive({ "f.bin": f, "g.bin": g });
      const p = h.make();
      const id = (await h.dump("/rw/")).items.find((i) => i.path.endsWith("/rw/f.bin"))?.id;
      expect(id).toBeDefined();
      await arm(h);
      const from = h.seen.length;
      const got = await p.readWithEntry!("rw/f.bin");
      expectSame(await collect(got.body), f);
      h.setHook(null);
      const reqs = h.seen.slice(from);
      expect(reqs.filter(isItemGet)).toHaveLength(1); // the item was asked for once
      expect(asksWholeItem(reqs[0]!)).toBe(true);
      const content = reqs.filter(isContent);
      expect(content).toHaveLength(1);
      expect(decodeURIComponent(content[0]!.url.pathname).endsWith(`/items/${id}/content`)).toBe(true);
      expect(content[0]!.status).toBe(302);
      // Nothing was sent anywhere else (the 302's Location, a refused address), nor without TLS.
      expect(reqs.some((r) => r.url.host !== API_HOST && r.url.host !== DATA_HOST)).toBe(false);
      expect(reqs.some((r) => r.url.protocol !== "https:")).toBe(false);
      expect(reqs.filter(isData).length).toBeLessThanOrEqual(2); // the address at most once, then today's download
      expect(got.entry).toEqual(await p.stat("rw/f.bin"));

      // Nothing is remembered: the next file asks for its own address and uses it.
      const next = h.seen.length;
      const other = await p.readWithEntry!("rw/g.bin");
      expectSame(await collect(other.body), g);
      expect(h.seen.slice(next).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
    });
  }

  it("(5) a missing file: NotFound after one request; a folder: its entry (isDir) and an empty body, after one request", async () => {
    const h = await drive({ "f.bin": testBytes(10, 45) });
    await h.mutate("/rw/sub", null, { kind: "folder" });
    const p = h.make();
    let from = h.seen.length;
    expect(await caught(p.readWithEntry!("rw/missing.bin"))).toBeInstanceOf(NotFound);
    expect(h.seen.length - from).toBe(1);
    from = h.seen.length;
    const dir = await p.readWithEntry!("rw/sub");
    expect(h.seen.length - from).toBe(1);
    expect(dir.entry).toMatchObject({ path: "rw/sub", isDir: true });
    expect(dir.entry).toEqual(await p.stat("rw/sub"));
    expect(await collect(dir.body)).toEqual(new Uint8Array(0));
  });

  it("(6) fresh for every call: reading a file again asks for the item again and uses the address of that answer", async () => {
    const bytes = testBytes(1234, 46);
    const h = await drive({ "f.bin": bytes });
    const p = h.make();
    expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), bytes);
    const first = h.seen.filter(isData).at(-1)!.url.href;
    expect(await h.ctl("__expire-download", { url: first })).toBe(204); // that address no longer works
    const from = h.seen.length;
    expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), bytes);
    const reqs = h.seen.slice(from);
    expect(reqs.map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
    expect(reqs[1]!.url.href).not.toBe(first);
    expect(reqs[1]!.url.href).toContain(MARK);
  });

  it("(7) the address appears in no console line, no error (message, code, cause chain, stack) and no field of the provider", async () => {
    /** Every text an error carries, its causes' too. */
    const textsOf = (e: unknown, depth = 0): string[] => {
      if (depth > 5 || e === null || e === undefined) return [];
      if (typeof e !== "object") return [String(e)];
      const x = e as { message?: unknown; code?: unknown; stack?: unknown; cause?: unknown };
      return [String(x.message), String(x.code), String(x.stack), String(e), ...textsOf(x.cause, depth + 1)];
    };
    /** The strings in `o`'s own fields, and in maps, sets, arrays and objects held there (two levels). */
    const fieldStrings = (o: object): string[] => {
      const out: string[] = [];
      const take = (v: unknown, depth: number): void => {
        if (typeof v === "string") {
          out.push(v);
          return;
        }
        if (depth <= 0 || v === null || typeof v !== "object") return;
        const inner: unknown[] =
          v instanceof Map ? [...v].flat() : v instanceof Set || Array.isArray(v) ? [...v] : Object.values(v);
        for (const x of inner) take(x, depth - 1);
      };
      for (const key of Reflect.ownKeys(o)) take((o as Record<PropertyKey, unknown>)[key], 2);
      return out;
    };
    const spies = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const errors: unknown[] = [];
    const providers: Provider[] = [];
    const addresses: string[] = [];
    /** Every spied console line, taken before the spies are restored (a restore clears their calls). */
    const lines: string[] = [];
    try {
      // Positive control: a line logged here is seen, so an empty scan means nothing was logged.
      console.warn("task5-console-control");
      const cases: [string, (h: H) => Promise<void> | void][] = [["no fault", () => {}], ...FALLBACKS];
      for (const [, arm] of cases) {
        const h = await drive({ "f.bin": testBytes(3000, 47), "g.bin": testBytes(10, 48) });
        const p = h.make();
        providers.push(p);
        await arm(h);
        await collect((await p.readWithEntry!("rw/f.bin")).body);
        h.setHook(null);
        await collect((await p.readWithEntry!("rw/g.bin")).body);
        // Errors: nothing there; the item refused; the address and then today's path both failing.
        errors.push(await caught(p.readWithEntry!("rw/missing.bin")));
        await h.fault({ method: "GET", pathPrefix: `/v1.0/drives/${h.driveId}/root:/rw/g.bin`, status: 403, count: 1 });
        errors.push(await caught(p.readWithEntry!("rw/g.bin")));
        await h.fault({ method: "GET", pathPrefix: "/__data/download/rw/", status: 503, count: 100, retryAfter: 0 });
        errors.push(await caught(p.readWithEntry!("rw/f.bin")));
        addresses.push(...h.seen.filter(isData).map((r) => r.url.href));
      }
      lines.push(...spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))));
    } finally {
      for (const s of spies) s.mockRestore();
    }
    expect(lines).toContain("task5-console-control");
    // The scan below is meaningful: the addresses that were used carry the marker.
    expect(addresses.length).toBeGreaterThan(2 * FALLBACKS.length);
    for (const a of addresses) expect(a).toContain(MARK);
    expect(errors).toHaveLength(3 * (FALLBACKS.length + 1));
    const forbidden = [MARK, DATA_HOST, "__data", "tempauth", ELSEWHERE, "10.0.0.1", "169.254", "data.example.com"];
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      const pe = e as ProviderError;
      expect(`${pe.message} ${String(pe.code)}`).not.toContain("://");
      for (const text of textsOf(e)) for (const bad of forbidden) expect(text, text).not.toContain(bad);
    }
    for (const line of lines) for (const bad of forbidden) expect(line, line).not.toContain(bad);
    for (const p of providers) {
      for (const text of fieldStrings(p)) for (const bad of [MARK, "tempauth", "__data"]) expect(text).not.toContain(bad);
    }
  });

  it("(Task 5b 12) a whole-item answer over 1 MiB: Fatal 'response is too large' after that one request; no address is asked, and nothing of the answer is kept", async () => {
    const h = await drive({ "f.bin": testBytes(100, 49) });
    const p = h.make();
    // A file item with an address and over 1 MiB of other properties (MAX_JSON_BYTES).
    const big = {
      id: "big-item",
      name: "f.bin",
      size: 100,
      file: { mimeType: "application/octet-stream" },
      fileSystemInfo: { lastModifiedDateTime: "2026-11-24T00:00:00Z" },
      [DL]: `https://${DATA_HOST}/__data/download/${MARK}?tempauth=${MARK}`,
      description: `${MARK}-`.repeat(200_000),
    };
    expect(JSON.stringify(big).length).toBeGreaterThan(1024 * 1024);
    h.setHook((req, url) => (wholeItem(req.method, url) ? jsonAnswer(big) : null));
    const from = h.seen.length;
    const e = await caught(p.readWithEntry!("rw/f.bin"));
    h.setHook(null);
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).message).toContain("response is too large");
    for (const bad of [MARK, DATA_HOST, "tempauth"]) {
      expect(String((e as Fatal).message)).not.toContain(bad);
      expect(String((e as Fatal).stack)).not.toContain(bad);
    }
    const reqs = h.seen.slice(from);
    expect(reqs).toHaveLength(1); // Fatal: not retried, and nothing after it
    expect(asksWholeItem(reqs[0]!)).toBe(true);
    // Nothing of the answer on the provider (its own fields, and what maps, sets, arrays and objects there hold).
    const strings: string[] = [];
    const take = (v: unknown, depth: number): void => {
      if (typeof v === "string") strings.push(v);
      else if (depth > 0 && v !== null && typeof v === "object") {
        const inner: unknown[] = v instanceof Map ? [...v].flat() : v instanceof Set || Array.isArray(v) ? [...v] : Object.values(v);
        for (const x of inner) take(x, depth - 1);
      }
    };
    for (const key of Reflect.ownKeys(p)) take((p as unknown as Record<PropertyKey, unknown>)[key], 2);
    for (const s of strings) expect(s).not.toContain(MARK);
    // The next read works as before.
    const next = h.seen.length;
    expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), testBytes(100, 49));
    expect(h.seen.slice(next).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
  });

  // Task 5b fix round 1 (controller ruling): the item request without `$select` is a URL form real
  // Graph had not been sent before. Should Graph refuse the form (a 4xx that is not 401, 403, 404,
  // 410, or a retryable 408, 423, 429), the file takes today's path and the instance stops using it.

  /** What `stat` selects (src/providers/onedrive.ts ITEM_SELECT). */
  const STAT_SELECT = "id,name,size,file,folder,package,remoteItem,lastModifiedDateTime,fileSystemInfo";
  /** Graph's refusal of the whole-item request, its body naming the marker and a URL (none of it may travel). */
  const refusal = (status: number) =>
    jsonAnswer({ error: { code: "invalidRequest", message: `refused ${MARK} https://${ELSEWHERE}/x?tempauth=${MARK}` } }, status);

  for (const status of [400, 405, 409, 412, 415]) {
    it(`(Task 5b fix 1) Graph answering ${status} to the item request without $select: that file takes stat, then …/content; the instance never sends that form again (a new instance does); nothing of the refusal travels`, async () => {
      const f = testBytes(3000, 50);
      const g = testBytes(2000, 51);
      const h = await drive({ "f.bin": f, "g.bin": g });
      await h.mutate("/rw/sub", null, { kind: "folder" });
      const p = h.make();
      const spies = (["log", "error", "warn"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
      const lines: string[] = [];
      try {
        h.setHook((req, url) => (wholeItem(req.method, url) ? refusal(status) : null));
        const from = h.seen.length;
        const got = await p.readWithEntry!("rw/f.bin");
        expectSame(await collect(got.body), f);
        const reqs = h.seen.slice(from);
        expect(reqs.map((r) => `${r.url.host} ${r.status}`)).toEqual([
          `${API_HOST} ${status}`, // the item without $select: refused, not retried
          `${API_HOST} 200`, // stat
          `${API_HOST} 302`, // …/content
          `${DATA_HOST} 200`, // the download it redirects to
        ]);
        expect(asksWholeItem(reqs[0]!)).toBe(true);
        expect(isItemGet(reqs[1]!) && reqs[1]!.url.searchParams.get("$select") === STAT_SELECT).toBe(true);
        expect(isContent(reqs[2]!) && decodeURIComponent(reqs[2]!.url.pathname).endsWith("/root:/rw/f.bin:/content")).toBe(true);
        expect(got.entry).toEqual(await p.stat("rw/f.bin"));

        // Later reads of this instance (the hook gone: Graph would answer now) never send the form.
        h.setHook(null);
        const later = h.seen.length;
        expectSame(await collect((await p.readWithEntry!("rw/g.bin")).body), g);
        expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), f);
        const dir = await p.readWithEntry!("rw/sub");
        expect(dir.entry).toMatchObject({ path: "rw/sub", isDir: true });
        expect(await collect(dir.body)).toEqual(new Uint8Array(0));
        const missing = await caught(p.readWithEntry!("rw/missing.bin"));
        expect(missing).toBeInstanceOf(NotFound);
        expect(h.seen.slice(later).some(asksWholeItem)).toBe(false);
        expect(h.seen.slice(later).filter(isContent)).toHaveLength(2);

        // A fault on the fallback's stat: its own error, with nothing of the earlier refusal.
        await h.fault({ method: "GET", pathPrefix: `/v1.0/drives/${h.driveId}/root:/rw/g.bin`, status: 403, count: 1 });
        const denied = await caught(p.readWithEntry!("rw/g.bin"));
        expect(denied).toBeInstanceOf(Fatal);
        expect((denied as Fatal).status).toBe(403);
        for (const e of [missing, denied]) {
          const pe = e as ProviderError;
          for (const text of [pe.message, String(pe.code), String(pe.stack), String(pe.cause)]) {
            for (const bad of [MARK, ELSEWHERE, "://", "tempauth", "refused"]) expect(text, text).not.toContain(bad);
          }
        }

        // The latch is the instance's: a new one asks for the whole item again.
        const fresh = h.seen.length;
        expectSame(await collect((await h.make().readWithEntry!("rw/f.bin")).body), f);
        expect(h.seen.slice(fresh).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
        expect(asksWholeItem(h.seen[fresh]!)).toBe(true);
        lines.push(...spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))));
      } finally {
        for (const s of spies) s.mockRestore();
      }
      for (const line of lines) for (const bad of [MARK, ELSEWHERE, "tempauth"]) expect(line, line).not.toContain(bad);
    });
  }

  it("(Task 5b fix 1) 404, 410, 401, 403, 429 and 503 to the item request without $select keep their meaning: NotFound after one request, AuthExpired after the token is renewed once, Fatal 403, a retry for 429 and 503; none of them stops the instance from asking for the whole item", async () => {
    const f = testBytes(1500, 52);
    const h = await drive({ "f.bin": f });
    const p = h.make();
    /** The next `n` whole-item requests are answered `status` (with Retry-After 0 for a 429 or 503). */
    const refuseNext = (status: number, n: number) => {
      let left = n;
      h.setHook((req, url) => {
        if (!wholeItem(req.method, url) || left === 0) return null;
        left--;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (status === 429 || status === 503) headers["retry-after"] = "0";
        return new Response(JSON.stringify({ error: { code: "x" } }), { status, headers });
      });
    };
    /** After each case: the instance still reads through the item without $select (no latch). */
    const stillWhole = async () => {
      h.setHook(null);
      const from = h.seen.length;
      expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), f);
      expect(h.seen.slice(from).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
      expect(asksWholeItem(h.seen[from]!)).toBe(true);
    };

    for (const status of [404, 410]) {
      refuseNext(status, 1);
      const from = h.seen.length;
      const e = await caught(p.readWithEntry!("rw/f.bin"));
      expect(e).toBeInstanceOf(NotFound);
      expect((e as NotFound).message).toBe("onedrive read failed: HTTP 404");
      expect(h.seen.length - from).toBe(1);
      await stillWhole();
    }

    refuseNext(401, 2); // the adapter renews the token once, then gives up
    expect(await caught(p.readWithEntry!("rw/f.bin"))).toBeInstanceOf(AuthExpired);
    await stillWhole();

    refuseNext(403, 1);
    const denied = await caught(p.readWithEntry!("rw/f.bin"));
    expect(denied).toBeInstanceOf(Fatal);
    expect((denied as Fatal).status).toBe(403);
    await stillWhole();

    for (const status of [429, 503]) {
      refuseNext(status, 1);
      const from = h.seen.length;
      expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), f);
      expect(h.seen.slice(from).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} ${status}`, `${API_HOST} 200`, `${DATA_HOST} 200`]);
      expect(h.seen.slice(from, from + 2).every(asksWholeItem)).toBe(true);
      await stillWhole();
    }
  });

  // Task 5c (plan revision 5, from the Task 5b re-review): the form is turned off only once the
  // fallback's `stat` answered; nothing but a refusal of the form followed by an answering `stat` does it.

  /** The stat request (`$select` = what `stat` selects), as opposed to the whole-item request. */
  const statsItem = (method: string, url: URL) => isItemRequest(method, url) && url.searchParams.get("$select") === STAT_SELECT;

  it("(Task 5c 13) the latch waits for the fallback: a 400 then a stat that answers sets it (the next read sends no whole-item request); a 400 then a stat answering 503 until the retries run out throws the Transient and leaves it unset", async () => {
    const f = testBytes(2500, 53);
    const g = testBytes(1700, 54);

    // A 400, then the fallback's stat answers: this file is read through stat and …/content, and the latch is set.
    const set = await drive({ "f.bin": f, "g.bin": g });
    const p = set.make();
    set.setHook((req, url) => (wholeItem(req.method, url) ? refusal(400) : null));
    const from = set.seen.length;
    expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), f);
    expect(set.seen.slice(from).map((r) => `${r.url.host} ${r.status}`)).toEqual([
      `${API_HOST} 400`,
      `${API_HOST} 200`,
      `${API_HOST} 302`,
      `${DATA_HOST} 200`,
    ]);
    set.setHook(null);
    const next = set.seen.length;
    expectSame(await collect((await p.readWithEntry!("rw/g.bin")).body), g);
    expect(set.seen.slice(next).some(asksWholeItem)).toBe(false);

    // A 400, then the fallback's stat answers 503 every time: the Transient is the caller's, and
    // the next read asks for the whole item again (not set).
    const unset = await drive({ "f.bin": f, "g.bin": g });
    const q = unset.make();
    unset.setHook((req, url) => {
      if (wholeItem(req.method, url)) return refusal(400);
      if (statsItem(req.method, url)) {
        return new Response(JSON.stringify({ error: { code: "serviceNotAvailable" } }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return null;
    });
    const before = unset.seen.length;
    const e = await caught(q.readWithEntry!("rw/f.bin"));
    expect(e).toBeInstanceOf(Transient);
    const tried = unset.seen.slice(before);
    expect(asksWholeItem(tried[0]!)).toBe(true);
    expect(tried.slice(1).length).toBeGreaterThan(1); // the stat was retried
    expect(tried.slice(1).every((r) => statsItem(r.method, r.url) && r.status === 503)).toBe(true);
    unset.setHook(null);
    const after = unset.seen.length;
    expectSame(await collect((await q.readWithEntry!("rw/g.bin")).body), g);
    expect(unset.seen.slice(after).map((r) => `${r.url.host} ${r.status}`)).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
    expect(asksWholeItem(unset.seen[after]!)).toBe(true);
  });

  it("(Task 5c 14) what does not set the latch: 408 and 423 (retried, then the Transient), a Fatal without a status (an answer that is not JSON, one over 1 MiB), 401, 403, 404, 429, 503: after each, the next read still asks for the whole item", async () => {
    const f = testBytes(1200, 55);
    const h = await drive({ "f.bin": f });
    const p = h.make();
    const stillWhole = async (label: string) => {
      h.setHook(null);
      const from = h.seen.length;
      expectSame(await collect((await p.readWithEntry!("rw/f.bin")).body), f);
      expect(h.seen.slice(from).map((r) => `${r.url.host} ${r.status}`), label).toEqual([`${API_HOST} 200`, `${DATA_HOST} 200`]);
      expect(asksWholeItem(h.seen[from]!), label).toBe(true);
    };
    /** Every whole-item request is answered `res()` until the hook is cleared. */
    const always = (res: () => Response) => h.setHook((req, url) => (wholeItem(req.method, url) ? res() : null));
    const status = (code: number) => () =>
      new Response(JSON.stringify({ error: { code: "x" } }), {
        status: code,
        headers: { "content-type": "application/json", "retry-after": "0" },
      });

    // 408 and 423: retried by the adapter; once the retries ran out, the Transient. No stat was asked.
    for (const code of [408, 423]) {
      always(status(code));
      const from = h.seen.length;
      const e = await caught(p.readWithEntry!("rw/f.bin"));
      expect(e, String(code)).toBeInstanceOf(Transient);
      const tried = h.seen.slice(from);
      expect(tried.length, String(code)).toBeGreaterThan(1);
      expect(tried.every(asksWholeItem), String(code)).toBe(true);
      await stillWhole(String(code));
    }

    // A Fatal without a status: an answer that is not JSON, and one over 1 MiB.
    always(() => new Response("<html>not json</html>", { status: 200, headers: { "content-type": "application/json" } }));
    const notJson = await caught(p.readWithEntry!("rw/f.bin"));
    expect(notJson).toBeInstanceOf(Fatal);
    expect((notJson as Fatal).status).toBeNull();
    await stillWhole("not JSON");
    always(() => jsonAnswer({ id: "x", name: "f.bin", size: 1200, file: {}, description: "y".repeat(1024 * 1024 + 10) }));
    const tooLarge = await caught(p.readWithEntry!("rw/f.bin"));
    expect(tooLarge).toBeInstanceOf(Fatal);
    expect((tooLarge as Fatal).status).toBeNull();
    expect((tooLarge as Fatal).message).toContain("response is too large");
    await stillWhole("over 1 MiB");

    // 401 (the token renewed once, then AuthExpired), 403 (Fatal), 404 (NotFound), 429 and 503 (retried, then given up).
    const kinds: [number, new (...a: never[]) => Error][] = [
      [401, AuthExpired],
      [403, Fatal],
      [404, NotFound],
      [429, RateLimited],
      [503, Transient],
    ];
    for (const [code, cls] of kinds) {
      always(status(code));
      const e = await caught(p.readWithEntry!("rw/f.bin"));
      expect(e, String(code)).toBeInstanceOf(cls);
      await stillWhole(String(code));
    }
  });
});

// ------------------------------------------------------------------------- C2 L-1: the write target

describe("onedrive write target (C2 L-1, R19)", () => {
  it("write and beginUpload refuse a folder, a notebook (package) or a shortcut (remoteItem) at the target with not_a_file, and send no upload request", async () => {
    const h = harness();
    await h.mutate("/nf/folder", null, { kind: "folder" });
    await h.mutate("/nf/Notebook", testBytes(10, 91), { kind: "package" });
    await h.mutate("/nf/shared-file", testBytes(5, 92), { kind: "remoteItem" });
    await h.mutate("/nf/shared-folder", null, { kind: "remoteItem" });
    const before = (await h.dump("/nf")).items.map((i) => [i.path, i.kind]);
    const uploads = (from: number) =>
      h.seen.slice(from).filter((r) => (r.method === "PUT" && r.url.host === API_HOST) || r.url.pathname.endsWith("/createUploadSession") || isUpload(r.url));
    const from = h.seen.length;
    for (const name of ["folder", "Notebook", "shared-file", "shared-folder"]) {
      const path = `nf/${name}`;
      const refusals: [string, unknown][] = [
        ["simple PUT", await caught(put(h.provider, path, testBytes(200, 93)))],
        ["upload session", await caught(put(h.provider, path, testBytes(SIMPLE_UPLOAD_MAX + 1, 94)))],
        ["beginUpload", await caught(h.provider.beginUpload(path, { partSize: MiB, totalSize: 2 * MiB }))],
      ];
      for (const [how, e] of refusals) {
        const what = `${name}, ${how}`;
        expect(e, what).toBeInstanceOf(Fatal);
        expect((e as Fatal).code, what).toBe("not_a_file");
        expect((e as Fatal).message, what).toContain("an item that is not a file is in the way");
        expect((e as Fatal).message, what).not.toContain(name);
      }
    }
    expect(uploads(from)).toEqual([]);
    expect(await h.pendingUploads()).toBe(0);
    expect((await h.dump("/nf")).items.map((i) => [i.path, i.kind])).toEqual(before);
  });

  it("a file at the target is still replaced", async () => {
    const h = harness();
    await put(h.provider, "fr/f.bin", testBytes(100, 95));
    const simple = testBytes(120, 96);
    await put(h.provider, "fr/f.bin", simple);
    expectSame(await collect(await h.provider.read("fr/f.bin")), simple);
    const whole = testBytes(SIMPLE_UPLOAD_MAX + 7, 97);
    await put(h.provider, "fr/f.bin", whole);
    expectSame(await collect(await h.provider.read("fr/f.bin")), whole);
    const s = await h.provider.beginUpload("fr/f.bin", { partSize: MiB, totalSize: MiB });
    const part = testBytes(MiB, 98);
    const r = await h.provider.uploadPart(s, 1, streamOf(part), MiB);
    await h.provider.finishUpload(s, [r], r.carry);
    expectSame(await collect(await h.provider.read("fr/f.bin")), part);
    expect((await h.dump("/fr")).items.filter((i) => i.kind === "file").map((i) => i.path)).toEqual(["/fr/f.bin"]);
    expect(h.seen.filter((x) => x.method === "PUT" && x.url.host === API_HOST).map((x) => x.url.searchParams.get("@microsoft.graph.conflictBehavior"))).toEqual([
      "fail",
      "replace",
    ]);
  });

  it("a write sent with fail that answers 409 because a folder took the name ends not_a_file (afterNameTaken)", async () => {
    // Simple PUT: the folder appears between the check and the PUT; nothing is replaced.
    const h = harness();
    h.setHook(async (req, url) => {
      if (req.method === "PUT" && url.host === API_HOST && url.pathname.endsWith("/content")) {
        h.setHook(null);
        expect(url.searchParams.get("@microsoft.graph.conflictBehavior")).toBe("fail");
        await h.mutate("/race2/x.bin", null, { kind: "folder" });
      }
      return null;
    });
    const e = await caught(put(h.provider, "race2/x.bin", testBytes(50, 101)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_file");
    expect(h.seen.filter((x) => x.method === "PUT" && x.url.host === API_HOST)).toHaveLength(1); // never sent again with replace
    expect((await h.dump("/race2")).items.find((i) => i.path === "/race2/x.bin")?.kind).toBe("folder");

    // Whole-file upload session: a notebook appears before the commit; the session is cancelled.
    const w = harness();
    w.setHook(async (req, url) => {
      if (req.method === "PUT" && isUpload(url)) {
        w.setHook(null);
        await w.mutate("/race2/big.bin", testBytes(3, 102), { kind: "package" });
      }
      return null;
    });
    const f = await caught(put(w.provider, "race2/big.bin", testBytes(SIMPLE_UPLOAD_MAX + 1, 103)));
    expect(f).toBeInstanceOf(Fatal);
    expect((f as Fatal).code).toBe("not_a_file");
    expect(await w.pendingUploads()).toBe(0);

    // Multipart: nothing there at beginUpload (a `fail` session); a folder lands before the commit.
    const m = harness();
    const s = await m.provider.beginUpload("race2/multi.bin", { partSize: MiB, totalSize: MiB });
    const r = await m.provider.uploadPart(s, 1, streamOf(testBytes(MiB, 104)), MiB);
    await m.mutate("/race2/multi.bin", null, { kind: "folder" });
    const g = await caught(m.provider.finishUpload(s, [r], r.carry));
    expect(g).toBeInstanceOf(Fatal);
    expect((g as Fatal).code).toBe("not_a_file");
    expect((await m.dump("/race2")).items.find((i) => i.path === "/race2/multi.bin")?.kind).toBe("folder");
  });
});

// ------------------------------------------------------------------------- C2 L-4: header timeouts

describe("onedrive request timeouts (C2 L-4, R18)", () => {
  it("a request whose headers do not arrive in time fails Transient 'timed out' (a fetch that never answers, small test timeouts)", async () => {
    const h = harness({ attempts: 1, timeouts: { headersMs: 20, bodyHeadersMs: 20 } });
    const signals: AbortSignal[] = [];
    h.setHook((req) => {
      signals.push(req.signal);
      return new Promise<Response>(() => {}); // never answers
    });
    const e = await caught(h.provider.stat("to/f.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("onedrive stat failed: timed out");
    expect((e as Transient).cause).toBeUndefined();
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true); // the request itself was aborted, not only given up on

    // Retried like any Transient: every attempt has its own timer.
    const r = harness({ attempts: 2, timeouts: { headersMs: 20, bodyHeadersMs: 20 } });
    r.setHook(() => new Promise<Response>(() => {}));
    expect(((await caught(r.provider.stat("to/f.bin"))) as Transient).message).toBe("onedrive stat failed: timed out");
    expect(r.seen).toHaveLength(2);
  });

  it("a download whose body is slower than the timeout is not cut", async () => {
    const h = harness({ attempts: 1, timeouts: { headersMs: 200, bodyHeadersMs: 200 } });
    const bytes = testBytes(1000, 105);
    await put(h.provider, "slow/f.bin", bytes);
    const signals: AbortSignal[] = [];
    h.setHook(async (req, url) => {
      if (req.method !== "GET" || url.host !== DATA_HOST) return null;
      const signal = req.signal;
      signals.push(signal);
      const res = await h.fake.handle(req);
      const data = new Uint8Array(await res.arrayBuffer());
      // Headers at once; the bytes only after 4 timeouts, and never once the request is aborted.
      const body = new ReadableStream<Uint8Array>({
        async pull(c) {
          await sleep(800);
          if (signal.aborted) c.error(new Error("cut"));
          else {
            c.enqueue(data);
            c.close();
          }
        },
      });
      return new Response(body, { status: res.status, headers: { "content-type": "application/octet-stream" } });
    });
    expectSame(await collect(await h.provider.read("slow/f.bin")), bytes);
    expect(signals).toHaveLength(1); // attempts: 1, so a retried GET cannot hide a cut body
    expect(signals[0]!.aborted).toBe(false);
  });

  it("a network error is still 'network error', and an abort that is not the timer's is not reported as a timeout", async () => {
    const h = harness({ attempts: 1, timeouts: { headersMs: 60_000, bodyHeadersMs: 60_000 } });
    const failures: unknown[] = [
      new TypeError("connection reset"),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      new DOMException("timed out", "AbortError"),
    ];
    for (const failure of failures) {
      h.setHook(() => Promise.reject(failure));
      const e = await caught(h.provider.stat("ne/f.bin"));
      expect(e, String(failure)).toBeInstanceOf(Transient);
      expect((e as Transient).message, String(failure)).toBe("onedrive stat failed: network error");
      expect((e as Transient).cause, String(failure)).toBeUndefined();
    }
  });

  it("the body timeout applies to a fragment, the short one to a request without bytes", async () => {
    const h = harness({ attempts: 1, timeouts: { headersMs: 500, bodyHeadersMs: 10_000 } });
    /** Delayed requests, each answered late by the fake; awaited before the test ends. */
    const late: Promise<unknown>[] = [];
    const answerLate = (req: Request): Promise<Response> => {
      const p = (async () => {
        await sleep(2000);
        return h.fake.handle(req);
      })();
      late.push(p.catch(() => {}));
      return p;
    };
    // The PUTs with upload bytes answer after 2 s: within the body timeout, past the short one.
    let delayed = 0;
    h.setHook((req) => {
      if (req.method !== "PUT") return null;
      delayed++;
      return answerLate(req);
    });
    const fragment = testBytes(SIMPLE_UPLOAD_MAX + 1, 106);
    await put(h.provider, "tw/big.bin", fragment); // one upload-session fragment
    const small = testBytes(300, 107);
    await put(h.provider, "tw/small.bin", small); // a simple PUT with bytes
    expect(delayed).toBe(2);
    h.setHook(null);
    expectSame(await collect(await h.provider.read("tw/big.bin")), fragment);
    expectSame(await collect(await h.provider.read("tw/small.bin")), small);

    // Every other request that answers after 2 s times out: a metadata GET, a PUT of 0 bytes, a
    // small JSON body (createUploadSession), the upload session's offset question.
    h.setHook((req, url) => (req.method === "GET" && url.host === API_HOST && url.pathname.endsWith("tw/big.bin:") ? answerLate(req) : null));
    expect(((await caught(h.provider.stat("tw/big.bin"))) as Transient).message).toBe("onedrive stat failed: timed out");
    h.setHook((req, url) => (req.method === "PUT" && url.host === API_HOST ? answerLate(req) : null));
    expect(((await caught(put(h.provider, "tw/empty.bin", new Uint8Array(0)))) as Transient).message).toBe("onedrive write failed: timed out");
    h.setHook((req, url) => (req.method === "POST" && url.pathname.endsWith("/createUploadSession") ? answerLate(req) : null));
    expect(((await caught(h.provider.beginUpload("tw/json.bin", { partSize: MiB, totalSize: MiB }))) as Transient).message).toBe(
      "onedrive beginUpload failed: timed out",
    );
    h.setHook(null);
    const s = await h.provider.beginUpload("tw/multi.bin", { partSize: MiB, totalSize: MiB });
    h.setHook((req, url) => (req.method === "GET" && isUpload(url) ? answerLate(req) : null));
    const e = await caught(h.provider.uploadPart(s, 1, streamOf(testBytes(MiB, 108)), MiB));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("OneDrive upload failed: timed out");
    h.setHook(null);
    await Promise.all(late); // nothing this test started outlives it
  });

  it("a hung session cancel after a failed whole-file write is given up after cancelTimeoutMs; the write's own error comes back", async () => {
    const h = harness({ cancelTimeoutMs: 20 });
    const cancels: AbortSignal[] = [];
    h.setHook((req, url) => {
      if (!isUpload(url)) return null;
      if (req.method === "PUT") return jsonAnswer({ error: { code: "invalidRequest", message: "No." } }, 400);
      if (req.method !== "DELETE") return null;
      const signal = req.signal;
      cancels.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    });
    const e = await caught(put(h.provider, "hc/f.bin", testBytes(SIMPLE_UPLOAD_MAX + 1, 109)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(400);
    expect(cancels).toHaveLength(1); // one attempt, never retried (the header timers are 2 minutes away)
    expect(cancels[0]!.aborted).toBe(true);
  });

  it("the default timeouts keep one stuck fragment under half the step timeout", () => {
    expect(HEADERS_TIMEOUT_MS).toBe(2 * 60_000);
    expect(BODY_HEADERS_TIMEOUT_MS).toBe(5 * 60_000);
    // withRetry's 4 sends, 3 offset questions between them, 3 waits of at most 30 s (R18).
    expect(4 * BODY_HEADERS_TIMEOUT_MS + 3 * HEADERS_TIMEOUT_MS + 3 * 30_000).toBeLessThanOrEqual(30 * 60_000);
    // A request without upload bytes (a JSON body included): 4 tries and 3 waits, 9.5 minutes.
    expect(4 * HEADERS_TIMEOUT_MS + 3 * 30_000).toBe(9.5 * 60_000);
  });
});

// -------------------------------------------------------------------------------- encodeNames

describe("onedrive adapter: encodeNames", () => {
  /** As createProvider builds a OneDrive remote with `encodeNames` on (registry.ts). */
  const encoded = (h: ReturnType<typeof harness>): Provider =>
    withEncodedNames(h.make(), NAME_CODECS.onedrive, ONEDRIVE_ENCODED_CAPABILITIES);
  const filesUnder = async (h: ReturnType<typeof harness>, prefix: string) =>
    (await h.dump(prefix)).items.filter((i) => i.kind === "file").map((i) => i.path).sort();

  it("names OneDrive refuses are stored under substitutes", async () => {
    const h = harness();
    const p = encoded(h);
    await p.mkdirs("enc");
    await put(p, "enc/12:30 notes.txt", testBytes(5, 201));
    await put(p, "enc/con.txt", testBytes(6, 202));
    await put(p, "enc/draft.", testBytes(7, 203));
    await put(p, "enc/~$Report.docx", testBytes(8, 204));
    await p.mkdirs("enc/a:b");
    await put(p, "enc/a:b/c?.txt", testBytes(9, 205));
    // An upload session (multipart) under a substituted name.
    const s = await p.beginUpload("enc/big|1.bin", { partSize: MiB, totalSize: MiB });
    expect(s.path).toBe("enc/big|1.bin");
    const r = await p.uploadPart(s, 1, streamOf(testBytes(MiB, 206)), MiB);
    await p.finishUpload(JSON.parse(JSON.stringify(s)) as UploadSession, [r], r.carry);
    expect(await filesUnder(h, "/enc")).toEqual(
      [
        "/enc/12：30 notes.txt",
        "/enc/‛con.txt",
        "/enc/draft．",
        "/enc/‛~$Report.docx",
        "/enc/a：b/c？.txt",
        "/enc/big｜1.bin",
      ].sort(),
    );
    expect(await h.pendingUploads()).toBe(0);
  });

  it("and list back as the originals", async () => {
    const h = harness();
    const p = encoded(h);
    const bytes = testBytes(11, 211);
    await p.mkdirs("enc/a:b");
    await put(p, "enc/con.txt", bytes);
    await put(p, "enc/draft.", testBytes(3, 212));
    await put(p, "enc/a:b/c?.txt", testBytes(4, 213));
    // A name the codec leaves alone, and a quoted substitute another client stored (a literal `：`).
    await put(p, "enc/plain.txt", testBytes(2, 214));
    await h.mutate("/enc/x‛：y.txt", testBytes(1, 215));

    expect((await p.list("enc")).entries.map((e) => [e.path, e.isDir]).sort()).toEqual(
      [
        ["enc/a:b", true],
        ["enc/con.txt", false],
        ["enc/draft.", false],
        ["enc/plain.txt", false],
        ["enc/x：y.txt", false],
      ].sort(),
    );
    expect((await p.list("enc/a:b")).entries.map((e) => e.path)).toEqual(["enc/a:b/c?.txt"]);
    expect(await p.stat("enc/con.txt")).toMatchObject({ path: "enc/con.txt", size: 11, isDir: false });
    expect(await p.stat("enc/a:b")).toMatchObject({ path: "enc/a:b", isDir: true });
    expectSame(await collect(await p.read("enc/con.txt")), bytes);
    expectSame(await collect(await p.read("enc/con.txt", { start: 2, end: 5 })), bytes.subarray(2, 5));

    // copy, move and delete address the same native items.
    await p.copy("enc/con.txt", "enc/a:b/aux.txt");
    await p.move("enc/draft.", "enc/a:b/moved?");
    await p.delete("enc/plain.txt");
    expect(await filesUnder(h, "/enc")).toEqual(
      ["/enc/‛con.txt", "/enc/x‛：y.txt", "/enc/a：b/c？.txt", "/enc/a：b/‛aux.txt", "/enc/a：b/moved？"].sort(),
    );
    expect((await p.list("enc/a:b")).entries.map((e) => e.path).sort()).toEqual(
      ["enc/a:b/aux.txt", "enc/a:b/c?.txt", "enc/a:b/moved?"].sort(),
    );
    expect(await p.stat("enc/draft.")).toBeNull();
  });

  it("the case-clash refusal still works", async () => {
    const h = harness();
    const p = encoded(h);
    await put(p, "cc/Report.txt", testBytes(5, 221));
    const e = await caught(put(p, "cc/report.txt", testBytes(6, 222)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("name_case_conflict");
    // Two substituted names that differ only in case clash as their originals would.
    await put(p, "cc/Con.txt", testBytes(7, 223));
    const f = await caught(put(p, "cc/con.txt", testBytes(8, 224)));
    expect(f).toBeInstanceOf(Fatal);
    expect((f as Fatal).code).toBe("name_case_conflict");
    expect(await filesUnder(h, "/cc")).toEqual(["/cc/Report.txt", "/cc/‛Con.txt"].sort());
  });

  it("option off: capabilities.restrictedNames is true and names is undefined", () => {
    const h = harness();
    for (const p of [h.provider, createOnedriveProvider({ ...config(h.driveId, "personal"), encodeNames: false }, { tokens: staticTokens(TOKEN) })]) {
      expect(p.capabilities.restrictedNames).toBe(true);
      expect(p.capabilities.backslashInNames).toBe(false);
      expect(p.names).toBeUndefined();
    }
    const on = encoded(h);
    expect(on.capabilities).toEqual({ ...h.provider.capabilities, restrictedNames: false, backslashInNames: true });
    expect(on.names).toBeDefined();
    expect(on.close).toBeUndefined(); // the adapter has none, so neither has the wrapper
  });
});
