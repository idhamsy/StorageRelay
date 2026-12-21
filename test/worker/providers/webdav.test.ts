// The WebDAV adapter against the strict fake WebDAV server: the shared provider contract twice
// (once with the fake's `handle` injected as fetch, once over the Worker's real outbound fetch,
// which is the only path that proves FixedLengthStream gives a streamed PUT a Content-Length),
// plus the WebDAV-specific cases. Over-outbound cases use only their own "/dav/t7-…/" directories
// and scoped resets, because the routed fake is a singleton shared by every test file.
import { describe, expect, it } from "vitest";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { createFakeWebdav, type FakeWebdavOptions } from "../../fakes/fake-webdav.js";
import type { FakeServer } from "../../fakes/common.js";
import { createWebdavProvider, MOVE_VISIBLE_WAITS_MS, type WebdavConfig } from "../../../src/providers/webdav.js";
import { AuthExpired, Fatal, NotFound, Transient, type ListPage, type Provider } from "../../../src/providers/types.js";
import { S3_PRESETS, SFTP_PRESETS, WEBDAV_PRESETS } from "../../../shared/presets.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import { collect, providerContract, streamOf, testBytes } from "./contract.js";

const ORIGIN = "https://dav.fake.test";
/** Basic credentials as RFC 7617 sends them: UTF-8, then base64. */
const basicOf = (user: string, pass: string) =>
  `Basic ${btoa(String.fromCharCode(...new TextEncoder().encode(`${user}:${pass}`)))}`;
const AUTH = basicOf("user", "pass");
const BASE: WebdavConfig = { baseUrl: `${ORIGIN}/dav/`, username: "user", password: "pass" };

const noSleep = { sleep: async () => {} };

interface Dump {
  objects: { path: string; isDir: boolean; size: number; etag: string | null }[];
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

/** Control calls to a private fake (in this isolate) or the routed singleton (over fetch). */
function control(send: (r: Request) => Promise<Response>) {
  const ok = async (r: Response) => {
    const status = r.status;
    await r.body?.cancel();
    return status;
  };
  return {
    /** Empties `dir` ("/dav/x/") and recreates it as an empty collection. */
    reset: async (dir: string) => {
      expect(await ok(await send(new Request(`${ORIGIN}/__reset`, jsonPost({ pathPrefix: dir }))))).toBe(204);
      const r = await send(new Request(`${ORIGIN}${dir}`, { method: "MKCOL", headers: { authorization: AUTH } }));
      expect(await ok(r)).toBe(201);
    },
    resetAll: async () => {
      expect(await ok(await send(new Request(`${ORIGIN}/__reset`, jsonPost({ all: true }))))).toBe(204);
    },
    fault: async (spec: Record<string, unknown>) => {
      expect(await ok(await send(new Request(`${ORIGIN}/__fault`, jsonPost(spec))))).toBe(204);
    },
    config: async (pathPrefix: string, etagStyle: string) => {
      expect(await ok(await send(new Request(`${ORIGIN}/__config`, jsonPost({ pathPrefix, etagStyle }))))).toBe(204);
    },
    mutate: async (path: string, bytes: Uint8Array) => {
      const b64 = btoa(String.fromCharCode(...bytes));
      expect(await ok(await send(new Request(`${ORIGIN}/__mutate`, jsonPost({ path, bytes: b64 }))))).toBe(204);
    },
    dump: async (prefix: string): Promise<Dump> =>
      (await send(new Request(`${ORIGIN}/__dump?prefix=${encodeURIComponent(prefix)}`))).json<Dump>(),
  };
}

interface Seen {
  method: string;
  url: string;
  redirect: string;
  headers: [string, string][];
  /** The cache mode the adapter asked for (bug 2026-11-30: never Cloudflare's cache). */
  cache: string | undefined;
}

/** The cache mode a fetch call asked for: its init's, else its Request's (the adapter's own arguments). */
const cacheOf = (input: RequestInfo | URL, init?: RequestInit): string | undefined =>
  init?.cache ?? (input instanceof Request ? input.cache : undefined);

/**
 * A private fake plus a fetch that records every request the adapter sends. `creds` maps the
 * Authorization header the adapter is expected to send to the fake's real one, so tests can use
 * a distinctive password.
 */
function privateFake(creds?: { username: string; password: string }) {
  const fake: FakeServer = createFakeWebdav();
  const seen: Seen[] = [];
  const expected = creds ? basicOf(creds.username, creds.password) : null;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    let req = new Request(input, init);
    seen.push({ method: req.method, url: req.url, redirect: req.redirect, headers: [...req.headers], cache: cacheOf(input, init) });
    if (expected !== null && req.headers.get("authorization") === expected) {
      const headers = new Headers(req.headers);
      headers.set("authorization", AUTH);
      req = new Request(req, { headers });
    }
    return fake.handle(req);
  }) as typeof fetch;
  const ctl = control((r) => fake.handle(r));
  const provider = (cfg: Partial<WebdavConfig> = {}) =>
    createWebdavProvider({ ...BASE, ...(creds ?? {}), ...cfg }, { fetch: fetchFn, retry: noSleep });
  return { fake, seen, fetchFn, provider, ...ctl };
}

async function put(p: Provider, path: string, bytes: Uint8Array) {
  await p.write(path, streamOf(bytes), bytes.length);
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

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

/** A fetch answering every request with `answer`, recording the requests (bodies drained). */
function stubFetch(answer: (req: Request) => Response) {
  const reqs: Request[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    reqs.push(req);
    if (req.body) await req.body.cancel();
    return answer(req);
  }) as typeof fetch;
  return { reqs, f };
}

const multistatus = (body: string) =>
  new Response(`<?xml version="1.0" encoding="utf-8"?>\n${body}`, {
    status: 207,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });

// -------------------------------------------------------------------------------- contract

const contractFake = createFakeWebdav();
const contractCtl = control((r) => contractFake.handle(r));
providerContract(
  "webdav (injected fetch)",
  () =>
    createWebdavProvider(BASE, {
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => contractFake.handle(new Request(i, init))) as typeof fetch,
    }),
  { reset: async () => contractCtl.resetAll(), multipart: false, copy: false },
);

const OUTBOUND = "/dav/t7-webdav-contract/";
const outboundCtl = control((r) => fetch(r));
providerContract("webdav (outbound fetch)", () => createWebdavProvider({ ...BASE, baseUrl: `${ORIGIN}${OUTBOUND}` }), {
  reset: async () => outboundCtl.reset(OUTBOUND),
  multipart: false,
  copy: false,
});

// -------------------------------------------------------------------------------- WebDAV specifics

describe("webdav adapter", () => {
  it("declares WebDAV capabilities", () => {
    const { provider } = privateFake();
    expect(provider().capabilities).toEqual({
      rangeRead: true,
      multipartUpload: false,
      fixedPartSize: false,
      minPartSize: 0,
      maxParts: 1,
      maxSingleUpload: Number.MAX_SAFE_INTEGER,
      maxRequestBody: MAX_REQUEST_BODY,
      maxNameBytes: 255,
      maxPathBytes: 4096,
      atomicMove: true,
      backslashInNames: false,
      caseSensitiveNames: false,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      scanConcurrency: 4,
      smallReads: 6,
      smallWrites: 6,
      // F2: a server on Windows drops dots and spaces at the end of a name.
      trailingDotsSpacesMayFold: true,
    });
  });

  it("capabilities.caseSensitiveNames is false and copy() is Fatal without sending a request", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    expect(p.capabilities.caseSensitiveNames).toBe(false);
    for (const op of [() => p.copy("a.txt", "b.txt"), () => p.copy("a.txt", "b.txt", { size: 3, validator: null })]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe("webdav copy is not supported");
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses multipart without sending a request", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    const session = { kind: "webdav", path: "x" };
    for (const op of [
      () => p.beginUpload("x"),
      () => p.uploadPart(session, 1, streamOf(testBytes(1)), 1),
      () => p.finishUpload(session, [{ partNumber: 1, etag: "e" }]),
      () => p.abortUpload(session),
    ]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe("multipart is not supported by WebDAV");
    }
    expect(seen).toHaveLength(0);
  });

  it("write refuses a declared size over MAX_REQUEST_BODY with a Fatal before any request, the body never pulled (a backstop: the engine refuses first)", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 201 }));
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    expect(p.capabilities.maxRequestBody).toBe(MAX_REQUEST_BODY);
    expect(MAX_REQUEST_BODY).toBe(100_664_928);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled++;
        },
      },
      { highWaterMark: 0 },
    );
    const over = MAX_REQUEST_BODY + 1;
    const e = await caught(p.write("big.bin", body, over));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe(`webdav PUT: ${over} bytes is over the ${MAX_REQUEST_BODY}-byte limit`);
    expect(reqs).toEqual([]);
    expect(pulled).toBe(0);
  });

  it("maps a wrong password to AuthExpired (not retried) and testConnection to ok:false", async () => {
    const { provider, seen } = privateFake();
    const p = provider({ password: "wrong" });
    const before = seen.length;
    expect(await caught(p.list(""))).toBeInstanceOf(AuthExpired);
    expect(seen.length - before).toBe(1);
    expect(await caught(p.stat("x"))).toBeInstanceOf(AuthExpired);
    const r = await p.testConnection();
    expect(r.ok).toBe(false);
    expect(r).toEqual({ ok: false, detail: "the server rejected the username or password — check them (use an app password where the provider offers one)" });
    expect(await provider().testConnection()).toEqual({ ok: true });
  });

  it("returns exactly [5, 1000) when the server ignores Range", async () => {
    const { provider, fault } = privateFake();
    const p = provider();
    const data = testBytes(4096, 9);
    await put(p, "r.bin", data);
    await fault({ method: "GET", pathPrefix: "/dav/r.bin", status: 200, count: 2 });
    expect(await collect(await p.read("r.bin", { start: 5, end: 1000 }))).toEqual(data.subarray(5, 1000));
    expect(await collect(await p.read("r.bin", { start: 4000, end: 4096 }))).toEqual(data.subarray(4000));
    expect(await collect(await p.read("r.bin", { start: 10, end: 10 }))).toEqual(new Uint8Array(0));
  });

  it("reads 206 ranges and rejects a 206 for a different range", async () => {
    const { reqs, f } = stubFetch(
      () => new Response(new Uint8Array(10), { status: 206, headers: { "content-range": "bytes 0-9/100" } }),
    );
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    expect(await caught(p.read("x", { start: 5, end: 15 }))).toBeInstanceOf(Fatal);
    expect(reqs[0]!.headers.get("range")).toBe("bytes=5-14");
  });

  it("mkdirs is idempotent and creates each level from the root down", async () => {
    const { provider, dump, seen } = privateFake();
    const p = provider();
    await p.mkdirs("a/b/c");
    await p.mkdirs("a/b/c");
    await p.mkdirs("a");
    await p.mkdirs("");
    const dirs = (await dump("/dav/")).objects.filter((o) => o.isDir).map((o) => o.path);
    expect(dirs).toEqual(["/dav/a", "/dav/a/b", "/dav/a/b/c"]);
    const mkcols = seen.filter((s) => s.method === "MKCOL").map((s) => new URL(s.url).pathname);
    expect(mkcols.slice(0, 3)).toEqual(["/dav/a/", "/dav/a/b/", "/dav/a/b/c/"]);
  });

  it("(M14) one provider instance sends each folder's MKCOL once; a new instance or a deleted folder asks again", async () => {
    const { provider, seen } = privateFake();
    const mkcols = () => seen.filter((s) => s.method === "MKCOL").map((s) => new URL(s.url).pathname);
    const p = provider();
    await p.mkdirs("a/b/c");
    await p.mkdirs("a/b/c");
    await p.mkdirs("a/b/d");
    expect(mkcols()).toEqual(["/dav/a/", "/dav/a/b/", "/dav/a/b/c/", "/dav/a/b/d/"]);

    await p.delete("a/b");
    await p.mkdirs("a/b/c");
    expect(mkcols().slice(4)).toEqual(["/dav/a/b/", "/dav/a/b/c/"]);
    expect((await p.stat("a/b/c"))?.isDir).toBe(true);

    await provider().mkdirs("a/b/c");
    expect(mkcols().slice(6)).toEqual(["/dav/a/", "/dav/a/b/", "/dav/a/b/c/"]);
  });

  it("decodes percent-encoded hrefs (space, literal %20, unicode) to the exact names", async () => {
    const { provider, mutate } = privateFake();
    const p = provider();
    const names = ["with space.txt", "lit%20eral.txt", "ünïcödé 🚀.txt", "a+b&c.txt"];
    for (const [i, n] of names.entries()) await mutate(`/dav/h/sub dir é/${n}`, testBytes(i + 1));
    const { entries } = await p.list("h/sub dir é");
    expect(entries.map((e) => e.path).sort()).toEqual(names.map((n) => `h/sub dir é/${n}`).sort());
    expect((await p.list("h")).entries).toMatchObject([{ path: "h/sub dir é", isDir: true, size: 0 }]);
    expect((await p.stat("h/sub dir é/lit%20eral.txt"))?.size).toBe(2);
    expect(await p.stat("h/sub dir é/lit eral.txt")).toBeNull();
  });

  it("lists several folders at once: the same pages as one at a time (scan-parallel, R3)", async () => {
    const { provider, fetchFn, mutate } = privateFake();
    const dirs = Array.from({ length: 8 }, (_, i) => `par/f${i}`);
    for (const [i, dir] of dirs.entries()) {
      await mutate(`/dav/${dir}/a.bin`, testBytes(i + 1, i));
      await mutate(`/dav/${dir}/b.bin`, testBytes(i + 2, i + 10));
      // f3 also holds a folder.
      if (i === 3) await mutate(`/dav/${dir}/sub/z.bin`, testBytes(3, 99));
    }
    // Each PROPFIND waits a few ms before its answer, so the lists of one instance are in flight together.
    let inFlight = 0;
    let peak = 0;
    const held = (async (input: RequestInfo | URL, init?: RequestInit) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await fetchFn(input, init);
      } finally {
        inFlight--;
      }
    }) as typeof fetch;
    const shared = createWebdavProvider(BASE, { fetch: held, retry: noSleep });
    const together = await Promise.all(dirs.map((d) => shared.list(d)));
    expect(peak).toBeGreaterThan(1); // the lists did run at the same time

    const alone: ListPage[] = [];
    for (const d of dirs) alone.push(await provider().list(d));
    expect(alone.map((p) => p.entries.length)).toEqual([2, 2, 2, 3, 2, 2, 2, 2]);
    expect(alone[3]!.entries.find((e) => e.path === "par/f3/sub")?.isDir).toBe(true);
    expect(together).toEqual(alone);
  });

  it("writes smallWrites (6) small files at once: the same bytes as one at a time, no temp name left (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn } = privateFake();
    const held = heldFetch(fetchFn);
    const p = createWebdavProvider(BASE, { fetch: held.fetch, retry: noSleep });
    expect(p.capabilities.smallWrites).toBe(6);
    await smallFilesAtOnce(p, provider(), p.capabilities.smallWrites);
    expect(held.peak()).toBeGreaterThan(1); // the files did run at the same time
  });

  it("reads smallReads (6) small files at once: each the bytes written (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn } = privateFake();
    const held = heldFetch(fetchFn);
    const p = createWebdavProvider(BASE, { fetch: held.fetch, retry: noSleep });
    expect(p.capabilities.smallReads).toBe(6);
    await smallReadsAtOnce(p, provider(), p.capabilities.smallReads);
    expect(held.peak()).toBeGreaterThan(1);
  });

  it("six files in one new folder three levels deep: each level's MKCOL is sent once (overlapping mkdirs share it)", async () => {
    const { provider, seen } = privateFake();
    const mkcols = () => seen.filter((s) => s.method === "MKCOL").map((s) => new URL(s.url).pathname);
    const p = provider();
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        await p.mkdirs("one/two/three");
        const temp = await tempPathFor(`one/two/three/f${i}.bin`, "0123abcd-small-lane", "5e1ec7ed");
        await put(p, temp, testBytes(100 + i, i + 1));
        await p.move(temp, `one/two/three/f${i}.bin`);
      }),
    );
    expect(mkcols()).toEqual(["/dav/one/", "/dav/one/two/", "/dav/one/two/three/"]);
    for (let i = 0; i < 6; i++) expect((await p.stat(`one/two/three/f${i}.bin`))?.size).toBe(100 + i);
  });

  it("a shared MKCOL answered 503 until the retries run out rejects all six mkdirs calls; the next mkdirs sends it again", async () => {
    const { provider, seen, fault } = privateFake();
    const mkcols = () => seen.filter((s) => s.method === "MKCOL").map((s) => new URL(s.url).pathname);
    const p = provider();
    await fault({ method: "MKCOL", pathPrefix: "/dav/one/", status: 503, count: 4 });
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => p.mkdirs("one/two/three")));
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(Transient);
    }
    // One MKCOL and its three retries (withRetry's 4 attempts), for all six callers; no deeper level.
    expect(mkcols()).toEqual(["/dav/one/", "/dav/one/", "/dav/one/", "/dav/one/"]);
    // The failed level was not marked ensured, and nothing is left in flight: it is sent again.
    await p.mkdirs("one/two/three");
    expect(mkcols().slice(4)).toEqual(["/dav/one/", "/dav/one/two/", "/dav/one/two/three/"]);
    expect((await p.stat("one/two/three"))?.isDir).toBe(true);
  });

  it("resolves hrefs against a base URL with an encoded path, and accepts absolute-URI hrefs", async () => {
    const { reqs, f } = stubFetch((req) => {
      expect(req.headers.get("depth")).toBe("1");
      return multistatus(
        `<D:multistatus xmlns:D="DAV:">` +
          `<D:response><D:href>https://dav.example.com/remote.php/dav/files/j%C3%B6rg/My%20Docs/</D:href>` +
          `<D:propstat><D:prop><D:getcontentlength/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>` +
          `<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `<D:response><D:href>/remote.php/dav/files/j%c3%b6rg/My%20Docs/a%2Bb%20%25%23.txt</D:href>` +
          // A leading non-2xx propstat with empty values must not shadow the 200 one.
          `<D:propstat><D:prop><D:getcontentlength/><D:getlastmodified/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>` +
          `<D:propstat><D:prop><D:resourcetype/><D:getcontentlength>42</D:getcontentlength>` +
          `<D:getlastmodified>Tue, 03 Nov 2026 10:00:00 GMT</D:getlastmodified><D:getetag>"abc"</D:getetag></D:prop>` +
          `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `<D:response><D:href>/remote.php/dav/files/j%C3%B6rg/My%20Docs/Sub%20%C3%BC/</D:href>` +
          `<D:propstat><D:prop><D:getcontentlength/><D:getetag/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>` +
          `<D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype>` +
          `<D:getlastmodified>Tue, 03 Nov 2026 09:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>` +
          `</D:multistatus>`,
      );
    });
    const p = createWebdavProvider(
      { baseUrl: "https://dav.example.com/remote.php/dav/files/jörg/", username: "u", password: "p" },
      { fetch: f, retry: noSleep },
    );
    const { entries, cursor } = await p.list("My Docs");
    expect(cursor).toBeUndefined();
    expect(reqs[0]!.method).toBe("PROPFIND");
    expect(reqs[0]!.url).toBe("https://dav.example.com/remote.php/dav/files/j%C3%B6rg/My%20Docs/");
    expect(entries).toEqual([
      { path: "My Docs/a+b %#.txt", size: 42, mtime: Date.parse("2026-11-03T10:00:00Z"), isDir: false, validator: null },
      { path: "My Docs/Sub ü", size: 0, mtime: Date.parse("2026-11-03T09:00:00Z"), isDir: true, validator: null },
    ]);
  });

  it("fails a listing whose hrefs do not match the base URL instead of returning it empty", async () => {
    const { f } = stubFetch(() =>
      multistatus(
        `<d:multistatus xmlns:d="DAV:">` +
          `<d:response><d:href>/elsewhere/dir/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>` +
          `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>` +
          `<d:response><d:href>/elsewhere/dir/f.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>1</d:getcontentlength></d:prop>` +
          `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      ),
    );
    const e = await caught(createWebdavProvider(BASE, { fetch: f, retry: noSleep }).list("dir"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("webdav PROPFIND did not describe the requested folder");
  });

  it("(M11) stat answers only for the resource asked for, never another one the server described", async () => {
    const file = (href: string, size: number) =>
      `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${size}</d:getcontentlength></d:prop>` +
      `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
    const answering = (body: string) =>
      createWebdavProvider(BASE, { fetch: stubFetch(() => multistatus(`<d:multistatus xmlns:d="DAV:">${body}</d:multistatus>`)).f, retry: noSleep });
    expect(await answering(file("/dav/dir/a.txt", 5)).stat("dir/a.txt")).toMatchObject({ size: 5, isDir: false });
    // Another resource first, then the one asked for: the right one is used.
    expect(await answering(file("/dav/dir/other.txt", 9) + file("/dav/dir/a.txt", 5)).stat("dir/a.txt")).toMatchObject({ size: 5 });
    const e = await caught(answering(file("/dav/dir/other.txt", 9)).stat("dir/a.txt"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("webdav PROPFIND did not describe the requested path");
  });

  it("reports a child with no 2xx propstat as unsupported instead of dropping it", async () => {
    const ok = (props: string) => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const { f } = stubFetch(() =>
      multistatus(
        `<d:multistatus xmlns:d="DAV:">` +
          `<d:response><d:href>/dav/dir/</d:href>${ok("<d:resourcetype><d:collection/></d:resourcetype>")}</d:response>` +
          `<d:response><d:href>/dav/dir/fine.txt</d:href>${ok("<d:resourcetype/><d:getcontentlength>3</d:getcontentlength>")}</d:response>` +
          // Only 403 / 404 propstats: the server will not describe these children.
          `<d:response><d:href>/dav/dir/secret%20file.txt</d:href><d:propstat><d:prop><d:getcontentlength/><d:resourcetype/></d:prop>` +
          `<d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response>` +
          `<d:response><d:href>/dav/dir/locked%20dir/</d:href><d:propstat><d:prop><d:resourcetype/></d:prop>` +
          `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>` +
          // A status-only response (no propstat at all).
          `<d:response><d:href>/dav/dir/gone.bin</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>` +
          `</d:multistatus>`,
      ),
    );
    const page = await createWebdavProvider(BASE, { fetch: f, retry: noSleep }).list("dir");
    expect(page.entries).toEqual([{ path: "dir/fine.txt", size: 3, mtime: null, isDir: false, validator: null }]);
    expect(page.unsupported).toEqual([
      { path: "dir/secret file.txt", isDir: false, reason: "undescribed" },
      { path: "dir/locked dir", isDir: true, reason: "undescribed" },
      { path: "dir/gone.bin", isDir: false, reason: "undescribed" },
    ]);
  });

  it("leaves `unsupported` out of a listing where every child was described", async () => {
    const { provider } = privateFake();
    const p = provider();
    await p.mkdirs("full");
    await put(p, "full/a.txt", testBytes(2));
    expect("unsupported" in (await p.list("full"))).toBe(false);
  });

  it("one child with a bad href does not fail the listing", async () => {
    const ok = (props: string) => `<d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>`;
    const dirProps = ok("<d:resourcetype><d:collection/></d:resourcetype>");
    const fileProps = (size: number) => ok(`<d:resourcetype/><d:getcontentlength>${size}</d:getcontentlength>`);
    const response = (href: string, body: string) => `<d:response><d:href>${href}</d:href>${body}</d:response>`;
    const answer = (dir: string) =>
      multistatus(
        `<d:multistatus xmlns:d="DAV:">` +
          response(`/dav/${dir}`, dirProps) +
          response(`/dav/${dir}ok.txt`, fileProps(3)) +
          // Not UTF-8 (Latin-1 é), an encoded "/", and ".." spelled encoded (status-only: a folder by its "/").
          response(`/dav/${dir}caf%E9.txt`, fileProps(5)) +
          response(`/dav/${dir}bad%2Fname/`, dirProps) +
          response(`/dav/${dir}%2E%2E/`, `<d:status>HTTP/1.1 403 Forbidden</d:status>`) +
          // A bad segment where the base URL or the listed folder should be: another path, ignored.
          response("/d%FFv/dir/x.txt", fileProps(1)) +
          response("/dav/d%FFr/y.txt", fileProps(1)) +
          // A bad segment deeper than a child: not a child of the listed folder, ignored.
          response(`/dav/${dir}sub/caf%E9.txt`, fileProps(1)) +
          `</d:multistatus>`,
      );
    for (const [dir, prefix] of [["dir", "dir/"], ["", ""]] as const) {
      const { f } = stubFetch(() => answer(prefix));
      const page = await createWebdavProvider(BASE, { fetch: f, retry: noSleep }).list(dir);
      expect(page.entries).toEqual([{ path: `${prefix}ok.txt`, size: 3, mtime: null, isDir: false, validator: null }]);
      expect(page.unsupported).toEqual([
        { path: `${prefix}caf%E9.txt`, isDir: false, reason: "unaddressable" },
        { path: `${prefix}bad%2Fname`, isDir: true, reason: "unaddressable" },
        { path: `${prefix}%2E%2E`, isDir: true, reason: "unaddressable" },
      ]);
    }

    // Depth 0 (stat) still fails on such an href, and a relative href still fails a listing.
    const statAnswer = stubFetch(() =>
      multistatus(`<d:multistatus xmlns:d="DAV:">${response("/dav/dir/caf%E9.txt", fileProps(5))}</d:multistatus>`),
    );
    const e = await caught(createWebdavProvider(BASE, { fetch: statAnswer.f, retry: noSleep }).stat("dir/x.txt"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("webdav PROPFIND returned a malformed href");
    const relative = stubFetch(() =>
      multistatus(
        `<d:multistatus xmlns:d="DAV:">${response("/dav/dir/", dirProps)}${response("dir/a.txt", fileProps(1))}</d:multistatus>`,
      ),
    );
    const r = await caught(createWebdavProvider(BASE, { fetch: relative.f, retry: noSleep }).list("dir"));
    expect(r).toBeInstanceOf(Fatal);
    expect((r as Error).message).toBe("webdav PROPFIND returned a relative href");
  });

  it("never reports a validator, whatever the ETag style, and never sends conditional headers", async () => {
    const { provider, config, seen } = privateFake();
    const p = provider();
    for (const style of ["strong", "weak", "none"]) {
      await config(`/dav/${style}/`, style);
      await p.mkdirs(style);
      await put(p, `${style}/f.txt`, testBytes(3));
      expect((await p.list(style)).entries).toMatchObject([{ path: `${style}/f.txt`, size: 3, validator: null }]);
      const st = await p.stat(`${style}/f.txt`);
      expect(st).toMatchObject({ path: `${style}/f.txt`, size: 3, isDir: false, validator: null });
      expect(Number.isFinite(st!.mtime)).toBe(true);
      expect(await collect(await p.read(`${style}/f.txt`))).toEqual(testBytes(3));
    }
    for (const r of seen) {
      const names = r.headers.map(([k]) => k);
      for (const h of ["if-none-match", "if-modified-since", "if-match", "if-range"]) expect(names).not.toContain(h);
    }
  });

  it("stats a collection as a directory and a missing path as null", async () => {
    const { provider } = privateFake();
    const p = provider();
    await p.mkdirs("d/e");
    expect(await p.stat("d/e")).toMatchObject({ path: "d/e", size: 0, isDir: true, validator: null });
    expect(await p.stat("d/nope")).toBeNull();
    expect(await caught(p.list("d/nope"))).toBeInstanceOf(NotFound);
  });

  it("moves with an absolute, encoded Destination and Overwrite: T", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    await p.mkdirs("m");
    await put(p, "m/a b#?.txt", testBytes(9));
    await p.move("m/a b#?.txt", "m/c+d ü.txt");
    const mv = seen.find((s) => s.method === "MOVE")!;
    const h = new Map(mv.headers);
    expect(h.get("destination")).toBe(`${ORIGIN}/dav/m/c%2Bd%20%C3%BC.txt`);
    expect(h.get("overwrite")).toBe("T");
    expect(mv.url).toBe(`${ORIGIN}/dav/m/a%20b%23%3F.txt`);
    expect(await p.stat("m/a b#?.txt")).toBeNull();
    expect(await collect(await p.read("m/c+d ü.txt"))).toEqual(testBytes(9));
    expect(await caught(p.move("m/missing", "m/x"))).toBeInstanceOf(NotFound);
  });

  /** A private fake whose first MOVE is performed but its response lost (a connection reset). */
  function lossyFake() {
    const fake = createFakeWebdav();
    const state = { dropped: false, moves: 0 };
    const lossy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const res = await fake.handle(req);
      if (req.method === "MOVE") state.moves++;
      if (req.method === "MOVE" && !state.dropped) {
        state.dropped = true; // the move happened, but the response never arrived
        await res.body?.cancel();
        throw new TypeError("connection reset");
      }
      return res;
    }) as typeof fetch;
    const direct = createWebdavProvider(BASE, {
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(i, init))) as typeof fetch,
      retry: noSleep,
    });
    const slept: number[] = [];
    const p = createWebdavProvider(BASE, {
      fetch: lossy,
      retry: {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      },
    });
    return { state, direct, p, slept };
  }

  it("treats a retried MOVE whose first response was lost as done (a file this instance did not just write), with no wait", async () => {
    const { state, direct, p, slept } = lossyFake();
    await put(direct, "lost.bin", testBytes(4));
    await p.move("lost.bin", "found.bin");
    expect(state.dropped).toBe(true);
    expect(state.moves).toBe(2);
    expect(await p.stat("lost.bin")).toBeNull();
    expect((await p.stat("found.bin"))?.size).toBe(4);
    expect(slept.filter((ms) => MOVE_VISIBLE_WAITS_MS.includes(ms))).toEqual([]); // only withRetry's backoff
  });

  it("(fix round 1) a lost MOVE answer for a file this instance just wrote is not accepted: resent, then MoveNotVisibleYet; the file is at the target", async () => {
    const { state, p, slept } = lossyFake();
    const bytes = testBytes(4, 8);
    await put(p, "lost.bin", bytes);
    const e = await caught(p.move("lost.bin", "found.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "MoveNotVisibleYet", status: 404 });
    expect(state.moves).toBe(5); // the lost one, its withRetry retry (404), then 3 resends
    expect(slept.filter((ms) => MOVE_VISIBLE_WAITS_MS.includes(ms))).toEqual([1000, 2000, 4000]);
    expect(await p.stat("lost.bin")).toBeNull();
    expect(await collect(await p.read("found.bin"))).toEqual(bytes);
  });

  it("deletes files and directories; deleting a missing path succeeds", async () => {
    const { provider } = privateFake();
    const p = provider();
    await p.mkdirs("del/sub");
    await put(p, "del/sub/f", testBytes(1));
    await p.delete("del/sub/f");
    expect(await p.stat("del/sub/f")).toBeNull();
    await p.delete("del");
    expect(await p.stat("del")).toBeNull();
    await p.delete("del");
  });

  it("retries a PROPFIND answered 503 twice, then succeeds", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await put(p, "x.txt", testBytes(3));
    await fault({ method: "PROPFIND", pathPrefix: "/dav/", status: 503, count: 2 });
    const before = seen.length;
    expect((await p.list("")).entries.map((e) => e.path)).toEqual(["x.txt"]);
    expect(seen.length - before).toBe(3);
  });

  it("fails Fatal, without retrying, when the source yields fewer or more bytes than declared", async () => {
    const { provider, seen, dump } = privateFake();
    const p = provider();
    const before = seen.length;
    for (const op of [
      () => p.write("short.bin", streamOf(testBytes(10)), 20),
      () => p.write("long.bin", streamOf(testBytes(30)), 20),
    ]) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe("source size changed during upload");
    }
    expect(seen.length - before).toBe(2);
    expect((await dump("/dav/")).objects).toEqual([]);
    expect(await caught(p.write("neg.bin", streamOf(new Uint8Array(0)), -1))).toBeInstanceOf(Fatal);
  });

  it("does not retry a failed PUT and reports it typed", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await fault({ method: "PUT", pathPrefix: "/dav/", status: 503, count: 1 });
    const before = seen.length;
    expect(await caught(put(p, "p.bin", testBytes(5)))).toBeInstanceOf(Transient);
    expect(seen.length - before).toBe(1);
    expect(await caught(put(p, "nodir/p.bin", testBytes(5)))).toBeInstanceOf(Fatal); // 409: parent missing
  });

  it("(final review) a PUT under a file fails Fatal not_a_folder (the engine's IN_THE_WAY); a missing parent keeps the plain 409", async () => {
    const { provider } = privateFake();
    const p = provider();
    await p.mkdirs("dir");
    await put(p, "dir/f", testBytes(3));
    await p.mkdirs("dir/f"); // MKCOL answers 405: something is there, accepted
    const e = await caught(put(p, "dir/f/x.bin", testBytes(5)));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).toMatchObject({ code: "not_a_folder", status: 409, message: "webdav PUT: a file is in the way" });
    // The file is untouched.
    expect(await p.stat("dir/f")).toMatchObject({ isDir: false, size: 3 });
    const missing = await caught(put(p, "nodir/p.bin", testBytes(5)));
    expect(missing).toBeInstanceOf(Fatal);
    expect((missing as Fatal).code).not.toBe("not_a_folder");
  });

  it("refuses '.', '..' and empty path segments without a request", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    for (const path of ["a/../b", "./a", "a//b", "/a", "a/"]) {
      expect(await caught(p.stat(path)), path).toBeInstanceOf(Fatal);
    }
    expect(seen).toHaveLength(0);
  });

  it("sends Basic auth and never puts the password in URLs, other headers or error messages", async () => {
    const secret = "t7Secret/NeverLeak+Me=0123456789 äbc:XYZ";
    const marker = "BODY-MARKER-t7-do-not-echo";
    const { provider, seen, fault } = privateFake({ username: "user", password: secret });
    const p = provider();
    const basic = basicOf("user", secret);
    const errors: unknown[] = [];
    const keep = async (x: Promise<unknown>) => {
      try {
        await x;
      } catch (e) {
        errors.push(e);
      }
    };

    expect(await p.testConnection()).toEqual({ ok: true });
    await p.mkdirs("secret-name");
    await put(p, "secret-name/a.txt", new TextEncoder().encode(marker));
    await p.list("secret-name");
    await p.stat("secret-name/a.txt");
    await collect(await p.read("secret-name/a.txt", { start: 1, end: 5 }));
    await p.move("secret-name/a.txt", "secret-name/b.txt");
    await p.delete("secret-name/b.txt");

    await keep(p.read("secret-name/missing"));
    await fault({ method: "PROPFIND", pathPrefix: "/dav/", status: 403, count: 1 });
    await keep(p.list("secret-name"));
    await fault({ method: "PUT", pathPrefix: "/dav/secret-name/", status: 500, count: 1 });
    await keep(put(p, "secret-name/c.txt", new TextEncoder().encode(marker)));
    await fault({ method: "PUT", pathPrefix: "/dav/secret-name/", status: 0, count: 1 });
    await keep(put(p, "secret-name/d.txt", new TextEncoder().encode(marker)));
    await fault({ method: "MOVE", pathPrefix: "/dav/secret-name/", status: 400, count: 1 });
    await keep(p.move("secret-name/x", "secret-name/y"));
    expect(errors).toHaveLength(5);
    await fault({ method: "PROPFIND", pathPrefix: "/dav/", status: 401, count: 1 });
    const failed = await p.testConnection();
    expect(failed.ok).toBe(false);

    expect(seen.length).toBeGreaterThan(10);
    const b64 = basic.slice("Basic ".length);
    for (const r of seen) {
      const h = new Map(r.headers);
      expect(r.redirect, "redirects are never followed").toBe("manual");
      expect(h.get("authorization"), `${r.method} ${r.url}`).toBe(basic);
      const rest = `${r.url}\n${r.headers.filter(([k]) => k !== "authorization").map(([k, v]) => `${k}: ${v}`).join("\n")}`;
      for (const needle of [secret, encodeURIComponent(secret), "NeverLeak", b64]) expect(rest).not.toContain(needle);
    }
    for (const e of [...errors.map((x) => (x as Error).message), JSON.stringify(failed)]) {
      for (const needle of [secret, "NeverLeak", b64, marker, "https://", "dav.fake.test", "secret-name", "Basic"]) {
        expect(e).not.toContain(needle);
      }
    }
    for (const e of errors) expect(e).toBeInstanceOf(Error);
  });
});

// Plan 2026-11-22 (R1–R5, R7): a server that shows a new folder or file only after a delay.
describe("webdav adapter: readWithEntry, the stat with the read (plan 2026-11-23 Task 5, R9)", () => {
  /** `f`, with `header` removed from (`value` null) or set on the first GET answer only. */
  function firstGetWith(f: typeof fetch, header: string, value: string | null): typeof fetch {
    let done = false;
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await f(input, init);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "GET" || done) return res;
      done = true;
      const headers = new Headers(res.headers);
      if (value === null) headers.delete(header);
      else headers.set(header, value);
      return new Response(res.body, { status: res.status, headers });
    }) as typeof fetch;
  }

  it("answers the entry stat answers and the bytes read answers, with one GET and no PROPFIND (0 bytes and 70 KiB)", async () => {
    const f = privateFake();
    const p = f.provider();
    await p.mkdirs("rwe");
    for (const [name, size] of [
      ["empty.bin", 0],
      ["mid.bin", 70 * 1024],
    ] as const) {
      const bytes = testBytes(size, 79);
      await put(p, `rwe/${name}`, bytes);
      const from = f.seen.length;
      const got = await p.readWithEntry!(`rwe/${name}`);
      expect(await collect(got.body), name).toEqual(bytes);
      expect(f.seen.slice(from).map((s) => s.method), name).toEqual(["GET"]);
      expect(got.entry, name).not.toBeNull();
      expect(got.entry, name).toEqual(await p.stat(`rwe/${name}`));
      expect(await collect(await p.read(`rwe/${name}`)), name).toEqual(bytes);
    }
  });

  it("a missing file is NotFound after one GET", async () => {
    const f = privateFake();
    const p = f.provider();
    const from = f.seen.length;
    expect(await p.readWithEntry!("missing.bin").catch((e: unknown) => e)).toBeInstanceOf(NotFound);
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);
  });

  it("a folder at the path (the GET refused): its entry from a PROPFIND and an empty body, as stat sees it", async () => {
    const f = privateFake();
    const p = f.provider();
    await p.mkdirs("d/e");
    const from = f.seen.length;
    const got = await p.readWithEntry!("d/e");
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET", "PROPFIND"]);
    expect(got.entry).toEqual(await p.stat("d/e"));
    expect(got.entry).toMatchObject({ isDir: true });
    expect(await collect(got.body)).toEqual(new Uint8Array(0));
  });

  for (const [what, header, value] of [
    ["lacking last-modified", "last-modified", null],
    ["lacking content-length", "content-length", null],
    ["with content-encoding gzip", "content-encoding", "gzip"],
  ] as const) {
    it(`an answer ${what}: entry null; that instance then sends PROPFIND, then GET, and answers the PROPFIND's entry; a new instance tries the headers again`, async () => {
      const f = privateFake();
      const bytes = testBytes(3000, 80);
      await put(f.provider(), "nl.bin", bytes);
      const p = createWebdavProvider(BASE, { fetch: firstGetWith(f.fetchFn, header, value), retry: noSleep });

      let from = f.seen.length;
      const first = await p.readWithEntry!("nl.bin");
      expect(first.entry).toBeNull();
      await first.body.cancel();
      expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);

      from = f.seen.length;
      const second = await p.readWithEntry!("nl.bin");
      expect(f.seen.slice(from).map((s) => s.method)).toEqual(["PROPFIND", "GET"]);
      expect(second.entry).not.toBeNull();
      expect(second.entry).toEqual(await f.provider().stat("nl.bin"));
      expect(await collect(second.body)).toEqual(bytes);

      // Nothing there: NotFound after the PROPFIND alone.
      from = f.seen.length;
      expect(await p.readWithEntry!("gone.bin").catch((e: unknown) => e)).toBeInstanceOf(NotFound);
      expect(f.seen.slice(from).map((s) => s.method)).toEqual(["PROPFIND"]);

      from = f.seen.length;
      const fresh = createWebdavProvider(BASE, { fetch: f.fetchFn, retry: noSleep });
      const third = await fresh.readWithEntry!("nl.bin");
      expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);
      expect(third.entry).toEqual(second.entry);
      expect(await collect(third.body)).toEqual(bytes);
    });
  }
});

describe("webdav adapter: a new folder or file the server does not show yet", () => {
  /** privateFake plus a provider whose waits are recorded in `slept` (no real wait). */
  function waitingFake() {
    const f = privateFake();
    const slept: number[] = [];
    const recording = () =>
      createWebdavProvider(BASE, {
        fetch: f.fetchFn,
        retry: {
          sleep: async (ms: number) => {
            slept.push(ms);
          },
        },
      });
    const methods = () => f.seen.map((s) => s.method);
    return { ...f, slept, recording, methods };
  }

  it("the happy path sends nothing more: MKCOL, PUT, the target's PROPFIND, MOVE", async () => {
    const { provider, methods } = waitingFake();
    const p = provider();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(7));
    await p.move("d/t.tmp", "d/f");
    expect(methods()).toEqual(["MKCOL", "PUT", "PROPFIND", "MOVE"]);
  });

  it("a PUT 404 under a folder this instance just made is Transient PutNotVisibleYet, with no PROPFIND; the next PUT succeeds", async () => {
    const { provider, seen, fault } = waitingFake();
    const p = provider();
    await p.mkdirs("d");
    await fault({ method: "PUT", pathPrefix: "/dav/d/", status: 404, count: 1 });
    const before = seen.length;
    const e = await caught(put(p, "d/x", testBytes(5)));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "PutNotVisibleYet", status: 404, message: "webdav PUT failed: HTTP 404 (not visible yet)" });
    expect(seen.slice(before).map((s) => s.method)).toEqual(["PUT"]);
    await put(p, "d/x", testBytes(5));
    expect((await p.stat("d/x"))?.size).toBe(5);
  });

  it("a PUT 404 under a folder that exists but another instance made: one PROPFIND of the folder, then Transient PutNotVisibleYet", async () => {
    const { provider, seen, fault } = waitingFake();
    await provider().mkdirs("d");
    const p = provider();
    await p.mkdirs("d"); // 405: already there, not made by this instance
    await fault({ method: "PUT", pathPrefix: "/dav/d/", status: 404, count: 1 });
    const before = seen.length;
    const e = await caught(put(p, "d/x", testBytes(5)));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "PutNotVisibleYet", status: 404 });
    const after = seen.slice(before);
    expect(after.map((s) => s.method)).toEqual(["PUT", "PROPFIND"]);
    expect(after[1]!.url).toBe(`${ORIGIN}/dav/d`);
  });

  it("a PUT 404 where the folder is gone is NotFound PutNotFound, and the folder is forgotten", async () => {
    // The fake answers 409 for a PUT under a missing folder, so this server is a stub.
    const { reqs, f } = stubFetch((req) => {
      if (req.method === "MKCOL") return new Response(null, { status: 405 });
      return new Response(null, { status: 404 }); // PUT and PROPFIND
    });
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    await p.mkdirs("d");
    const e = await caught(p.write("d/x", streamOf(testBytes(5)), 5));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "PutNotFound", status: 404, retryable: false, message: "webdav PUT failed: HTTP 404" });
    expect(reqs.map((r) => r.method)).toEqual(["MKCOL", "PUT", "PROPFIND"]);
    await p.mkdirs("d");
    expect(reqs.map((r) => r.method)).toEqual(["MKCOL", "PUT", "PROPFIND", "MKCOL"]);
  });

  it("a PUT 404 at the remote's root is NotFound PutNotFound, with no other request", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    const e = await caught(p.write("x", streamOf(testBytes(3)), 3));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "PutNotFound", status: 404 });
    expect(reqs.map((r) => r.method)).toEqual(["PUT"]);
  });

  it("a PUT 404 whose folder PROPFIND fails (401) is NotFound PutNotFound, never Transient or AuthExpired", async () => {
    const { reqs, f } = stubFetch((req) => {
      if (req.method === "MKCOL") return new Response(null, { status: 405 });
      if (req.method === "PUT") return new Response(null, { status: 404 });
      return new Response(null, { status: 401, headers: { "www-authenticate": 'Basic realm="x"' } });
    });
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    await p.mkdirs("d");
    const e = await caught(p.write("d/x", streamOf(testBytes(5)), 5));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "PutNotFound", status: 404 });
    expect(reqs.map((r) => r.method)).toEqual(["MKCOL", "PUT", "PROPFIND"]);
  });

  it("a MOVE 404 once after this instance's PUT is sent again after 1 s, and the file is placed", async () => {
    const { recording, seen, fault, slept } = waitingFake();
    const p = recording();
    const bytes = testBytes(9, 4);
    await p.mkdirs("d");
    await put(p, "d/t.tmp", bytes);
    await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1 });
    const before = seen.length;
    await p.move("d/t.tmp", "d/f");
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(2);
    expect(slept).toEqual([1000]);
    expect(await collect(await p.read("d/f"))).toEqual(bytes);
    expect(await p.stat("d/t.tmp")).toBeNull();
  });

  it("a MOVE 404 on every try: 4 MOVEs, waits of 1, 2 and 4 s, then Transient MoveNotVisibleYet; the temp file stays; the next MOVE is not waited for", async () => {
    const { recording, seen, fault, slept } = waitingFake();
    const p = recording();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(9, 5));
    await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1000 });
    let before = seen.length;
    const e = await caught(p.move("d/t.tmp", "d/f"));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "MoveNotVisibleYet", status: 404, message: "webdav MOVE failed: HTTP 404 (not visible yet)" });
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(4);
    expect(slept).toEqual([1000, 2000, 4000]);
    expect((await p.stat("d/t.tmp"))?.size).toBe(9); // the adapter does not delete it
    // No longer "just written": a further 404 fails at once.
    before = seen.length;
    const again = await caught(p.move("d/t.tmp", "d/f"));
    expect(again).toBeInstanceOf(NotFound);
    expect(again).toMatchObject({ code: "MoveNotFound", status: 404 });
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(1);
    expect(slept).toEqual([1000, 2000, 4000]);
  });

  it("a MOVE 404 for a file this instance did not write is NotFound MoveNotFound at once, with no wait", async () => {
    const { provider, recording, seen, fault, slept } = waitingFake();
    await put(provider(), "a", testBytes(4));
    const p = recording();
    await fault({ method: "MOVE", pathPrefix: "/dav/a", status: 404, count: 1 });
    const before = seen.length;
    const e = await caught(p.move("a", "b"));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "MoveNotFound", status: 404, retryable: false, message: "webdav MOVE failed: HTTP 404" });
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it("(R2) a first-try MOVE 404 is never read as 'moved': the old file at the target is untouched", async () => {
    const { recording, fault, mutate } = waitingFake();
    const old = testBytes(5, 6);
    await mutate("/dav/d/f", old);
    const p = recording();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(9, 7));
    await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1000 });
    const e = await caught(p.move("d/t.tmp", "d/f"));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "MoveNotVisibleYet" });
    expect(await collect(await p.read("d/f"))).toEqual(old);
  });

  it("(fix round 1) MOVE 503, then 404 while the just-written temp is not shown yet and an old file is at the target: not read as 'moved'; resent, the new content lands", async () => {
    const { recording, seen, fault, mutate, dump, slept } = waitingFake();
    const old = testBytes(5, 9);
    const fresh = testBytes(9, 10);
    await mutate("/dav/d/f", old);
    const p = recording();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", fresh);
    await fault({ method: "MOVE", pathPrefix: "/dav/d/t.tmp", status: 503, count: 1 }); // not performed
    await fault({ method: "MOVE", pathPrefix: "/dav/d/t.tmp", status: 404, count: 1 }); // the retry: not shown yet
    await fault({ method: "PROPFIND", pathPrefix: "/dav/d/t.tmp", status: 404, count: 1 }); // a stat would not see it either
    const before = seen.length;
    await p.move("d/t.tmp", "d/f");
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(3); // 503, 404, the resend
    expect(slept.filter((ms) => MOVE_VISIBLE_WAITS_MS.includes(ms))).toEqual([1000]);
    expect(await collect(await p.read("d/f"))).toEqual(fresh);
    expect((await dump("/dav/d/")).objects.filter((o) => !o.isDir).map((o) => o.path)).toEqual(["/dav/d/f"]);
  });

  it("a folder's move forgets the files written under it: a later MOVE 404 of one is NotFound MoveNotFound after one MOVE", async () => {
    const { recording, seen, fault, slept } = waitingFake();
    const p = recording();
    await p.mkdirs("a");
    await put(p, "a/t.tmp", testBytes(3));
    await p.move("a", "b");
    await fault({ method: "MOVE", pathPrefix: "/dav/a/", status: 404, count: 1 });
    const before = seen.length;
    const e = await caught(p.move("a/t.tmp", "a/f"));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "MoveNotFound" });
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it("a delete forgets the written file: a later MOVE 404 of it is NotFound MoveNotFound after one MOVE", async () => {
    const { recording, seen, fault, slept } = waitingFake();
    const p = recording();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(3));
    await p.delete("d/t.tmp");
    await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1 });
    const before = seen.length;
    const e = await caught(p.move("d/t.tmp", "d/f"));
    expect(e).toBeInstanceOf(NotFound);
    expect(e).toMatchObject({ code: "MoveNotFound" });
    expect(seen.slice(before).filter((s) => s.method === "MOVE")).toHaveLength(1);
    expect(slept).toEqual([]);
  });
});

describe("webdav adapter: redirects, base URLs, connection checks", () => {
  it("treats 3xx as an error on every operation and never follows it", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 301, headers: { location: "https://evil.example/steal" } }));
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    for (const op of [() => p.stat("x"), () => p.read("x"), () => p.write("x", streamOf(testBytes(5)), 5), () => p.list("")]) {
      const before = reqs.length;
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).status).toBe(301);
      expect((e as Error).message).not.toContain("evil");
      expect(reqs.length - before).toBe(1);
    }
    const r = await p.testConnection();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("evil");
    expect(reqs.every((q) => q.redirect === "manual")).toBe(true);
  });

  it("every GET and HEAD goes with cache: no-store, so Cloudflare's cache never changes or keeps one; PROPFIND, MKCOL, PUT, MOVE, DELETE go with no cache mode (bug 2026-11-30; review 2026-12-01, I1)", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    expect(await p.testConnection()).toEqual({ ok: true });
    await p.mkdirs("nc/sub");
    await put(p, "nc/sub/a.bin", testBytes(100, 1));
    expect((await p.stat("nc/sub/a.bin"))?.size).toBe(100);
    expect((await collect(await p.read("nc/sub/a.bin", { start: 10, end: 20 }))).length).toBe(10);
    expect((await collect(await p.read("nc/sub/a.bin"))).length).toBe(100);
    await p.list("nc/sub");
    await p.move("nc/sub/a.bin", "nc/b.zip");
    await p.delete("nc/b.zip");
    expect([...new Set(seen.map((r) => r.method))]).toEqual(expect.arrayContaining(["PROPFIND", "MKCOL", "PUT", "GET", "MOVE", "DELETE"]));
    // Not cacheable methods: no-store would only make the runtime add Cache-Control and Pragma.
    for (const r of seen) {
      expect(r.cache, `${r.method} ${r.url}`).toBe(r.method === "GET" || r.method === "HEAD" ? "no-store" : undefined);
      if (r.method !== "GET" && r.method !== "HEAD") expect(r.headers.map(([k]) => k.toLowerCase()), `${r.method} ${r.url}`).not.toContain("cache-control");
    }
  });

  it("maps a 304 to an error, never to success", async () => {
    const { f } = stubFetch(() => new Response(null, { status: 304 }));
    expect(await caught(createWebdavProvider(BASE, { fetch: f, retry: noSleep }).read("x"))).toBeInstanceOf(Fatal);
  });

  it("accepts only https base URLs, except localhost, 127.0.0.1 and *.fake.test", async () => {
    for (const baseUrl of ["http://dav.example.com/", "http://10.0.0.5/dav/", "http://localhost.evil.com/", "ftp://x/", "nope", "https://u:p@x.com/"]) {
      const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
      const p = createWebdavProvider({ ...BASE, baseUrl }, { fetch: f, retry: noSleep });
      expect((await p.testConnection()).ok, baseUrl).toBe(false);
      expect(await caught(p.stat("x"))).toBeInstanceOf(Fatal);
      expect(reqs, baseUrl).toHaveLength(0);
    }
    for (const baseUrl of ["http://localhost:8080/dav/", "http://127.0.0.1/dav", "http://dav.fake.test/dav/", "https://dav.example.com"]) {
      const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
      expect(await createWebdavProvider({ ...BASE, baseUrl }, { fetch: f, retry: noSleep }).stat("x"), baseUrl).toBeNull();
      const u = new URL(baseUrl);
      expect(reqs[0]!.url).toBe(`${u.origin}${u.pathname.replace(/\/?$/, "/")}x`);
    }
  });

  it("testConnection requires a WebDAV collection at the base URL", async () => {
    const html = stubFetch(() => new Response("<html>hi</html>", { status: 200, headers: { "content-type": "text/html" } }));
    expect(await createWebdavProvider(BASE, { fetch: html.f, retry: noSleep }).testConnection()).toEqual({
      ok: false,
      detail: "the URL did not answer like a WebDAV server — check the URL",
    });
    expect(html.reqs[0]!.method).toBe("PROPFIND");
    expect(html.reqs[0]!.headers.get("depth")).toBe("0");
    expect(html.reqs[0]!.url).toBe(BASE.baseUrl);

    const missing = stubFetch(() => new Response(null, { status: 404 }));
    expect(await createWebdavProvider(BASE, { fetch: missing.f, retry: noSleep }).testConnection()).toEqual({
      ok: false,
      detail: "no folder at this URL — check the URL",
    });

    const { provider, mutate } = privateFake();
    await mutate("/dav/file.txt", testBytes(1));
    expect(await provider({ baseUrl: `${ORIGIN}/dav/file.txt/` }).testConnection()).toEqual({
      ok: false,
      detail: "the URL points at a file, not a folder — check the URL",
    });
  });
});

/**
 * A private fake behind a front end that, like Apache (301 to the slash form, here to an internal
 * backend URL) or nginx (409), refuses some methods on a collection addressed without "/".
 */
function frontedFake(style: "apache" | "nginx") {
  const fake = createFakeWebdav();
  const seen: string[] = [];
  const isDir = async (pathname: string) => {
    const r = await fake.handle(new Request(`${ORIGIN}${pathname}`, { method: "PROPFIND", headers: { authorization: AUTH, depth: "0" } }));
    const text = await r.text();
    return r.status === 207 && text.includes("<d:collection/>");
  };
  const methods = style === "apache" ? ["PROPFIND", "DELETE", "MOVE"] : ["DELETE", "MOVE"];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}${req.method === "MOVE" ? ` -> ${new URL(req.headers.get("destination")!).pathname}` : ""}`);
    if (methods.includes(req.method) && !u.pathname.endsWith("/") && (await isDir(u.pathname))) {
      if (req.body) await req.body.cancel();
      if (style === "nginx") return new Response(null, { status: 409 });
      return new Response(null, { status: 301, headers: { location: `http://backend.internal:8080${u.pathname}/` } });
    }
    return fake.handle(req);
  }) as typeof fetch;
  return { seen, provider: () => createWebdavProvider(BASE, { fetch: f, retry: noSleep }) };
}

describe("webdav adapter: real-server hazards", () => {
  it("refuses to MOVE onto a folder (Overwrite: T would delete it) and leaves both sides intact", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    await p.mkdirs("dst/sub");
    await put(p, "dst/sub/f", testBytes(6));
    await put(p, "src.bin", testBytes(3));
    const e = await caught(p.move("src.bin", "dst"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("webdav MOVE: destination is a folder");
    expect(seen.some((r) => r.method === "MOVE")).toBe(false);
    expect(await collect(await p.read("dst/sub/f"))).toEqual(testBytes(6));
    expect((await p.stat("src.bin"))?.size).toBe(3);
  });

  it("treats 207 Multi-Status on DELETE, MOVE, MKCOL and PUT as a partial failure", async () => {
    const { reqs, f } = stubFetch((req) =>
      req.method === "PROPFIND"
        ? new Response(null, { status: 404 })
        : multistatus(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/x/a</d:href><d:status>HTTP/1.1 423 Locked</d:status></d:response></d:multistatus>`),
    );
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    for (const [op, run] of [
      ["DELETE", () => p.delete("x")],
      ["MOVE", () => p.move("x", "y")],
      ["MKCOL", () => p.mkdirs("x")],
      ["PUT", () => p.write("x", streamOf(testBytes(4)), 4)],
    ] as const) {
      const before = reqs.filter((r) => r.method === op).length;
      const e = await caught(run());
      expect(e, op).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe(`webdav ${op} partially failed`);
      expect(reqs.filter((r) => r.method === op).length - before, op).toBe(1); // not retried
    }
  });

  it("follows Apache's 301 to the slash form once for PROPFIND, DELETE and MOVE of a directory", async () => {
    const { provider, seen } = frontedFake("apache");
    const p = provider();
    await p.mkdirs("d/sub");
    await put(p, "d/sub/f", testBytes(5));
    expect(await p.stat("d")).toMatchObject({ path: "d", isDir: true });
    expect(seen.slice(-2)).toEqual(["PROPFIND /dav/d", "PROPFIND /dav/d/"]);
    await p.move("d", "e");
    expect(seen.filter((x) => x.startsWith("MOVE"))).toEqual(["MOVE /dav/d -> /dav/e", "MOVE /dav/d/ -> /dav/e/"]);
    expect(await collect(await p.read("e/sub/f"))).toEqual(testBytes(5));
    expect(await p.stat("d")).toBeNull();
    await p.delete("e");
    expect(seen.filter((x) => x.startsWith("DELETE"))).toEqual(["DELETE /dav/e", "DELETE /dav/e/"]);
    expect(await p.stat("e")).toBeNull();
  });

  it("retries DELETE and MOVE of a directory in slash form after nginx's 409", async () => {
    const { provider, seen } = frontedFake("nginx");
    const p = provider();
    await p.mkdirs("d/sub");
    await put(p, "d/sub/f", testBytes(5));
    await p.move("d", "e");
    expect(seen.filter((x) => x.startsWith("MOVE"))).toEqual(["MOVE /dav/d -> /dav/e", "MOVE /dav/d/ -> /dav/e/"]);
    expect(await collect(await p.read("e/sub/f"))).toEqual(testBytes(5));
    await p.delete("e");
    expect(seen.filter((x) => x.startsWith("DELETE"))).toEqual(["DELETE /dav/e", "DELETE /dav/e/"]);
    expect(await p.stat("e")).toBeNull();
    // A 409 on a file is not retried as a collection.
    await put(p, "file.txt", testBytes(1));
    expect(await caught(p.move("file.txt", "nodir/file.txt"))).toBeInstanceOf(Fatal);
  });

  it("never follows any other redirect", async () => {
    for (const [method, location, run] of [
      ["PROPFIND", "/dav/other/", (p: Provider) => p.stat("d")],
      ["PROPFIND", "/dav/d/x/", (p: Provider) => p.stat("d")],
      ["DELETE", "https://evil.example/elsewhere/", (p: Provider) => p.delete("d")],
      ["GET", "/dav/d/", (p: Provider) => p.read("d")],
      ["PUT", "/dav/d/", (p: Provider) => p.write("d", streamOf(testBytes(2)), 2)],
    ] as const) {
      const { reqs, f } = stubFetch((req) =>
        req.method === method ? new Response(null, { status: 301, headers: { location } }) : new Response(null, { status: 404 }),
      );
      const e = await caught(run(createWebdavProvider(BASE, { fetch: f, retry: noSleep })));
      expect(e, `${method} ${location}`).toBeInstanceOf(Fatal);
      expect((e as Fatal).status).toBe(301);
      expect(reqs.filter((r) => r.method === method), `${method} ${location}`).toHaveLength(1);
    }
  });

  it("retries 423 Locked as Transient and fails 507 as 'destination is full' without retrying", async () => {
    let locked = 2;
    const { reqs, f } = stubFetch((req) => {
      if (req.method === "DELETE") return new Response(null, { status: locked-- > 0 ? 423 : 204 });
      if (req.method === "PUT") return new Response(null, { status: 507 });
      return new Response(null, { status: 404 });
    });
    const p = createWebdavProvider(BASE, { fetch: f, retry: noSleep });
    await p.delete("busy.txt");
    expect(reqs.filter((r) => r.method === "DELETE")).toHaveLength(3);

    const e = await caught(p.write("big.bin", streamOf(testBytes(8)), 8));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("destination is full");
    expect(reqs.filter((r) => r.method === "PUT")).toHaveLength(1);

    const lockedPut = stubFetch(() => new Response(null, { status: 423 }));
    const e2 = await caught(createWebdavProvider(BASE, { fetch: lockedPut.f, retry: noSleep }).write("x", streamOf(testBytes(1)), 1));
    expect(e2).toBeInstanceOf(Transient);
    expect(lockedPut.reqs).toHaveLength(1);
  });

  it("423 without an exception name is a Transient with code 'Locked'; with one, it keeps the server's name", async () => {
    const bare = stubFetch(() => new Response(null, { status: 423 }));
    const e = await caught(createWebdavProvider(BASE, { fetch: bare.f, retry: noSleep }).write("x", streamOf(testBytes(1)), 1));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ status: 423, code: "Locked", retryable: true });

    const sabre =
      '<?xml version="1.0" encoding="utf-8"?><d:error xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns">' +
      "<s:exception>OCA\\DAV\\Connector\\Sabre\\Exception\\FileLocked</s:exception>" +
      '<s:message>"x" is locked by someone else</s:message></d:error>';
    const named = stubFetch(() => new Response(sabre, { status: 423, headers: { "content-type": "application/xml" } }));
    const f = await caught(createWebdavProvider(BASE, { fetch: named.f, retry: noSleep }).delete("x"));
    expect(f).toBeInstanceOf(Transient);
    expect(f).toMatchObject({ status: 423, code: "FileLocked" });
    expect((f as Transient).message).not.toContain("locked by");
  });

  it("mkdirs accepts an MKCOL failure when a PROPFIND shows a folder there, and rethrows otherwise", async () => {
    const folder = multistatus(
      `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/a/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>` +
        `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
    );
    const exists = stubFetch((req) => (req.method === "MKCOL" ? new Response(null, { status: 409 }) : folder.clone()));
    await createWebdavProvider(BASE, { fetch: exists.f, retry: noSleep }).mkdirs("a");
    expect(exists.reqs.map((r) => r.method)).toEqual(["MKCOL", "PROPFIND"]);

    const missing = stubFetch((req) => new Response(null, { status: req.method === "MKCOL" ? 409 : 404 }));
    const e = await caught(createWebdavProvider(BASE, { fetch: missing.f, retry: noSleep }).mkdirs("a"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(409);

    const denied = stubFetch(() => new Response(null, { status: 401 }));
    expect(await caught(createWebdavProvider(BASE, { fetch: denied.f, retry: noSleep }).mkdirs("a"))).toBeInstanceOf(AuthExpired);
    expect(denied.reqs.map((r) => r.method)).toEqual(["MKCOL"]);
  });

  it("asks for identity encoding on ranged reads, refuses a compressed 206 and bounds a 206 body", async () => {
    const long = stubFetch(
      () => new Response(testBytes(30), { status: 206, headers: { "content-range": "bytes 5-14/100" } }),
    );
    const p = createWebdavProvider(BASE, { fetch: long.f, retry: noSleep });
    expect(await collect(await p.read("x", { start: 5, end: 15 }))).toEqual(testBytes(30).subarray(0, 10));
    expect(long.reqs[0]!.headers.get("accept-encoding")).toBe("identity");
    expect(long.reqs[0]!.headers.get("range")).toBe("bytes=5-14");

    const gz = stubFetch(
      () => new Response(testBytes(10), { status: 206, headers: { "content-range": "bytes 5-14/100", "content-encoding": "gzip" } }),
    );
    const e = await caught(createWebdavProvider(BASE, { fetch: gz.f, retry: noSleep }).read("x", { start: 5, end: 15 }));
    expect(e).toBeInstanceOf(Fatal);
  });

  it("testConnection explains hrefs that do not match the URL's path", async () => {
    const { f } = stubFetch(() =>
      multistatus(
        `<d:multistatus xmlns:d="DAV:"><d:response><d:href>/DAV/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>` +
          `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
      ),
    );
    expect(await createWebdavProvider(BASE, { fetch: f, retry: noSleep }).testConnection()).toEqual({
      ok: false,
      detail: "the server's paths don't match this URL — check the exact path and its upper/lower case",
    });
  });
});

describe("webdav adapter over outbound fetch", () => {
  const DIR = "/dav/t7-webdav-extra/";
  const ctl = control((r) => fetch(r));

  it("streams a PUT with Content-Length through workerd's fetch and reads ranges back", async () => {
    await ctl.reset(DIR);
    const p = createWebdavProvider({ ...BASE, baseUrl: `${ORIGIN}${DIR}` }, { retry: noSleep });
    const data = testBytes(5000, 4);
    await p.mkdirs("o p");
    await put(p, "o p/x + y %2F ü.bin", data);
    expect((await ctl.dump(DIR)).objects.map((o) => o.path)).toEqual([`${DIR}o p`, `${DIR}o p/x + y %2F ü.bin`]);
    await ctl.fault({ method: "GET", pathPrefix: `${DIR}o p/`, status: 200, count: 1 });
    expect(await collect(await p.read("o p/x + y %2F ü.bin", { start: 5, end: 1000 }))).toEqual(data.subarray(5, 1000));
    expect(await collect(await p.read("o p/x + y %2F ü.bin", { start: 5, end: 1000 }))).toEqual(data.subarray(5, 1000));
    await ctl.reset(DIR);
  });
});

describe("WebDAV presets", () => {
  it("cover Nextcloud, ownCloud, Hetzner, Koofr, Fastmail, InfiniCLOUD and Yandex Disk, and no longer pCloud", () => {
    expect(Object.keys(WEBDAV_PRESETS).sort()).toEqual(["fastmail", "hetzner", "infinicloud", "koofr", "nextcloud", "owncloud", "yandex"]);
    for (const preset of Object.values(WEBDAV_PRESETS)) expect(preset.baseUrl).not.toMatch(/pcloud/i);
    expect(WEBDAV_PRESETS.nextcloud!.baseUrl).toBe("https://<host>/remote.php/dav/files/<user>/");
    expect(WEBDAV_PRESETS.hetzner!.baseUrl).toBe("https://<user>.your-storagebox.de/");
    expect(WEBDAV_PRESETS.koofr!.baseUrl).toBe("https://app.koofr.net/dav/Koofr/");
    expect(WEBDAV_PRESETS.fastmail!.baseUrl).toBe("https://myfiles.fastmail.com/");
    expect(WEBDAV_PRESETS.owncloud!.baseUrl).toBe("https://<host>/remote.php/webdav/");
    expect(WEBDAV_PRESETS.infinicloud!.baseUrl).toBe("https://<host>.teracloud.jp/dav/");
    expect(WEBDAV_PRESETS.yandex!.baseUrl).toBe("https://webdav.yandex.ru/");
    for (const preset of Object.values(WEBDAV_PRESETS)) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.help).toMatch(/password/i);
      expect(preset.baseUrl).toMatch(/^https:\/\/.*\/$/);
    }
  });

  it("no two WebDAV presets share a base URL template", () => {
    const seen = Object.values(WEBDAV_PRESETS).map((p) => p.baseUrl);
    expect(new Set(seen).size).toBe(seen.length);
  });
});

describe("SFTP presets", () => {
  it("Hetzner Storage Box on port 23 and rsync.net on port 22: a host pattern, a help text, never a fingerprint", () => {
    expect(Object.keys(SFTP_PRESETS).sort()).toEqual(["hetzner_box", "rsync_net"]);
    expect(SFTP_PRESETS.hetzner_box).toMatchObject({ host: "<user>.your-storagebox.de", port: 23 });
    expect(SFTP_PRESETS.rsync_net).toMatchObject({ host: "<server>.rsync.net", port: 22 });
    for (const p of Object.values(SFTP_PRESETS)) {
      expect(p.label.length).toBeGreaterThan(0);
      expect(p.help.length).toBeGreaterThan(20);
      expect(p.host).toMatch(/^(?:<[a-z]+>|[a-z0-9-]+)(?:\.(?:<[a-z]+>|[a-z0-9-]+))+$/);
      expect(Number.isInteger(p.port) && p.port >= 1 && p.port <= 65535 && p.port !== 25).toBe(true);
      expect(JSON.stringify(p)).not.toMatch(/SHA256:|[A-Za-z0-9+/]{43}/);
    }
  });

  it("a preset key belongs to one protocol only, and none is 'custom'", () => {
    const keys = [...Object.keys(S3_PRESETS), ...Object.keys(WEBDAV_PRESETS), ...Object.keys(SFTP_PRESETS)];
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).not.toContain("custom");
  });
});

describe("webdav adapter: the Overwrite: F probe and a new file's MOVE (plan 2026-12-18, Task 3)", () => {
  /** One request as the adapter sent it: method, decoded path, decoded Destination path, Overwrite. */
  interface Sent {
    method: string;
    path: string;
    to: string | null;
    overwrite: string | null;
  }

  /**
   * A private fake (built with `opts.fake`) and a provider over a fetch that logs every request
   * (`sent`) and hands the n-th MOVE (1-based) to `opts.onMove`, which may answer it itself (a
   * Response, or a throw: a network failure) or pass it on (null). Waits go to `slept`.
   */
  function probing(
    opts: {
      fake?: FakeWebdavOptions;
      onMove?: (n: number, req: Request, fake: FakeServer) => Promise<Response | null>;
    } = {},
  ) {
    const fake = createFakeWebdav(opts.fake);
    const sent: Sent[] = [];
    let moves = 0;
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const dest = req.headers.get("destination");
      sent.push({
        method: req.method,
        path: decodeURIComponent(new URL(req.url).pathname),
        to: dest === null ? null : decodeURIComponent(new URL(dest).pathname),
        overwrite: req.headers.get("overwrite"),
      });
      if (req.method === "MOVE") {
        moves++;
        const own = await opts.onMove?.(moves, req, fake);
        if (own !== undefined && own !== null) return own;
      }
      return fake.handle(req);
    }) as typeof fetch;
    const slept: number[] = [];
    const p = createWebdavProvider(BASE, {
      fetch: f,
      retry: {
        sleep: async (ms: number) => {
          slept.push(ms);
        },
      },
    });
    const ctl = control((r) => fake.handle(r));
    /** Temp-named files and folders anywhere under the base. */
    const leftovers = async () => (await ctl.dump("/dav/")).objects.filter((o) => isTempName(o.path.split("/").pop()!));
    const waits = () => slept.filter((ms) => MOVE_VISIBLE_WAITS_MS.includes(ms));
    const from = (n: number) => sent.slice(n);
    return { fake, sent, slept, waits, p, from, leftovers, ...ctl };
  }

  const status = (s: number) => new Response(null, { status: s, ...(s >= 300 && s < 400 ? { headers: { location: "https://elsewhere.test/" } } : {}) });
  const nameOf = (path: string) => path.split("/").pop()!;
  const parentPath = (path: string) => path.slice(0, path.lastIndexOf("/"));

  // ------------------------------------------------------------------------------ the probe

  it("1. a conforming server: true; two MOVEs with Overwrite: F onto a file and onto a folder, three temp names in the folder, none left; the folder is created when missing", async () => {
    const { p, sent, from, leftovers } = probing();
    expect(typeof p.refusesOverwrite).toBe("function");
    expect(await p.stat("x")).toBeNull();
    const before = sent.length;
    expect(await p.refusesOverwrite!("x/y")).toBe(true);
    const mine = from(before);
    expect(mine.map((s) => s.method)).toEqual([
      "MKCOL",
      "MKCOL",
      "PUT",
      "PUT",
      "MKCOL",
      "MOVE",
      "MOVE",
      "PROPFIND",
      "PROPFIND",
      "PROPFIND",
      "DELETE",
      "DELETE",
      "DELETE",
    ]);
    const [a, b, c] = [mine[2]!.path, mine[3]!.path, mine[4]!.path.replace(/\/$/, "")];
    for (const path of [a, b, c]) {
      expect(isTempName(nameOf(path)), path).toBe(true);
      expect(parentPath(path)).toBe("/dav/x/y");
    }
    expect(new Set([a, b, c]).size).toBe(3);
    const moves = mine.filter((s) => s.method === "MOVE");
    expect(moves).toEqual([
      { method: "MOVE", path: a, to: b, overwrite: "F" },
      { method: "MOVE", path: a, to: c, overwrite: "F" },
    ]);
    expect(await leftovers()).toEqual([]);
    expect(await p.stat("x/y")).toMatchObject({ isDir: true });
    // At the remote's root: no MKCOL of the root.
    const at = sent.length;
    expect(await p.refusesOverwrite!("")).toBe(true);
    expect(from(at)[0]!.method).toBe("PUT");
    expect(parentPath(from(at)[0]!.path)).toBe("/dav");
    expect(await leftovers()).toEqual([]);
  });

  it("2. a server that ignores Overwrite: false after one MOVE; the three names gone", async () => {
    const { p, sent, from, leftovers } = probing({ fake: { ignoreOverwrite: true } });
    const before = sent.length;
    expect(await p.refusesOverwrite!("d")).toBe(false);
    expect(from(before).filter((s) => s.method === "MOVE")).toHaveLength(1);
    expect(from(before).filter((s) => s.method === "DELETE")).toHaveLength(3);
    expect(await leftovers()).toEqual([]);
  });

  it("3. a server that refuses the move onto the file but replaces the folder: false; one that answers 412 twice but whose second file is 1 byte afterwards: false", async () => {
    const folderGoes = probing({
      onMove: async (n, req, fake) => {
        if (n !== 2) return null;
        const headers = new Headers(req.headers);
        headers.set("overwrite", "T");
        return fake.handle(new Request(req.url, { method: "MOVE", headers }));
      },
    });
    expect(await folderGoes.p.refusesOverwrite!("d")).toBe(false);
    expect(await folderGoes.leftovers()).toEqual([]);

    const changed = probing({
      onMove: async (n, req, fake) => {
        if (n !== 1) return null;
        // The file is replaced by the moved one's single byte, yet the server answers 412.
        const to = decodeURIComponent(new URL(req.headers.get("destination")!).pathname);
        const r = await fake.handle(
          new Request(`${ORIGIN}/__mutate`, jsonPost({ path: to, bytes: btoa(String.fromCharCode(7)) })),
        );
        expect(r.status).toBe(204);
        return status(412);
      },
    });
    const before = changed.sent.length;
    expect(await changed.p.refusesOverwrite!("d")).toBe(false);
    expect(changed.from(before).filter((s) => s.method === "MOVE")).toHaveLength(2);
    expect(changed.from(before).filter((s) => s.method === "PROPFIND").length).toBeGreaterThan(0);
    expect(await changed.leftovers()).toEqual([]);
  });

  /** Runs `change` on the fake (the decoded paths of the MOVE's source and target), then answers 412. */
  const refuseAfter = (n: number, change: (from: string, to: string, fake: FakeServer) => Promise<void>) =>
    async (m: number, req: Request, fake: FakeServer): Promise<Response | null> => {
      if (m !== n) return null;
      const from = decodeURIComponent(new URL(req.url).pathname);
      const to = decodeURIComponent(new URL(req.headers.get("destination")!).pathname);
      await change(from, to, fake);
      return status(412);
    };
  const send = async (fake: FakeServer, method: string, path: string) => {
    const r = await fake.handle(new Request(`${ORIGIN}${path}`, { method, headers: { authorization: AUTH } }));
    await r.body?.cancel();
    expect(r.status).toBe(204);
  };

  for (const [what, onMove] of [
    // The folder replaced by a file, though the second MOVE is answered 412 (`folder?.isDir`).
    [
      "the second MOVE answered 412 while the folder is replaced by a file",
      refuseAfter(2, async (_from, to, fake) => {
        await send(fake, "DELETE", to);
        const r = await fake.handle(new Request(`${ORIGIN}/__mutate`, jsonPost({ path: to, bytes: btoa("x") })));
        expect(r.status).toBe(204);
      }),
    ],
    ["the second MOVE answered 412 while the folder is removed", refuseAfter(2, async (_from, to, fake) => send(fake, "DELETE", to))],
    // The first file gone, though both MOVEs are answered 412 (`fileA`; deleted at the second, as a
    // 404 to the second MOVE would answer false before any PROPFIND).
    ["a MOVE answered 412 while the first file is deleted", refuseAfter(2, async (from, _to, fake) => send(fake, "DELETE", from))],
  ] as [string, (m: number, req: Request, fake: FakeServer) => Promise<Response | null>][]) {
    it(`3a. ${what}: false`, async () => {
      const { p, sent, from, leftovers } = probing({ onMove });
      const before = sent.length;
      expect(await p.refusesOverwrite!("d")).toBe(false);
      expect(from(before).filter((s) => s.method === "PROPFIND").length).toBeGreaterThan(0);
      expect(await leftovers()).toEqual([]);
    });
  }

  // 4. Only HTTP 412 is a refusal (RFC 4918 §9.9.4). [what, the status the n-th MOVE gets (null: the
  // fake's own answer), the probe's answer, MOVEs sent, waits]
  for (const [what, answer, refused, moves, waits] of [
    ["both MOVEs 404 on every try", () => 404, false, 4, [1000, 2000, 4000]],
    ["the first MOVE 404 once, then 412; the second 412", (n: number) => (n === 1 ? 404 : null), true, 3, [1000]],
    ["both 503", () => 503, false, 1, []],
    ["both 403", () => 403, false, 1, []],
    ["both 409", () => 409, false, 1, []],
    ["both 423", () => 423, false, 1, []],
    ["both a redirect (302)", () => 302, false, 1, []],
    ["the first 412, the second 403", (n: number) => (n === 2 ? 403 : null), false, 2, []],
    ["the first 201", (n: number) => (n === 1 ? 201 : null), false, 1, []],
    ["the first 412, the second 204", (n: number) => (n === 2 ? 204 : null), false, 2, []],
  ] as [string, (n: number) => number | null, boolean, number, number[]][]) {
    it(`4. ${what}: ${String(refused)}, no throw, the cleanup ran`, async () => {
      const { p, sent, from, waits: waited, leftovers } = probing({
        onMove: async (n) => {
          const s = answer(n);
          return s === null ? null : status(s);
        },
      });
      const before = sent.length;
      expect(await p.refusesOverwrite!("d")).toBe(refused);
      const mine = from(before);
      expect(mine.filter((s) => s.method === "MOVE")).toHaveLength(moves);
      expect(mine.filter((s) => s.method === "MOVE").every((s) => s.overwrite === "F")).toBe(true);
      expect(waited()).toEqual(waits);
      expect(mine.filter((s) => s.method === "DELETE")).toHaveLength(3);
      expect(await leftovers()).toEqual([]);
    });
  }

  // 4a. A PUT, the MKCOL or a PROPFIND failing: false, never a throw; the cleanup ran.
  for (const [what, method, code, count] of [
    ["a PUT answered 503", "PUT", 503, 1000],
    ["a PUT answered 401", "PUT", 401, 1],
    ["a PUT meeting a network error", "PUT", 0, 1],
    ["the MKCOL answered 503 until the retries run out", "MKCOL", 503, 1000],
    ["the MKCOL answered 401", "MKCOL", 401, 1],
    ["a PROPFIND answered 503 until the retries run out", "PROPFIND", 503, 1000],
    ["a PROPFIND answered 401", "PROPFIND", 401, 1],
    ["a PROPFIND meeting a network error", "PROPFIND", 0, 1000],
  ] as [string, string, number, number][]) {
    it(`4a. ${what}: false, no throw, the cleanup ran`, async () => {
      const { p, sent, from, fault, leftovers } = probing();
      await p.mkdirs("d"); // made before the fault: the probe's own MKCOL is the one that fails
      await fault({ method, pathPrefix: "/dav/d/", status: code, count });
      const before = sent.length;
      expect(await p.refusesOverwrite!("d")).toBe(false);
      expect(from(before).filter((s) => s.method === "DELETE")).toHaveLength(3);
      expect(await leftovers()).toEqual([]);
    });
  }

  // ------------------------------------------------------------------------------ the move

  it("5. expectNew, nothing at the target: one MOVE with Overwrite: F, no PROPFIND; placed. A server answering 204 for it: placed, no error", async () => {
    const { p, sent, from } = probing();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(7, 1));
    const before = sent.length;
    await p.move("d/t.tmp", "d/f", { expectNew: true });
    expect(from(before)).toEqual([{ method: "MOVE", path: "/dav/d/t.tmp", to: "/dav/d/f", overwrite: "F" }]);
    expect(await collect(await p.read("d/f"))).toEqual(testBytes(7, 1));
    expect(await p.stat("d/t.tmp")).toBeNull();

    const twoOhFour = probing({
      onMove: async (_n, req, fake) => {
        const r = await fake.handle(req);
        await r.body?.cancel();
        return status(r.status === 201 ? 204 : r.status);
      },
    });
    await twoOhFour.p.mkdirs("d");
    await put(twoOhFour.p, "d/t.tmp", testBytes(7, 2));
    const at = twoOhFour.sent.length;
    await twoOhFour.p.move("d/t.tmp", "d/f", { expectNew: true });
    expect(twoOhFour.from(at).map((s) => s.method)).toEqual(["MOVE"]);
    expect(await collect(await twoOhFour.p.read("d/f"))).toEqual(testBytes(7, 2));
  });

  it("6. expectNew, a file at the target: MOVE (F, 412), PROPFIND, MOVE (T); the new content is at the target", async () => {
    const { p, sent, from, mutate } = probing();
    await mutate("/dav/d/f", testBytes(5, 3));
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(9, 4));
    const before = sent.length;
    await p.move("d/t.tmp", "d/f", { expectNew: true });
    expect(from(before).map((s) => `${s.method}${s.overwrite === null ? "" : ` ${s.overwrite}`}`)).toEqual([
      "MOVE F",
      "PROPFIND",
      "MOVE T",
    ]);
    expect(await collect(await p.read("d/f"))).toEqual(testBytes(9, 4));
    expect(await p.stat("d/t.tmp")).toBeNull();
  });

  it("7. expectNew, a folder at the target with a file in it: Fatal not_a_file; the folder, its file and the source file intact; no MOVE with Overwrite: T", async () => {
    const { p, sent, from } = probing();
    await p.mkdirs("d/f");
    await put(p, "d/f/inner", testBytes(6, 5));
    await put(p, "d/t.tmp", testBytes(3, 6));
    const before = sent.length;
    const e = await caught(p.move("d/t.tmp", "d/f", { expectNew: true }));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).toMatchObject({ code: "not_a_file", message: "webdav MOVE: destination is a folder" });
    expect(from(before).map((s) => `${s.method}${s.overwrite === null ? "" : ` ${s.overwrite}`}`)).toEqual(["MOVE F", "PROPFIND"]);
    expect(await p.stat("d/f")).toMatchObject({ isDir: true });
    expect(await collect(await p.read("d/f/inner"))).toEqual(testBytes(6, 5));
    expect(await collect(await p.read("d/t.tmp"))).toEqual(testBytes(3, 6));
  });

  it("8. expectNew, the first MOVE answered 403 (a fault): PROPFIND, then MOVE (T), placed; with the fault on both, the 403's error and the source intact", async () => {
    const once = probing();
    await once.p.mkdirs("d");
    await put(once.p, "d/t.tmp", testBytes(4, 7));
    await once.fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 403, count: 1 });
    let before = once.sent.length;
    await once.p.move("d/t.tmp", "d/f", { expectNew: true });
    expect(once.from(before).map((s) => `${s.method}${s.overwrite === null ? "" : ` ${s.overwrite}`}`)).toEqual([
      "MOVE F",
      "PROPFIND",
      "MOVE T",
    ]);
    expect(await collect(await once.p.read("d/f"))).toEqual(testBytes(4, 7));

    const both = probing();
    await both.p.mkdirs("d");
    await put(both.p, "d/t.tmp", testBytes(4, 8));
    await both.fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 403, count: 2 });
    before = both.sent.length;
    const e = await caught(both.p.move("d/t.tmp", "d/f", { expectNew: true }));
    expect(e).toBeInstanceOf(AuthExpired);
    expect(e).toMatchObject({ status: 403 });
    expect(both.from(before).map((s) => `${s.method}${s.overwrite === null ? "" : ` ${s.overwrite}`}`)).toEqual([
      "MOVE F",
      "PROPFIND",
      "MOVE T",
    ]);
    expect(await collect(await both.p.read("d/t.tmp"))).toEqual(testBytes(4, 8));
    expect(await both.p.stat("d/f")).toBeNull();
  });

  for (const code of [503, 423]) {
    it(`8b. expectNew, the MOVE with F answered ${code} past the retries: that error, with no PROPFIND and no Overwrite: T`, async () => {
      const { p, sent, from, fault } = probing();
      await p.mkdirs("d");
      await put(p, "d/t.tmp", testBytes(4, 14));
      await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: code, count: 1000 });
      const before = sent.length;
      const e = await caught(p.move("d/t.tmp", "d/f", { expectNew: true }));
      expect(e).toBeInstanceOf(Transient);
      expect(e).toMatchObject({ status: code });
      const mine = from(before);
      expect(mine.length).toBeGreaterThan(1); // retried
      expect(mine.every((s) => s.method === "MOVE" && s.overwrite === "F")).toBe(true);
      expect(await collect(await p.read("d/t.tmp"))).toEqual(testBytes(4, 14));
    });
  }

  it("8a. expectNew, the first MOVE answered 401: AuthExpired at once, nothing else sent", async () => {
    const { p, sent, from, fault } = probing();
    await p.mkdirs("d");
    await put(p, "d/t.tmp", testBytes(4, 9));
    await fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 401, count: 1 });
    const before = sent.length;
    const e = await caught(p.move("d/t.tmp", "d/f", { expectNew: true }));
    expect(e).toBeInstanceOf(AuthExpired);
    expect(e).toMatchObject({ status: 401 });
    expect(from(before).map((s) => s.method)).toEqual(["MOVE"]);
  });

  it("9. expectNew, MOVE 404 once after this instance's PUT: sent again after 1 s with F, placed; 404 on every try: 4 MOVEs with F, MoveNotVisibleYet", async () => {
    const once = probing();
    await once.p.mkdirs("d");
    await put(once.p, "d/t.tmp", testBytes(9, 10));
    await once.fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1 });
    let before = once.sent.length;
    await once.p.move("d/t.tmp", "d/f", { expectNew: true });
    expect(once.from(before).map((s) => `${s.method} ${s.overwrite}`)).toEqual(["MOVE F", "MOVE F"]);
    expect(once.waits()).toEqual([1000]);
    expect(await collect(await once.p.read("d/f"))).toEqual(testBytes(9, 10));

    const always = probing();
    await always.p.mkdirs("d");
    await put(always.p, "d/t.tmp", testBytes(9, 11));
    await always.fault({ method: "MOVE", pathPrefix: "/dav/d/", status: 404, count: 1000 });
    before = always.sent.length;
    const e = await caught(always.p.move("d/t.tmp", "d/f", { expectNew: true }));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "MoveNotVisibleYet", status: 404 });
    expect(always.from(before).map((s) => `${s.method} ${s.overwrite}`)).toEqual(["MOVE F", "MOVE F", "MOVE F", "MOVE F"]);
    expect(always.waits()).toEqual([1000, 2000, 4000]);
    expect((await always.p.stat("d/t.tmp"))?.size).toBe(9);
  });

  it("10. expectNew, a lost answer for a MOVE that happened (a file this instance just wrote): ends as without the hint, MoveNotVisibleYet with the file at the target", async () => {
    let lost = false;
    const { p, sent, from, waits } = probing({
      onMove: async (_n, req, fake) => {
        if (lost) return null;
        lost = true;
        const r = await fake.handle(req); // performed, but the answer never arrives
        await r.body?.cancel();
        throw new TypeError("connection reset");
      },
    });
    const bytes = testBytes(4, 12);
    await put(p, "lost.bin", bytes);
    const before = sent.length;
    const e = await caught(p.move("lost.bin", "found.bin", { expectNew: true }));
    expect(e).toBeInstanceOf(Transient);
    expect(e).toMatchObject({ code: "MoveNotVisibleYet", status: 404 });
    // The lost one, its retry (404), then 3 resends: all with F.
    expect(from(before).map((s) => `${s.method} ${s.overwrite}`)).toEqual(Array(5).fill("MOVE F"));
    expect(waits()).toEqual([1000, 2000, 4000]);
    expect(await p.stat("lost.bin")).toBeNull();
    expect(await collect(await p.read("found.bin"))).toEqual(bytes);
  });

  it("11. without the hint, or with expectNew false: MKCOL, PUT, the target's PROPFIND, MOVE with Overwrite: T, as before", async () => {
    for (const opts of [undefined, { expectNew: false }]) {
      const { p, sent } = probing();
      await p.mkdirs("d");
      await put(p, "d/t.tmp", testBytes(7, 13));
      await p.move("d/t.tmp", "d/f", opts);
      expect(sent.map((s) => `${s.method}${s.overwrite === null ? "" : ` ${s.overwrite}`}`), JSON.stringify(opts)).toEqual([
        "MKCOL",
        "PUT",
        "PROPFIND",
        "MOVE T",
      ]);
    }
  });
});
