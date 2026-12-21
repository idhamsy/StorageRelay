// The S3 adapter against the strict fake S3: the shared provider contract twice (once with the
// fake's `handle` injected as fetch, once over the Worker's real outbound fetch, which is the
// only path that proves FixedLengthStream gives streamed bodies a Content-Length), plus the
// S3-specific cases. Over-outbound cases use only their own "t6-…" buckets and scoped resets,
// because the routed fake is a singleton shared by every test file.
import { describe, expect, it } from "vitest";
import { accessDenied, authFailed } from "../../../shared/item-messages.js";
import { providerItemError } from "../../../src/engine/provider-errors.js";
import { isTempName, tempPathFor } from "../../../src/engine/streams.js";
import { isRunLevel } from "../../../src/engine/verify.js";
import { createFakeS3, type FakeS3Options } from "../../fakes/fake-s3.js";
import type { FakeServer } from "../../fakes/common.js";
import { COPY_PARALLEL, createS3Provider, type S3Config } from "../../../src/providers/s3.js";
import { xmlElements } from "../../../src/providers/xml.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  PreconditionFailed,
  Transient,
  type ListPage,
  type Provider,
  type UploadSession,
} from "../../../src/providers/types.js";
import { S3_PRESETS } from "../../../shared/presets.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import { collect, providerContract, streamOf, testBytes } from "./contract.js";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const ORIGIN = "https://s3.fake.test";

const BASE: S3Config = {
  endpoint: ORIGIN,
  region: "us-east-1",
  bucket: "b",
  accessKeyId: "AK",
  secretAccessKey: "SK",
  pathStyle: true,
  prefix: "root",
  fixedPartSize: true,
};

const noSleep = { sleep: async () => {} };

interface Dump {
  objects: { path: string; size: number; etag: string }[];
  uploads: { path: string; uploadId: string; parts: { partNumber: number }[] }[];
}

const jsonPost = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

/** Control calls to a private fake (in this isolate) or the routed singleton (over fetch). */
function control(send: (r: Request) => Promise<Response>) {
  return {
    reset: async (pathPrefix: string) => {
      const r = await send(new Request(`${ORIGIN}/__reset`, jsonPost({ pathPrefix })));
      expect(r.status).toBe(204);
    },
    fault: async (spec: Record<string, unknown>) => {
      const r = await send(new Request(`${ORIGIN}/__fault`, jsonPost(spec)));
      expect(r.status).toBe(204);
    },
    dump: async (prefix: string): Promise<Dump> =>
      (await send(new Request(`${ORIGIN}/__dump?prefix=${encodeURIComponent(prefix)}`))).json<Dump>(),
    /** Stores `bytes` under the raw key `key` of bucket "b", as it is (no adapter, no URL parsing). */
    seed: async (key: string, bytes: Uint8Array) => {
      const r = await send(new Request(`${ORIGIN}/__mutate`, jsonPost({ path: `/b/${key}`, bytes: btoa(String.fromCharCode(...bytes)) })));
      expect(r.status).toBe(204);
    },
  };
}

interface Seen {
  method: string;
  url: string;
  redirect: string;
  headers: [string, string][];
  /** The cache mode the adapter sent (read from its own arguments, not from a copy). */
  cache: string | undefined;
}

/** The cache mode a fetch call asked for: its init's, else its Request's. */
const cacheOf = (input: RequestInfo | URL, init?: RequestInit): string | undefined =>
  init?.cache ?? (input instanceof Request ? input.cache : undefined);

/** A private fake plus a fetch that records every request the adapter sends it. */
function privateFake() {
  const fake: FakeServer = createFakeS3();
  const seen: Seen[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ method: req.method, url: req.url, redirect: req.redirect, headers: [...req.headers], cache: cacheOf(input, init) });
    return fake.handle(req);
  }) as typeof fetch;
  const ctl = control((r) => fake.handle(r));
  const provider = (cfg: Partial<S3Config> = {}) =>
    createS3Provider({ ...BASE, ...cfg }, { fetch: fetchFn, retry: noSleep });
  return { fake, seen, fetchFn, provider, ...ctl };
}

async function put(p: ReturnType<typeof createS3Provider>, path: string, bytes: Uint8Array) {
  await p.write(path, streamOf(bytes), bytes.length);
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

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

// -------------------------------------------------------------------------------- contract

const contractFake = createFakeS3();
const contractCtl = control((r) => contractFake.handle(r));
providerContract(
  "s3 (injected fetch)",
  () =>
    createS3Provider(BASE, {
      fetch: ((i: RequestInfo | URL, init?: RequestInit) => contractFake.handle(new Request(i, init))) as typeof fetch,
    }),
  {
    reset: async () => contractCtl.reset("/b/"),
    multipart: true,
    copy: true,
    pendingUploads: async () => (await contractCtl.dump("/b/")).uploads.length,
  },
);

const OUTBOUND = "t6-s3-contract";
const outboundCtl = control((r) => fetch(r));
providerContract("s3 (outbound fetch)", () => createS3Provider({ ...BASE, bucket: OUTBOUND }), {
  reset: async () => outboundCtl.reset(`/${OUTBOUND}/`),
  multipart: true,
  copy: true,
  pendingUploads: async () => (await outboundCtl.dump(`/${OUTBOUND}/`)).uploads.length,
});

// -------------------------------------------------------------------------------- S3 specifics

describe("s3 adapter", () => {
  it("declares S3 capabilities; fixedPartSize follows the config", () => {
    const { provider } = privateFake();
    expect(provider({ prefix: "" }).capabilities).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: true,
      minPartSize: 5 * MiB,
      maxParts: 10_000,
      maxSingleUpload: 5 * GiB,
      maxRequestBody: MAX_REQUEST_BODY,
      maxNameBytes: 1024,
      maxPathBytes: 1024,
      atomicMove: false,
      backslashInNames: true,
      caseSensitiveNames: true,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      scanConcurrency: 6,
      smallReads: 6,
      smallWrites: 6,
      atomicConditionalRead: true,
    });
    expect(provider({ fixedPartSize: false }).capabilities.fixedPartSize).toBe(false);
    // The key prefix ("root/") counts against S3's 1024-byte key limit.
    expect(provider({ prefix: "root" }).capabilities.maxPathBytes).toBe(1024 - 5);
  });

  it("signs every request with SigV4 and never sends or reports the secret, URLs or bodies", async () => {
    const secret = "t6Secret/NeverLeak+Me=0123456789abcdefXYZ";
    const marker = "BODY-MARKER-t6-do-not-echo";
    const { provider, seen, fault } = privateFake();
    const p = provider({ accessKeyId: "AKT6", secretAccessKey: secret });
    const errors: unknown[] = [];
    const keep = async (x: Promise<unknown>) => {
      try {
        await x;
      } catch (e) {
        errors.push(e);
      }
    };

    await p.testConnection();
    await put(p, "secret-name/a.txt", new TextEncoder().encode(marker));
    await p.list("secret-name");
    await p.stat("secret-name/a.txt");
    await collect(await p.read("secret-name/a.txt", { start: 1, end: 5 }));
    await p.move("secret-name/a.txt", "secret-name/b.txt");
    const s = await p.beginUpload("secret-name/mp.bin");
    const r1 = await p.uploadPart(s, 1, streamOf(testBytes(10)), 10);
    await p.finishUpload(s, [r1]);
    await p.delete("secret-name/mp.bin");

    await keep(p.read("secret-name/missing"));
    await fault({ method: "GET", pathPrefix: "/b/", status: 403, count: 1 });
    await keep(p.list("secret-name"));
    await fault({ method: "PUT", pathPrefix: "/b/root/secret-name/", status: 500, count: 1 });
    await keep(put(p, "secret-name/c.txt", new TextEncoder().encode(marker)));
    await fault({ method: "PUT", pathPrefix: "/b/root/secret-name/", status: 0, count: 1 });
    await keep(put(p, "secret-name/d.txt", new TextEncoder().encode(marker)));
    await fault({ method: "PUT", pathPrefix: "/b/root/secret-name/", status: 400, count: 1 });
    await keep(put(p, "secret-name/e.txt", new TextEncoder().encode(marker)));
    expect(errors).toHaveLength(5);

    expect(seen.length).toBeGreaterThan(10);
    for (const r of seen) {
      const auth = r.headers.find(([k]) => k === "authorization")?.[1] ?? "";
      expect(r.redirect, "redirects are never followed").toBe("manual");
      expect(auth, `${r.method} ${r.url}`).toMatch(/^AWS4-HMAC-SHA256 Credential=AKT6\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/);
      const everything = `${r.url}\n${r.headers.map(([k, v]) => `${k}: ${v}`).join("\n")}`;
      for (const needle of [secret, encodeURIComponent(secret), "NeverLeak"]) expect(everything).not.toContain(needle);
    }
    for (const e of errors) {
      expect(e).toBeInstanceOf(Error);
      const msg = (e as Error).message;
      for (const needle of [secret, "NeverLeak", marker, "https://", "s3.fake.test", "secret-name", "Signature", "AKT6"]) {
        expect(msg).not.toContain(needle);
      }
    }
  });

  it("retries a list answered 503 twice, then succeeds", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await put(p, "l/x.txt", testBytes(3));
    await fault({ method: "GET", pathPrefix: "/b/", status: 503, count: 2 });
    const before = seen.length;
    const { entries } = await p.list("l");
    expect(entries.map((e) => e.path)).toEqual(["l/x.txt"]);
    expect(seen.length - before).toBe(3);
  });

  it("does not retry a 403; testConnection reports access denied", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await fault({ method: "GET", pathPrefix: "/b/", status: 403, count: 1 });
    expect(await caught(p.list(""))).toBeInstanceOf(AuthExpired);
    await fault({ method: "GET", pathPrefix: "/b/", status: 403, count: 1 });
    const before = seen.length;
    expect(await p.testConnection()).toEqual({ ok: false, detail: "access denied — check the key's permissions on b" });
    expect(seen.length - before).toBe(1);
    const last = new URL(seen[seen.length - 1]!.url);
    expect(last.searchParams.get("list-type")).toBe("2");
    expect(last.searchParams.get("max-keys")).toBe("1");
    expect(last.searchParams.get("prefix")).toBe("root/");
    expect(await p.testConnection()).toEqual({ ok: true });
  });

  it("moves a 0-byte object", async () => {
    const { provider } = privateFake();
    const p = provider();
    await put(p, "z/empty", new Uint8Array(0));
    await p.move("z/empty", "z/empty2");
    expect(await p.stat("z/empty")).toBeNull();
    expect(await p.stat("z/empty2")).toMatchObject({ path: "z/empty2", size: 0, isDir: false });
    expect((await collect(await p.read("z/empty2"))).length).toBe(0);
  });

  it("capabilities.caseSensitiveNames is true", () => {
    const { provider } = privateFake();
    expect(provider().capabilities.caseSensitiveNames).toBe(true);
  });

  it("round-trips keys with +, space, a literal %2F and unicode, stored under their exact names", async () => {
    const { provider, dump } = privateFake();
    const p = provider();
    const names = ["a+b.txt", "with space.txt", "lit%2Fslash.txt", "ünï 🚀.txt", "mix + %2F é", "sub+dir x/in+ner %2F.bin"];
    for (const [i, n] of names.entries()) await put(p, `k/${n}`, testBytes(i + 1, i + 5));
    const objects = (await dump("/b/")).objects.map((o) => o.path).sort();
    expect(objects).toEqual(names.map((n) => `/b/root/k/${n}`).sort());

    const top = await p.list("k");
    expect(top.entries.map((e) => [e.path, e.isDir]).sort()).toEqual(
      [...names.slice(0, 5).map((n) => [`k/${n}`, false]), ["k/sub+dir x", true]].sort(),
    );
    expect((await p.list("k/sub+dir x")).entries.map((e) => e.path)).toEqual(["k/sub+dir x/in+ner %2F.bin"]);
    for (const [i, n] of names.entries()) {
      expect((await p.stat(`k/${n}`))?.size).toBe(i + 1);
      expect(await collect(await p.read(`k/${n}`))).toEqual(testBytes(i + 1, i + 5));
    }
    await p.move("k/a+b.txt", "k/c+d %2F ü.txt");
    expect(await p.stat("k/a+b.txt")).toBeNull();
    expect(await collect(await p.read("k/c+d %2F ü.txt"))).toEqual(testBytes(1, 5));
    await p.delete("k/c+d %2F ü.txt");
    expect(await p.stat("k/c+d %2F ü.txt")).toBeNull();
    expect((await dump("/b/")).objects.map((o) => o.path)).not.toContain("/b/root/k/a+b.txt");
  });

  it("aborting after a failed uploadPart leaves no in-progress upload", async () => {
    const { provider, fault, dump } = privateFake();
    const p = provider();
    const s = await p.beginUpload("mp/fail.bin");
    expect(s).toMatchObject({ kind: "s3", path: "mp/fail.bin" });
    expect(String(s.uploadId)).toMatch(/[+/=]/); // the fake's ids need URL-encoding
    await fault({ method: "PUT", pathPrefix: "/b/root/mp/", status: 500, count: 1, query: "partNumber=1" });
    expect(await caught(p.uploadPart(s, 1, streamOf(testBytes(100)), 100))).toBeInstanceOf(Transient);
    expect((await dump("/b/")).uploads).toHaveLength(1);
    await p.abortUpload(s);
    expect((await dump("/b/")).uploads).toEqual([]);
    await p.abortUpload(s); // already gone: still fine
  });

  it("lists with ETag validators (quotes stripped), mtimes, directories and pages", async () => {
    const { provider, dump } = privateFake();
    const p = provider();
    await put(p, "v/one.txt", testBytes(7));
    await put(p, "v/d/two.txt", testBytes(2));
    const { entries, cursor } = await p.list("v");
    expect(cursor).toBeUndefined();
    const etag = (await dump("/b/root/v/one.txt")).objects[0]!.etag;
    const file = entries.find((e) => e.path === "v/one.txt")!;
    expect(file).toMatchObject({ size: 7, isDir: false, validator: etag.replace(/"/g, "") });
    expect(Number.isFinite(file.mtime)).toBe(true);
    expect(entries.find((e) => e.path === "v/d")).toEqual({ path: "v/d", size: 0, mtime: null, isDir: true, validator: null });
    expect(await p.stat("v/one.txt")).toEqual(file);
  });

  it("lists several folders at once: the same pages as one at a time (scan-parallel, R1)", async () => {
    const fake = createFakeS3();
    let inFlight = 0;
    let peak = 0;
    let hold = false;
    // Every listing in pages of 2 (the fake does not verify signatures); while `hold`, each list
    // request waits a few ms before its answer, so the lists of one instance are in flight together.
    const paged = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (u.searchParams.get("list-type") !== "2") return fake.handle(req);
      u.searchParams.set("max-keys", "2");
      inFlight++;
      peak = Math.max(peak, inFlight);
      try {
        if (hold) await new Promise((resolve) => setTimeout(resolve, 5));
        return await fake.handle(new Request(u.toString(), { method: req.method, headers: req.headers }));
      } finally {
        inFlight--;
      }
    }) as typeof fetch;
    const make = () => createS3Provider(BASE, { fetch: paged, retry: noSleep });
    const dirs = Array.from({ length: 8 }, (_, i) => `par/f${i}`);
    const seeder = make();
    for (const [i, dir] of dirs.entries()) {
      await put(seeder, `${dir}/a.bin`, testBytes(i + 1, i));
      // f1: a file and a folder; f5: three files, so two pages of at most 2; the others two files.
      await put(seeder, i === 1 ? `${dir}/sub/z.bin` : `${dir}/b.bin`, testBytes(i + 2, i + 10));
      if (i === 5) await put(seeder, `${dir}/c.bin`, testBytes(3, 99));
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

    hold = true;
    const shared = make();
    const together = await Promise.all(dirs.map((d) => pages(shared, d)));
    hold = false;
    expect(peak).toBeGreaterThan(1); // the lists did run at the same time

    const alone: ListPage[][] = [];
    for (const d of dirs) alone.push(await pages(make(), d));
    expect(alone.map((p) => p.length)).toEqual([1, 1, 1, 1, 1, 2, 1, 1]);
    expect(alone[1]![0]!.entries.map((e) => [e.path, e.isDir])).toEqual([
      ["par/f1/a.bin", false],
      ["par/f1/sub", true],
    ]);
    expect(together).toEqual(alone);
  });

  it("writes smallWrites (6) small files at once: the same bytes as one at a time, no temp name left (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn } = privateFake();
    const held = heldFetch(fetchFn);
    const p = createS3Provider(BASE, { fetch: held.fetch, retry: noSleep });
    expect(p.capabilities.smallWrites).toBe(6);
    await smallFilesAtOnce(p, provider(), p.capabilities.smallWrites);
    expect(held.peak()).toBeGreaterThan(1); // the files did run at the same time
  });

  it("reads smallReads (6) small files at once: each the bytes written (plan 2026-11-23, Task 1)", async () => {
    const { provider, fetchFn } = privateFake();
    const held = heldFetch(fetchFn);
    const p = createS3Provider(BASE, { fetch: held.fetch, retry: noSleep });
    expect(p.capabilities.smallReads).toBe(6);
    await smallReadsAtOnce(p, provider(), p.capabilities.smallReads);
    expect(held.peak()).toBeGreaterThan(1);
  });

  it("reports names it cannot represent as entries in `unsupported`; empty folder markers stay hidden", async () => {
    const { provider } = privateFake();
    const p = provider();
    const bytes = (n: number) => new Uint8Array(n).fill(7);
    await put(p, "u/ok.txt", bytes(1));
    await put(p, "u//x.txt", bytes(1)); // a folder with an empty name
    await put(p, "u/data/", bytes(3)); // an object holding data whose key ends in "/"
    await put(p, "u/data/in.txt", bytes(1));
    await put(p, "u/empty/", bytes(0)); // an ordinary folder marker
    await put(p, "u/empty/in.txt", bytes(1));

    const top = await p.list("u");
    expect(top.entries.map((e) => [e.path, e.isDir]).sort()).toEqual([
      ["u/data", true],
      ["u/empty", true],
      ["u/ok.txt", false],
    ]);
    expect(top.unsupported).toEqual([{ path: "u/", isDir: true, encodable: true }]);

    const data = await p.list("u/data");
    expect(data.entries.map((e) => e.path)).toEqual(["u/data/in.txt"]);
    expect(data.unsupported).toEqual([{ path: "u/data/", isDir: false }]);

    const empty = await p.list("u/empty");
    expect(empty.entries.map((e) => e.path)).toEqual(["u/empty/in.txt"]);
    expect(empty.unsupported).toBeUndefined();
  });

  it("returns exactly the requested range even when the server ignores Range", async () => {
    const { provider, fault } = privateFake();
    const p = provider();
    const data = testBytes(4096, 3);
    await put(p, "r.bin", data);
    await fault({ method: "GET", pathPrefix: "/b/root/r.bin", status: 200, count: 1 });
    expect(await collect(await p.read("r.bin", { start: 100, end: 300 }))).toEqual(data.subarray(100, 300));
    expect(await collect(await p.read("r.bin", { start: 10, end: 10 }))).toEqual(new Uint8Array(0));
  });

  it("retries a CompleteMultipartUpload answered 200 with an <Error> body", async () => {
    const { provider, fault } = privateFake();
    const p = provider();
    const s = await p.beginUpload("c/x.bin");
    const r = await p.uploadPart(s, 1, streamOf(testBytes(10)), 10);
    await fault({ method: "POST", pathPrefix: "/b/root/c/", status: 200, count: 1, query: "uploadId" });
    await p.finishUpload(s, [r]);
    expect((await p.stat("c/x.bin"))?.size).toBe(10);
  });

  it("never takes NoSuchUpload on a retried Complete as success (an older object may sit at the path)", async () => {
    const fake = createFakeS3();
    let dropped = false;
    const lossy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const res = await fake.handle(req);
      if (req.method === "POST" && new URL(req.url).searchParams.has("uploadId") && !dropped) {
        dropped = true; // the upload completed, but the response never arrived
        throw new TypeError("connection reset");
      }
      return res;
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: lossy, retry: noSleep });
    const s = await p.beginUpload("lossy.bin");
    const parts = [await p.uploadPart(s, 1, streamOf(testBytes(10)), 10)];
    const e = await caught(p.finishUpload(s, parts));
    expect(dropped).toBe(true);
    expect(e).toBeInstanceOf(NotFound);
    expect((e as NotFound).code).toBe("NoSuchUpload");
    // A Complete for an upload that never existed fails the same way.
    expect(await caught(p.finishUpload({ ...s, uploadId: "nope" }, parts))).toBeInstanceOf(NotFound);
  });

  it("completes parts given out of order, rejects bad sessions and oversize bodies without a request", async () => {
    const { provider, seen } = privateFake();
    const p = provider({ fixedPartSize: false });
    const s = await p.beginUpload("o.bin");
    const a = await p.uploadPart(s, 1, streamOf(testBytes(5 * MiB, 1)), 5 * MiB);
    const b = await p.uploadPart(s, 2, streamOf(testBytes(3, 2)), 3);
    await p.finishUpload(s, [b, a]);
    expect((await p.stat("o.bin"))?.size).toBe(5 * MiB + 3);

    const before = seen.length;
    expect(await caught(p.uploadPart({ kind: "webdav", path: "o.bin" }, 1, streamOf(new Uint8Array(1)), 1))).toBeInstanceOf(Fatal);
    expect(await caught(p.uploadPart(s, 0, streamOf(new Uint8Array(1)), 1))).toBeInstanceOf(Fatal);
    expect(await caught(p.write("too-big", streamOf(new Uint8Array(0)), 5 * GiB + 1))).toBeInstanceOf(Fatal);
    expect(await caught(p.finishUpload(s, []))).toBeInstanceOf(Fatal);
    expect(await caught(p.stat("a/../b"))).toBeInstanceOf(Fatal);
    expect(seen.length).toBe(before);
  });

  it("maps missing objects to NotFound and auth failures to AuthExpired", async () => {
    const { provider, fault } = privateFake();
    const p = provider();
    expect(await caught(p.read("nothing"))).toBeInstanceOf(NotFound);
    await p.delete("nothing"); // deleting a missing object succeeds
    await fault({ method: "HEAD", pathPrefix: "/b/root/", status: 401, count: 1 });
    expect(await caught(p.stat("x"))).toBeInstanceOf(AuthExpired);
  });

  it("addresses virtual-host buckets as https://<bucket>.<host>/<key>", async () => {
    const urls: string[] = [];
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      urls.push(`${req.method} ${req.url}`);
      if (req.method === "HEAD") return new Response(null, { status: 404 });
      return new Response(
        `<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    }) as typeof fetch;
    const p = createS3Provider(
      { ...BASE, endpoint: "https://s3.eu-west-1.amazonaws.com/", region: "eu-west-1", bucket: "my-bucket", pathStyle: false, prefix: "" },
      { fetch: stub, retry: noSleep },
    );
    expect(await p.stat("dir/a+b c.txt")).toBeNull();
    await p.list("dir");
    expect(urls[0]).toBe("HEAD https://my-bucket.s3.eu-west-1.amazonaws.com/dir/a%2Bb%20c.txt");
    expect(urls[1]).toMatch(/^GET https:\/\/my-bucket\.s3\.eu-west-1\.amazonaws\.com\/\?/);
    expect(new URL(urls[1]!.slice(4)).searchParams.get("prefix")).toBe("dir/");
  });

  it("reports an unusable endpoint from testConnection and refuses other calls", async () => {
    const p = createS3Provider({ ...BASE, endpoint: "ftp://example.com" }, { fetch: (() => {
      throw new Error("no request expected");
    }) as typeof fetch });
    const r = await p.testConnection();
    expect(r.ok).toBe(false);
    expect(await caught(p.stat("x"))).toBeInstanceOf(Fatal);
  });
});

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

const xmlError = (code: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>m</Message></Error>`;

describe("s3 adapter: Cloudflare's 100 MiB request limit (plan 2026-11-22, R11, R18)", () => {
  /** A body that records a pull and never yields: highWaterMark 0, so nothing pulls it unasked. */
  const unpulled = (pulled: string[], label: string) =>
    new ReadableStream<Uint8Array>(
      {
        pull() {
          pulled.push(label);
        },
      },
      { highWaterMark: 0 },
    );

  it("declares maxRequestBody = MAX_REQUEST_BODY; maxSingleUpload keeps 5 GiB", () => {
    const { provider } = privateFake();
    expect(MAX_REQUEST_BODY).toBe(100_664_928);
    expect(provider().capabilities.maxRequestBody).toBe(MAX_REQUEST_BODY);
    expect(provider().capabilities.maxSingleUpload).toBe(5 * GiB);
  });

  it("write and uploadPart refuse a declared size over the cap with a Fatal before any request, the body never pulled", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 200, headers: { etag: '"e"' } }));
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    const pulled: string[] = [];
    const over = MAX_REQUEST_BODY + 1;

    const w = await caught(p.write("big.bin", unpulled(pulled, "write"), over));
    expect(w).toBeInstanceOf(Fatal);
    expect((w as Error).message).toBe(`s3 PutObject: ${over} bytes is over the ${MAX_REQUEST_BODY}-byte limit`);

    // An upload session begun before the cap with larger parts fails its next part here (R18).
    const session: UploadSession = { kind: "s3", path: "big.bin", uploadId: "u-1" };
    const u = await caught(p.uploadPart(session, 1, unpulled(pulled, "part"), over));
    expect(u).toBeInstanceOf(Fatal);
    expect((u as Error).message).toBe(`s3 UploadPart: ${over} bytes is over the ${MAX_REQUEST_BODY}-byte limit`);

    expect(reqs).toEqual([]);
    expect(pulled).toEqual([]);
  });
});

describe("s3 adapter: redirects, endpoints, sizes", () => {
  it("treats a 301 wrong-region redirect as an error on every operation, never as success", async () => {
    const { reqs, f } = stubFetch(
      (req) =>
        new Response(req.method === "HEAD" ? null : xmlError("PermanentRedirect"), {
          status: 301,
          headers: { "x-amz-bucket-region": "eu-west-1", "content-type": "application/xml" },
        }),
    );
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    for (const op of [
      () => p.stat("x"),
      () => p.read("x"),
      () => p.write("x", streamOf(testBytes(5)), 5),
      () => p.list(""),
    ]) {
      const before = reqs.length;
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).status).toBe(301);
      expect(reqs.length - before).toBe(1); // not retried
    }
    expect(await p.testConnection()).toEqual({
      ok: false,
      detail: "the bucket is in region eu-west-1 — set that region (and its endpoint)",
    });
    expect(reqs.every((r) => r.redirect === "manual")).toBe(true);
  });

  it("does not echo an invalid x-amz-bucket-region value", async () => {
    const { f } = stubFetch(
      () => new Response(xmlError("PermanentRedirect"), { status: 301, headers: { "x-amz-bucket-region": "<script>" } }),
    );
    const r = await createS3Provider(BASE, { fetch: f, retry: noSleep }).testConnection();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("script");
  });

  it("does not follow a 307", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } }));
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    const e = await caught(p.read("x"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).not.toContain("evil");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.redirect).toBe("manual");
  });

  it("testConnection requires an S3 ListBucketResult and explains region mismatches", async () => {
    const html = stubFetch(() => new Response("<html><body>Welcome</body></html>", { status: 200, headers: { "content-type": "text/html" } }));
    const r1 = await createS3Provider(BASE, { fetch: html.f, retry: noSleep }).testConnection();
    expect(r1).toEqual({ ok: false, detail: "the endpoint did not answer like an S3 service — check the endpoint URL" });

    const malformed = stubFetch(() => new Response(xmlError("AuthorizationHeaderMalformed"), { status: 400 }));
    const r2 = await createS3Provider(BASE, { fetch: malformed.f, retry: noSleep }).testConnection();
    expect(r2).toEqual({ ok: false, detail: "the region does not match this endpoint — check the region setting" });
  });

  it("read sends If-Match with the quoted validator; a 412 is PreconditionFailed and not retried", async () => {
    const { reqs, f } = stubFetch(() => new Response(xmlError("PreconditionFailed"), { status: 412 }));
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    const e = await caught(p.read("x.bin", { start: 0, end: 10 }, { ifMatch: "0123abcd-3" }));
    expect(e).toBeInstanceOf(PreconditionFailed);
    expect((e as PreconditionFailed).retryable).toBe(false);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.headers.get("if-match")).toBe('"0123abcd-3"');
    // Without the option no If-Match is sent.
    await caught(p.read("x.bin"));
    expect(reqs[1]!.headers.get("if-match")).toBeNull();
  });

  for (const [label, etag] of [
    ["a different ETag", '"ffffffffffffffffffffffffffffffff"'],
    ["a weak ETag", 'W/"0123abcd-3"'],
    ["no ETag", null],
  ] as const) {
    it(`a conditional read answered 206 with ${label} (a server ignoring If-Match) is PreconditionFailed`, async () => {
      const { reqs, f } = stubFetch(() => {
        const headers: Record<string, string> = { "content-range": "bytes 0-9/100", "content-length": "10" };
        if (etag !== null) headers.etag = etag;
        return new Response(new Uint8Array(10), { status: 206, headers });
      });
      const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
      expect(await caught(p.read("x.bin", { start: 0, end: 10 }, { ifMatch: "0123abcd-3" }))).toBeInstanceOf(PreconditionFailed);
      expect(reqs).toHaveLength(1);
    });
  }

  it("a conditional read answered with the matching ETag returns the bytes", async () => {
    const { f } = stubFetch(
      () => new Response(new Uint8Array(10).fill(7), { status: 206, headers: { etag: '"0123abcd-3"', "content-range": "bytes 0-9/100" } }),
    );
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    expect([...(await collect(await p.read("x.bin", { start: 0, end: 10 }, { ifMatch: "0123abcd-3" })))]).toEqual(Array(10).fill(7));
  });

  it("(M11) a listing whose Size is not a non-negative integer is reported, not stored", async () => {
    const contents = (key: string, size: string) =>
      `<Contents><Key>${key}</Key>${size}<LastModified>2025-01-01T00:00:00.000Z</LastModified><ETag>&quot;e&quot;</ETag></Contents>`;
    const { f } = stubFetch(
      () =>
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
            contents("root/ok.bin", "<Size>3</Size>") +
            contents("root/nan.bin", "<Size>abc</Size>") +
            contents("root/neg.bin", "<Size>-1</Size>") +
            contents("root/frac.bin", "<Size>1.5</Size>") +
            contents("root/huge.bin", "<Size>99999999999999999999</Size>") +
            contents("root/none.bin", "") +
            `</ListBucketResult>`,
          { status: 200, headers: { "content-type": "application/xml" } },
        ),
    );
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    const page = await p.list("");
    expect(page.entries.map((e) => [e.path, e.size])).toEqual([["ok.bin", 3]]);
    expect(page.unsupported).toEqual(
      ["nan.bin", "neg.bin", "frac.bin", "huge.bin", "none.bin"].map((path) => ({ path, isDir: false, reason: "size" })),
    );
  });

  it("a weak ETag is no validator (stat and list)", async () => {
    const { f } = stubFetch((req) => {
      if (req.method === "HEAD") {
        return new Response(null, { status: 200, headers: { etag: 'W/"abc"', "content-length": "3", "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT" } });
      }
      return new Response(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>` +
          `<Contents><Key>root/w.bin</Key><Size>3</Size><LastModified>2025-01-01T00:00:00.000Z</LastModified><ETag>W/&quot;abc&quot;</ETag></Contents>` +
          `<Contents><Key>root/s.bin</Key><Size>3</Size><LastModified>2025-01-01T00:00:00.000Z</LastModified><ETag>&quot;abc&quot;</ETag></Contents>` +
          `</ListBucketResult>`,
        { status: 200, headers: { "content-type": "application/xml" } },
      );
    });
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    expect((await p.stat("w.bin"))?.validator).toBeNull();
    const { entries } = await p.list("");
    expect(entries.map((e) => [e.path, e.validator])).toEqual([
      ["w.bin", null],
      ["s.bin", "abc"],
    ]);
  });

  it("read with If-Match against the fake: the current ETag reads, a replaced object is PreconditionFailed", async () => {
    const fake = createFakeS3();
    const p = createS3Provider(BASE, { fetch: (async (i: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(i, init))) as typeof fetch, retry: noSleep });
    await p.write("v.bin", streamOf(testBytes(100)), 100);
    const v1 = (await p.stat("v.bin"))!.validator!;
    expect([...(await collect(await p.read("v.bin", { start: 10, end: 20 }, { ifMatch: v1 })))]).toEqual([...testBytes(100).subarray(10, 20)]);
    await p.write("v.bin", streamOf(testBytes(101).subarray(1)), 100);
    expect(await caught(p.read("v.bin", { start: 10, end: 20 }, { ifMatch: v1 }))).toBeInstanceOf(PreconditionFailed);
  });

  it("read with If-Match against a fake that ignores If-Match: a replaced object is still PreconditionFailed", async () => {
    const fake = createFakeS3();
    const ignoring = (async (i: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(i, init);
      const headers = new Headers(req.headers);
      headers.delete("if-match");
      return fake.handle(new Request(req, { headers }));
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: ignoring, retry: noSleep });
    await p.write("v.bin", streamOf(testBytes(100)), 100);
    const v1 = (await p.stat("v.bin"))!.validator!;
    expect((await collect(await p.read("v.bin", { start: 10, end: 20 }, { ifMatch: v1 }))).length).toBe(10);
    await p.write("v.bin", streamOf(testBytes(101).subarray(1)), 100);
    expect(await caught(p.read("v.bin", { start: 10, end: 20 }, { ifMatch: v1 }))).toBeInstanceOf(PreconditionFailed);
  });

  it("maps 403 InvalidObjectState (archived object) to Fatal, not AuthExpired", async () => {
    const { reqs, f } = stubFetch(() => new Response(xmlError("InvalidObjectState"), { status: 403 }));
    const e = await caught(createS3Provider(BASE, { fetch: f, retry: noSleep }).read("cold.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("object is archived (e.g. Glacier) — restore it before transferring");
    expect(reqs).toHaveLength(1);
  });

  it("accepts only https endpoints, except localhost, 127.0.0.1 and *.fake.test", async () => {
    for (const endpoint of ["http://s3.example.com", "http://10.0.0.5:9000", "http://localhost.evil.com"]) {
      const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
      const p = createS3Provider({ ...BASE, endpoint }, { fetch: f, retry: noSleep });
      const r = await p.testConnection();
      expect(r.ok, endpoint).toBe(false);
      expect(await caught(p.stat("x"))).toBeInstanceOf(Fatal);
      expect(reqs, endpoint).toHaveLength(0);
    }
    for (const endpoint of ["http://localhost:9000", "http://127.0.0.1:9000", "http://s3.fake.test", "https://s3.example.com"]) {
      const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
      expect(await createS3Provider({ ...BASE, endpoint }, { fetch: f, retry: noSleep }).stat("x"), endpoint).toBeNull();
      expect(reqs[0]!.url).toBe(`${new URL(endpoint).origin}/b/root/x`);
    }
  });

  it("uses path-style for dotted buckets and refuses virtual-host style for non-DNS bucket names", async () => {
    const { reqs, f } = stubFetch(() => new Response(null, { status: 404 }));
    const vh = { ...BASE, endpoint: "https://s3.eu-west-1.amazonaws.com", pathStyle: false, prefix: "" };
    expect(await createS3Provider({ ...vh, bucket: "my.dotted.bucket" }, { fetch: f, retry: noSleep }).stat("k")).toBeNull();
    expect(reqs[0]!.url).toBe("https://s3.eu-west-1.amazonaws.com/my.dotted.bucket/k");
    for (const bucket of ["My_Bucket", "UPPER", "under_score"]) {
      const p = createS3Provider({ ...vh, bucket }, { fetch: f, retry: noSleep });
      expect((await p.testConnection()).ok, bucket).toBe(false);
      expect(await caught(p.stat("k"))).toBeInstanceOf(Fatal);
    }
    expect(reqs).toHaveLength(1);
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
    const s = await p.beginUpload("mp/short.bin");
    const e = await caught(p.uploadPart(s, 1, streamOf(testBytes(10)), 11));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("source size changed during upload");
    await p.abortUpload(s);
    expect(seen.length - before).toBe(5); // 2 PUTs, create, 1 part PUT, abort
    expect((await dump("/b/")).objects).toEqual([]);
  });
});

// -------------------------------------------------------------------------------- encodeNames

/** A page's entries as sorted [path, isDir] pairs. */
const shape = (page: { entries: { path: string; isDir: boolean }[] }) =>
  page.entries.map((e) => [e.path, e.isDir] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** The raw keys of bucket "b". */
const keysOf = async (dump: (prefix: string) => Promise<Dump>) => (await dump("/b/")).objects.map((o) => o.path.slice("/b/".length));

describe("s3 adapter: readWithEntry, the stat with the read (plan 2026-11-23 Task 5, R9)", () => {
  /** `f`, with the Content-Length of every GET answer removed while `strip()` says so. */
  function withoutLength(f: typeof fetch, strip: () => boolean): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await f(input, init);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "GET" || !strip()) return res;
      const headers = new Headers(res.headers);
      headers.delete("content-length");
      return new Response(res.body, { status: res.status, headers });
    }) as typeof fetch;
  }

  it("answers the entry stat answers and the bytes read answers, with one GET and no HEAD (0 bytes and 70 KiB)", async () => {
    const f = privateFake();
    const p = f.provider();
    for (const [name, size] of [
      ["empty.bin", 0],
      ["mid.bin", 70 * 1024],
    ] as const) {
      const bytes = testBytes(size, 77);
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

  it("a missing object is NotFound after one GET, its answer read", async () => {
    const f = privateFake();
    const p = f.provider();
    const from = f.seen.length;
    const e = await p.readWithEntry!("rwe/missing.bin").then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(NotFound);
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);
  });

  it("an answer without Content-Length: entry null (the bytes still come); that instance then sends HEAD, then GET, and answers the HEAD's entry; a new instance tries the headers again", async () => {
    const f = privateFake();
    const bytes = testBytes(3000, 78);
    await put(f.provider(), "nl/a.bin", bytes);
    const p = createS3Provider(BASE, { fetch: withoutLength(f.fetchFn, () => true), retry: noSleep });

    let from = f.seen.length;
    const first = await p.readWithEntry!("nl/a.bin");
    expect(first.entry).toBeNull();
    expect(await collect(first.body)).toEqual(bytes);
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);

    from = f.seen.length;
    const second = await p.readWithEntry!("nl/a.bin");
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["HEAD", "GET"]);
    expect(second.entry).not.toBeNull();
    expect(second.entry).toEqual(await f.provider().stat("nl/a.bin"));
    expect(await collect(second.body)).toEqual(bytes);

    // Nothing there: NotFound after the HEAD alone.
    from = f.seen.length;
    expect(await p.readWithEntry!("nl/gone.bin").catch((e: unknown) => e)).toBeInstanceOf(NotFound);
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["HEAD"]);

    from = f.seen.length;
    const fresh = createS3Provider(BASE, { fetch: withoutLength(f.fetchFn, () => false), retry: noSleep });
    const third = await fresh.readWithEntry!("nl/a.bin");
    expect(f.seen.slice(from).map((s) => s.method)).toEqual(["GET"]);
    expect(third.entry).toEqual(second.entry);
    expect(await collect(third.body)).toEqual(bytes);
  });
});

describe("s3 adapter: encodeNames", () => {
  const on = { prefix: "", encodeNames: true };

  it("lists keys that start with / and keys with // under ‛", async () => {
    const { provider, seed } = privateFake();
    const p = provider(on);
    await seed("/backups/db.tar", testBytes(5));
    await seed("photos//img.jpg", testBytes(6));
    await seed("plain.txt", testBytes(7));

    const top = await p.list("");
    expect(shape(top)).toEqual([
      ["photos", true],
      ["plain.txt", false],
      ["‛", true],
    ]);
    expect(top.unsupported).toBeUndefined();
    const lead = await p.list("‛");
    expect(shape(lead)).toEqual([["‛/backups", true]]);
    const backups = await p.list("‛/backups");
    expect(backups.entries).toMatchObject([{ path: "‛/backups/db.tar", size: 5, isDir: false }]);
    expect(shape(await p.list("photos"))).toEqual([["photos/‛", true]]);
    const inner = await p.list("photos/‛");
    expect(inner.entries).toMatchObject([{ path: "photos/‛/img.jpg", size: 6, isDir: false }]);
    for (const page of [lead, backups, inner]) expect(page.unsupported).toBeUndefined();
  });

  it("reads, stats, writes, uploads in parts, copies, moves and deletes by standard path", async () => {
    const { provider, seed, dump } = privateFake();
    const p = provider(on);
    const db = testBytes(50, 2);
    await seed("/backups/db.tar", db);

    expect(await collect(await p.read("‛/backups/db.tar"))).toEqual(db);
    expect(await collect(await p.read("‛/backups/db.tar", { start: 10, end: 20 }))).toEqual(db.subarray(10, 20));
    expect(await p.stat("‛/backups/db.tar")).toMatchObject({ path: "‛/backups/db.tar", size: 50, isDir: false });

    await put(p, "‛/x/‛/y.bin", testBytes(3));
    const s = await p.beginUpload("‛/big");
    const receipt = await p.uploadPart(s, 1, streamOf(testBytes(10, 3)), 10);
    await p.finishUpload(s, [receipt]);
    await p.copy("‛/backups/db.tar", "‛/copy.tar");
    await p.move("‛/x/‛/y.bin", "moved/‛");
    expect((await keysOf(dump)).sort()).toEqual(["/backups/db.tar", "/big", "/copy.tar", "moved/"].sort());
    expect(await collect(await p.read("‛/big"))).toEqual(testBytes(10, 3));
    expect(await collect(await p.read("‛/copy.tar"))).toEqual(db);
    expect(await collect(await p.read("moved/‛"))).toEqual(testBytes(3));

    await p.delete("‛/copy.tar");
    await p.delete("moved/‛");
    expect(await keysOf(dump)).toEqual(["/backups/db.tar", "/big"]);
    expect((await dump("/b/")).uploads).toEqual([]);
  });

  it("(final wave, Task 3) a virtual-host request for a key that starts with / keeps the empty first segment", async () => {
    const urls: string[] = [];
    const stub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      urls.push(`${req.method} ${req.url}`);
      if (req.method === "HEAD") return new Response(null, { status: 404 });
      return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>`, {
        status: 200,
        headers: { "content-type": "application/xml" },
      });
    }) as typeof fetch;
    const p = createS3Provider(
      { ...BASE, endpoint: "https://s3.eu-west-1.amazonaws.com/", region: "eu-west-1", bucket: "my-bucket", pathStyle: false, ...on },
      { fetch: stub, retry: noSleep },
    );
    expect(await p.stat("‛/backups/db.tar")).toBeNull();
    await p.list("‛/backups");
    await p.list("‛");
    // The key "/backups/db.tar": host, then "/" + the key — two slashes, never folded into one.
    expect(urls[0]).toBe("HEAD https://my-bucket.s3.eu-west-1.amazonaws.com//backups/db.tar");
    expect(new URL(urls[1]!.slice(4)).pathname).toBe("/");
    expect(new URL(urls[1]!.slice(4)).searchParams.get("prefix")).toBe("/backups/");
    expect(new URL(urls[2]!.slice(4)).searchParams.get("prefix")).toBe("/");
  });

  it("an object holding data whose key ends in / is the file <dir>/‛", async () => {
    const { provider, seed, dump } = privateFake();
    const p = provider(on);
    await seed("photos/", testBytes(12, 4));
    await seed("empty/", new Uint8Array(0));

    const photos = await p.list("photos");
    expect(photos.entries).toMatchObject([{ path: "photos/‛", size: 12, isDir: false }]);
    expect(photos.unsupported).toBeUndefined();
    expect(await collect(await p.read("photos/‛"))).toEqual(testBytes(12, 4));

    await put(p, "d/‛", testBytes(4));
    expect(await keysOf(dump)).toContain("d/");
    expect((await p.list("d")).entries).toMatchObject([{ path: "d/‛", size: 4, isDir: false }]);

    const empty = await p.list("empty");
    expect(empty.entries).toEqual([]);
    expect(empty.unsupported).toBeUndefined();
  });

  it("an invalid size on a dir/ object is unsupported (size) at <dir>/‛", async () => {
    const xml =
      '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>' +
      "<Contents><Key>photos/</Key><Size>-1</Size></Contents></ListBucketResult>";
    const f = (async () => new Response(xml, { status: 200 })) as unknown as typeof fetch;
    const p = createS3Provider({ ...BASE, ...on }, { fetch: f, retry: noSleep });
    const page = await p.list("photos");
    expect(page.entries).toEqual([]);
    expect(page.unsupported).toEqual([{ path: "photos/‛", isDir: false, reason: "size" }]);
  });

  it("a key segment made only of ‛ shifts by one", async () => {
    const { provider, seed } = privateFake();
    const p = provider(on);
    await seed("‛/a", testBytes(8));
    expect(shape(await p.list(""))).toEqual([["‛‛", true]]);
    expect((await p.list("‛‛")).entries).toMatchObject([{ path: "‛‛/a", size: 8 }]);
    expect(await collect(await p.read("‛‛/a"))).toEqual(testBytes(8));
  });

  it("with a root prefix", async () => {
    const { provider, seed } = privateFake();
    const p = provider({ prefix: "a/b", encodeNames: true });
    await seed("a/b//x", testBytes(9));
    expect(shape(await p.list(""))).toEqual([["‛", true]]);
    expect((await p.list("‛")).entries).toMatchObject([{ path: "‛/x", size: 9 }]);
    expect(await collect(await p.read("‛/x"))).toEqual(testBytes(9));
  });

  it("the path ‛ at the bucket root with no root prefix (an empty key) is refused", async () => {
    const { provider, seen } = privateFake();
    const p = provider(on);
    const before = seen.length;
    expect(await caught(p.write("‛", streamOf(testBytes(1)), 1))).toBeInstanceOf(Fatal);
    expect(await caught(p.stat("‛"))).toBeInstanceOf(Fatal);
    expect(seen.length).toBe(before);
  });

  it("the versions folder and temp names are untouched", async () => {
    const { provider, dump } = privateFake();
    const p = provider(on);
    await put(p, ".ecs-versions/f/2026-01-01T00-00-00Z", testBytes(2));
    await put(p, "d/.ecs-tmp-1a2b3c4d-0123456789abcdef", testBytes(2));
    expect(await keysOf(dump)).toEqual([".ecs-versions/f/2026-01-01T00-00-00Z", "d/.ecs-tmp-1a2b3c4d-0123456789abcdef"]);
  });

  it("the request keeps empty segments", async () => {
    const { provider, seed, seen } = privateFake();
    const p = provider(on);
    await seed("/backups/db.tar", testBytes(5));
    await collect(await p.read("‛/backups/db.tar"));
    expect(new URL(seen[seen.length - 1]!.url).pathname).toBe("/b//backups/db.tar");
  });

  it("the URL parser resolves dot segments, so S3's set has none", () => {
    // If this ever fails, tell the controller: dot segments could then join S3's name set.
    expect(new URL("https://s3.fake.test/b/a/%2E%2E/c").pathname).toBe("/b/c");
    expect(new Request("https://s3.fake.test/b/a/%2E/c").url.endsWith("/b/a/c")).toBe(true);
  });

  it("keys with . or .. segments are listed as with the option off", async () => {
    const { provider, seed } = privateFake();
    await seed("a/./b.txt", testBytes(1));
    await seed("x/../y", testBytes(1));
    const onP = provider(on);
    const offP = provider({ prefix: "" });
    for (const dir of ["", "a", "x"]) expect(await onP.list(dir), dir).toEqual(await offP.list(dir));
  });

  it("names", () => {
    const { provider } = privateFake();
    const p = provider(on);
    expect(p.names?.native("‛")).toBe("");
    expect(p.names?.native("plain")).toBe("plain");
    expect(p.names?.display("photos")).toBe("photos");
    expect(Object.isFrozen(p.names)).toBe(true);
    expect(provider({ prefix: "" }).names).toBeUndefined();
    expect(provider({ prefix: "", encodeNames: false }).names).toBeUndefined();
    expect("names" in provider({ prefix: "" })).toBe(false);
  });

  it("option off: empty segments are unsupported as before", async () => {
    const { provider, seed } = privateFake();
    const p = provider({ prefix: "" });
    await seed("/backups/db.tar", testBytes(5));
    await seed("photos//img.jpg", testBytes(6));
    await seed("plain.txt", testBytes(7));
    await seed("data/", testBytes(3));

    const top = await p.list("");
    expect(shape(top)).toEqual([
      ["data", true],
      ["photos", true],
      ["plain.txt", false],
    ]);
    expect(top.unsupported).toEqual([{ path: "", isDir: true, encodable: true }]);
    const photos = await p.list("photos");
    expect(photos.entries).toEqual([]);
    expect(photos.unsupported).toEqual([{ path: "photos/", isDir: true, encodable: true }]);
    const data = await p.list("data");
    expect(data.entries).toEqual([]);
    expect(data.unsupported).toEqual([{ path: "data/", isDir: false }]);
  });

  /** A provider with the option on over a stub answering every ListObjectsV2 with `xml`. */
  const listing = (xml: string, cfg: Partial<S3Config> = {}) =>
    createS3Provider(
      { ...BASE, ...on, ...cfg },
      { fetch: (async () => new Response(xml, { status: 200 })) as unknown as typeof fetch, retry: noSleep },
    );
  const result = (body: string) =>
    `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>false</IsTruncated>${body}</ListBucketResult>`;
  const object = (key: string, size: string) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`;
  const common = (prefix: string) => `<CommonPrefixes><Prefix>${prefix}</Prefix></CommonPrefixes>`;

  it("option on: a listed key with / after the prefix is reported as unsupported, not dropped", async () => {
    // A server that ignores the delimiter returns keys below the listed folder.
    const xml = result(
      object("photos/", "0") + // a folder marker: still hidden
        object("photos/ok.txt", "1") +
        object("photos/a/b.txt", "4") +
        object("photos/c/d", "-1") + // the "/" decides, not the size
        object("photos/e/", "0") + // a nested folder marker: hidden, as with the option off
        object("photos/f/", "2") + // a nested "dir/" holding data: reported
        object("elsewhere/x", "1"), // not under the prefix: ignored
    );
    const page = await listing(xml).list("photos");
    expect(page.entries.map((e) => [e.path, e.size])).toEqual([["photos/ok.txt", 1]]);
    // "unaddressable": the standard path is unknown, so the scan records a scan gap (no mirror deletion).
    expect(page.unsupported).toEqual([
      { path: "photos/a/b.txt", isDir: false, reason: "unaddressable" },
      { path: "photos/c/d", isDir: false, reason: "unaddressable" },
      { path: "photos/f/", isDir: false, reason: "unaddressable" },
    ]);

    // Under a folder whose native name differs (‛ is the empty segment), the report stays under
    // the listed folder's standard path, so the scan can place it.
    const lead = await listing(result(object("/x/y", "1"))).list("‛");
    expect(lead.entries).toEqual([]);
    expect(lead.unsupported).toEqual([{ path: "‛/x/y", isDir: false, reason: "unaddressable" }]);

    // With a root prefix: the path is below it, as every listed path.
    const rooted = await listing(result(object("root/photos/a/b.txt", "4")), { prefix: "root" }).list("photos");
    expect(rooted.unsupported).toEqual([{ path: "photos/a/b.txt", isDir: false, reason: "unaddressable" }]);
  });

  it("option on: a CommonPrefix that does not end in / is reported as unsupported", async () => {
    const xml = result(
      common("photos/ok/") +
        common("photos//") + // the folder photos/‛
        common("photos/x") + // no closing delimiter
        common("photos/a/b/") + // a name holding "/"
        common("photos/") + // the listed folder itself: ignored
        common("elsewhere/"), // not under the prefix: ignored
    );
    const page = await listing(xml).list("photos");
    expect(shape(page)).toEqual([
      ["photos/ok", true],
      ["photos/‛", true],
    ]);
    expect(page.unsupported).toEqual([
      { path: "photos/x", isDir: true, reason: "unaddressable" },
      { path: "photos/a/b", isDir: true, reason: "unaddressable" },
    ]);
  });

  it("option on, virtual-host style: a key with a leading / lists as the folder ‛ and its file is read back", async () => {
    // The fake is path-style: requests to https://vbk.s3.fake.test/<key> reach it as /vbk/<key>.
    const fake = createFakeS3();
    const urls: string[] = [];
    const vh = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      urls.push(`${req.method} ${req.url}`);
      const u = new URL(req.url);
      expect(u.host).toBe("vbk.s3.fake.test");
      return fake.handle(new Request(`${ORIGIN}/vbk${u.pathname}${u.search}`, { method: req.method, headers: req.headers }));
    }) as typeof fetch;
    const bytes = testBytes(5, 9);
    const seeded = await fake.handle(
      new Request(`${ORIGIN}/__mutate`, jsonPost({ path: "/vbk//backups/db.tar", bytes: btoa(String.fromCharCode(...bytes)) })),
    );
    expect(seeded.status).toBe(204);
    const p = createS3Provider({ ...BASE, ...on, bucket: "vbk", pathStyle: false }, { fetch: vh, retry: noSleep });

    const top = await p.list("");
    expect(shape(top)).toEqual([["‛", true]]);
    expect(top.unsupported).toBeUndefined();
    expect(shape(await p.list("‛"))).toEqual([["‛/backups", true]]);
    const backups = await p.list("‛/backups");
    expect(backups.entries).toMatchObject([{ path: "‛/backups/db.tar", size: 5, isDir: false }]);
    expect(backups.unsupported).toBeUndefined();
    expect(await collect(await p.read("‛/backups/db.tar"))).toEqual(bytes);
    expect(urls).toContain("GET https://vbk.s3.fake.test//backups/db.tar");
  });

  it("option on: a listing of three pages yields every name once and the same paths as one page", async () => {
    const fake = createFakeS3();
    const ctl = control((r) => fake.handle(r));
    // Six names below "d/": two objects, a data-holding "d/" (the file d/‛), and three folders.
    await ctl.seed("d/", testBytes(3));
    await ctl.seed("d//x", testBytes(1)); // the folder d/‛
    await ctl.seed("d/a.txt", testBytes(2));
    await ctl.seed("d/c/z", testBytes(1)); // the folder d/c
    await ctl.seed("d/‛", testBytes(4)); // the file d/‛‛
    await ctl.seed("d/‛/y", testBytes(1)); // the folder d/‛‛
    let lists = 0;
    const paged = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (u.searchParams.get("list-type") === "2") {
        lists++;
        u.searchParams.set("max-keys", "2"); // the fake does not verify signatures
        return fake.handle(new Request(u.toString(), { method: req.method, headers: req.headers }));
      }
      return fake.handle(req);
    }) as typeof fetch;
    const whole = (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;

    const pagedP = createS3Provider({ ...BASE, ...on }, { fetch: paged, retry: noSleep });
    /** Every entry as "d:<path>" or "f:<path>", sorted (a file and a folder may share a path). */
    const keyed = (entries: { path: string; isDir: boolean }[]) => entries.map((e) => `${e.isDir ? "d" : "f"}:${e.path}`).sort();
    const all: { path: string; isDir: boolean }[] = [];
    let cursor: string | undefined;
    do {
      const page = await pagedP.list("d", cursor);
      expect(page.unsupported).toBeUndefined();
      all.push(...page.entries);
      cursor = page.cursor;
    } while (cursor !== undefined);
    expect(lists).toBe(3);

    const one = await createS3Provider({ ...BASE, ...on }, { fetch: whole, retry: noSleep }).list("d");
    expect(one.cursor).toBeUndefined();
    expect(one.unsupported).toBeUndefined();
    const expected = ["d:d/c", "d:d/‛", "d:d/‛‛", "f:d/a.txt", "f:d/‛", "f:d/‛‛"];
    expect(keyed(one.entries)).toEqual(expected);
    expect(keyed(all)).toEqual(expected); // every name once: six entries over three pages
  });
});

// -------------------------------------------------------------------------------- copy

async function digest(b: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function readAll(p: Provider, path: string): Promise<Uint8Array> {
  return collect(await p.read(path));
}

/**
 * A private fake that refuses CopyObject over 10 bytes, and a provider whose copies over 10 bytes
 * go up in `part`-byte UploadPartCopy parts. `requests` records every request it sends.
 */
function copyFake(part: number, fakeOpts: FakeS3Options = {}) {
  const fake = createFakeS3({ maxCopyBytes: 10, ...fakeOpts });
  const requests: Request[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req);
    return fake.handle(req);
  }) as typeof fetch;
  const ctl = control((r) => fake.handle(r));
  const p = createS3Provider(BASE, { fetch: fetchFn, retry: noSleep, copyLimits: { single: 10, part } });
  return { fake, p, requests, fault: ctl.fault, dump: () => ctl.dump("/b/") };
}

const rangeStart = (r: string | null) => Number(/^bytes=(\d+)-/.exec(r ?? "")?.[1]);

/** The `x-amz-copy-source-range` of every part copy, by offset (parts go out in parallel). */
const ranges = (requests: Request[]) =>
  requests
    .filter((r) => r.headers.has("x-amz-copy-source-range"))
    .map((r) => r.headers.get("x-amz-copy-source-range"))
    .sort((a, b) => rangeStart(a) - rangeStart(b));

describe("s3 adapter: an upload session keeps the key it began under", () => {
  const on = { prefix: "", encodeNames: true };
  const lastPath = (seen: Seen[]) => new URL(seen[seen.length - 1]!.url).pathname;

  it("beginUpload records the native key; with the option on, the path a/‛/b records the key a//b", async () => {
    const { provider, dump } = privateFake();
    const off = await provider().beginUpload("mp/x.bin");
    expect(off).toEqual({ kind: "s3", path: "mp/x.bin", uploadId: expect.any(String), key: "root/mp/x.bin" });
    const enc = await provider(on).beginUpload("a/‛/b");
    expect(enc).toEqual({ kind: "s3", path: "a/‛/b", uploadId: expect.any(String), key: "a//b" });
    const prefixed = await provider({ prefix: "root", encodeNames: true }).beginUpload("‛/c");
    expect(prefixed.key).toBe("root//c");
    expect((await dump("/b/")).uploads.map((u) => u.path).sort()).toEqual(["/b/a//b", "/b/root//c", "/b/root/mp/x.bin"]);
  });

  it("abortUpload by a provider with the option flipped still aborts the upload under the key it began with", async () => {
    const { provider, dump, seen } = privateFake();
    const s = await provider(on).beginUpload("a/‛/b");
    expect((await dump("/b/")).uploads.map((u) => u.path)).toEqual(["/b/a//b"]);
    // Built after the option was turned off: by its path, the session would name the key "a/‛/b".
    const flipped = provider({ prefix: "" });
    await flipped.abortUpload(s);
    expect(lastPath(seen)).toBe("/b/a//b");
    expect((await dump("/b/")).uploads).toEqual([]);

    // Parts and the Complete go to the same key too.
    const t = await provider(on).beginUpload("a/‛/c");
    const receipt = await flipped.uploadPart(t, 1, streamOf(testBytes(10, 5)), 10);
    expect(lastPath(seen)).toBe("/b/a//c");
    await flipped.finishUpload(t, [receipt]);
    expect(await keysOf(dump)).toEqual(["a//c"]);
    expect(await collect(await provider(on).read("a/‛/c"))).toEqual(testBytes(10, 5));
  });

  it("a session without a key is addressed by its path, as before", async () => {
    const { provider, dump, seen } = privateFake();
    const p = provider();
    const { key: _key, ...old } = await p.beginUpload("mp/old.bin");
    const receipt = await p.uploadPart(old, 1, streamOf(testBytes(7, 6)), 7);
    expect(lastPath(seen)).toBe("/b/root/mp/old.bin");
    await p.finishUpload(old, [receipt]);
    expect((await p.stat("mp/old.bin"))?.size).toBe(7);

    // With the option on, the path's key under today's options.
    const q = provider(on);
    const { key: _k2, ...old2 } = await q.beginUpload("a/‛/d");
    await q.abortUpload(old2);
    expect(lastPath(seen)).toBe("/b/a//d");
    expect((await dump("/b/")).uploads).toEqual([]);
  });

  it("a session whose key is outside the remote's prefix or has a .. segment is refused before any request", async () => {
    const { provider, dump, seen } = privateFake();
    const p = provider(); // root prefix "root/"
    const s = await p.beginUpload("mp/k.bin");
    const before = seen.length;
    const refused = [
      ...["other/mp/k.bin", "rootx/mp/k.bin", "root", "mp/k.bin"], // outside the root prefix
      ...["root/../x", "root/./x", "root/mp/.."], // dot segments
      // Under the prefix but not a key of the session's path: never another object.
      ...["root/mp/other.bin", "root/mp//k.bin", `root/${"x".repeat(1100)}`],
      ...["", 7, null],
    ];
    for (const key of refused) {
      const bad = { ...s, key } as unknown as UploadSession;
      for (const call of [
        () => p.uploadPart(bad, 1, streamOf(testBytes(1)), 1),
        () => p.finishUpload(bad, [{ partNumber: 1, etag: '"e"' }]),
        () => p.abortUpload(bad),
      ]) {
        const e = await caught(call());
        expect(e, String(key)).toBeInstanceOf(Fatal);
        expect((e as Fatal).message).toBe("not an s3 upload session");
      }
    }
    expect(seen.length).toBe(before);
    expect((await dump("/b/")).uploads.map((u) => u.path)).toEqual(["/b/root/mp/k.bin"]);
  });
});

describe("s3 adapter: copy", () => {
  it("copy of a 14 MiB + 3 object goes up as 3 copied parts and reads back identical", async () => {
    const { p, requests, dump } = copyFake(6 * MiB);
    const bytes = testBytes(14 * MiB + 3, 41);
    await put(p, "big.bin", bytes);
    await p.copy("big.bin", "v/big.bin");
    expect(await digest(await readAll(p, "v/big.bin"))).toBe(await digest(bytes));
    expect(ranges(requests)).toEqual(["bytes=0-6291455", "bytes=6291456-12582911", "bytes=12582912-14680066"]);
    expect((await dump()).uploads).toEqual([]);
    expect(await digest(await readAll(p, "big.bin"))).toBe(await digest(bytes)); // the source stays
  }, 120_000);

  it("a multipart copy whose second part fails aborts its upload and rethrows", async () => {
    const { p, dump, fault } = copyFake(1024, { minPartSize: 1 });
    await put(p, "big.bin", testBytes(3 * 1024 + 1, 42));
    await fault({ method: "PUT", pathPrefix: "/b/root/v/", status: 400, count: 1, query: "partNumber=2" });
    const e = await caught(p.copy("big.bin", "v/big.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(400);
    expect((await dump()).uploads).toEqual([]);
    expect(await p.stat("v/big.bin")).toBeNull();
  });

  it("a multipart copy never has more than 4 part requests in flight, and completes with the parts in order", async () => {
    const fake = createFakeS3({ maxCopyBytes: 10, minPartSize: 1 });
    const PARTS = 9;
    let inFlight = 0;
    let most = 0;
    let started = 0;
    let waiting: (() => void)[] = [];
    let completed: string[] = [];
    // Holds each part request until COPY_PARALLEL are in flight (or every part has started), so a
    // sequential adapter shows up as most === 1 and an unbounded one as most > COPY_PARALLEL.
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (req.method === "POST" && url.searchParams.has("uploadId")) {
        completed = xmlElements(await req.clone().text(), "PartNumber");
      }
      if (!req.headers.has("x-amz-copy-source-range")) return fake.handle(req);
      inFlight++;
      started++;
      most = Math.max(most, inFlight);
      try {
        if (inFlight >= COPY_PARALLEL || started === PARTS) {
          for (const release of waiting) release();
          waiting = [];
        } else {
          await new Promise<void>((resolve) => {
            waiting.push(() => resolve());
            setTimeout(() => resolve(), 500);
          });
        }
        return await fake.handle(req);
      } finally {
        inFlight--;
      }
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: counting, retry: noSleep, copyLimits: { single: 10, part: 1024 } });
    const bytes = testBytes(8 * 1024 + 5, 43);
    await put(p, "nine.bin", bytes);
    await p.copy("nine.bin", "v/nine.bin");
    expect(started).toBe(PARTS);
    expect(most).toBe(COPY_PARALLEL);
    expect(completed).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9"]);
    expect(await digest(await readAll(p, "v/nine.bin"))).toBe(await digest(bytes));
  });

  it("with the default limits, an object of 5 GiB + 1 is copied as 1 GiB parts, never with CopyObject", async () => {
    const { reqs, f } = stubFetch((req) => {
      const u = new URL(req.url);
      if (req.method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-length": String(5 * GiB + 1), etag: '"abc"' } });
      }
      if (req.method === "POST" && u.searchParams.has("uploads")) {
        return new Response("<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>", { status: 200 });
      }
      if (req.method === "PUT") {
        return new Response(`<CopyPartResult><ETag>&quot;p${u.searchParams.get("partNumber")}&quot;</ETag></CopyPartResult>`, { status: 200 });
      }
      if (req.method === "POST") return new Response("<CompleteMultipartUploadResult><ETag>&quot;x-6&quot;</ETag></CompleteMultipartUploadResult>", { status: 200 });
      return new Response(null, { status: 204 });
    });
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    await p.move("big", "big2");
    expect(ranges(reqs)).toEqual([
      "bytes=0-1073741823",
      "bytes=1073741824-2147483647",
      "bytes=2147483648-3221225471",
      "bytes=3221225472-4294967295",
      "bytes=4294967296-5368709119",
      "bytes=5368709120-5368709120",
    ]);
    const parts = reqs.filter((r) => r.method === "PUT");
    expect(parts).toHaveLength(6);
    for (const r of parts) {
      expect(r.headers.get("x-amz-copy-source")).toBe("/b/root/big");
      expect(r.headers.get("x-amz-copy-source-if-match")).toBe('"abc"');
    }
    expect(reqs[reqs.length - 1]!.method).toBe("DELETE"); // the source goes only after Complete
  });

  it("a part copy answered 404 NoSuchUpload is Transient and aborts the upload; 404 NoSuchKey stays NotFound", async () => {
    const fake = createFakeS3({ maxCopyBytes: 10, minPartSize: 1 });
    const ctl = control((r) => fake.handle(r));
    let answer: string | null = null;
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const u = new URL(req.url);
      if (answer !== null && req.method === "PUT" && u.searchParams.get("partNumber") === "2" && req.headers.has("x-amz-copy-source")) {
        const code = answer;
        answer = null;
        return new Response(xmlError(code), { status: 404, headers: { "content-type": "application/xml" } });
      }
      return fake.handle(req);
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep, copyLimits: { single: 10, part: 1024 } });
    await put(p, "big.bin", testBytes(3 * 1024 + 1, 48));

    answer = "NoSuchUpload";
    const gone = await caught(p.copy("big.bin", "v/big.bin"));
    expect(gone).toBeInstanceOf(Transient);
    expect(gone).not.toBeInstanceOf(NotFound);
    expect((gone as Transient).code).toBe("NoSuchUpload");
    expect((gone as Error).message).toBe("s3 copy failed: the multipart upload is no longer there");
    expect((await ctl.dump("/b/")).uploads).toEqual([]);
    expect(await p.stat("v/big.bin")).toBeNull();

    answer = "NoSuchKey";
    const missing = await caught(p.copy("big.bin", "v/big.bin"));
    expect(missing).toBeInstanceOf(NotFound);
    expect((missing as NotFound).code).toBe("NoSuchKey");
    expect((await ctl.dump("/b/")).uploads).toEqual([]);
    expect(await p.stat("v/big.bin")).toBeNull();
  });

  it("a Complete retried after its response was lost (404 NoSuchUpload) is Transient, not NotFound", async () => {
    const fake = createFakeS3({ maxCopyBytes: 10, minPartSize: 1 });
    let dropped = false;
    const lossy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const res = await fake.handle(req);
      if (req.method === "POST" && new URL(req.url).searchParams.has("uploadId") && !dropped) {
        dropped = true; // the upload completed, but the response never arrived
        throw new TypeError("connection reset");
      }
      return res;
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: lossy, retry: noSleep, copyLimits: { single: 10, part: 1024 } });
    await put(p, "big.bin", testBytes(2500, 49));
    const e = await caught(p.copy("big.bin", "v/big.bin"));
    expect(dropped).toBe(true);
    expect(e).toBeInstanceOf(Transient);
    expect(e).not.toBeInstanceOf(NotFound);
    expect((e as Transient).code).toBe("NoSuchUpload");
  });

  it("copy with `known` sends no HEAD", async () => {
    const { p, requests } = copyFake(1024);
    await put(p, "k.bin", testBytes(5, 44));
    const st = (await p.stat("k.bin"))!;
    const before = requests.length;
    await p.copy("k.bin", "k2.bin", { size: st.size, validator: st.validator });
    expect(requests.slice(before).map((r) => r.method)).toEqual(["PUT"]);
    expect(await readAll(p, "k2.bin")).toEqual(testBytes(5, 44));
    // Without `known` the adapter stats the source first.
    const mid = requests.length;
    await p.copy("k.bin", "k3.bin");
    expect(requests.slice(mid).map((r) => r.method)).toEqual(["HEAD", "PUT"]);
  });

  it("copy sends x-amz-copy-source-if-match with the known validator; a 412 → Transient", async () => {
    const { p, requests, dump } = copyFake(1024, { minPartSize: 1 });
    await put(p, "k.bin", testBytes(5, 45));
    const st = (await p.stat("k.bin"))!;
    expect(st.validator).not.toBeNull();
    await p.copy("k.bin", "k2.bin", { size: st.size, validator: st.validator });
    expect(requests[requests.length - 1]!.headers.get("x-amz-copy-source-if-match")).toBe(`"${st.validator}"`);

    const before = requests.length;
    const stale = { size: st.size, validator: "0".repeat(32) };
    const e = await caught(p.copy("k.bin", "k3.bin", stale));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).status).toBe(412);
    expect((e as Error).message).toBe("s3 copy failed: the source changed during the copy");
    expect(requests.length - before).toBe(1); // a 412 is not retried
    expect(await p.stat("k3.bin")).toBeNull();

    // In parts: every part is conditional; a 412 aborts the upload.
    await put(p, "big.bin", testBytes(3000, 46));
    const big = (await p.stat("big.bin"))!;
    const partsBefore = requests.length;
    await p.copy("big.bin", "big2.bin", { size: big.size, validator: big.validator });
    const parts = requests.slice(partsBefore).filter((r) => r.headers.has("x-amz-copy-source-range"));
    expect(parts).toHaveLength(3);
    for (const r of parts) expect(r.headers.get("x-amz-copy-source-if-match")).toBe(`"${big.validator}"`);
    const e2 = await caught(p.copy("big.bin", "big3.bin", { size: big.size, validator: "0".repeat(32) }));
    expect(e2).toBeInstanceOf(Transient);
    expect((e2 as Error).message).toBe("s3 copy failed: the source changed during the copy");
    expect((await dump()).uploads).toEqual([]);
    expect(await p.stat("big3.bin")).toBeNull();
  });

  it("copy of a missing source → NotFound, with or without `known`", async () => {
    const { p } = copyFake(1024);
    expect(await caught(p.copy("nope.bin", "x.bin"))).toBeInstanceOf(NotFound);
    expect(await caught(p.copy("nope.bin", "x.bin", { size: 3, validator: null }))).toBeInstanceOf(NotFound);
  });

  it("move of an object over the single-copy limit now works (copy in parts, then delete)", async () => {
    const { p, requests, dump } = copyFake(1024, { minPartSize: 1 });
    const bytes = testBytes(2500, 47);
    await put(p, "m.bin", bytes);
    await p.move("m.bin", "n.bin");
    expect(await p.stat("m.bin")).toBeNull();
    expect(await readAll(p, "n.bin")).toEqual(bytes);
    expect(ranges(requests)).toHaveLength(3);
    expect((await dump()).uploads).toEqual([]);
  });

  it("testConnection, CreateMultipartUpload and a 2xx error body larger than 1 MiB fail 'response is too large'", async () => {
    const { f } = stubFetch(
      () => new Response(new Uint8Array(MiB + 1).fill(0x20), { status: 200, headers: { "content-type": "application/xml" } }),
    );
    const p = createS3Provider(BASE, { fetch: f, retry: noSleep });
    expect(await p.testConnection()).toEqual({ ok: false, detail: "s3 ListObjectsV2 response is too large" });
    const cases: [() => Promise<unknown>, string][] = [
      [() => p.beginUpload("x"), "s3 CreateMultipartUpload response is too large"],
      [() => p.copy("a", "b", { size: 1, validator: null }), "s3 CopyObject response is too large"],
      [() => p.finishUpload({ kind: "s3", path: "x", uploadId: "u" }, [{ partNumber: 1, etag: '"e"' }]), "s3 CompleteMultipartUpload response is too large"],
    ];
    for (const [op, message] of cases) {
      const e = await caught(op());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe(message);
    }
    // Exactly 1 MiB is still read (and is not an S3 answer).
    const { f: exact } = stubFetch(() => new Response(new Uint8Array(MiB).fill(0x20), { status: 200 }));
    expect(await createS3Provider(BASE, { fetch: exact, retry: noSleep }).testConnection()).toEqual({
      ok: false,
      detail: "the endpoint did not answer like an S3 service — check the endpoint URL",
    });
  });
});

describe("s3 adapter: never Cloudflare's cache (bug 2026-11-30, a 5 GiB .bin refused at parts-begin)", () => {
  it("every GET and HEAD goes with cache: no-store, every other request with no cache mode; a stat is a HEAD (never a GET)", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    await put(p, "c/a.bin", testBytes(100, 1)); // PUT
    const statFrom = seen.length;
    expect((await p.stat("c/a.bin"))?.size).toBe(100); // HEAD
    expect(seen.slice(statFrom).map((r) => r.method)).toEqual(["HEAD"]);
    expect(seen[statFrom]!.headers.find(([k]) => k === "range")).toBeUndefined();
    const rangeFrom = seen.length;
    expect((await collect(await p.read("c/a.bin", { start: 10, end: 20 }))).length).toBe(10); // GET with Range
    expect(seen.slice(rangeFrom).map((r) => [r.method, r.headers.find(([k]) => k === "range")?.[1]])).toEqual([["GET", "bytes=10-19"]]);
    await p.list("c"); // GET (ListObjectsV2)
    const s = await p.beginUpload("c/mp.bin"); // POST ?uploads
    const r1 = await p.uploadPart(s, 1, streamOf(testBytes(10)), 10); // PUT ?partNumber
    await p.finishUpload(s, [r1]); // POST ?uploadId
    await p.delete("c/mp.bin"); // DELETE
    expect(await p.testConnection()).toEqual({ ok: true });

    expect(new Set(seen.map((r) => r.method))).toEqual(new Set(["PUT", "HEAD", "GET", "POST", "DELETE"]));
    for (const r of seen) {
      // Cloudflare's cache answers or rewrites GET and HEAD only; on the others no-store would only
      // make the runtime add a Cache-Control (review 2026-12-01, I1).
      expect(r.cache, `${r.method} ${r.url}`).toBe(r.method === "GET" || r.method === "HEAD" ? "no-store" : undefined);
    }
  });

  it("PutObject and CreateMultipartUpload carry no cache mode and no Cache-Control or Pragma, so S3 stores no Cache-Control on the object (review 2026-12-01, I1)", async () => {
    const { provider, seen } = privateFake();
    const p = provider();
    const putFrom = seen.length;
    await p.write("meta/a.bin", streamOf(testBytes(10, 1)), 10); // PutObject
    const s = await p.beginUpload("meta/mp.bin"); // CreateMultipartUpload
    const r1 = await p.uploadPart(s, 1, streamOf(testBytes(10, 2)), 10); // UploadPart
    await p.finishUpload(s, [r1]); // CompleteMultipartUpload
    const writes = seen.slice(putFrom);
    expect(writes.map((r) => r.method)).toEqual(["PUT", "POST", "PUT", "POST"]);
    for (const r of writes) {
      expect(r.cache, `${r.method} ${r.url}`).toBeUndefined();
      const names = r.headers.map(([k]) => k.toLowerCase());
      expect(names, `${r.method} ${r.url}`).not.toContain("cache-control");
      expect(names, `${r.method} ${r.url}`).not.toContain("pragma");
    }
  });

  it("a stat of a .bin over a fetch that acts as the cache did (a HEAD without no-store is sent on as a GET) gets the entry", async () => {
    // What Cloudflare's cache did to the Worker's subrequest for a cached extension: the signed HEAD
    // reached the origin as a GET, whose signature (made for HEAD) failed: a 403 with no body.
    const fake = createFakeS3();
    const methods: string[] = [];
    const edge = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      methods.push(req.method);
      if (req.method === "HEAD" && cacheOf(input, init) !== "no-store") return new Response(null, { status: 403 });
      return fake.handle(req);
    }) as typeof fetch;
    const p = createS3Provider(BASE, { fetch: edge, retry: noSleep });
    await put(p, "sr-big-test/sr-test-5g.bin", testBytes(64, 3));
    methods.length = 0;
    expect(await p.stat("sr-big-test/sr-test-5g.bin")).toMatchObject({ size: 64, isDir: false });
    expect(methods).toEqual(["HEAD"]);
  });
});

describe("s3 adapter: a HEAD refused without a code reads the code with a 1-byte GET (bug 2026-11-30)", () => {
  /** A stub answering HEAD with `head` and GET with `get`, recording every request and its cache mode. */
  function stub(head: () => Response, get: () => Response | Promise<Response>) {
    const reqs: { method: string; range: string | null; auth: string | null; cache: string | undefined }[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      reqs.push({ method: req.method, range: req.headers.get("range"), auth: req.headers.get("authorization"), cache: cacheOf(input, init) });
      if (req.body) await req.body.cancel();
      return req.method === "HEAD" ? head() : get();
    }) as typeof fetch;
    return { reqs, provider: createS3Provider(BASE, { fetch: f, retry: noSleep }) };
  }
  const bare = (status: number) => () => new Response(null, { status });
  const coded = (status: number, code: string) => () =>
    new Response(xmlError(code), { status, headers: { "content-type": "application/xml" } });

  for (const code of ["SignatureDoesNotMatch", "InvalidAccessKeyId"]) {
    it(`a HEAD 403, then GET 403 ${code}: the error carries the code and reads as a reconnect, not a refused file`, async () => {
      const { reqs, provider } = stub(bare(403), coded(403, code));
      const e = await caught(provider.stat("sr-big-test/sr-test-5g.bin"));
      expect(e).toBeInstanceOf(AuthExpired);
      expect((e as AuthExpired).status).toBe(403);
      expect((e as AuthExpired).code).toBe(code);
      expect(providerItemError(e as AuthExpired, "source")).toBe(authFailed("source"));
      expect(isRunLevel(e as AuthExpired)).toBe(true);
      // One HEAD, then one signed GET of the first byte; both bypass the cache; neither retried.
      expect(reqs.map((r) => [r.method, r.range])).toEqual([
        ["HEAD", null],
        ["GET", "bytes=0-0"],
      ]);
      for (const r of reqs) {
        expect(r.auth).toMatch(/^AWS4-HMAC-SHA256 /);
        expect(r.cache).toBe("no-store");
      }
    });
  }

  it("a real AccessDenied (HEAD and GET refused on the fake S3) stays 'refused access to this file'", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await put(p, "acl/f.bin", testBytes(10, 1));
    await fault({ method: "HEAD", pathPrefix: "/b/root/acl/", status: 403, count: 1 });
    await fault({ method: "GET", pathPrefix: "/b/root/acl/", status: 403, count: 1 });
    const before = seen.length;
    const e = await caught(p.stat("acl/f.bin"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBe("AccessDenied");
    expect(providerItemError(e as AuthExpired, "source")).toBe(accessDenied("source"));
    expect(isRunLevel(e as AuthExpired)).toBe(false);
    expect(seen.slice(before).map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  it("the GET answers (only the HEAD was refused, on the fake S3): the HEAD's own code-less error, as before", async () => {
    const { provider, seen, fault } = privateFake();
    const p = provider();
    await put(p, "h/f.bin", testBytes(10, 1));
    await fault({ method: "HEAD", pathPrefix: "/b/root/h/", status: 403, count: 1 });
    const before = seen.length;
    const e = await caught(p.stat("h/f.bin"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBeNull();
    expect((e as AuthExpired).message).toBe("s3 HeadObject failed: HTTP 403");
    expect(providerItemError(e as AuthExpired, "source")).toBe(accessDenied("source"));
    expect(seen.slice(before).map((r) => [r.method, r.headers.find(([k]) => k === "range")?.[1]])).toEqual([
      ["HEAD", undefined],
      ["GET", "bytes=0-0"],
    ]);
  });

  it("a HEAD 400 without a code takes the GET's code (Fatal AuthorizationHeaderMalformed)", async () => {
    const { reqs, provider } = stub(bare(400), coded(400, "AuthorizationHeaderMalformed"));
    const e = await caught(provider.stat("x.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("AuthorizationHeaderMalformed");
    expect(reqs.map((r) => r.method)).toEqual(["HEAD", "GET"]);
  });

  for (const [label, get] of [
    ["a 404 NoSuchKey", coded(404, "NoSuchKey")],
    ["a code-less 403", bare(403)],
    ["a 500 with a code", coded(500, "InternalError")],
    ["a network failure", () => Promise.reject(new TypeError("network"))],
  ] as const) {
    it(`the GET answers ${label}: the HEAD's own error is thrown`, async () => {
      const { reqs, provider } = stub(bare(403), get);
      const e = await caught(provider.stat("x.bin"));
      expect(e).toBeInstanceOf(AuthExpired);
      expect((e as AuthExpired).code).toBeNull();
      expect((e as AuthExpired).status).toBe(403);
      expect(reqs.map((r) => r.method)).toEqual(["HEAD", "GET"]); // the GET is not retried
    });
  }

  it("no GET for a HEAD 404 (null), a 401, or a 5xx (retried as before)", async () => {
    const missing = stub(bare(404), coded(403, "SignatureDoesNotMatch"));
    expect(await missing.provider.stat("x.bin")).toBeNull();
    expect(missing.reqs.map((r) => r.method)).toEqual(["HEAD"]);

    const signedOut = stub(bare(401), coded(403, "SignatureDoesNotMatch"));
    expect(await caught(signedOut.provider.stat("x.bin"))).toBeInstanceOf(AuthExpired);
    expect(signedOut.reqs.map((r) => r.method)).toEqual(["HEAD"]);

    const down = stub(bare(503), coded(403, "SignatureDoesNotMatch"));
    expect(await caught(down.provider.stat("x.bin"))).toBeInstanceOf(Transient);
    expect(down.reqs.every((r) => r.method === "HEAD")).toBe(true);
  });
});

describe("s3 adapter over outbound fetch", () => {
  const B = "t6-s3-extra";
  const ctl = control((r) => fetch(r));

  it("streams a part and an object with Content-Length through workerd's fetch, keys encoded", async () => {
    await ctl.reset(`/${B}/`);
    const p = createS3Provider({ ...BASE, bucket: B }, { retry: noSleep });
    await put(p, "o/x + y %2F ü.bin", testBytes(1000, 4));
    expect((await ctl.dump(`/${B}/`)).objects.map((o) => o.path)).toEqual([`/${B}/root/o/x + y %2F ü.bin`]);
    await ctl.fault({ method: "PUT", pathPrefix: `/${B}/root/mp/`, status: 503, count: 1, query: "partNumber=1" });
    const s = await p.beginUpload("mp/f.bin");
    expect(await caught(p.uploadPart(s, 1, streamOf(testBytes(10)), 10))).toBeInstanceOf(Transient);
    await p.abortUpload(s);
    expect((await ctl.dump(`/${B}/`)).uploads).toEqual([]);
    await ctl.reset(`/${B}/`);
  });
});

describe("S3 presets", () => {
  it("cover AWS, R2, B2, Wasabi, DigitalOcean, Hetzner, IDrive e2, OVHcloud and MinIO with the right addressing and part rules", () => {
    expect(Object.keys(S3_PRESETS).sort()).toEqual([
      "aws",
      "b2",
      "digitalocean",
      "hetzner_s3",
      "idrive_e2",
      "minio",
      "ovh",
      "r2",
      "wasabi",
    ]);
    expect(S3_PRESETS.aws).toMatchObject({ endpoint: "https://s3.<region>.amazonaws.com", pathStyle: false, fixedPartSize: false });
    expect(S3_PRESETS.r2).toMatchObject({
      endpoint: "https://<accountid>.r2.cloudflarestorage.com",
      region: "auto",
      pathStyle: true,
      fixedPartSize: true,
    });
    expect(S3_PRESETS.b2!.endpoint).toBe("https://s3.<region>.backblazeb2.com");
    expect(S3_PRESETS.wasabi!.endpoint).toBe("https://s3.<region>.wasabisys.com");
    expect(S3_PRESETS.minio).toMatchObject({ pathStyle: true });
    expect(S3_PRESETS.digitalocean).toMatchObject({
      endpoint: "https://<region>.digitaloceanspaces.com",
      region: "us-east-1",
      pathStyle: false,
      fixedPartSize: false,
    });
    expect(S3_PRESETS.hetzner_s3).toMatchObject({
      endpoint: "https://<region>.your-objectstorage.com",
      region: "<region>",
      pathStyle: false,
      fixedPartSize: false,
    });
    expect(S3_PRESETS.idrive_e2).toMatchObject({
      endpoint: "https://s3.<region>.idrivee2.com",
      region: "<region>",
      pathStyle: true,
      fixedPartSize: false,
    });
    expect(S3_PRESETS.ovh).toMatchObject({
      endpoint: "https://s3.<region>.io.cloud.ovh.net",
      region: "<region>",
      pathStyle: false,
      fixedPartSize: false,
    });
    for (const preset of Object.values(S3_PRESETS)) {
      expect(preset.label.length).toBeGreaterThan(0);
      expect(preset.help.length).toBeGreaterThan(20);
      expect(preset.endpoint).toMatch(/^https:\/\//);
    }
  });

  it("no two S3 presets share an endpoint and region template", () => {
    const seen = Object.values(S3_PRESETS).map((p) => `${p.endpoint} ${p.region}`);
    expect(new Set(seen).size).toBe(seen.length);
  });
});
