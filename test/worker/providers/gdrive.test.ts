// The Google Drive adapter against the fake Drive (test/fakes/fake-gdrive.ts): the shared provider
// contract, plus the Drive-specific cases. Every case drives a private fake instance through an
// injected fetch that records what the adapter sends; nothing here uses the routed singleton.
import { describe, expect, it } from "vitest";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { md5Hex } from "../../fakes/common.js";
import { createFakeGdrive, type FakeGdriveOptions } from "../../fakes/fake-gdrive.js";
import {
  BODY_HEADERS_TIMEOUT_MS,
  GDRIVE_ALIGN,
  GDRIVE_CASE_SENSITIVE_NAMES,
  HEADERS_TIMEOUT_MS,
  classifyGdrive,
  createGdriveProvider,
  escapeQuery,
  type GdriveConfig,
  type GdriveDeps,
} from "../../../src/providers/gdrive.js";
import { DEFAULT_FRAGMENT_UNITS } from "../../../src/providers/resumable.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import type { ExportSizeCache } from "../../../src/providers/gdrive-export.js";
import { staticTokens, type AccessTokens } from "../../../src/oauth/tokens.js";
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
  type UploadHint,
  type UploadSession,
} from "../../../src/providers/types.js";
import { collect, providerContract, streamOf, testBytes } from "./contract.js";

const ORIGIN = "https://www.googleapis.com";
const TOKEN = "live-token-SECRET-7f3a";
const FOLDER = "application/vnd.google-apps.folder";
const DOC = "application/vnd.google-apps.document";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const MiB = 1024 * 1024;
const CFG: GdriveConfig = {
  clientId: "client-id",
  clientSecret: "client-secret",
  refreshToken: "refresh-token",
  account: "me@example.com",
  accountId: "00000000000000000001",
};
const noSleep = { sleep: async (_ms: number) => {} };

interface Seen {
  method: string;
  url: string;
  redirect: string;
  authorization: string | null;
  contentRange: string | null;
  /** The cache mode the adapter asked for (bug 2026-11-30: never Cloudflare's cache). */
  cache: string | undefined;
}

/** The cache mode a fetch call asked for: its init's, else its Request's (the adapter's own arguments). */
const cacheOf = (input: RequestInfo | URL, init?: RequestInit): string | undefined =>
  init?.cache ?? (input instanceof Request ? input.cache : undefined);

interface DumpFile {
  id: string;
  path: string;
  name: string;
  mimeType: string;
  parent: string | null;
  size: number | null;
  md5Checksum: string | null;
  version: number;
  createdTime: string;
  trashed: boolean;
  explicitlyTrashed: boolean;
}
interface Dump {
  files: DumpFile[];
  sessions: { uploadId: string; kind: string; fileId: string | null; path: string | null; received: number; total: number | null }[];
}

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Compare without handing vitest megabytes to diff. */
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `f` with every request held 5 ms before it is sent, counting how many are in flight at once. */
function heldFetch(f: typeof fetch) {
  let inFlight = 0;
  let peak = 0;
  const held = (async (input: RequestInfo | URL, init?: RequestInit) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return await f(input, init);
    } finally {
      inFlight--;
    }
  }) as typeof fetch;
  return { fetch: held, peak: () => peak };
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

const isSessionPut = (r: { method: string; url: string }) =>
  r.method === "PUT" && new URL(r.url).searchParams.has("upload_id");
/** A session PUT that carries bytes (not a status query `bytes *` + `/total`). */
const isDataPut = (r: Seen) => isSessionPut(r) && /^bytes \d+-\d+\//.test(r.contentRange ?? "");

/** A private fake, a recording fetch into it, its control endpoints and a provider factory. */
function setup(opts: FakeGdriveOptions = {}) {
  const fake = createFakeGdrive({ isLive: (t) => t === TOKEN, ...opts });
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({
      method: req.method,
      url: req.url,
      redirect: req.redirect,
      authorization: req.headers.get("authorization"),
      contentRange: req.headers.get("content-range"),
      cache: cacheOf(input, init),
    });
    return fake.handle(req);
  }) as typeof fetch;
  const control = (path: string, body?: unknown) =>
    fake.handle(
      new Request(
        ORIGIN + path,
        body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } },
      ),
    );
  const ok = async (path: string, body: unknown) => {
    const r = await control(path, body);
    expect([200, 204]).toContain(r.status);
    return r;
  };
  const mutate = async (body: Record<string, unknown>): Promise<string> =>
    ((await (await ok("/__mutate", body)).json()) as { id: string }).id;
  const fault = async (spec: Record<string, unknown>) => {
    await ok("/__fault", spec);
  };
  const dump = async (): Promise<Dump> => (await control("/__dump")).json<Dump>();
  const at = async (path: string) => (await dump()).files.filter((f) => f.path === path);
  const provider = (deps: Partial<GdriveDeps> = {}): Provider =>
    createGdriveProvider(CFG, { fetch: fetchFn, tokens: staticTokens(TOKEN), retry: noSleep, ...deps });
  return { fake, seen, fetchFn, control, mutate, fault, dump, at, provider };
}

/** Sends `parts` in order as the engine does (the carry handed along); returns the receipts and the last carry. */
async function sendParts(
  p: Provider,
  s: UploadSession,
  parts: Uint8Array[],
): Promise<{ receipts: PartReceipt[]; carry: Uint8Array | undefined }> {
  const receipts: PartReceipt[] = [];
  let carry: Uint8Array | undefined;
  for (const [i, part] of parts.entries()) {
    const r = await p.uploadPart(s, i + 1, streamOf(part), part.length, carry);
    receipts.push({ partNumber: r.partNumber, etag: r.etag });
    carry = r.carry === undefined || r.carry.length === 0 ? undefined : r.carry.slice();
  }
  return { receipts, carry };
}

const persisted = (s: UploadSession) => JSON.parse(JSON.stringify(s)) as UploadSession;

// -------------------------------------------------------------------------------- contract

const contract = setup();
providerContract("gdrive", () => contract.provider(), {
  reset: async () => contract.fake.reset(),
  multipart: true,
  copy: true,
  partSize: MiB,
  pendingUploads: async () => (await contract.dump()).sessions.length,
});

// -------------------------------------------------------------------------------- Drive specifics

describe("gdrive adapter", () => {
  it("declares Drive's capabilities", () => {
    expect(setup().provider().capabilities).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: false,
      minPartSize: 262_144,
      maxParts: 10_000,
      maxSingleUpload: 5 * 1024 ** 3,
      maxRequestBody: Number.MAX_SAFE_INTEGER,
      maxNameBytes: 1000,
      maxPathBytes: 16_000,
      atomicMove: false,
      backslashInNames: true,
      caseSensitiveNames: true,
      uploadCarryBytes: 262_144,
      secretSession: true,
      restrictedNames: false,
      scanConcurrency: 4,
      smallReads: 3,
      smallWrites: 3,
    });
    expect(GDRIVE_CASE_SENSITIVE_NAMES).toBe(true);
    expect(GDRIVE_ALIGN).toBe(262_144);
  });

  it("is not capped per request: it sends 8 MiB fragments, under Cloudflare's limit (plan 2026-11-22, R12)", () => {
    expect(setup().provider().capabilities.maxRequestBody).toBe(Number.MAX_SAFE_INTEGER);
    expect(GDRIVE_ALIGN * DEFAULT_FRAGMENT_UNITS).toBe(8 * MiB);
    expect(GDRIVE_ALIGN * DEFAULT_FRAGMENT_UNITS).toBeLessThanOrEqual(MAX_REQUEST_BODY);
  });

  it("every request, upload chunks included, carries the bearer token and goes to www.googleapis.com", async () => {
    const { provider, seen } = setup();
    const p = provider();
    expect(await p.testConnection()).toEqual({ ok: true });
    await p.mkdirs("auth/sub");
    await p.write("auth/sub/a.bin", streamOf(testBytes(10, 1)), 10);
    const partSize = GDRIVE_ALIGN + 7;
    const parts = [testBytes(partSize, 2), testBytes(partSize, 3), testBytes(partSize, 4)];
    const s = await p.beginUpload("auth/sub/mp.bin", { partSize, totalSize: 3 * partSize });
    const { receipts, carry } = await sendParts(p, persisted(s), parts);
    await p.finishUpload(persisted(s), receipts, carry);
    expect(same(await collect(await p.read("auth/sub/mp.bin")), joined(parts))).toBe(true);
    await collect(await p.read("auth/sub/a.bin", { start: 2, end: 5 }));
    await p.list("auth/sub");
    await p.copy("auth/sub/a.bin", "auth/sub/b.bin");
    await p.move("auth/sub/b.bin", "auth/c.bin");
    await p.delete("auth/c.bin");
    const aborted = await p.beginUpload("auth/sub/x.bin", { partSize, totalSize: partSize + 1 });
    await p.abortUpload(aborted);

    expect(seen.filter(isDataPut).length).toBeGreaterThanOrEqual(3);
    expect(seen.some((r) => r.method === "DELETE" && new URL(r.url).searchParams.has("upload_id"))).toBe(true);
    for (const r of seen) {
      expect(new URL(r.url).origin).toBe(ORIGIN);
      expect(r.authorization).toBe(`Bearer ${TOKEN}`);
      expect(r.redirect).toBe("manual");
      // No GET or HEAD through Cloudflare's cache (bug 2026-11-30); no cache mode on the others (review 2026-12-01, I1).
      expect(r.cache, `${r.method} ${r.url}`).toBe(r.method === "GET" || r.method === "HEAD" ? "no-store" : undefined);
    }
  });

  it("a session Location on any other host is Fatal and nothing is sent to it; the same for a persisted session with such a uri", async () => {
    const { seen, fetchFn, provider } = setup();
    const rewrites: ((u: URL) => string)[] = [
      (u) => `https://evil.example.com${u.pathname}${u.search}`,
      (u) => `http://www.googleapis.com${u.pathname}${u.search}`,
      (u) => `https://www.googleapis.com:8443${u.pathname}${u.search}`,
      (u) => `https://user:pw@www.googleapis.com${u.pathname}${u.search}`,
      () => "not a url",
    ];
    const hint: UploadHint = { partSize: GDRIVE_ALIGN, totalSize: GDRIVE_ALIGN + 1 };
    for (const rewrite of rewrites) {
      // The session opening answers with a Location the adapter must refuse.
      const relocating = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const u = new URL(req.url);
        if (!u.pathname.startsWith("/upload/") || u.searchParams.has("upload_id")) return fetchFn(req);
        const res = await fetchFn(req);
        const location = new URL(res.headers.get("location")!);
        return new Response(null, { status: res.status, headers: { location: rewrite(location) } });
      }) as typeof fetch;
      const p = provider({ fetch: relocating });
      expect(await caught(p.write("loc/a.bin", streamOf(testBytes(5)), 5))).toBeInstanceOf(Fatal);
      expect(await caught(p.beginUpload("loc/b.bin", hint))).toBeInstanceOf(Fatal);
      expect(seen.some(isSessionPut)).toBe(false);
    }
    for (const r of seen) expect(new URL(r.url).origin).toBe(ORIGIN);

    // A persisted session whose uri is not Drive's: refused before any request.
    const p = provider();
    const s = await p.beginUpload("loc/c.bin", hint);
    const good = new URL(String(s.uri));
    for (const rewrite of rewrites) {
      const bad = { ...persisted(s), uri: rewrite(good) };
      const before = seen.length;
      expect(await caught(p.uploadPart(bad, 1, streamOf(testBytes(GDRIVE_ALIGN)), GDRIVE_ALIGN))).toBeInstanceOf(Fatal);
      expect(await caught(p.finishUpload(bad, [], new Uint8Array(1)))).toBeInstanceOf(Fatal);
      expect(await caught(p.abortUpload(bad))).toBeInstanceOf(Fatal);
      expect(seen.length).toBe(before);
    }
    // A stub without its uri (the sealed part was lost) is nothing to abort.
    const before = seen.length;
    await p.abortUpload({ kind: "gdrive", path: "loc/c.bin" });
    expect(seen.length).toBe(before);
  });

  it("two instances creating one new path at once: one file survives, the other instance fails concurrent_create and its file is in the trash", async () => {
    const { fetchFn, provider, at } = setup();
    const A = testBytes(1000, 11);
    const B = testBytes(2000, 12);
    // Instance a is held at its first session request (it has resolved the name: nothing there,
    // a create session is open) until b has written the same path.
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => (reached = resolve));
    let held = false;
    const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!held && isSessionPut(req)) {
        held = true;
        reached();
        await open;
        await sleep(5); // a's file is created strictly later than b's
      }
      return fetchFn(req);
    }) as typeof fetch;
    const a = provider({ fetch: gated });
    const b = provider();
    await b.mkdirs("race");
    const pa = a.write("race/new.bin", streamOf(A), A.length);
    await holding;
    await b.write("race/new.bin", streamOf(B), B.length);
    release();
    const e = await caught(pa);
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    expect((e as Fatal).message).toBe("gdrive: another writer created this file at the same time");

    const files = await at("/race/new.bin");
    expect(files).toHaveLength(2);
    const alive = files.filter((f) => !f.trashed);
    expect(alive).toHaveLength(1);
    expect(alive[0]!.md5Checksum).toBe(md5Hex(B));
    expect(files.find((f) => f.trashed)!.md5Checksum).toBe(md5Hex(A));
    expect(same(await collect(await b.read("race/new.bin")), B)).toBe(true);
    expect(same(await collect(await a.read("race/new.bin")), B)).toBe(true);
  });

  it("two instances finishing create sessions for one path: the same outcome", async () => {
    const { provider, at, dump } = setup();
    const a = provider();
    const b = provider();
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 21), testBytes(partSize, 22), testBytes(partSize, 23)];
    const B = [testBytes(partSize, 31), testBytes(partSize, 32), testBytes(partSize, 33)];
    await a.mkdirs("race2");
    const sa = persisted(await a.beginUpload("race2/f.bin", hint));
    const sb = persisted(await b.beginUpload("race2/f.bin", hint));
    // Never one session for two uploads: each beginUpload opens its own.
    expect(sa.uri).not.toBe(sb.uri);
    expect((await dump()).sessions).toHaveLength(2);
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, B);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5); // b's file is created strictly later than a's
    const e = await caught(b.finishUpload(sb, rb.receipts, rb.carry));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");

    const files = await at("/race2/f.bin");
    expect(files).toHaveLength(2);
    const alive = files.filter((f) => !f.trashed);
    expect(alive).toHaveLength(1);
    expect(alive[0]!.md5Checksum).toBe(md5Hex(joined(A)));
    expect(files.find((f) => f.trashed)!.md5Checksum).toBe(md5Hex(joined(B)));
  });

  // Real account, 2026-12-18: a step the platform started again wrote the same bytes a second time
  // before the first attempt's file was listed. The survivor holds exactly our bytes (Drive's md5 in
  // the completion answer equals the survivor's), so ours is removed and the write succeeds.
  it("two instances writing the SAME bytes to one new path at once: the later write succeeds, one live file holds the bytes, ours is in the trash", async () => {
    const { fetchFn, provider, at } = setup();
    const A = testBytes(1000, 13);
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => (reached = resolve));
    let held = false;
    const gated = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!held && isSessionPut(req)) {
        held = true;
        reached();
        await open;
        await sleep(5); // a's file is created strictly later than b's
      }
      return fetchFn(req);
    }) as typeof fetch;
    const a = provider({ fetch: gated });
    const b = provider();
    await b.mkdirs("race3");
    const pa = a.write("race3/new.bin", streamOf(A), A.length);
    await holding;
    await b.write("race3/new.bin", streamOf(A), A.length);
    release();
    await pa;

    const files = await at("/race3/new.bin");
    expect(files).toHaveLength(2);
    const alive = files.filter((f) => !f.trashed);
    expect(alive).toHaveLength(1);
    expect(alive[0]!.md5Checksum).toBe(md5Hex(A));
    expect(files.find((f) => f.trashed)!.md5Checksum).toBe(md5Hex(A));
    expect(same(await collect(await a.read("race3/new.bin")), A)).toBe(true);
  });

  it("two instances finishing create sessions with the SAME bytes for one path: the later finish succeeds, one live file holds the bytes", async () => {
    const { provider, at } = setup();
    const a = provider();
    const b = provider();
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 41), testBytes(partSize, 42), testBytes(partSize, 43)];
    await a.mkdirs("race4");
    const sa = persisted(await a.beginUpload("race4/f.bin", hint));
    const sb = persisted(await b.beginUpload("race4/f.bin", hint));
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, A);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5); // b's file is created strictly later than a's
    await b.finishUpload(sb, rb.receipts, rb.carry);

    const files = await at("/race4/f.bin");
    expect(files).toHaveLength(2);
    const alive = files.filter((f) => !f.trashed);
    expect(alive).toHaveLength(1);
    expect(alive[0]!.md5Checksum).toBe(md5Hex(joined(A)));
    expect(files.find((f) => f.trashed)!.md5Checksum).toBe(md5Hex(joined(A)));

    // The step is started again after that success: the session answers with ours, now in the
    // trash, and the copy that stays holds exactly our bytes. Still a success; nothing changes.
    await b.finishUpload(sb, rb.receipts, rb.carry);
    expect(await at("/race4/f.bin")).toEqual(files);
  });

  it("a 401 refreshes once and retries; a second 401 → AuthExpired", async () => {
    {
      const { provider, seen } = setup({ isLive: (t) => t === "fresh" });
      let current = "stale";
      const rejected: string[] = [];
      const tokens: AccessTokens = {
        get: async () => current,
        reject: (t) => {
          rejected.push(t);
          current = "fresh";
        },
      };
      const p = provider({ tokens });
      expect(await p.stat("nothing.bin")).toBeNull();
      expect(rejected).toEqual(["stale"]);
      expect(seen.map((r) => r.authorization)).toEqual(["Bearer stale", "Bearer fresh"]);
    }
    {
      const { provider, seen } = setup({ isLive: () => false });
      const issued = ["first", "second", "third", "fourth", "fifth"];
      const rejected: string[] = [];
      const tokens: AccessTokens = {
        get: async () => issued[rejected.length]!,
        reject: (t) => {
          rejected.push(t);
        },
      };
      const p = provider({ tokens });
      const e = await caught(p.stat("nothing.bin"));
      expect(e).toBeInstanceOf(AuthExpired);
      expect((e as AuthExpired).message).not.toContain("first");
      expect(seen.map((r) => r.authorization)).toEqual(["Bearer first", "Bearer second"]);
      expect(rejected).toEqual(["first", "second"]);
      expect(await p.testConnection()).toEqual({ ok: false, detail: "Google access was revoked or expired — reconnect" });
    }
  });

  it("403 userRateLimitExceeded → RateLimited (retried); 403 storageQuotaExceeded → Fatal with that code, not AuthExpired", async () => {
    const { provider, fault, seen } = setup();
    const p = provider();
    await fault({ method: "GET", pathPrefix: "/drive/v3/files", status: 403, count: 1, reason: "userRateLimitExceeded" });
    expect(await p.stat("none.bin")).toBeNull();
    expect(seen).toHaveLength(2);

    await fault({ method: "POST", pathPrefix: "/upload/", status: 403, count: 1, reason: "storageQuotaExceeded" });
    const e = await caught(p.write("q.bin", streamOf(testBytes(3)), 3));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).not.toBeInstanceOf(AuthExpired);
    expect((e as Fatal).code).toBe("storageQuotaExceeded");
    expect((e as Fatal).status).toBe(403);

    // classifyGdrive itself (D16).
    const drive = (status: number, reason: string, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ error: { code: status, message: "m /secret/path", errors: [{ domain: "global", reason, message: "m" }] } }), {
        status,
        headers: { "content-type": "application/json", ...headers },
      });
    expect(await classifyGdrive(new Response("{}", { status: 200 }), "gdrive op")).toBeNull();
    const limited = await classifyGdrive(drive(403, "rateLimitExceeded", { "retry-after": "3" }), "gdrive op");
    expect(limited).toBeInstanceOf(RateLimited);
    expect(limited!.retryAfterMs).toBe(3000);
    expect(await classifyGdrive(drive(403, "userRateLimitExceeded"), "gdrive op")).toBeInstanceOf(RateLimited);
    expect(await classifyGdrive(drive(429, "rateLimitExceeded"), "gdrive op")).toBeInstanceOf(RateLimited);
    const quota = await classifyGdrive(drive(403, "storageQuotaExceeded"), "gdrive op");
    expect(quota).toBeInstanceOf(Fatal);
    expect(quota!.code).toBe("storageQuotaExceeded");
    expect(quota!.message).toBe("gdrive op failed: HTTP 403 (storageQuotaExceeded)");
    expect(await classifyGdrive(drive(401, "authError"), "gdrive op")).toBeInstanceOf(AuthExpired);
    expect(await classifyGdrive(drive(404, "notFound"), "gdrive op")).toBeInstanceOf(NotFound);
    expect(await classifyGdrive(drive(503, "backendError"), "gdrive op")).toBeInstanceOf(Transient);
    expect(await classifyGdrive(new Response(null, { status: 302, headers: { location: "https://x/" } }), "gdrive op")).toBeInstanceOf(Fatal);
    expect(await classifyGdrive(new Response("not json", { status: 400 }), "gdrive op")).toBeInstanceOf(Fatal);
  });

  it("two files of one name: stat, read, write, delete, copy and move of that path are Fatal duplicate_name, and nothing changes", async () => {
    const { provider, mutate, dump } = setup();
    const p = provider();
    await mutate({ parent: "/dup", name: "same.bin", bytes: b64(testBytes(4, 1)) });
    await mutate({ parent: "/dup", name: "same.bin", bytes: b64(testBytes(5, 2)) });
    await mutate({ parent: "/dup", name: "other.bin", bytes: b64(testBytes(6, 3)) });
    const before = await dump();
    const ops: (() => Promise<unknown>)[] = [
      () => p.stat("dup/same.bin"),
      () => p.read("dup/same.bin"),
      () => p.write("dup/same.bin", streamOf(testBytes(7)), 7),
      () => p.beginUpload("dup/same.bin", { partSize: GDRIVE_ALIGN, totalSize: GDRIVE_ALIGN + 1 }),
      () => p.delete("dup/same.bin"),
      () => p.copy("dup/same.bin", "dup/c.bin"),
      () => p.copy("dup/other.bin", "dup/same.bin"),
      () => p.move("dup/same.bin", "dup/m.bin"),
      () => p.move("dup/other.bin", "dup/same.bin"),
    ];
    for (const op of ops) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("duplicate_name");
      expect((e as Fatal).message).toBe("gdrive: two items share a name in one folder");
    }
    const after = await dump();
    expect(after.files).toEqual(before.files);
    expect(after.sessions).toEqual([]);
  });

  it("two folders of one name: list of the folder is Fatal duplicate_name; the parent's listing marks both unsupported 'duplicate'", async () => {
    const { provider, mutate } = setup();
    const p = provider();
    await mutate({ parent: "/top", name: "twin", mimeType: FOLDER });
    await mutate({ parent: "/top", name: "twin", mimeType: FOLDER });
    await mutate({ parent: "/top", name: "plain.txt", bytes: b64(testBytes(3)) });
    for (const op of [() => p.list("top/twin"), () => p.stat("top/twin/x"), () => p.mkdirs("top/twin/sub")]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("duplicate_name");
    }
    const page = await p.list("top");
    expect(page.entries.map((e) => e.path)).toEqual(["top/plain.txt"]);
    expect(page.unsupported).toEqual([
      { path: "top/twin", isDir: true, reason: "duplicate" },
      { path: "top/twin", isDir: true, reason: "duplicate" },
    ]);
  });

  it("a file and a folder of one name are both unsupported 'duplicate' with isDir: true (the folder's contents stay protected)", async () => {
    const { provider, mutate } = setup();
    const p = provider();
    await mutate({ parent: "/mixed", name: "both", bytes: b64(testBytes(3)) });
    await mutate({ parent: "/mixed", name: "both", mimeType: FOLDER });
    const page = await p.list("mixed");
    expect(page.entries).toEqual([]);
    expect(page.unsupported).toEqual([
      { path: "mixed/both", isDir: true, reason: "duplicate" },
      { path: "mixed/both", isDir: true, reason: "duplicate" },
    ]);
    const e = await caught(p.list("mixed/both"));
    expect((e as Fatal).code).toBe("duplicate_name");
  });

  it("'Hello.txt' and 'hello.txt' are two files: each stats and reads as itself", async () => {
    const { provider, at } = setup();
    const p = provider();
    const upper = testBytes(5, 1);
    const lower = testBytes(7, 2);
    await p.mkdirs("case");
    await p.write("case/Hello.txt", streamOf(upper), upper.length);
    await p.write("case/hello.txt", streamOf(lower), lower.length);
    expect((await p.stat("case/Hello.txt"))?.size).toBe(5);
    expect((await p.stat("case/hello.txt"))?.size).toBe(7);
    expect(await p.stat("case/HELLO.txt")).toBeNull();
    expect(same(await collect(await p.read("case/Hello.txt")), upper)).toBe(true);
    expect(same(await collect(await p.read("case/hello.txt")), lower)).toBe(true);
    expect(await at("/case/Hello.txt")).toHaveLength(1);
    expect(await at("/case/hello.txt")).toHaveLength(1);
    expect((await p.list("case")).entries.map((e) => e.path).sort()).toEqual(["case/Hello.txt", "case/hello.txt"]);
  });

  it("a name with an apostrophe or backslash resolves (query escaping)", async () => {
    expect(escapeQuery("a'b\\c")).toBe("a\\'b\\\\c");
    expect(escapeQuery("plain")).toBe("plain");
    const { provider } = setup();
    const p = provider();
    const names = ["it's.txt", "back\\slash.txt", "mix\\'ed.txt", "'", "\\"];
    await p.mkdirs("q/it's dir");
    for (const [i, n] of names.entries()) await p.write(`q/it's dir/${n}`, streamOf(testBytes(i + 1, i)), i + 1);
    for (const [i, n] of names.entries()) {
      expect((await p.stat(`q/it's dir/${n}`))?.size).toBe(i + 1);
      expect(same(await collect(await p.read(`q/it's dir/${n}`)), testBytes(i + 1, i))).toBe(true);
    }
    const listed = (await p.list("q/it's dir")).entries.map((e) => e.path).sort();
    expect(listed).toEqual(names.map((n) => `q/it's dir/${n}`).sort());
  });

  it("write onto an existing file keeps its id and replaces the bytes; a retried write after a landed create updates, never duplicates", async () => {
    const { provider, fetchFn, at } = setup();
    const p = provider();
    await p.mkdirs("w");
    await p.write("w/f.bin", streamOf(testBytes(10, 1)), 10);
    const [first] = await at("/w/f.bin");
    const next = testBytes(20, 2);
    await p.write("w/f.bin", streamOf(next), next.length);
    const files = await at("/w/f.bin");
    expect(files).toHaveLength(1);
    expect(files[0]!.id).toBe(first!.id);
    expect(files[0]!.md5Checksum).toBe(md5Hex(next));

    // The create lands, its answer is lost, and the write fails (one attempt): the step retries.
    let lost = false;
    const losing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!lost && isSessionPut(req) && /^bytes \d+-/.test(req.headers.get("content-range") ?? "")) {
        lost = true;
        const res = await fetchFn(req);
        await res.body?.cancel();
        throw new TypeError("connection reset");
      }
      return fetchFn(req);
    }) as typeof fetch;
    const once = provider({ fetch: losing, retry: { attempts: 1, sleep: noSleep.sleep } });
    const third = testBytes(30, 3);
    expect(await caught(once.write("w/new.bin", streamOf(third), third.length))).toBeInstanceOf(Transient);
    const landed = await at("/w/new.bin");
    expect(landed).toHaveLength(1);
    expect(landed[0]!.md5Checksum).toBe(md5Hex(third));
    const fourth = testBytes(40, 4);
    await p.write("w/new.bin", streamOf(fourth), fourth.length);
    const after = await at("/w/new.bin");
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(landed[0]!.id);
    expect(after[0]!.md5Checksum).toBe(md5Hex(fourth));
  });

  it("parallel mkdirs of one path from one instance create one folder", async () => {
    const { provider, dump, seen } = setup();
    const p = provider();
    await Promise.all(Array.from({ length: 5 }, () => p.mkdirs("pm/a/b")));
    await Promise.all([p.mkdirs("pm/a/b/c"), p.mkdirs("pm/a/b/d"), p.mkdirs("pm/a/b/c")]);
    const folders = (await dump()).files.filter((f) => f.mimeType === FOLDER).map((f) => f.path);
    expect(folders).toEqual(["/pm", "/pm/a", "/pm/a/b", "/pm/a/b/c", "/pm/a/b/d"]);
    const creates = seen.filter((r) => r.method === "POST" && new URL(r.url).pathname === "/drive/v3/files");
    expect(creates).toHaveLength(5);
  });

  it("lists several folders at once: the same pages as one at a time, folder ids resolved through shared parents (scan-parallel, R2)", async () => {
    const { provider, fetchFn, mutate, seen } = setup();
    // Two levels above the eight folders: nest/g0/f0..f3 and nest/g1/f4..f7.
    const dirs = Array.from({ length: 8 }, (_, i) => `nest/g${i < 4 ? 0 : 1}/f${i}`);
    for (const [i, dir] of dirs.entries()) {
      await mutate({ parent: `/${dir}`, name: "a.bin", bytes: b64(testBytes(i + 1, i)) });
      await mutate({ parent: `/${dir}`, name: "b.bin", bytes: b64(testBytes(i + 2, i + 10)) });
      // f5 also holds a folder.
      if (i === 5) await mutate({ parent: `/${dir}`, name: "sub", mimeType: FOLDER });
    }
    // Each request waits a few ms before its answer, so the lookups and lists of one instance overlap.
    let inFlight = 0;
    let peak = 0;
    const held = (async (input: RequestInfo | URL, init?: RequestInit) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await sleep(5);
        return await fetchFn(input, init);
      } finally {
        inFlight--;
      }
    }) as typeof fetch;

    let mark = seen.length;
    const shared = provider({ fetch: held });
    const together = await Promise.all(dirs.map((d) => shared.list(d)));
    const sharedRequests = seen.length - mark;
    expect(peak).toBeGreaterThan(1); // the lists did run at the same time

    mark = seen.length;
    const alone: ListPage[] = [];
    for (const d of dirs) alone.push(await provider().list(d));
    const separateRequests = seen.length - mark;
    expect(alone.map((p) => p.entries.length)).toEqual([2, 2, 2, 2, 2, 3, 2, 2]);
    expect(alone[5]!.entries.find((e) => e.path === "nest/g1/f5/sub")?.isDir).toBe(true);
    expect(together).toEqual(alone);
    // Shared lookups of nest, g0 and g1: never more requests than eight separate instances send.
    expect(sharedRequests).toBeGreaterThan(0);
    expect(sharedRequests).toBeLessThanOrEqual(separateRequests);
  });

  it("writes smallWrites (3) small files at once: the same bytes as one at a time, each folder made once (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn, dump } = setup();
    const held = heldFetch(fetchFn);
    const p = provider({ fetch: held.fetch });
    expect(p.capabilities.smallWrites).toBe(3);
    await smallFilesAtOnce(p, provider(), p.capabilities.smallWrites);
    expect(held.peak()).toBeGreaterThan(1); // the files did run at the same time
    // No twin folder from two files starting in one new folder, nothing left in the trash.
    const all = (await dump()).files;
    expect(all.filter((f) => f.mimeType === FOLDER).map((f) => f.path)).toEqual(["/lane", "/lane/new", "/lane/new/deeper", "/lane/old"]);
    expect(all.filter((f) => f.trashed)).toEqual([]);
  });

  it("reads smallReads (3) small files at once: each the bytes written (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn } = setup();
    const held = heldFetch(fetchFn);
    const p = provider({ fetch: held.fetch });
    expect(p.capabilities.smallReads).toBe(3);
    await smallReadsAtOnce(p, provider(), p.capabilities.smallReads);
    expect(held.peak()).toBeGreaterThan(1);
  });

  it("a folder created concurrently by another client is merged: one survives, ours is removed when empty", async () => {
    const { provider, fetchFn, mutate, dump, at } = setup();
    await provider().mkdirs("merge");
    let otherId = "";
    let raced = false;
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!raced && req.method === "POST" && new URL(req.url).pathname === "/drive/v3/files") {
        const meta = JSON.parse(await req.clone().text()) as { name?: string };
        if (meta.name === "shared") {
          raced = true;
          otherId = await mutate({ parent: "/merge", name: "shared", mimeType: FOLDER });
          await sleep(5); // ours is created strictly later
        }
      }
      return fetchFn(req);
    }) as typeof fetch;
    const p = provider({ fetch: racing });
    await p.mkdirs("merge/shared");
    await p.write("merge/shared/x.bin", streamOf(testBytes(4)), 4);
    expect(raced).toBe(true);
    const folders = await at("/merge/shared");
    expect(folders.filter((f) => !f.trashed).map((f) => f.id)).toEqual([otherId]);
    expect(folders.filter((f) => f.trashed)).toHaveLength(1);
    const [x] = (await dump()).files.filter((f) => f.path === "/merge/shared/x.bin");
    expect(x!.parent).toBe(otherId);
  });

  it("(final review B M-2) a file of the folder's name committed while the folder is created wins: ours is removed and mkdirs fails 'a file is in the way'", async () => {
    const { provider, fetchFn, mutate, at } = setup();
    await provider().mkdirs("tw");
    let fileId = "";
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (fileId === "" && req.method === "POST" && new URL(req.url).pathname === "/drive/v3/files") {
        const meta = JSON.parse(await req.clone().text()) as { name?: string; mimeType?: string };
        if (meta.name === "a" && meta.mimeType === FOLDER) {
          // The file `a` of the same batch (S3 keys `a` and `a/b`) commits first.
          fileId = await mutate({ parent: "/tw", name: "a", bytes: b64(testBytes(5, 61)) });
          await sleep(5);
        }
      }
      return fetchFn(req);
    }) as typeof fetch;
    const p = provider({ fetch: racing });
    const e = await caught(p.write("tw/a/b.bin", streamOf(testBytes(4, 62)), 4));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).message).toBe("gdrive mkdirs: a file is in the way");
    expect(fileId).not.toBe("");
    const named = await at("/tw/a");
    expect(named.filter((f) => !f.trashed).map((f) => [f.id, f.mimeType === FOLDER])).toEqual([[fileId, false]]);
    expect(named.filter((f) => f.trashed && f.mimeType === FOLDER)).toHaveLength(1);
    // From then on the path is consistent: the file stays itself, the folder path fails the same way.
    expect((await p.stat("tw/a"))?.size).toBe(5);
    const again = await caught(p.mkdirs("tw/a"));
    expect((again as Fatal).message).toBe("gdrive mkdirs: a file is in the way");
  });

  it("multipart of 3 parts of 1 MiB + 16: the file appears only at finishUpload; its md5 is the md5 of the bytes", async () => {
    const { provider, at, dump } = setup();
    const p = provider();
    const partSize = MiB + 16;
    const parts = [testBytes(partSize, 41), testBytes(partSize, 42), testBytes(partSize, 43)];
    await p.mkdirs("mp");
    const s = persisted(await p.beginUpload("mp/big.bin", { partSize, totalSize: 3 * partSize }));
    expect(s).toMatchObject({ kind: "gdrive", path: "mp/big.bin", total: 3 * partSize, partSize });
    let carry: Uint8Array | undefined;
    const receipts: PartReceipt[] = [];
    for (const [i, part] of parts.entries()) {
      const r = await p.uploadPart(s, i + 1, streamOf(part), part.length, carry);
      expect(r.partNumber).toBe(i + 1);
      expect(r.etag).toBe(String((i + 1) * partSize));
      expect(r.carry!.length).toBeLessThanOrEqual(p.capabilities.uploadCarryBytes);
      receipts.push({ partNumber: r.partNumber, etag: r.etag });
      carry = r.carry!.length === 0 ? undefined : r.carry!.slice();
      expect(await at("/mp/big.bin")).toEqual([]);
    }
    await p.finishUpload(s, receipts, carry);
    const files = await at("/mp/big.bin");
    expect(files).toHaveLength(1);
    expect(files[0]!.size).toBe(3 * partSize);
    expect(files[0]!.md5Checksum).toBe(md5Hex(joined(parts)));
    expect((await p.stat("mp/big.bin"))?.validator).toBe(md5Hex(joined(parts)));
    expect((await dump()).sessions).toEqual([]);
  });

  it("uploadPart retried after a full send resends nothing; finishUpload twice is a no-op the second time", async () => {
    const { provider, seen, at } = setup();
    const p = provider();
    const partSize = MiB + 16;
    const parts = [testBytes(partSize, 51), testBytes(partSize, 52), testBytes(partSize, 53)];
    await p.mkdirs("rp");
    const s = persisted(await p.beginUpload("rp/f.bin", { partSize, totalSize: 3 * partSize }));
    const dataPuts = () => seen.filter(isDataPut).length;
    const r1 = await p.uploadPart(s, 1, streamOf(parts[0]!), partSize);
    const sent = dataPuts();
    expect(sent).toBeGreaterThan(0);
    const again = await p.uploadPart(s, 1, streamOf(parts[0]!), partSize);
    expect(dataPuts()).toBe(sent);
    expect(same(again.carry!, r1.carry!)).toBe(true);
    const r2 = await p.uploadPart(s, 2, streamOf(parts[1]!), partSize, r1.carry!.slice());
    const r3 = await p.uploadPart(s, 3, streamOf(parts[2]!), partSize, r2.carry!.slice());
    const receipts = [r1, r2, r3].map((r) => ({ partNumber: r.partNumber, etag: r.etag }));
    await p.finishUpload(s, receipts, r3.carry!.slice());
    const [done] = await at("/rp/f.bin");
    const before = dataPuts();
    await p.finishUpload(s, receipts, r3.carry!.slice());
    expect(dataPuts()).toBe(before);
    const files = await at("/rp/f.bin");
    expect(files).toEqual([done]);
    expect(files[0]!.md5Checksum).toBe(md5Hex(joined(parts)));
  });

  it("an expired session → NotFound; abortUpload of one is success", async () => {
    const { provider, control, dump } = setup();
    const p = provider();
    const s = persisted(await p.beginUpload("exp/f.bin", { partSize: GDRIVE_ALIGN, totalSize: 2 * GDRIVE_ALIGN }));
    const [session] = (await dump()).sessions;
    expect((await control("/__expire-session", { uploadId: session!.uploadId })).status).toBe(204);
    const e = await caught(p.uploadPart(s, 1, streamOf(testBytes(GDRIVE_ALIGN)), GDRIVE_ALIGN));
    expect(e).toBeInstanceOf(NotFound);
    expect((e as NotFound).message).toBe("gdrive upload session expired");
    expect(await caught(p.finishUpload(s, [], new Uint8Array(GDRIVE_ALIGN)))).toBeInstanceOf(NotFound);
    await p.abortUpload(s);
    await p.abortUpload(s); // twice: still success
  });

  it("read with ifMatch of a replaced file → PreconditionFailed; a 200 to a ranged read is cut to the range", async () => {
    const { provider, mutate, fault, at } = setup();
    const p = provider();
    const data = testBytes(4096, 61);
    await p.mkdirs("r");
    await p.write("r/f.bin", streamOf(data), data.length);
    const st = await p.stat("r/f.bin");
    expect(st).toMatchObject({ path: "r/f.bin", size: 4096, isDir: false, validator: md5Hex(data) });
    expect(same(await collect(await p.read("r/f.bin", undefined, { ifMatch: st!.validator! })), data)).toBe(true);
    const [file] = await at("/r/f.bin");
    const other = testBytes(4096, 62);
    await mutate({ id: file!.id, bytes: b64(other) });
    expect(await caught(p.read("r/f.bin", undefined, { ifMatch: st!.validator! }))).toBeInstanceOf(PreconditionFailed);
    expect(await caught(p.read("r/f.bin", { start: 0, end: 10 }, { ifMatch: st!.validator! }))).toBeInstanceOf(PreconditionFailed);

    expect(same(await collect(await p.read("r/f.bin", { start: 5, end: 1000 })), other.subarray(5, 1000))).toBe(true);
    await fault({ method: "GET", pathPrefix: "/drive/v3/files/", status: 200, count: 1, query: "alt=media" });
    expect(same(await collect(await p.read("r/f.bin", { start: 5, end: 1000 })), other.subarray(5, 1000))).toBe(true);
    expect(same(await collect(await p.read("r/f.bin", { start: 10, end: 10 })), new Uint8Array(0))).toBe(true);
    expect(await caught(p.read("r/missing.bin"))).toBeInstanceOf(NotFound);
    expect(await caught(p.read("r"))).toBeInstanceOf(Fatal);
  });

  it("delete moves to the trash by default and deletes permanently with trash: false", async () => {
    const { provider, at } = setup();
    const p = provider();
    await p.mkdirs("del");
    await p.write("del/a.bin", streamOf(testBytes(3)), 3);
    await p.delete("del/a.bin");
    expect(await p.stat("del/a.bin")).toBeNull();
    expect(await at("/del/a.bin")).toMatchObject([{ trashed: true, explicitlyTrashed: true }]);

    const q = provider({ trash: false });
    await q.write("del/b.bin", streamOf(testBytes(3)), 3);
    await q.delete("del/b.bin");
    expect(await at("/del/b.bin")).toEqual([]);

    await p.delete("del/never.bin"); // not found → success
    await p.delete("nowhere/never.bin");
    expect(await caught(p.delete("del"))).toBeInstanceOf(Fatal);
    expect(await caught(p.delete(""))).toBeInstanceOf(Fatal);
  });

  it("Google-native files are listed as unsupported 'native' (without exportSizes); a shortcut, to a file or to a folder, as 'link'", async () => {
    const { provider, mutate } = setup();
    const p = provider();
    await mutate({ parent: "/n", name: "Report", mimeType: DOC });
    const fileId = await mutate({ parent: "/n", name: "real.bin", bytes: b64(testBytes(9)) });
    const dirId = await mutate({ parent: "/n", name: "dir", mimeType: FOLDER });
    await mutate({ parent: "/n", name: "to-file", mimeType: SHORTCUT, targetId: fileId });
    await mutate({ parent: "/n", name: "to-dir", mimeType: SHORTCUT, targetId: dirId });
    const page = await p.list("n");
    expect(page.entries.map((e) => [e.path, e.isDir, e.size]).sort()).toEqual([
      ["n/dir", true, 0],
      ["n/real.bin", false, 9],
    ]);
    const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : 1);
    expect([...(page.unsupported ?? [])].sort(byPath)).toEqual([
      { path: "n/Report", isDir: false, reason: "native" },
      { path: "n/to-dir", isDir: true, reason: "link" },
      { path: "n/to-file", isDir: false, reason: "link" },
    ]);
    expect(await caught(p.read("n/Report"))).toBeInstanceOf(Fatal);
    expect(await caught(p.stat("n/to-dir"))).toBeInstanceOf(Fatal);
    expect(await caught(p.write("n/Report", streamOf(testBytes(1)), 1))).toBeInstanceOf(Fatal);
  });

  it("beginUpload without a hint is Fatal and sends nothing", async () => {
    const { provider, seen } = setup();
    const p = provider();
    const hints: (UploadHint | undefined)[] = [
      undefined,
      { partSize: 0, totalSize: 10 },
      { partSize: 10, totalSize: 0 },
      { partSize: -1, totalSize: 10 },
      { partSize: 1.5, totalSize: 10 },
      { partSize: 10, totalSize: Number.NaN },
    ];
    for (const hint of hints) {
      const e = await caught(p.beginUpload("h/f.bin", hint));
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe("gdrive beginUpload: the part size and total size are required");
    }
    expect(seen).toEqual([]);
  });

  it("the provider defines no close(); the contract's close case is skipped", () => {
    expect(setup().provider().close).toBeUndefined();
  });

  it("testConnection reads the account; other failures have fixed texts", async () => {
    const { provider, fault } = setup();
    expect(await provider().testConnection()).toEqual({ ok: true });
    await fault({ method: "GET", pathPrefix: "/drive/v3/about", status: 403, count: 1, reason: "insufficientPermissions" });
    expect(await provider().testConnection()).toEqual({ ok: false, detail: "Google Drive refused the request — check the app's access" });
    await fault({ method: "GET", pathPrefix: "/drive/v3/about", status: 503, count: 4 });
    expect(await provider().testConnection()).toEqual({ ok: false, detail: "Google Drive is not answering — try again later" });
  });

  it("no error message contains a path, a token or a session URI", async () => {
    const { provider, mutate, fault, control, dump } = setup();
    const p = provider();
    const NAME = "secret-name-Q9z";
    await mutate({ parent: `/${NAME}`, name: NAME, bytes: b64(testBytes(3)) });
    await mutate({ parent: `/${NAME}`, name: NAME, bytes: b64(testBytes(4)) });
    await p.mkdirs(`d-${NAME}`);
    await p.mkdirs(`d-${NAME}/${NAME}`);
    await p.write(`d-${NAME}/f-${NAME}`, streamOf(testBytes(5)), 5);
    const st = await p.stat(`d-${NAME}/f-${NAME}`);
    const s = persisted(await p.beginUpload(`d-${NAME}/u-${NAME}`, { partSize: GDRIVE_ALIGN, totalSize: 2 * GDRIVE_ALIGN }));
    const uri = String(s.uri);
    const uploadId = new URL(uri).searchParams.get("upload_id")!;

    const errors: unknown[] = [];
    const push = async (op: Promise<unknown>) => errors.push(await caught(op));
    await push(p.stat(`${NAME}/${NAME}`));
    await push(p.read(`d-${NAME}/missing-${NAME}`));
    await push(p.list(`d-${NAME}/missing-${NAME}`));
    await push(p.write(`d-${NAME}/${NAME}`, streamOf(testBytes(1)), 1));
    await push(p.delete(`d-${NAME}`));
    await push(p.copy(`d-${NAME}/missing-${NAME}`, `d-${NAME}/x`));
    await push(p.move(`d-${NAME}/missing-${NAME}`, `d-${NAME}/x`));
    await mutate({ id: (await dump()).files.find((f) => f.name === `f-${NAME}`)!.id, bytes: b64(testBytes(6)) });
    await push(p.read(`d-${NAME}/f-${NAME}`, undefined, { ifMatch: st!.validator! }));
    await push(p.uploadPart({ ...s, uri: uri.replace("www.googleapis.com", "evil.example.com") }, 1, streamOf(testBytes(1)), 1));
    await fault({ method: "POST", pathPrefix: "/upload/", status: 403, count: 1, reason: "storageQuotaExceeded" });
    await push(p.write(`d-${NAME}/q-${NAME}`, streamOf(testBytes(2)), 2));
    await fault({ method: "PUT", pathPrefix: "/upload/", status: 400, count: 1 });
    await push(p.uploadPart(s, 1, streamOf(testBytes(GDRIVE_ALIGN)), GDRIVE_ALIGN));
    expect((await control("/__expire-session", { uploadId })).status).toBe(204);
    await push(p.uploadPart(s, 1, streamOf(testBytes(GDRIVE_ALIGN)), GDRIVE_ALIGN));
    const denied = setup({ isLive: () => false }).provider({ tokens: staticTokens(TOKEN) });
    await push(denied.stat(`d-${NAME}/f-${NAME}`));

    const ids = (await dump()).files.map((f) => f.id);
    expect(errors).toHaveLength(13);
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      const text = `${(e as ProviderError).message} ${(e as ProviderError).code ?? ""}`;
      for (const secret of [NAME, TOKEN, uri, uploadId, "evil.example.com", ...ids]) expect(text).not.toContain(secret);
    }
  });

  // ------------------------------------------------------------------------------ fix round 1

  it("a retried finishUpload after losing D20, the survivor since removed, fails instead of reporting a file in the trash", async () => {
    const { provider, at } = setup();
    const a = provider();
    const b = provider();
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 81), testBytes(partSize, 82), testBytes(partSize, 83)];
    const B = [testBytes(partSize, 91), testBytes(partSize, 92), testBytes(partSize, 93)];
    await a.mkdirs("lost");
    const sa = persisted(await a.beginUpload("lost/f.bin", hint));
    const sb = persisted(await b.beginUpload("lost/f.bin", hint));
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, B);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5); // b's file is created strictly later than a's
    expect(((await caught(b.finishUpload(sb, rb.receipts, rb.carry))) as Fatal).code).toBe("concurrent_create");
    await a.delete("lost/f.bin"); // the survivor goes too
    expect(await at("/lost/f.bin")).toMatchObject([{ trashed: true }, { trashed: true }]);
    // The session still answers "done" with b's file; b's file is in the trash: not a success.
    const e = await caught(b.finishUpload(sb, rb.receipts, rb.carry));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    expect((await at("/lost/f.bin")).every((f) => f.trashed)).toBe(true);
  });

  it("a completion answer without md5Checksum against a survivor of the same bytes: still concurrent_create, ours in the trash (the md5 is never computed here)", async () => {
    const { provider, fetchFn, at } = setup();
    // b's session answers its completion without md5Checksum.
    const noMd5 = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const res = await fetchFn(req);
      if (isSessionPut(req) && (res.status === 200 || res.status === 201)) {
        const answer = (await res.json()) as Record<string, unknown>;
        const rest = Object.fromEntries(Object.entries(answer).filter(([k]) => k !== "md5Checksum"));
        return new Response(JSON.stringify(rest), { status: res.status, headers: { "content-type": "application/json" } });
      }
      return res;
    }) as typeof fetch;
    const a = provider();
    const b = provider({ fetch: noMd5 });
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 121), testBytes(partSize, 122), testBytes(partSize, 123)];
    await a.mkdirs("nomd5");
    const sa = persisted(await a.beginUpload("nomd5/f.bin", hint));
    const sb = persisted(await b.beginUpload("nomd5/f.bin", hint));
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, A);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5); // b's file is created strictly later than a's
    const e = await caught(b.finishUpload(sb, rb.receipts, rb.carry));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    const files = await at("/nomd5/f.bin");
    expect(files.filter((f) => !f.trashed)).toHaveLength(1);
    expect(files.filter((f) => f.trashed)).toHaveLength(1);
  });

  it("a finish started again after losing D20 to a live survivor of DIFFERENT bytes, ours in the trash: still concurrent_create, nothing changes", async () => {
    const { provider, at } = setup();
    const a = provider();
    const b = provider();
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 131), testBytes(partSize, 132), testBytes(partSize, 133)];
    const B = [testBytes(partSize, 141), testBytes(partSize, 142), testBytes(partSize, 143)];
    await a.mkdirs("again");
    const sa = persisted(await a.beginUpload("again/f.bin", hint));
    const sb = persisted(await b.beginUpload("again/f.bin", hint));
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, B);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5);
    expect(((await caught(b.finishUpload(sb, rb.receipts, rb.carry))) as Fatal).code).toBe("concurrent_create");
    const left = await at("/again/f.bin");
    expect(left.filter((f) => !f.trashed).map((f) => f.md5Checksum)).toEqual([md5Hex(joined(A))]);
    const e = await caught(b.finishUpload(sb, rb.receipts, rb.carry));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    expect(await at("/again/f.bin")).toEqual(left);
  });

  it("a completion answer without the file: the listing decides (one match is ours; two are refused duplicate_name and nothing is removed)", async () => {
    const { provider, fetchFn, mutate, at } = setup();
    const nameless = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const res = await fetchFn(req);
      if (isSessionPut(req) && (res.status === 200 || res.status === 201)) {
        await res.body?.cancel();
        return new Response("{}", { status: res.status, headers: { "content-type": "application/json" } });
      }
      return res;
    }) as typeof fetch;
    const p = provider({ fetch: nameless });
    await p.mkdirs("nb");
    const data = testBytes(5, 1);
    await p.write("nb/f.bin", streamOf(data), data.length);
    const one = await at("/nb/f.bin");
    expect(one).toHaveLength(1);
    expect(one[0]!.md5Checksum).toBe(md5Hex(data));

    // Another file of the name lands before our commit: the two cannot be told apart.
    const s = persisted(await p.beginUpload("nb/g.bin", { partSize: GDRIVE_ALIGN, totalSize: GDRIVE_ALIGN + 1 }));
    const { receipts, carry } = await sendParts(p, s, [testBytes(GDRIVE_ALIGN, 2), testBytes(1, 3)]);
    await mutate({ parent: "/nb", name: "g.bin", bytes: b64(testBytes(2, 4)) });
    const e = await caught(p.finishUpload(s, receipts, carry));
    expect(e).toBeInstanceOf(Fatal);
    // Two live files of the name stay (nothing is removed): the destination holds twins, so the
    // item reads DESTINATION_TWINS, never "removed this one".
    expect((e as Fatal).code).toBe("duplicate_name");
    const two = await at("/nb/g.bin");
    expect(two).toHaveLength(2);
    expect(two.some((f) => f.trashed)).toBe(false);
  });

  it("a write whose send fails cancels its session (best effort, at the pinned URI with the token)", async () => {
    const { provider, fault, dump, seen, at } = setup();
    const p = provider();
    await p.mkdirs("cx");
    await fault({ method: "PUT", pathPrefix: "/upload/", status: 400, count: 1 });
    expect(await caught(p.write("cx/f.bin", streamOf(testBytes(5)), 5))).toBeInstanceOf(Fatal);
    expect((await dump()).sessions).toEqual([]);
    const cancels = seen.filter((r) => r.method === "DELETE" && new URL(r.url).searchParams.has("upload_id"));
    expect(cancels).toHaveLength(1);
    expect(new URL(cancels[0]!.url).origin).toBe(ORIGIN);
    expect(cancels[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    expect(await at("/cx/f.bin")).toEqual([]);

    // A cancel that fails itself never hides the upload's error.
    await fault({ method: "PUT", pathPrefix: "/upload/", status: 400, count: 1 });
    await fault({ method: "DELETE", pathPrefix: "/upload/", status: 500, count: 4 });
    const e = await caught(p.write("cx/g.bin", streamOf(testBytes(5)), 5));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(400);
  });

  it("a lost files.copy answer: the copy sent again loses D20 to our own first copy, which holds the source's bytes, and the copy succeeds", async () => {
    const { provider, fetchFn, at } = setup();
    let lost = false;
    const losing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!lost && req.method === "POST" && new URL(req.url).pathname.endsWith("/copy")) {
        lost = true;
        const res = await fetchFn(req); // the copy lands
        await res.body?.cancel();
        await sleep(5); // the copy sent again is created strictly later
        throw new TypeError("connection reset");
      }
      return fetchFn(req);
    }) as typeof fetch;
    const p = provider({ fetch: losing });
    const src = testBytes(100, 71);
    await p.mkdirs("cpl");
    await p.write("cpl/src.bin", streamOf(src), src.length);
    await p.copy("cpl/src.bin", "cpl/dst.bin");
    expect(lost).toBe(true);
    const copies = await at("/cpl/dst.bin");
    expect(copies).toHaveLength(2);
    expect(copies.filter((f) => !f.trashed)).toHaveLength(1);
    expect(copies.every((f) => f.md5Checksum === md5Hex(src))).toBe(true);
    expect(same(await collect(await p.read("cpl/dst.bin")), src)).toBe(true);
  });

  it("a copy that loses D20 to another writer's different bytes still fails concurrent_create, and ours goes to the trash", async () => {
    const { provider, fetchFn, mutate, at } = setup();
    const other = testBytes(50, 72);
    let raced = false;
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!raced && req.method === "POST" && new URL(req.url).pathname.endsWith("/copy")) {
        raced = true;
        await mutate({ parent: "/cpd", name: "dst.bin", bytes: b64(other) });
        await sleep(5); // our copy is created strictly later
      }
      return fetchFn(req);
    }) as typeof fetch;
    const p = provider({ fetch: racing });
    const src = testBytes(100, 73);
    await p.mkdirs("cpd");
    await p.write("cpd/src.bin", streamOf(src), src.length);
    const e = await caught(p.copy("cpd/src.bin", "cpd/dst.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    const files = await at("/cpd/dst.bin");
    expect(files.filter((f) => !f.trashed).map((f) => f.md5Checksum)).toEqual([md5Hex(other)]);
    expect(files.filter((f) => f.trashed).map((f) => f.md5Checksum)).toEqual([md5Hex(src)]);
  });

  it("a cached folder id that Drive answers 404 for is dropped and the path resolved again", async () => {
    const { provider, fake, dump } = setup();
    const p = provider();
    const q = provider();
    await p.mkdirs("st/a");
    const [old] = (await dump()).files.filter((f) => f.path === "/st/a");
    // Another client deletes the folder for good and makes a new one of the same name.
    const del = await fake.handle(
      new Request(`${ORIGIN}/drive/v3/files/${old!.id}`, { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } }),
    );
    expect(del.status).toBe(204);
    await q.mkdirs("st/a");
    const [renewed] = (await dump()).files.filter((f) => f.path === "/st/a");
    expect(renewed!.id).not.toBe(old!.id);
    await p.write("st/a/f.bin", streamOf(testBytes(3)), 3); // p still holds the old id
    const [file] = (await dump()).files.filter((f) => f.path === "/st/a/f.bin");
    expect(file!.parent).toBe(renewed!.id);
    expect((await p.list("st/a")).entries.map((e) => e.path)).toEqual(["st/a/f.bin"]);
    expect((await dump()).files.filter((f) => f.path === "/st/a")).toHaveLength(1);
  });

  it("a twin folder that is no longer empty is duplicate_name, and neither folder is removed", async () => {
    const { provider, fetchFn, mutate, at } = setup();
    await provider().mkdirs("twin");
    let raced = false;
    const racing = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (!raced && req.method === "POST" && new URL(req.url).pathname === "/drive/v3/files") {
        const meta = JSON.parse(await req.clone().text()) as { name?: string };
        if (meta.name === "shared") {
          raced = true;
          await mutate({ parent: "/twin", name: "shared", mimeType: FOLDER }); // the other client's, first
          await sleep(5);
          const res = await fetchFn(req);
          const { id } = (await res.clone().json()) as { id: string };
          await mutate({ parent: id, name: "inside.txt", bytes: b64(testBytes(2)) }); // something lands in ours at once
          return res;
        }
      }
      return fetchFn(req);
    }) as typeof fetch;
    const e = await caught(provider({ fetch: racing }).mkdirs("twin/shared"));
    expect(raced).toBe(true);
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("duplicate_name");
    const folders = await at("/twin/shared");
    expect(folders).toHaveLength(2);
    expect(folders.some((f) => f.trashed)).toBe(false);
    expect(await at("/twin/shared/inside.txt")).toMatchObject([{ trashed: false }]);
  });

  it("a name with more matches than 10 pages hold is Fatal; 10 pages read to the end are duplicate_name", async () => {
    const { provider, mutate } = setup({ pageSize: 1 });
    const p = provider();
    for (let i = 0; i < 10; i++) await mutate({ parent: "/cap", name: "x.bin", bytes: b64(testBytes(1, i + 1)) });
    expect(((await caught(p.stat("cap/x.bin"))) as Fatal).code).toBe("duplicate_name");
    await mutate({ parent: "/cap", name: "x.bin", bytes: b64(testBytes(1, 11)) });
    const e = await caught(p.stat("cap/x.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBeNull();
    expect((e as Fatal).message).toBe("gdrive files.list: too many items match one name");
  });

  // ------------------------------------------------------------------------------ fix round 2

  it("a nameless completion with nothing listed yet is Transient; the retried finish gets the file from the session and succeeds", async () => {
    const { provider, fetchFn, at } = setup();
    let nameless = 1;
    let hide = 0;
    const lagging = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (hide > 0 && req.method === "GET" && u.pathname === "/drive/v3/files" && (u.searchParams.get("q") ?? "").includes("name = 'h.bin'")) {
        hide--; // the listing has not caught up with the new file
        return new Response(JSON.stringify({ files: [] }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const res = await fetchFn(req);
      if (nameless > 0 && isSessionPut(req) && (res.status === 200 || res.status === 201)) {
        nameless--;
        hide = 1;
        await res.body?.cancel();
        return new Response("{}", { status: res.status, headers: { "content-type": "application/json" } });
      }
      return res;
    }) as typeof fetch;
    const p = provider({ fetch: lagging });
    await p.mkdirs("nl");
    const s = persisted(await p.beginUpload("nl/h.bin", { partSize: GDRIVE_ALIGN, totalSize: GDRIVE_ALIGN + 1 }));
    const { receipts, carry } = await sendParts(p, s, [testBytes(GDRIVE_ALIGN, 5), testBytes(1, 6)]);
    const e = await caught(p.finishUpload(s, receipts, carry));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive: the new file is not listed yet");
    await p.finishUpload(s, receipts, carry); // the session now answers with the file
    const files = await at("/nl/h.bin");
    expect(files).toHaveLength(1);
    expect(files[0]!.trashed).toBe(false);
  });

  it("our file deleted for good (trash: false) after losing D20: the retried finish reads it by id, gets 404 and fails concurrent_create", async () => {
    const { provider, at, seen } = setup();
    const a = provider();
    const b = provider({ trash: false });
    const partSize = GDRIVE_ALIGN + 16;
    const hint: UploadHint = { partSize, totalSize: 3 * partSize };
    const A = [testBytes(partSize, 101), testBytes(partSize, 102), testBytes(partSize, 103)];
    const B = [testBytes(partSize, 111), testBytes(partSize, 112), testBytes(partSize, 113)];
    await a.mkdirs("gone");
    const sa = persisted(await a.beginUpload("gone/f.bin", hint));
    const sb = persisted(await b.beginUpload("gone/f.bin", hint));
    const ra = await sendParts(a, sa, A);
    const rb = await sendParts(b, sb, B);
    await a.finishUpload(sa, ra.receipts, ra.carry);
    await sleep(5);
    expect(((await caught(b.finishUpload(sb, rb.receipts, rb.carry))) as Fatal).code).toBe("concurrent_create");
    const left = await at("/gone/f.bin");
    expect(left.map((f) => f.md5Checksum)).toEqual([md5Hex(joined(A))]); // b's file is deleted, not trashed
    const before = seen.length;
    const e = await caught(b.finishUpload(sb, rb.receipts, rb.carry));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    // It asked for its own file by id (files.get, not a download) and got 404.
    const gets = seen
      .slice(before)
      .filter((r) => r.method === "GET" && /^\/drive\/v3\/files\/[^/]+$/.test(new URL(r.url).pathname) && !r.url.includes("alt=media"));
    expect(gets).toHaveLength(1);
    expect(await at("/gone/f.bin")).toEqual(left);
  });

  it("our new file alive but not listed yet still counts: against an earlier twin it loses D20 and goes to the trash", async () => {
    const { provider, fetchFn, mutate, at } = setup();
    let oursId = "";
    let hide = false;
    let raced = false;
    const lagging = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (!raced && isSessionPut(req)) {
        raced = true;
        await mutate({ parent: "/al", name: "k.bin", bytes: b64(testBytes(3, 7)) }); // the other writer's, first
        await sleep(5);
      }
      const res = await fetchFn(req);
      if (isSessionPut(req) && (res.status === 200 || res.status === 201)) {
        oursId = ((await res.clone().json()) as { id: string }).id;
        hide = true;
        return res;
      }
      if (hide && req.method === "GET" && u.pathname === "/drive/v3/files" && (u.searchParams.get("q") ?? "").includes("name = 'k.bin'")) {
        hide = false; // the listing shows the other file only
        const body = (await res.json()) as { files: { id: string }[] };
        return new Response(JSON.stringify({ ...body, files: body.files.filter((f) => f.id !== oursId) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return res;
    }) as typeof fetch;
    const p = provider({ fetch: lagging });
    await p.mkdirs("al");
    const data = testBytes(10, 8);
    const e = await caught(p.write("al/k.bin", streamOf(data), data.length));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("concurrent_create");
    const files = await at("/al/k.bin");
    expect(files.filter((f) => !f.trashed).map((f) => f.md5Checksum)).toEqual([md5Hex(testBytes(3, 7))]);
    expect(files.filter((f) => f.trashed).map((f) => f.id)).toEqual([oursId]);
  });

  it("a hung session cancel after a failed write is given up after cancelTimeoutMs; the write's own error comes back", async () => {
    const { provider, fetchFn, fault } = setup();
    let hung = 0;
    const hanging = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.method === "DELETE" && new URL(req.url).searchParams.has("upload_id")) {
        hung++;
        return new Promise<Response>(() => {}); // never answers
      }
      return fetchFn(req);
    }) as typeof fetch;
    const p = provider({ fetch: hanging, cancelTimeoutMs: 20 });
    await p.mkdirs("hg");
    await fault({ method: "PUT", pathPrefix: "/upload/", status: 400, count: 1 });
    const e = await caught(p.write("hg/f.bin", streamOf(testBytes(5)), 5));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(400);
    expect(hung).toBe(1);
  });
});

// -------------------------------------------------------------------------------- C2 L-4: header timeouts

/** `fetchFn` behind `hook`: the hook's answer, or the fake's when it returns null. */
const hooked = (fetchFn: typeof fetch, hook: (req: Request) => Promise<Response> | null): typeof fetch =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request && init === undefined ? input : new Request(input, init);
    return (await hook(req)) ?? fetchFn(req);
  }) as typeof fetch;

const isSessionRequest = (req: Request, range: RegExp) =>
  req.method === "PUT" && new URL(req.url).searchParams.has("upload_id") && range.test(req.headers.get("content-range") ?? "");
/** A session PUT with bytes, and the offset question (`bytes *` + `/total`, no bytes). */
const isFragment = (req: Request) => isSessionRequest(req, /^bytes \d+-\d+\//);
const isOffsetQuestion = (req: Request) => isSessionRequest(req, /^bytes \*\//);

// -------------------------------------------------------------------------------- encodeNames

describe("gdrive adapter: encodeNames", () => {
  /** A provider with `encodeNames` on, over the same private fake as `s.provider()`. */
  const encoded = (s: ReturnType<typeof setup>, deps: Partial<GdriveDeps> = {}): Provider =>
    createGdriveProvider({ ...CFG, encodeNames: true }, { fetch: s.fetchFn, tokens: staticTokens(TOKEN), retry: noSleep, ...deps });
  const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  /** A page's entries as sorted [path, isDir, size] triples. */
  const shape = (page: { entries: { path: string; isDir: boolean; size: number }[] }) =>
    [...page.entries].sort(byPath).map((e) => [e.path, e.isDir, e.size] as const);
  /** The live (untrashed) items of the folder `parent` (an id), as their Drive names. */
  const namesIn = async (s: ReturnType<typeof setup>, parent: string) =>
    (await s.dump()).files
      .filter((f) => f.parent === parent && !f.trashed)
      .map((f) => f.name)
      .sort();
  /** The live items named exactly `name` (a Drive name, which may hold "/"). */
  const live = async (s: ReturnType<typeof setup>, name: string) => (await s.dump()).files.filter((f) => f.name === name && !f.trashed);

  /** The seed of the first cases: folder "2023/24" holding "Invoice 01/2024.pdf"; files ".", ".." and "a／b". */
  async function seedNames(s: ReturnType<typeof setup>) {
    const dirId = await s.mutate({ parent: "root", name: "2023/24", mimeType: FOLDER });
    const invoice = testBytes(11, 3);
    const invoiceId = await s.mutate({ parent: dirId, name: "Invoice 01/2024.pdf", bytes: b64(invoice) });
    await s.mutate({ parent: "root", name: ".", bytes: b64(testBytes(1, 4)) });
    await s.mutate({ parent: "root", name: "..", bytes: b64(testBytes(2, 5)) });
    await s.mutate({ parent: "root", name: "a／b", bytes: b64(testBytes(3, 6)) });
    return { dirId, invoice, invoiceId };
  }

  it("lists names with / and the names . and ..", async () => {
    const s = setup();
    await seedNames(s);
    const p = encoded(s);
    const top = await p.list("");
    expect(shape(top)).toEqual([
      ["2023／24", true, 0],
      ["a‛／b", false, 3],
      ["‛.", false, 1],
      ["‛..", false, 2],
    ]);
    expect(top.unsupported).toBeUndefined();
    const sub = await p.list("2023／24");
    expect(shape(sub)).toEqual([["2023／24/Invoice 01／2024.pdf", false, 11]]);
    expect(sub.unsupported).toBeUndefined();
    // Every listed path addresses its item.
    expect(await p.stat("‛.")).toMatchObject({ path: "‛.", size: 1, isDir: false });
    expect(await p.stat("‛..")).toMatchObject({ path: "‛..", size: 2, isDir: false });
    expect(await p.stat("a‛／b")).toMatchObject({ path: "a‛／b", size: 3, isDir: false });
    expect(await p.stat("2023／24")).toMatchObject({ path: "2023／24", isDir: true });
    // The standard "a／b" is the Drive name "a/b", which is not there.
    expect(await p.stat("a／b")).toBeNull();
  });

  it("stat, read, write, upload in parts, mkdirs, move, copy and delete by standard path", async () => {
    const s = setup();
    const { dirId, invoice, invoiceId } = await seedNames(s);
    const p = encoded(s);

    // write: the folder "Q1/Q2" is created, holding "r.txt".
    const data = testBytes(300, 7);
    await p.write("Q1／Q2/r.txt", streamOf(data), data.length);
    const q = await live(s, "Q1/Q2");
    expect(q).toHaveLength(1);
    expect(q[0]!.mimeType).toBe(FOLDER);
    const qId = q[0]!.id;
    expect(await namesIn(s, qId)).toEqual(["r.txt"]);
    expect(await p.stat("Q1／Q2/r.txt")).toMatchObject({ path: "Q1／Q2/r.txt", size: 300, isDir: false, validator: md5Hex(data) });
    expect(same(await collect(await p.read("Q1／Q2/r.txt")), data)).toBe(true);

    // stat and read of a seeded item whose native names hold "/".
    expect(await p.stat("2023／24/Invoice 01／2024.pdf")).toMatchObject({ size: 11, validator: md5Hex(invoice) });
    expect(same(await collect(await p.read("2023／24/Invoice 01／2024.pdf")), invoice)).toBe(true);
    expect(same(await collect(await p.read("2023／24/Invoice 01／2024.pdf", { start: 2, end: 6 })), invoice.subarray(2, 6))).toBe(true);

    // a write over an existing file updates it in place (same id).
    const newer = testBytes(12, 8);
    await p.write("2023／24/Invoice 01／2024.pdf", streamOf(newer), newer.length);
    expect((await live(s, "Invoice 01/2024.pdf")).map((f) => [f.id, f.size])).toEqual([[invoiceId, 12]]);

    // upload in parts to "a／b.bin" creates "a/b.bin" in the root.
    const partSize = GDRIVE_ALIGN + 7;
    const parts = [testBytes(partSize, 9), testBytes(partSize, 10), testBytes(100, 11)];
    const total = parts.reduce((n, x) => n + x.length, 0);
    const session = await p.beginUpload("a／b.bin", { partSize, totalSize: total });
    expect(session.path).toBe("a／b.bin");
    const { receipts, carry } = await sendParts(p, persisted(session), parts);
    await p.finishUpload(persisted(session), receipts, carry);
    const ab = await live(s, "a/b.bin");
    expect(ab.map((f) => f.size)).toEqual([total]);
    expect(same(await collect(await p.read("a／b.bin")), joined(parts))).toBe(true);

    // mkdirs: folders named "." and ".." (one inside the other) in "d" (the root holds files of those names).
    await p.mkdirs("d/‛./‛..");
    const dot = (await live(s, ".")).filter((f) => f.mimeType === FOLDER);
    expect(dot).toHaveLength(1);
    expect((await live(s, "..")).filter((f) => f.mimeType === FOLDER && f.parent === dot[0]!.id)).toHaveLength(1);
    expect(await p.stat("d/‛./‛..")).toMatchObject({ path: "d/‛./‛..", isDir: true });

    // move: renamed to "x/y.txt" inside "2023/24".
    await p.move("Q1／Q2/r.txt", "2023／24/x／y.txt");
    expect(await namesIn(s, qId)).toEqual([]);
    expect(await namesIn(s, dirId)).toEqual(["Invoice 01/2024.pdf", "x/y.txt"]);
    expect(await p.stat("Q1／Q2/r.txt")).toBeNull();
    expect(same(await collect(await p.read("2023／24/x／y.txt")), data)).toBe(true);

    // copy: "copy/1.pdf" inside "Q1/Q2", holding the invoice's bytes.
    await p.copy("2023／24/Invoice 01／2024.pdf", "Q1／Q2/copy／1.pdf");
    expect(await namesIn(s, qId)).toEqual(["copy/1.pdf"]);
    expect(same(await collect(await p.read("Q1／Q2/copy／1.pdf")), newer)).toBe(true);

    // delete: the invoice itself goes to the trash.
    await p.delete("2023／24/Invoice 01／2024.pdf");
    expect(await namesIn(s, dirId)).toEqual(["x/y.txt"]);
    expect((await s.dump()).files.find((f) => f.id === invoiceId)).toMatchObject({ trashed: true });
    expect(await p.stat("2023／24/Invoice 01／2024.pdf")).toBeNull();

    // the listing answers every name in standard form.
    expect(shape(await p.list("Q1／Q2"))).toEqual([["Q1／Q2/copy／1.pdf", false, 12]]);
  });

  it("duplicates are still found, at their standard path", async () => {
    const s = setup();
    await s.mutate({ parent: "root", name: "x/y", bytes: b64(testBytes(3, 1)) });
    await s.mutate({ parent: "root", name: "x/y", bytes: b64(testBytes(4, 2)) });
    await s.mutate({ parent: "root", name: "plain.txt", bytes: b64(testBytes(5, 3)) });
    const p = encoded(s);
    const page = await p.list("");
    expect(shape(page)).toEqual([["plain.txt", false, 5]]);
    expect(page.unsupported).toEqual([
      { path: "x／y", isDir: false, reason: "duplicate" },
      { path: "x／y", isDir: false, reason: "duplicate" },
    ]);
    const e = await caught(p.stat("x／y"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("duplicate_name");
  });

  it("an exported document with / in its title", async () => {
    const s = setup();
    const rows = new Map<string, { modifiedTime: string; size: number }>();
    const exportSizes: ExportSizeCache = {
      get: async (id) => rows.get(id) ?? null,
      put: async (id, modifiedTime, size) => {
        rows.set(id, { modifiedTime, size });
      },
    };
    const exported = testBytes(40, 12);
    await s.mutate({ parent: "root", name: "A/B test", mimeType: DOC, exportBytes: b64(exported) });
    const p = encoded(s, { exportSizes });
    const page = await p.list("");
    expect(page.entries).toMatchObject([{ path: "A／B test.docx", size: 40, isDir: false, validator: null, sizeMayDiffer: true }]);
    expect(page.unsupported).toBeUndefined();
    expect(await p.stat("A／B test.docx")).toMatchObject({ path: "A／B test.docx", size: 40, sizeMayDiffer: true });
    expect(same(await collect(await p.read("A／B test.docx")), exported)).toBe(true);
  });

  it("the versions folder name is untouched", async () => {
    const s = setup();
    const p = encoded(s);
    await p.mkdirs(".ecs-versions/a");
    const versions = await live(s, ".ecs-versions");
    expect(versions.map((f) => f.mimeType)).toEqual([FOLDER]);
    expect(await namesIn(s, versions[0]!.id)).toEqual(["a"]);
    expect(shape(await p.list(""))).toEqual([[".ecs-versions", true, 0]]);
  });

  it("length limits are measured on the native names", async () => {
    const s = setup();
    const p = encoded(s);
    // 400 "／" (1200 bytes) is 400 "/" natively (400 bytes): within Drive's 1000-byte name limit.
    const slashes = "／".repeat(400);
    await p.mkdirs(slashes);
    expect(await live(s, "/".repeat(400))).toHaveLength(1);
    const long = await caught(p.mkdirs("a".repeat(1001)));
    expect(long).toBeInstanceOf(Fatal);
    expect((long as Fatal).message).toBe("gdrive name is too long");
    // Off, the same standard name is over the limit.
    expect(await caught(s.provider().mkdirs(slashes))).toBeInstanceOf(Fatal);
  });

  it("the standard name ‛ (the empty Drive name) is refused: nothing is created", async () => {
    const s = setup();
    const p = encoded(s);
    const before = await s.dump();
    for (const op of [
      () => p.write("‛", streamOf(testBytes(3)), 3),
      () => p.mkdirs("‛/x"),
      () => p.stat("‛"),
      () => p.beginUpload("d/‛", { partSize: GDRIVE_ALIGN, totalSize: GDRIVE_ALIGN + 1 }),
      () => p.list("‛"),
    ]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).message).toBe("gdrive names may not be empty");
    }
    const after = await s.dump();
    expect(after.files).toEqual(before.files);
    expect(after.sessions).toEqual([]);
  });

  it("a listed empty name is unsupported 'name'", async () => {
    const s = setup();
    const id = await s.mutate({ parent: "root", name: "placeholder", bytes: b64(testBytes(3)) });
    await s.mutate({ id, name: "" });
    await s.mutate({ parent: "root", name: "plain.txt", bytes: b64(testBytes(5)) });
    const page = await encoded(s).list("");
    expect(shape(page)).toEqual([["plain.txt", false, 5]]);
    // An empty name stays unsupported with the option on, and the option is not offered for it.
    expect(page.unsupported).toEqual([{ path: "‛", isDir: false, reason: "name" }]);
  });

  it("names: native and display of the gdrive set; absent with the option off", () => {
    const s = setup();
    const p = encoded(s);
    expect(p.names?.native("2023／24")).toBe("2023/24");
    expect(p.names?.native("‛.")).toBe(".");
    expect(p.names?.native(".ecs-versions")).toBe(".ecs-versions");
    expect(p.names?.display("2023／24")).toBe("2023/24");
    expect(p.names?.display("‛.")).toBe("‛.");
    expect(Object.isFrozen(p.names)).toBe(true);
    expect(s.provider().names).toBeUndefined();
    expect("names" in s.provider()).toBe(false);
    const off = createGdriveProvider({ ...CFG, encodeNames: false }, { fetch: s.fetchFn, tokens: staticTokens(TOKEN), retry: noSleep });
    expect(off.names).toBeUndefined();
  });

  // §7.9 Task 4: the query escaping of the option-off case above, with the option on. The codec
  // passes ' and \ through; a Drive "/" in the same name is the standard "／".
  /** The `q` parameters the adapter sent (name lookups and listings). */
  const queries = (s: ReturnType<typeof setup>) =>
    s.seen.map((r) => new URL(r.url).searchParams.get("q")).filter((q): q is string => q !== null);

  it("option on: a name holding ' is found, written and read back (the q literal is escaped)", async () => {
    const s = setup();
    // An item of the account whose Drive name holds ' and /: found at its standard path.
    const seeded = testBytes(9, 21);
    await s.mutate({ parent: "root", name: "Bob's/notes.txt", bytes: b64(seeded) });
    const p = encoded(s);
    expect(await p.stat("Bob's／notes.txt")).toMatchObject({ path: "Bob's／notes.txt", size: 9, isDir: false });
    expect(same(await collect(await p.read("Bob's／notes.txt")), seeded)).toBe(true);

    // [standard name, Drive name].
    const names: [string, string][] = [
      ["it's.txt", "it's.txt"],
      ["'", "'"],
      ["''", "''"],
      ["it's／yours.txt", "it's/yours.txt"],
    ];
    await p.mkdirs("q/it's／dir");
    const dir = await live(s, "it's/dir");
    expect(dir.map((f) => f.mimeType)).toEqual([FOLDER]);
    for (const [i, [std]] of names.entries()) await p.write(`q/it's／dir/${std}`, streamOf(testBytes(i + 1, 30 + i)), i + 1);
    expect(await namesIn(s, dir[0]!.id)).toEqual(names.map(([, native]) => native).sort());
    for (const [i, [std]] of names.entries()) {
      expect(await p.stat(`q/it's／dir/${std}`), std).toMatchObject({ path: `q/it's／dir/${std}`, size: i + 1, isDir: false });
      expect(same(await collect(await p.read(`q/it's／dir/${std}`)), testBytes(i + 1, 30 + i)), std).toBe(true);
    }
    const listed = (await p.list("q/it's／dir")).entries.map((e) => e.path).sort();
    expect(listed).toEqual(names.map(([std]) => `q/it's／dir/${std}`).sort());

    // The lookups sent the Drive names (with "/", not "／"), each ' escaped as \'.
    const qs = queries(s);
    expect(qs.some((q) => q.includes("name = 'Bob\\'s/notes.txt'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = 'it\\'s/dir'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = 'it\\'s/yours.txt'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = '\\'\\''"))).toBe(true);
  });

  it("option on: a name holding \\ is found, written and read back", async () => {
    const s = setup();
    const seeded = testBytes(7, 22);
    await s.mutate({ parent: "root", name: "C:\\Users/x.txt", bytes: b64(seeded) });
    const p = encoded(s);
    expect(await p.stat("C:\\Users／x.txt")).toMatchObject({ path: "C:\\Users／x.txt", size: 7, isDir: false });
    expect(same(await collect(await p.read("C:\\Users／x.txt")), seeded)).toBe(true);

    // [standard name, Drive name]: \ alone, doubled, before "/", and before '.
    const names: [string, string][] = [
      ["back\\slash.txt", "back\\slash.txt"],
      ["\\", "\\"],
      ["x\\\\y", "x\\\\y"],
      ["a\\／b", "a\\/b"],
      ["\\'", "\\'"],
    ];
    await p.mkdirs("q/back\\dir");
    const dir = await live(s, "back\\dir");
    expect(dir.map((f) => f.mimeType)).toEqual([FOLDER]);
    for (const [i, [std]] of names.entries()) await p.write(`q/back\\dir/${std}`, streamOf(testBytes(i + 1, 40 + i)), i + 1);
    expect(await namesIn(s, dir[0]!.id)).toEqual(names.map(([, native]) => native).sort());
    for (const [i, [std]] of names.entries()) {
      expect(await p.stat(`q/back\\dir/${std}`), std).toMatchObject({ path: `q/back\\dir/${std}`, size: i + 1, isDir: false });
      expect(same(await collect(await p.read(`q/back\\dir/${std}`)), testBytes(i + 1, 40 + i)), std).toBe(true);
    }
    const listed = (await p.list("q/back\\dir")).entries.map((e) => e.path).sort();
    expect(listed).toEqual(names.map(([std]) => `q/back\\dir/${std}`).sort());

    // Each \ escaped as \\ (and ' as \') in the q literal.
    const qs = queries(s);
    expect(qs.some((q) => q.includes("name = 'C:\\\\Users/x.txt'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = 'back\\\\dir'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = 'a\\\\/b'"))).toBe(true);
    expect(qs.some((q) => q.includes("name = '\\\\\\''"))).toBe(true);
  });

  it("option off: such names are unsupported as before", async () => {
    const s = setup();
    await seedNames(s);
    const p = s.provider();
    const top = await p.list("");
    expect(shape(top)).toEqual([["a／b", false, 3]]);
    expect([...(top.unsupported ?? [])].sort(byPath)).toEqual([
      // The option (off) would carry each of them: the scan offers it (final review).
      { path: ".", isDir: false, reason: "name", encodable: true },
      { path: "..", isDir: false, reason: "name", encodable: true },
      { path: "2023/24", isDir: true, reason: "name", encodable: true },
    ]);
    expect(await p.stat("2023／24")).toBeNull();
    expect(await caught(p.stat("."))).toBeInstanceOf(Fatal);
  });
});

describe("gdrive request timeouts (C2 L-4, R18)", () => {
  it("a request whose headers do not arrive in time fails Transient 'timed out' (a fetch that never answers, small test timeouts)", async () => {
    const { provider, fetchFn } = setup();
    const signals: AbortSignal[] = [];
    const p = provider({
      fetch: hooked(fetchFn, (req) => {
        signals.push(req.signal);
        return new Promise<Response>(() => {}); // never answers
      }),
      timeouts: { headersMs: 20, bodyHeadersMs: 20 },
      retry: { ...noSleep, attempts: 1 },
    });
    const e = await caught(p.stat("to/f.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive files.list failed: timed out");
    expect((e as Transient).cause).toBeUndefined();
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true); // the request itself was aborted, not only given up on
  });

  it("a download whose body is slower than the timeout is not cut", async () => {
    const { provider, fetchFn } = setup();
    const bytes = testBytes(1000, 71);
    const signals: AbortSignal[] = [];
    const p = provider({
      fetch: hooked(fetchFn, (req) => {
        if (new URL(req.url).searchParams.get("alt") !== "media") return null;
        const signal = req.signal;
        signals.push(signal);
        return (async () => {
          const res = await fetchFn(req);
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
        })();
      }),
      timeouts: { headersMs: 200, bodyHeadersMs: 200 },
      retry: { ...noSleep, attempts: 1 },
    });
    await p.write("slow/f.bin", streamOf(bytes), bytes.length);
    expect(same(await collect(await p.read("slow/f.bin")), bytes)).toBe(true);
    expect(signals).toHaveLength(1); // attempts: 1, so a retried GET cannot hide a cut body
    expect(signals[0]!.aborted).toBe(false);
  });

  it("a network error is still 'network error', and an abort that is not the timer's is not reported as a timeout", async () => {
    const { provider, fetchFn, fault } = setup();
    let failure: unknown = null;
    const p = provider({
      fetch: hooked(fetchFn, () => (failure === null ? null : Promise.reject(failure))),
      timeouts: { headersMs: 60_000, bodyHeadersMs: 60_000 },
      retry: { ...noSleep, attempts: 1 },
    });
    for (const f of [
      new TypeError("connection reset"),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      new DOMException("timed out", "AbortError"),
    ]) {
      failure = f;
      const e = await caught(p.stat("ne/f.bin"));
      expect(e, String(f)).toBeInstanceOf(Transient);
      expect((e as Transient).message, String(f)).toBe("gdrive files.list failed: network error");
      expect((e as Transient).cause, String(f)).toBeUndefined();
    }

    // The upload cancel's own signal (dropSession, after cancelTimeoutMs) still aborts its request,
    // with the header timers a minute away: that abort is the caller's, and the write's own error
    // comes back.
    const cancels: AbortSignal[] = [];
    const c = provider({
      fetch: hooked(fetchFn, (req) => {
        if (req.method !== "DELETE" || !new URL(req.url).searchParams.has("upload_id")) return null;
        const signal = req.signal;
        cancels.push(signal);
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        });
      }),
      cancelTimeoutMs: 20,
      timeouts: { headersMs: 60_000, bodyHeadersMs: 60_000 },
    });
    await c.mkdirs("hc");
    await fault({ method: "PUT", pathPrefix: "/upload/", status: 400, count: 1 });
    const e = await caught(c.write("hc/f.bin", streamOf(testBytes(5)), 5));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(400);
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.aborted).toBe(true);
  });

  it("the body timeout applies to a fragment, the short one to a request without bytes", async () => {
    const { provider, fetchFn } = setup();
    /** Delayed requests, each answered late by the fake; awaited before the test ends. */
    const late: Promise<unknown>[] = [];
    let delay: (req: Request) => boolean = () => false;
    const p = provider({
      fetch: hooked(fetchFn, (req) => {
        if (!delay(req)) return null;
        const answer = (async () => {
          await sleep(2000);
          return fetchFn(req);
        })();
        late.push(answer.catch(() => {}));
        return answer;
      }),
      timeouts: { headersMs: 500, bodyHeadersMs: 10_000 },
      retry: { ...noSleep, attempts: 1 },
    });
    // A fragment answers after 2 s: within the body timeout, past the short one.
    delay = isFragment;
    const bytes = testBytes(GDRIVE_ALIGN + 10, 72);
    await p.write("tw/f.bin", streamOf(bytes), bytes.length);
    delay = () => false;
    expect(same(await collect(await p.read("tw/f.bin")), bytes)).toBe(true);

    // Every other request that answers after 2 s times out: a small JSON body (the session start),
    // the session's offset question, a metadata GET.
    delay = (req) => req.method === "POST" && new URL(req.url).pathname.startsWith("/upload/");
    expect(((await caught(p.beginUpload("tw/json.bin", { partSize: MiB, totalSize: MiB }))) as Transient).message).toBe(
      "gdrive upload start failed: timed out",
    );
    delay = () => false;
    const s = await p.beginUpload("tw/multi.bin", { partSize: MiB, totalSize: MiB });
    delay = isOffsetQuestion;
    const e = await caught(p.uploadPart(s, 1, streamOf(testBytes(MiB, 73)), MiB));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toBe("gdrive upload failed: timed out");
    delay = (req) => req.method === "GET";
    expect(((await caught(p.stat("tw/f.bin"))) as Transient).message).toBe("gdrive files.list failed: timed out");
    delay = () => false;
    await Promise.all(late); // nothing this test started outlives it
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
