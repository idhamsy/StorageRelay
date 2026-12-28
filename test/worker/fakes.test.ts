// The fake S3 and WebDAV servers are the oracle for every later engine test, so they get
// their own tests. Most cases drive a private instance in this isolate (createFake*().handle);
// the "over outbound fetch" blocks prove the Node-side singletons that vitest.worker.config.ts
// routes s3.fake.test / dav.fake.test to behave the same. Those blocks only use their own
// bucket / directory and scoped resets, because the singletons are shared by every test file.
import { describe, expect, it } from "vitest";
import { fromHex, hex, md5Hex } from "../fakes/common.js";
import { createFakeS3 } from "../fakes/fake-s3.js";
import { createFakeWebdav } from "../fakes/fake-webdav.js";
import { xmlElements, xmlText } from "../../src/providers/xml.js";

type Call = (path: string, init?: RequestInit) => Promise<Response>;

const S3_AUTH = {
  authorization:
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261105/auto/s3/aws4_request, SignedHeaders=host;x-amz-date, Signature=00",
};
const DAV_AUTH = { authorization: `Basic ${btoa("user:pass")}` };

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
// Decode explicitly: object bodies come back as binary/octet-stream (as on real S3/WebDAV),
// and Response.text() on a non-text Content-Type makes workerd log a corruption warning.
const dec = new TextDecoder();
const text = async (r: Response) => dec.decode(await r.arrayBuffer());

function pattern(n: number, seed = 7): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

function streamOf(u: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(u);
      c.close();
    },
  });
}

function direct(handle: (r: Request) => Promise<Response>, origin: string): Call {
  return (path, init) => handle(new Request(origin + path, init));
}

const viaFetch =
  (origin: string): Call =>
  (path, init) =>
    fetch(origin + path, init);

const json = (body: unknown): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

function utf8Compare(a: string, b: string): number {
  const x = enc.encode(a), y = enc.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return x.length - y.length;
}

async function bodyBytes(r: Response): Promise<Uint8Array> {
  return new Uint8Array(await r.arrayBuffer());
}

// ---------------------------------------------------------------------------------------------
// Fake S3
// ---------------------------------------------------------------------------------------------

function s3(call: Call) {
  const put = (key: string, body: Uint8Array | string, headers: Record<string, string> = {}) => {
    const b = typeof body === "string" ? bytes(body) : body;
    return call(key, {
      method: "PUT",
      body: b,
      headers: { ...S3_AUTH, "content-length": String(b.length), ...headers },
    });
  };
  const req = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    call(path, { method, headers: { ...S3_AUTH, ...headers }, ...(body === undefined ? {} : { body }) });
  return { put, req };
}

describe("md5Hex (the fake's S3 multipart ETag)", () => {
  it("matches the RFC 1321 test suite", () => {
    const suite: [string, string][] = [
      ["", "d41d8cd98f00b204e9800998ecf8427e"],
      ["a", "0cc175b9c0f1b6a831c399e269772661"],
      ["abc", "900150983cd24fb0d6963f7d28e17f72"],
      ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
      ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
      ["ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789", "d174ab98d277d9f5a5611c2c9f419d9f"],
      ["1234567890".repeat(8), "57edf4a22be3c955ac49da2e2107b67a"],
    ];
    for (const [input, md5] of suite) expect(md5Hex(bytes(input)), input).toBe(md5);
  });

  it("agrees with workerd's crypto.subtle MD5 across the padding boundaries (the engine uses the latter)", async () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
      const data = pattern(n, n + 1);
      const subtle = hex(new Uint8Array(await crypto.subtle.digest("MD5", data)));
      expect(md5Hex(data), String(n)).toBe(subtle);
    }
    expect(hex(fromHex("00ff10ab"))).toBe("00ff10ab");
  });
});

describe("fake S3 (direct)", () => {
  const fresh = () => {
    const f = createFakeS3();
    return { f, call: direct((r) => f.handle(r), "https://s3.fake.test"), ...s3(direct((r) => f.handle(r), "https://s3.fake.test")) };
  };

  it("PUT then GET round-trips bytes with a quoted ETag", async () => {
    const { put, req } = fresh();
    const data = pattern(5000);
    const p = await put("/b/dir/file.bin", data);
    expect(p.status).toBe(200);
    const etag = p.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    const g = await req("GET", "/b/dir/file.bin");
    expect(g.status).toBe(200);
    expect(g.headers.get("etag")).toBe(etag);
    expect(g.headers.get("content-length")).toBe("5000");
    expect(g.headers.get("last-modified")).toMatch(/GMT$/);
    expect(await bodyBytes(g)).toEqual(data);
    // Same content → same ETag; different content → different ETag.
    expect((await put("/b/other", data)).headers.get("etag")).toBe(etag);
    expect((await put("/b/other", pattern(5000, 9))).headers.get("etag")).not.toBe(etag);
  });

  it("requires a SigV4 Authorization header", async () => {
    const { call } = fresh();
    const r = await call("/b/k");
    expect(r.status).toBe(403);
    expect(xmlText(await text(r), "Code")).toBe("AccessDenied");
  });

  it("PUT requires Content-Length", async () => {
    const { f } = fresh();
    const r = await f.handle(
      new Request("https://s3.fake.test/b/k", { method: "PUT", body: streamOf(bytes("abc")), headers: S3_AUTH }),
    );
    expect(r.status).toBe(411);
    expect(xmlText(await text(r), "Code")).toBe("MissingContentLength");
  });

  it("verifies x-amz-content-sha256 when it is a hex digest", async () => {
    const { put } = fresh();
    const bad = await put("/b/k", "abc", { "x-amz-content-sha256": "0".repeat(64) });
    expect(bad.status).toBe(400);
    expect(xmlText(await text(bad), "Code")).toBe("XAmzContentSHA256Mismatch");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes("abc")));
    const hexd = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect((await put("/b/k", "abc", { "x-amz-content-sha256": hexd })).status).toBe(200);
    expect((await put("/b/k", "abc", { "x-amz-content-sha256": "UNSIGNED-PAYLOAD" })).status).toBe(200);
  });

  it("GET and HEAD of a missing key → 404 NoSuchKey", async () => {
    const { req } = fresh();
    const g = await req("GET", "/b/missing");
    expect(g.status).toBe(404);
    expect(xmlText(await text(g), "Code")).toBe("NoSuchKey");
    const h = await req("HEAD", "/b/missing");
    expect(h.status).toBe(404);
  });

  it("HEAD returns size, ETag and Last-Modified without a body", async () => {
    const { put, req } = fresh();
    const etag = (await put("/b/k", "hello")).headers.get("etag");
    const h = await req("HEAD", "/b/k");
    expect(h.status).toBe(200);
    expect(h.headers.get("content-length")).toBe("5");
    expect(h.headers.get("etag")).toBe(etag);
    expect((await h.arrayBuffer()).byteLength).toBe(0);
  });

  it("serves Range requests: closed, open-ended, suffix, clamped and unsatisfiable", async () => {
    const { put, req } = fresh();
    const data = pattern(2000);
    await put("/b/r", data);
    const r1 = await req("GET", "/b/r", { range: "bytes=5-999" });
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe("bytes 5-999/2000");
    expect(r1.headers.get("content-length")).toBe("995");
    expect(await bodyBytes(r1)).toEqual(data.slice(5, 1000));
    const r2 = await req("GET", "/b/r", { range: "bytes=1990-" });
    expect(await bodyBytes(r2)).toEqual(data.slice(1990));
    const r3 = await req("GET", "/b/r", { range: "bytes=-10" });
    expect(r3.headers.get("content-range")).toBe("bytes 1990-1999/2000");
    expect(await bodyBytes(r3)).toEqual(data.slice(1990));
    const r4 = await req("GET", "/b/r", { range: "bytes=1500-999999" });
    expect(r4.headers.get("content-range")).toBe("bytes 1500-1999/2000");
    const r5 = await req("GET", "/b/r", { range: "bytes=2000-2001" });
    expect(r5.status).toBe(416);
    expect(r5.headers.get("content-range")).toBe("bytes */2000");
  });

  it("honours If-Match on GET", async () => {
    const { put, req } = fresh();
    const etag = (await put("/b/k", "v1")).headers.get("etag")!;
    expect((await req("GET", "/b/k", { "if-match": etag })).status).toBe(200);
    await put("/b/k", "v2");
    const r = await req("GET", "/b/k", { "if-match": etag });
    expect(r.status).toBe(412);
    expect(xmlText(await text(r), "Code")).toBe("PreconditionFailed");
  });

  it("DELETE is 204 whether or not the key exists", async () => {
    const { put, req } = fresh();
    await put("/b/k", "x");
    expect((await req("DELETE", "/b/k")).status).toBe(204);
    expect((await req("GET", "/b/k")).status).toBe(404);
    expect((await req("DELETE", "/b/k")).status).toBe(204);
  });

  it("CopyObject copies bytes and ETag; missing source → 404", async () => {
    const { put, req } = fresh();
    const etag = (await put("/b/src%20file%2B1.txt", "copy me")).headers.get("etag");
    const c = await req("PUT", "/b/dst", { "x-amz-copy-source": "/b/src%20file%2B1.txt", "content-length": "0" });
    expect(c.status).toBe(200);
    const body = await text(c);
    expect(xmlText(body, "ETag")).toBe(etag);
    expect(await text(await req("GET", "/b/dst"))).toBe("copy me");
    const miss = await req("PUT", "/b/dst2", { "x-amz-copy-source": "b/nope", "content-length": "0" });
    expect(miss.status).toBe(404);
  });

  it("fake S3: UploadPartCopy with a range stores exactly those bytes; a source over maxCopyBytes or a self-copy is refused by CopyObject", async () => {
    const f = createFakeS3({ maxCopyBytes: 10, minPartSize: 1, fixedPartSize: false });
    const call = direct((r) => f.handle(r), "https://s3.fake.test");
    const { put, req } = s3(call);
    const data = pattern(100, 3);
    const etag = (await put("/b/src", data)).headers.get("etag")!;
    const copy = (path: string, headers: Record<string, string> = {}, source = "/b/src") =>
      req("PUT", path, { "x-amz-copy-source": source, "content-length": "0", ...headers });

    // CopyObject: a source over maxCopyBytes, and a copy onto its own key, are refused.
    const big = await copy("/b/dst");
    expect(big.status).toBe(400);
    expect(xmlText(await text(big), "Code")).toBe("InvalidRequest");
    expect((await req("GET", "/b/dst")).status).toBe(404);
    await put("/b/small", "tiny");
    const self = await copy("/b/small", {}, "/b/small");
    expect(self.status).toBe(400);
    expect(xmlText(await text(self), "Code")).toBe("InvalidRequest");
    expect((await copy("/b/small2", {}, "/b/small")).status).toBe(200);
    expect(await text(await req("GET", "/b/small2"))).toBe("tiny");

    // UploadPartCopy: a range, the whole object, the last byte.
    const id = xmlText(await text(await req("POST", "/b/joined?uploads")), "UploadId")!;
    const part = (n: number, uploadId = id) => `/b/joined?partNumber=${n}&uploadId=${encodeURIComponent(uploadId)}`;
    const p1 = await copy(part(1), { "x-amz-copy-source-range": "bytes=10-39" });
    expect(p1.status).toBe(200);
    const r1 = await text(p1);
    expect(xmlElements(r1, "CopyPartResult")).toHaveLength(1);
    expect(xmlText(r1, "LastModified")).toMatch(/Z$/);
    const e1 = xmlText(r1, "ETag")!;
    expect(e1).toMatch(/^"[0-9a-f]{32}"$/);
    const e2 = xmlText(await text(await copy(part(2))), "ETag")!;
    const p3 = await copy(part(3), { "x-amz-copy-source-range": "bytes=99-99", "x-amz-copy-source-if-match": etag });
    expect(p3.status).toBe(200);
    const e3 = xmlText(await text(p3), "ETag")!;
    const dump = await (await f.handle(new Request("https://s3.fake.test/__dump"))).json<any>();
    expect(dump.uploads[0].parts.map((x: { size: number }) => x.size)).toEqual([30, 100, 1]);

    // Ranges outside the object or malformed → 400 InvalidArgument; a stale If-Match → 412.
    for (const range of ["bytes=90-100", "bytes=50-40", "bytes=0-", "0-9"]) {
      const r = await copy(part(4), { "x-amz-copy-source-range": range });
      expect(r.status, range).toBe(400);
      expect(xmlText(await text(r), "Code")).toBe("InvalidArgument");
    }
    expect((await copy(part(4), { "x-amz-copy-source-if-match": `"${"0".repeat(32)}"` })).status).toBe(412);
    // A missing source, a missing upload; /__fault applies like any PUT.
    expect((await copy(part(4), {}, "/b/nope")).status).toBe(404);
    const noUpload = await copy(part(4, "nope"));
    expect(noUpload.status).toBe(404);
    expect(xmlText(await text(noUpload), "Code")).toBe("NoSuchUpload");
    await call("/__fault", json({ method: "PUT", pathPrefix: "/b/joined", status: 503, count: 1 }));
    expect((await copy(part(4))).status).toBe(503);

    const body =
      "<CompleteMultipartUpload>" +
      [e1, e2, e3].map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join("") +
      "</CompleteMultipartUpload>";
    expect((await req("POST", `/b/joined?uploadId=${encodeURIComponent(id)}`, {}, body)).status).toBe(200);
    const joined = new Uint8Array(131);
    joined.set(data.subarray(10, 40), 0);
    joined.set(data, 30);
    joined.set(data.subarray(99), 130);
    expect(await bodyBytes(await req("GET", "/b/joined"))).toEqual(joined);
  });

  it("keys with spaces, %, #, ?, +, and unicode round-trip through the path", async () => {
    const { put, req } = fresh();
    const key = "d/a b%c#d?e+f ünï 🚀.txt";
    const path = `/b/${key.split("/").map(encodeURIComponent).join("/")}`;
    expect((await put(path, "x")).status).toBe(200);
    expect(await text(await req("GET", path))).toBe("x");
    const list = await text(await req("GET", "/b?list-type=2&prefix=d%2F"));
    expect(xmlText(xmlElements(list, "Contents")[0]!, "Key")).toBe(key);
  });

  describe("ListObjectsV2", () => {
    async function seed() {
      const ctx = fresh();
      // 7 files at the top of "p/", 3 "directories" with 2 files each, 1 key outside the prefix.
      for (let i = 0; i < 7; i++) await ctx.put(`/b/p/f${i}`, String(i));
      for (const d of ["d0", "d1", "d2"]) {
        await ctx.put(`/b/p/${d}/x`, "x");
        await ctx.put(`/b/p/${d}/y`, "y");
      }
      await ctx.put("/b/q", "q");
      return ctx;
    }

    async function listAll(req: ReturnType<typeof s3>["req"], query: string) {
      const keys: string[] = [];
      const prefixes: string[] = [];
      let token: string | null = null;
      let pages = 0;
      do {
        const q: string = query + (token ? `&continuation-token=${encodeURIComponent(token)}` : "");
        const r = await req("GET", `/b?list-type=2&${q}`);
        expect(r.status).toBe(200);
        const xml = await text(r);
        const kc = Number(xmlText(xml, "KeyCount"));
        const ks = xmlElements(xml, "Contents").map((c) => xmlText(c, "Key")!);
        const ps = xmlElements(xml, "CommonPrefixes").map((c) => xmlText(c, "Prefix")!);
        expect(kc).toBe(ks.length + ps.length);
        keys.push(...ks);
        prefixes.push(...ps);
        token = xmlText(xml, "IsTruncated") === "true" ? xmlText(xml, "NextContinuationToken") : null;
        pages++;
      } while (token);
      return { keys, prefixes, pages };
    }

    it("lists one level with delimiter=/ and rolls up common prefixes", async () => {
      const { req } = await seed();
      const { keys, prefixes, pages } = await listAll(req, "prefix=p%2F&delimiter=%2F");
      expect(keys).toEqual(["p/f0", "p/f1", "p/f2", "p/f3", "p/f4", "p/f5", "p/f6"]);
      expect(prefixes).toEqual(["p/d0/", "p/d1/", "p/d2/"]);
      expect(pages).toBe(1);
    });

    it("pages with max-keys, counting each common prefix once, with no duplicates", async () => {
      const { req } = await seed();
      const { keys, prefixes, pages } = await listAll(req, "prefix=p%2F&delimiter=%2F&max-keys=2");
      expect(keys).toHaveLength(7);
      expect(prefixes).toEqual(["p/d0/", "p/d1/", "p/d2/"]);
      expect(pages).toBe(5); // 10 items, 2 per page
    });

    it("lists recursively without a delimiter, sorted by UTF-8 bytes", async () => {
      const { req, put } = await seed();
      await put("/b/p/\uFF21", "fullwidth A"); // U+FF21 sorts before U+1F680 in UTF-8
      await put(`/b/p/${encodeURIComponent("🚀")}`, "rocket");
      const { keys } = await listAll(req, "prefix=p%2F&max-keys=3");
      expect(keys).toHaveLength(15);
      expect(keys.slice(-2)).toEqual(["p/\uFF21", "p/🚀"]);
      expect(keys).toEqual([...keys].sort(utf8Compare));
    });

    it("defaults max-keys to 1000 and caps it there", async () => {
      const { put, req } = fresh();
      await Promise.all(Array.from({ length: 1003 }, (_, i) => put(`/b/k${String(i).padStart(4, "0")}`, "")));
      const xml = await text(await req("GET", "/b?list-type=2&max-keys=5000"));
      expect(xmlText(xml, "KeyCount")).toBe("1000");
      expect(xmlText(xml, "MaxKeys")).toBe("1000");
      expect(xmlText(xml, "IsTruncated")).toBe("true");
    });

    it("emits ETags entity-quoted like S3 and LastModified as ISO-8601", async () => {
      const { put, req } = fresh();
      await put("/b/k", "abc");
      const raw = await text(await req("GET", "/b?list-type=2"));
      expect(raw).toContain("<ETag>&quot;");
      expect(xmlText(raw, "LastModified")).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      expect(xmlText(raw, "Size")).toBe("3");
    });

    it("url-encodes keys when encoding-type=url (space as +)", async () => {
      const { put, req } = fresh();
      await put(`/b/${encodeURIComponent("a b+c&ü")}`, "x");
      const xml = await text(await req("GET", "/b?list-type=2&encoding-type=url"));
      expect(xmlText(xml, "EncodingType")).toBe("url");
      const key = xmlText(xml, "Key")!;
      expect(decodeURIComponent(key.replace(/\+/g, "%20"))).toBe("a b+c&ü");
    });
  });

  describe("multipart", () => {
    const MiB = 1024 * 1024;

    async function create(req: ReturnType<typeof s3>["req"], key: string) {
      const r = await req("POST", `${key}?uploads`);
      expect(r.status).toBe(200);
      return xmlText(await text(r), "UploadId")!;
    }
    function part(req: ReturnType<typeof s3>["req"], key: string, id: string, n: number, data: Uint8Array) {
      return req("PUT", `${key}?partNumber=${n}&uploadId=${encodeURIComponent(id)}`, { "content-length": String(data.length) }, data);
    }
    function complete(req: ReturnType<typeof s3>["req"], key: string, id: string, parts: { n: number; etag: string }[]) {
      const body =
        "<CompleteMultipartUpload>" +
        parts.map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag></Part>`).join("") +
        "</CompleteMultipartUpload>";
      return req("POST", `${key}?uploadId=${encodeURIComponent(id)}`, {}, body);
    }

    it("creates, uploads three parts, completes, and serves the joined object", async () => {
      const { req, f } = fresh();
      const a = pattern(5 * MiB, 1), b = pattern(5 * MiB, 2), c = pattern(1234, 3);
      const id = await create(req, "/b/big");
      const etags: string[] = [];
      for (const [i, d] of [a, b, c].entries()) {
        const r = await part(req, "/b/big", id, i + 1, d);
        expect(r.status).toBe(200);
        etags.push(r.headers.get("etag")!);
      }
      const dump = await (await f.handle(new Request("https://s3.fake.test/__dump"))).json<any>();
      expect(dump.uploads).toHaveLength(1);
      expect(dump.uploads[0].parts).toHaveLength(3);
      expect((await req("GET", "/b/big")).status).toBe(404); // not visible until completed
      const done = await complete(req, "/b/big", id, etags.map((etag, i) => ({ n: i + 1, etag })));
      expect(done.status).toBe(200);
      const etag = xmlText(await text(done), "ETag")!;
      expect(etag).toMatch(/^"[0-9a-f]{32}-3"$/);
      const g = await req("GET", "/b/big");
      expect(g.headers.get("etag")).toBe(etag);
      const got = await bodyBytes(g);
      expect(got.length).toBe(10 * MiB + 1234);
      expect(got.subarray(5 * MiB, 5 * MiB + 100)).toEqual(b.subarray(0, 100));
      expect(got.subarray(10 * MiB)).toEqual(c);
      const after = await (await f.handle(new Request("https://s3.fake.test/__dump"))).json<any>();
      expect(after.uploads).toEqual([]);
    });

    it("rejects parts below the 5 MiB minimum (except the last) with EntityTooSmall", async () => {
      const { req } = fresh();
      const id = await create(req, "/b/small");
      const e1 = (await part(req, "/b/small", id, 1, pattern(100))).headers.get("etag")!;
      const e2 = (await part(req, "/b/small", id, 2, pattern(100))).headers.get("etag")!;
      const r = await complete(req, "/b/small", id, [{ n: 1, etag: e1 }, { n: 2, etag: e2 }]);
      expect(r.status).toBe(400);
      expect(xmlText(await text(r), "Code")).toBe("EntityTooSmall");
      // A single small part is fine (it is the last part).
      const ok = await complete(req, "/b/small", id, [{ n: 1, etag: e1 }]);
      expect(ok.status).toBe(200);
    });

    it("enforces equal part sizes (R2 rule) unless configured otherwise", async () => {
      const strict = createFakeS3({ minPartSize: 10 });
      const loose = createFakeS3({ minPartSize: 10, fixedPartSize: false });
      for (const [f, expected] of [[strict, 400], [loose, 200]] as const) {
        const { req } = s3(direct((r) => f.handle(r), "https://s3.fake.test"));
        const id = await create(req, "/b/k");
        const e1 = (await part(req, "/b/k", id, 1, pattern(20))).headers.get("etag")!;
        const e2 = (await part(req, "/b/k", id, 2, pattern(30))).headers.get("etag")!;
        const e3 = (await part(req, "/b/k", id, 3, pattern(5))).headers.get("etag")!;
        const r = await complete(req, "/b/k", id, [{ n: 1, etag: e1 }, { n: 2, etag: e2 }, { n: 3, etag: e3 }]);
        expect(r.status).toBe(expected);
      }
    });

    it("rejects a wrong ETag (InvalidPart), out-of-order parts and unknown upload ids", async () => {
      const f = createFakeS3({ minPartSize: 1 });
      const { req } = s3(direct((r) => f.handle(r), "https://s3.fake.test"));
      const id = await create(req, "/b/k");
      const e1 = (await part(req, "/b/k", id, 1, pattern(10, 1))).headers.get("etag")!;
      const e2 = (await part(req, "/b/k", id, 2, pattern(10, 2))).headers.get("etag")!;
      const wrong = await complete(req, "/b/k", id, [{ n: 1, etag: e2 }, { n: 2, etag: e2 }]);
      expect(xmlText(await text(wrong), "Code")).toBe("InvalidPart");
      const order = await complete(req, "/b/k", id, [{ n: 2, etag: e2 }, { n: 1, etag: e1 }]);
      expect(xmlText(await text(order), "Code")).toBe("InvalidPartOrder");
      const missing = await part(req, "/b/k", "no-such-upload", 1, pattern(10));
      expect(missing.status).toBe(404);
      expect(xmlText(await text(missing), "Code")).toBe("NoSuchUpload");
      // Re-uploading a part number replaces it.
      const e1b = (await part(req, "/b/k", id, 1, pattern(10, 9))).headers.get("etag")!;
      const ok = await complete(req, "/b/k", id, [{ n: 1, etag: e1b }, { n: 2, etag: e2 }]);
      expect(ok.status).toBe(200);
      expect((await bodyBytes(await req("GET", "/b/k"))).subarray(0, 10)).toEqual(pattern(10, 9));
    });

    it("abort removes the upload; ListMultipartUploads shows in-progress uploads", async () => {
      const { req, f } = fresh();
      const id1 = await create(req, "/b/one");
      const id2 = await create(req, "/b/two");
      await part(req, "/b/one", id1, 1, pattern(10));
      const list = await text(await req("GET", "/b?uploads"));
      const ups = xmlElements(list, "Upload").map((u) => [xmlText(u, "Key"), xmlText(u, "UploadId")]);
      expect(ups).toEqual([["one", id1], ["two", id2]]);
      expect((await req("DELETE", `/b/one?uploadId=${encodeURIComponent(id1)}`)).status).toBe(204);
      expect((await req("DELETE", `/b/one?uploadId=${encodeURIComponent(id1)}`)).status).toBe(404);
      const dump = await (await f.handle(new Request("https://s3.fake.test/__dump"))).json<any>();
      expect(dump.uploads.map((u: any) => u.uploadId)).toEqual([id2]);
    });
  });

  describe("control endpoints", () => {
    it("/__fault injects exactly count failures, with Retry-After, then recovers", async () => {
      const { put, req, call } = fresh();
      await put("/b/k", "v");
      const fr = await call("/__fault", json({ method: "GET", pathPrefix: "/b/k", status: 503, count: 2, retryAfter: 1 }));
      expect(fr.status).toBe(204);
      const a = await req("GET", "/b/k");
      expect(a.status).toBe(503);
      expect(a.headers.get("retry-after")).toBe("1");
      expect(xmlText(await text(a), "Code")).toBe("SlowDown");
      expect((await req("GET", "/b/k")).status).toBe(503);
      expect((await req("GET", "/b/k")).status).toBe(200);
      expect((await req("GET", "/b/k")).status).toBe(200);
    });

    it("/__fault matches method and path prefix (and an optional query substring)", async () => {
      const { put, req, call } = fresh();
      await put("/b/k", "v");
      await call("/__fault", json({ method: "PUT", pathPrefix: "/b/", status: 500, count: 1, query: "partNumber=2" }));
      await call("/__fault", json({ method: "HEAD", pathPrefix: "/other/", status: 500, count: 1 }));
      expect((await req("HEAD", "/b/k")).status).toBe(200);
      expect((await put("/b/k", "w")).status).toBe(200); // no partNumber=2 in the query
      const id = xmlText(await text(await req("POST", "/b/k?uploads")), "UploadId")!;
      const p = await req("PUT", `/b/k?partNumber=2&uploadId=${encodeURIComponent(id)}`, { "content-length": "1" }, "x");
      expect(p.status).toBe(500);
    });

    it("/__fault status 200 on GET ignores Range", async () => {
      const { put, req, call } = fresh();
      await put("/b/k", "0123456789");
      await call("/__fault", json({ method: "GET", pathPrefix: "/b/k", status: 200, count: 1 }));
      const r = await req("GET", "/b/k", { range: "bytes=2-4" });
      expect(r.status).toBe(200);
      expect(await text(r)).toBe("0123456789");
      expect(await text(await req("GET", "/b/k", { range: "bytes=2-4" }))).toBe("234");
    });

    it("/__fault status 200 on a non-GET answers 200 with an S3 <Error> body and no effect", async () => {
      const f = createFakeS3({ minPartSize: 1 });
      const { req } = s3(direct((r) => f.handle(r), "https://s3.fake.test"));
      const call = direct((r) => f.handle(r), "https://s3.fake.test");
      const id = xmlText(await text(await req("POST", "/b/k?uploads")), "UploadId")!;
      const e = (await req("PUT", `/b/k?partNumber=1&uploadId=${encodeURIComponent(id)}`, { "content-length": "1" }, "x")).headers.get("etag");
      await call("/__fault", json({ method: "POST", pathPrefix: "/b/k", status: 200, count: 1 }));
      const body = `<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>${e}</ETag></Part></CompleteMultipartUpload>`;
      const r = await req("POST", `/b/k?uploadId=${encodeURIComponent(id)}`, {}, body);
      expect(r.status).toBe(200);
      expect(xmlText(await text(r), "Code")).toBe("InternalError");
      expect((await req("GET", "/b/k")).status).toBe(404);
      expect((await req("POST", `/b/k?uploadId=${encodeURIComponent(id)}`, {}, body)).status).toBe(200);
      expect(await text(await req("GET", "/b/k"))).toBe("x");
    });

    it("/__fault status 0 makes the request fail like a network error", async () => {
      const { put, req, call } = fresh();
      await put("/b/k", "v");
      await call("/__fault", json({ method: "GET", pathPrefix: "/b/k", status: 0, count: 1 }));
      await expect(req("GET", "/b/k")).rejects.toBeInstanceOf(TypeError);
      expect((await req("GET", "/b/k")).status).toBe(200);
    });

    it("/__mutate replaces content and changes ETag and Last-Modified; also creates", async () => {
      const { put, req, call } = fresh();
      const before = await put("/b/k", "old");
      const lm = Date.parse((await req("HEAD", "/b/k")).headers.get("last-modified")!);
      const m = await call("/__mutate", json({ path: "/b/k", bytes: b64(bytes("new!")) }));
      expect(m.status).toBe(204);
      const g = await req("GET", "/b/k");
      expect(await text(g)).toBe("new!");
      expect(g.headers.get("etag")).not.toBe(before.headers.get("etag"));
      expect(Date.parse(g.headers.get("last-modified")!)).toBeGreaterThan(lm);
      await call("/__mutate", json({ path: "/b/seeded/one", bytes: b64(bytes("1")) }));
      expect(await text(await req("GET", "/b/seeded/one"))).toBe("1");
    });

    it("/__dump lists objects and uploads; ?prefix= scopes it", async () => {
      const { put, req, call } = fresh();
      await put("/b/a/1", "one");
      await put("/c/2", "two");
      const id = xmlText(await text(await req("POST", "/b/a/up?uploads")), "UploadId");
      const all = await (await call("/__dump")).json<any>();
      expect(all.objects.map((o: any) => o.path)).toEqual(["/b/a/1", "/c/2"]);
      expect(all.objects[0]).toMatchObject({ path: "/b/a/1", size: 3, etag: expect.stringMatching(/^"/) });
      expect(all.uploads).toEqual([{ path: "/b/a/up", uploadId: id, parts: [], initiated: expect.any(Number) }]);
      const scoped = await (await call("/__dump?prefix=/c/")).json<any>();
      expect(scoped.objects.map((o: any) => o.path)).toEqual(["/c/2"]);
      expect(scoped.uploads).toEqual([]);
    });

    it("/__reset empties state and faults; with pathPrefix it only clears that subtree", async () => {
      const { f, put, req, call } = fresh();
      await put("/b/1", "1");
      await put("/c/2", "2");
      await req("POST", "/b/up?uploads");
      await call("/__reset", json({ pathPrefix: "/b/" }));
      let dump = await (await call("/__dump")).json<any>();
      expect(dump.objects.map((o: any) => o.path)).toEqual(["/c/2"]);
      expect(dump.uploads).toEqual([]);
      await call("/__fault", json({ method: "GET", pathPrefix: "/", status: 500, count: 5 }));
      expect((await call("/__reset", { method: "POST" })).status).toBe(204);
      dump = await (await call("/__dump")).json<any>();
      expect(dump).toEqual({ objects: [], uploads: [] });
      expect((await req("GET", "/c/2")).status).toBe(404); // fault cleared, object gone
      await put("/b/x", "x");
      f.reset();
      expect((await req("GET", "/b/x")).status).toBe(404);
    });
  });
});

describe("fake S3 over outbound fetch (shared Node singleton)", () => {
  const call = viaFetch("https://s3.fake.test");
  const { put, req } = s3(call);
  const B = "/fakes-test-s3";

  it("PUT, GET with Range, HEAD, fault, dump and scoped reset", async () => {
    await call("/__reset", json({ pathPrefix: `${B}/` }));
    const data = pattern(4096);
    expect((await put(`${B}/x y.bin`.replaceAll(" ", "%20"), data)).status).toBe(200);
    const r = await req("GET", `${B}/x%20y.bin`, { range: "bytes=5-999" });
    expect(r.status).toBe(206);
    expect(await bodyBytes(r)).toEqual(data.slice(5, 1000));
    const h = await req("HEAD", `${B}/x%20y.bin`);
    expect(h.headers.get("content-length")).toBe("4096");
    await call("/__fault", json({ method: "GET", pathPrefix: `${B}/`, status: 429, count: 1, retryAfter: 2 }));
    const f = await req("GET", `${B}/x%20y.bin`);
    expect(f.status).toBe(429);
    expect(f.headers.get("retry-after")).toBe("2");
    expect((await req("GET", `${B}/x%20y.bin`)).status).toBe(200);
    const dump = await (await call(`/__dump?prefix=${B}/`)).json<any>();
    expect(dump.objects.map((o: any) => o.path)).toEqual([`${B}/x y.bin`]);
    await call("/__reset", json({ pathPrefix: `${B}/` }));
    expect((await req("GET", `${B}/x%20y.bin`)).status).toBe(404);
  });

  it("percent-encoded odd names survive the workerd → Node hop", async () => {
    await call("/__reset", json({ pathPrefix: `${B}/` }));
    const key = "odd/a b%c#d?e+f ünï 🚀.txt";
    const path = `${B}/${key.split("/").map(encodeURIComponent).join("/")}`;
    expect((await put(path, "odd")).status).toBe(200);
    expect(await text(await req("GET", path))).toBe("odd");
    const xml = await text(await req("GET", `${B}?list-type=2&prefix=odd%2F`));
    expect(xmlText(xml, "Key")).toBe(key);
    await call("/__reset", json({ pathPrefix: `${B}/` }));
  });
});

// ---------------------------------------------------------------------------------------------
// Fake WebDAV
// ---------------------------------------------------------------------------------------------

function dav(call: Call) {
  const req = (method: string, path: string, headers: Record<string, string> = {}, body?: BodyInit) =>
    call(path, { method, headers: { ...DAV_AUTH, ...headers }, ...(body === undefined ? {} : { body }) });
  const put = (path: string, body: Uint8Array | string) => {
    const b = typeof body === "string" ? bytes(body) : body;
    return req("PUT", path, { "content-length": String(b.length) }, b);
  };
  const propfind = async (path: string, depth: "0" | "1") => {
    const r = await req("PROPFIND", path, { depth });
    const xml = r.status === 207 ? await r.text() : "";
    return {
      status: r.status,
      contentType: r.headers.get("content-type"),
      xml,
      entries: xmlElements(xml, "response").map((resp) => {
        // Props come from the 200 propstat only; collections also carry a 404 propstat.
        const ok = xmlElements(resp, "propstat").find((ps) => / 200 /.test(xmlText(ps, "status") ?? "")) ?? "";
        return {
          href: xmlText(resp, "href")!,
          isDir: xmlElements(ok, "collection").length > 0,
          size: xmlText(ok, "getcontentlength"),
          etag: xmlText(ok, "getetag"),
          lastModified: xmlText(ok, "getlastmodified"),
        };
      }),
    };
  };
  return { req, put, propfind };
}

describe("fake WebDAV (direct)", () => {
  const fresh = () => {
    const f = createFakeWebdav();
    const call = direct((r) => f.handle(r), "https://dav.fake.test");
    return { f, call, ...dav(call) };
  };

  it("PUT then GET round-trips bytes; PUT is 201 new, 204 replace", async () => {
    const { put, req } = fresh();
    const data = pattern(3000);
    expect((await put("/dav/f.bin", data)).status).toBe(201);
    expect((await put("/dav/f.bin", data)).status).toBe(204);
    const g = await req("GET", "/dav/f.bin");
    expect(g.status).toBe(200);
    expect(g.headers.get("content-length")).toBe("3000");
    expect(g.headers.get("etag")).toMatch(/^"[0-9a-f]+"$/);
    expect(await bodyBytes(g)).toEqual(data);
  });

  it("requires basic auth user:pass", async () => {
    const { call } = fresh();
    const none = await call("/dav/", { method: "PROPFIND", headers: { depth: "0" } });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toMatch(/^Basic /);
    const wrong = await call("/dav/", { method: "PROPFIND", headers: { depth: "0", authorization: `Basic ${btoa("user:nope")}` } });
    expect(wrong.status).toBe(401);
  });

  it("serves only under /dav/", async () => {
    const { req } = fresh();
    expect((await req("GET", "/other/x")).status).toBe(404);
  });

  it("PUT requires Content-Length and an existing parent collection", async () => {
    const { f, put } = fresh();
    const r = await f.handle(
      new Request("https://dav.fake.test/dav/x", { method: "PUT", body: streamOf(bytes("abc")), headers: DAV_AUTH }),
    );
    expect(r.status).toBe(411);
    expect((await put("/dav/no/parent.txt", "x")).status).toBe(409);
  });

  it("MKCOL: 201, 405 if it exists, 409 if the parent is missing", async () => {
    const { req, put } = fresh();
    expect((await req("MKCOL", "/dav/a")).status).toBe(201);
    expect((await req("MKCOL", "/dav/a/")).status).toBe(405);
    expect((await req("MKCOL", "/dav/x/y")).status).toBe(409);
    await put("/dav/file", "f");
    expect((await req("MKCOL", "/dav/file")).status).toBe(405);
    expect((await req("MKCOL", "/dav/a/b")).status).toBe(201);
  });

  it("PROPFIND Depth 0 and 1 return a d:-prefixed multistatus", async () => {
    const { req, put, propfind } = fresh();
    await req("MKCOL", "/dav/docs");
    await req("MKCOL", "/dav/docs/sub");
    await put("/dav/docs/a.txt", "hello");
    await put("/dav/docs/sub/deep.txt", "deep");
    const d0 = await propfind("/dav/docs", "0");
    expect(d0.status).toBe(207);
    expect(d0.contentType).toMatch(/xml/);
    expect(d0.xml).toContain('<d:multistatus xmlns:d="DAV:"');
    expect(d0.entries).toEqual([
      { href: "/dav/docs/", isDir: true, size: null, etag: null, lastModified: expect.stringMatching(/GMT$/) },
    ]);
    const d1 = await propfind("/dav/docs/", "1");
    expect(d1.entries.map((e) => [e.href, e.isDir, e.size])).toEqual([
      ["/dav/docs/", true, null],
      ["/dav/docs/a.txt", false, "5"],
      ["/dav/docs/sub/", true, null],
    ]);
    expect(d1.entries[1]!.etag).toMatch(/^"/);
    const file = await propfind("/dav/docs/a.txt", "1");
    expect(file.entries.map((e) => e.href)).toEqual(["/dav/docs/a.txt"]);
    expect((await propfind("/dav/missing", "0")).status).toBe(404);
    const root = await propfind("/dav/", "1");
    expect(root.entries.map((e) => e.href)).toEqual(["/dav/", "/dav/docs/"]);
  });

  it("PROPFIND refuses Depth infinity", async () => {
    const { req } = fresh();
    expect((await req("PROPFIND", "/dav/", { depth: "infinity" })).status).toBe(403);
  });

  it("names with spaces, %, #, ?, + and unicode round-trip; hrefs are percent-encoded", async () => {
    const { req, put, propfind } = fresh();
    const name = "a b%c#d?e+f ünï 🚀.txt";
    await req("MKCOL", "/dav/n");
    expect((await put(`/dav/n/${encodeURIComponent(name)}`, "x")).status).toBe(201);
    const list = await propfind("/dav/n", "1");
    const href = list.entries[1]!.href;
    expect(href).toBe(`/dav/n/${encodeURIComponent(name)}`);
    expect(decodeURIComponent(href.split("/").pop()!)).toBe(name);
    expect(await text(await req("GET", href))).toBe("x");
  });

  it("GET supports Range; a 200 fault simulates a server that ignores Range", async () => {
    const { req, put, call } = fresh();
    const data = pattern(2000);
    await put("/dav/r", data);
    const r = await req("GET", "/dav/r", { range: "bytes=5-999" });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 5-999/2000");
    expect(await bodyBytes(r)).toEqual(data.slice(5, 1000));
    expect((await req("GET", "/dav/r", { range: "bytes=2000-" })).status).toBe(416);
    await call("/__fault", json({ method: "GET", pathPrefix: "/dav/r", status: 200, count: 1 }));
    const full = await req("GET", "/dav/r", { range: "bytes=5-999" });
    expect(full.status).toBe(200);
    expect(full.headers.get("content-range")).toBeNull();
    expect(await bodyBytes(full)).toEqual(data);
  });

  it("GET of a missing file → 404; of a collection → 405", async () => {
    const { req } = fresh();
    expect((await req("GET", "/dav/nope")).status).toBe(404);
    await req("MKCOL", "/dav/d");
    expect((await req("GET", "/dav/d/")).status).toBe(405);
  });

  it("MOVE renames files and directories, honouring Overwrite", async () => {
    const { req, put, propfind } = fresh();
    await put("/dav/a", "A");
    await put("/dav/b", "B");
    const dest = (p: string, overwrite?: "T" | "F") => ({
      destination: `https://dav.fake.test${p}`,
      ...(overwrite ? { overwrite } : {}),
    });
    expect((await req("MOVE", "/dav/a", dest("/dav/b", "F"))).status).toBe(412);
    expect((await req("MOVE", "/dav/a", dest("/dav/b"))).status).toBe(204); // Overwrite defaults to T
    expect(await text(await req("GET", "/dav/b"))).toBe("A");
    expect((await req("GET", "/dav/a")).status).toBe(404);
    expect((await req("MOVE", "/dav/b", dest("/dav/c", "T"))).status).toBe(201);
    expect((await req("MOVE", "/dav/missing", dest("/dav/x"))).status).toBe(404);
    expect((await req("MOVE", "/dav/c", dest("/dav/no/parent"))).status).toBe(409);
    // Destination must be an absolute URI (RFC 4918); a bare path is a 400.
    expect((await req("MOVE", "/dav/c", { destination: "/dav/e" })).status).toBe(400);
    expect((await req("MOVE", "/dav/c", { destination: "https://elsewhere.test/dav/e" })).status).toBe(502);
    // Directories move with their contents.
    await req("MKCOL", "/dav/d1");
    await req("MKCOL", "/dav/d1/inner");
    await put("/dav/d1/inner/f", "F");
    expect((await req("MOVE", "/dav/d1/", dest("/dav/d2/"))).status).toBe(201);
    expect(await text(await req("GET", "/dav/d2/inner/f"))).toBe("F");
    expect((await propfind("/dav/d1", "0")).status).toBe(404);
    expect((await req("MOVE", "/dav/d2", dest("/dav/d2/inner/x"))).status).toBe(409);
  });

  it("DELETE removes files and whole collections; missing → 404", async () => {
    const { req, put, call } = fresh();
    await req("MKCOL", "/dav/t");
    await put("/dav/t/f", "x");
    expect((await req("DELETE", "/dav/t/f")).status).toBe(204);
    expect((await req("DELETE", "/dav/t/f")).status).toBe(404);
    await put("/dav/t/g", "y");
    expect((await req("DELETE", "/dav/t/")).status).toBe(204);
    const dump = await (await call("/__dump")).json<any>();
    expect(dump.objects).toEqual([]);
  });

  it("/__fault injects exactly count failures; /__reset empties state", async () => {
    const { f, req, put, call } = fresh();
    await put("/dav/k", "v");
    await call("/__fault", json({ method: "PROPFIND", pathPrefix: "/dav/", status: 503, count: 2, retryAfter: 4 }));
    const a = await req("PROPFIND", "/dav/", { depth: "1" });
    expect(a.status).toBe(503);
    expect(a.headers.get("retry-after")).toBe("4");
    expect((await req("PROPFIND", "/dav/", { depth: "1" })).status).toBe(503);
    expect((await req("PROPFIND", "/dav/", { depth: "1" })).status).toBe(207);
    expect((await call("/__reset", { method: "POST" })).status).toBe(204);
    expect((await req("GET", "/dav/k")).status).toBe(404);
    await put("/dav/k", "v");
    f.reset();
    expect((await req("GET", "/dav/k")).status).toBe(404);
  });

  it("/__mutate replaces content (new ETag, later mtime), creating parents; /__dump lists", async () => {
    const { req, put, call } = fresh();
    await put("/dav/m", "old");
    const h1 = await req("HEAD", "/dav/m");
    await call("/__mutate", json({ path: "/dav/m", bytes: b64(bytes("new")) }));
    const h2 = await req("HEAD", "/dav/m");
    expect(h2.headers.get("etag")).not.toBe(h1.headers.get("etag"));
    expect(Date.parse(h2.headers.get("last-modified")!)).toBeGreaterThan(Date.parse(h1.headers.get("last-modified")!));
    expect(await text(await req("GET", "/dav/m"))).toBe("new");
    await call("/__mutate", json({ path: "/dav/s/e/ed.txt", bytes: b64(bytes("s")), mtime: Date.UTC(2020, 0, 1) }));
    const h3 = await req("HEAD", "/dav/s/e/ed.txt");
    expect(h3.headers.get("last-modified")).toBe("Wed, 01 Jan 2020 00:00:00 GMT");
    const dump = await (await call("/__dump")).json<any>();
    expect(dump.objects.map((o: any) => [o.path, o.isDir])).toEqual([
      ["/dav/m", false],
      ["/dav/s", true],
      ["/dav/s/e", true],
      ["/dav/s/e/ed.txt", false],
    ]);
    expect(dump.uploads).toEqual([]);
    const scoped = await (await call("/__dump?prefix=/dav/s/")).json<any>();
    expect(scoped.objects.map((o: any) => o.path)).toEqual(["/dav/s/e", "/dav/s/e/ed.txt"]);
  });
});

describe("fake WebDAV over outbound fetch (shared Node singleton)", () => {
  const call = viaFetch("https://dav.fake.test");
  const { req, put, propfind } = dav(call);
  const D = "/dav/fakes-test-dav";

  it("MKCOL, PUT, PROPFIND, Range GET, fault and scoped reset", async () => {
    await call("/__reset", json({ pathPrefix: `${D}/` }));
    expect((await req("MKCOL", D)).status).toBe(201);
    const data = pattern(1500);
    expect((await put(`${D}/f`, data)).status).toBe(201);
    const list = await propfind(D, "1");
    expect(list.entries.map((e) => e.href)).toEqual([`${D}/`, `${D}/f`]);
    const r = await req("GET", `${D}/f`, { range: "bytes=5-999" });
    expect(r.status).toBe(206);
    expect(await bodyBytes(r)).toEqual(data.slice(5, 1000));
    expect((await req("HEAD", `${D}/f`)).headers.get("content-length")).toBe("1500");
    await call("/__fault", json({ method: "GET", pathPrefix: `${D}/`, status: 401, count: 1 }));
    expect((await req("GET", `${D}/f`)).status).toBe(401);
    expect((await req("GET", `${D}/f`)).status).toBe(200);
    expect((await call("/dav/", { method: "PROPFIND", headers: { depth: "0" } })).status).toBe(401);
    await call("/__reset", json({ pathPrefix: `${D}/` }));
    expect((await propfind(D, "0")).status).toBe(404);
  });

  it("percent-encoded odd names survive the workerd → Node hop", async () => {
    await call("/__reset", json({ pathPrefix: `${D}/` }));
    await req("MKCOL", D);
    const name = "a b%c#d?e+f ünï 🚀.txt";
    expect((await put(`${D}/${encodeURIComponent(name)}`, "odd")).status).toBe(201);
    const list = await propfind(D, "1");
    expect(list.entries.map((e) => decodeURIComponent(e.href))).toEqual([`${D}/`, `${D}/${name}`]);
    expect(await text(await req("GET", list.entries[1]!.href))).toBe("odd");
    await call("/__reset", json({ pathPrefix: `${D}/` }));
  });
});

// ---------------------------------------------------------------------------------------------
// Strictness that keeps the fakes from being more lenient than real servers
// ---------------------------------------------------------------------------------------------

describe("fake S3 strictness", () => {
  const fresh = () => {
    const f = createFakeS3();
    const call = direct((r) => f.handle(r), "https://s3.fake.test");
    return { f, call, ...s3(call) };
  };
  const keys = async (req: ReturnType<typeof s3>["req"]) =>
    xmlElements(await text(await req("GET", "/b?list-type=2")), "Contents").map((c) => xmlText(c, "Key"));

  it("decodes a raw + in the path as a space, as AWS S3 does", async () => {
    const { put, req } = fresh();
    expect((await put("/b/p+q", "space")).status).toBe(200);
    expect(await keys(req)).toEqual(["p q"]);
    expect(await text(await req("GET", "/b/p%20q"))).toBe("space");
  });

  it("stores %2B as a literal +", async () => {
    const { put, req } = fresh();
    expect((await put("/b/p%2Bq", "plus")).status).toBe(200);
    expect(await keys(req)).toEqual(["p+q"]);
    expect((await req("GET", "/b/p+q")).status).toBe(404); // that is "p q"
  });

  it("matches /__fault against the +-decoded path", async () => {
    const { put, req, call } = fresh();
    await put("/b/p%20q", "x");
    await call("/__fault", json({ method: "GET", pathPrefix: "/b/p q", status: 500, count: 1 }));
    expect((await req("GET", "/b/p+q")).status).toBe(500);
  });

  it("escapes & and < in a plain (not url-encoded) listing", async () => {
    const { put, req } = fresh();
    const key = "a&b<c>'d\".txt";
    expect((await put(`/b/${encodeURIComponent(key)}`, "x")).status).toBe(200);
    const raw = await text(await req("GET", `/b?list-type=2&prefix=${encodeURIComponent("a&")}`));
    expect(raw).toContain("<Key>a&amp;b&lt;c");
    expect(raw).not.toContain("a&b<c");
    expect(xmlText(xmlElements(raw, "Contents")[0]!, "Key")).toBe(key);
    expect(xmlText(raw, "Prefix")).toBe("a&");
  });

  it("If-Match uses strong comparison: a W/ tag never matches", async () => {
    const { put, req } = fresh();
    const etag = (await put("/b/k", "v")).headers.get("etag")!;
    expect((await req("GET", "/b/k", { "if-match": `W/${etag}` })).status).toBe(412);
    expect((await req("GET", "/b/k", { "if-match": `W/${etag}, ${etag}` })).status).toBe(200);
    expect((await req("GET", "/b/k", { "if-match": "*" })).status).toBe(200);
    // If-None-Match uses weak comparison.
    expect((await req("GET", "/b/k", { "if-none-match": `W/${etag}` })).status).toBe(304);
  });
});

describe("fake WebDAV strictness", () => {
  const fresh = (opts?: Parameters<typeof createFakeWebdav>[0]) => {
    const f = createFakeWebdav(opts);
    const call = direct((r) => f.handle(r), "https://dav.fake.test");
    return { f, call, ...dav(call) };
  };

  it("collections carry a second propstat with 404 Not Found for file-only properties", async () => {
    const { req, put, propfind } = fresh();
    await req("MKCOL", "/dav/top");
    await req("MKCOL", "/dav/top/sub");
    await req("MKCOL", "/dav/top/sub2");
    await put("/dav/top/f", "x");
    const { xml, entries } = await propfind("/dav/top", "1");
    const responses = xmlElements(xml, "response");
    const statuses = (resp: string) => xmlElements(resp, "propstat").map((ps) => xmlText(ps, "status"));
    const sub = responses.find((r) => xmlText(r, "href") === "/dav/top/sub/")!;
    expect(statuses(sub)).toContain("HTTP/1.1 404 Not Found");
    const missing = xmlElements(sub, "propstat").find((ps) => / 404 /.test(xmlText(ps, "status")!))!;
    expect(xmlElements(missing, "getcontentlength")).toEqual([""]);
    expect(xmlElements(missing, "getetag")).toEqual([""]);
    expect(xmlElements(missing, "getcontenttype")).toEqual([""]);
    // Both orders occur, so adapters can't assume the 200 propstat comes first (or last).
    const firsts = responses
      .filter((r) => xmlElements(r, "collection").length > 0)
      .map((r) => statuses(r)[0]);
    expect(new Set(firsts)).toEqual(new Set(["HTTP/1.1 200 OK", "HTTP/1.1 404 Not Found"]));
    // Files have only the 200 propstat.
    const file = responses.find((r) => xmlText(r, "href") === "/dav/top/f")!;
    expect(statuses(file)).toEqual(["HTTP/1.1 200 OK"]);
    // Read from the 200 propstat, entries are what you'd expect.
    expect(entries.map((e) => [e.href, e.isDir, e.size])).toEqual([
      ["/dav/top/", true, null],
      ["/dav/top/f", false, "1"],
      ["/dav/top/sub/", true, null],
      ["/dav/top/sub2/", true, null],
    ]);
  });

  it("etagStyle strong (default), weak and none", async () => {
    for (const [style, check] of [
      ["strong", (e: string | null) => expect(e).toMatch(/^"[0-9a-f]+"$/)],
      ["weak", (e: string | null) => expect(e).toMatch(/^W\/"[0-9a-f]+"$/)],
      ["none", (e: string | null) => expect(e).toBeNull()],
    ] as const) {
      const { put, req, propfind } = fresh({ etagStyle: style });
      const p = await put("/dav/f", "x");
      check(p.headers.get("etag"));
      check((await req("GET", "/dav/f")).headers.get("etag"));
      check((await req("HEAD", "/dav/f")).headers.get("etag"));
      check((await propfind("/dav/f", "0")).entries[0]!.etag);
    }
  });

  it("If-Match is strong: weak or absent ETags never satisfy it (except *)", async () => {
    const strong = fresh();
    const etag = (await strong.put("/dav/f", "x")).headers.get("etag")!;
    expect((await strong.req("GET", "/dav/f", { "if-match": etag })).status).toBe(200);
    expect((await strong.req("GET", "/dav/f", { "if-match": `W/${etag}` })).status).toBe(412);

    const weak = fresh({ etagStyle: "weak" });
    const wtag = (await weak.put("/dav/f", "x")).headers.get("etag")!;
    expect((await weak.req("GET", "/dav/f", { "if-match": wtag })).status).toBe(412);
    expect((await weak.req("GET", "/dav/f", { "if-match": wtag.slice(2) })).status).toBe(412);
    expect((await weak.req("GET", "/dav/f", { "if-match": "*" })).status).toBe(200);
    expect((await weak.req("GET", "/dav/f", { "if-none-match": wtag })).status).toBe(304);
    expect((await weak.put("/dav/f", "y")).status).toBe(204);
    expect((await weak.req("PUT", "/dav/f", { "content-length": "1", "if-match": wtag }, "z")).status).toBe(412);

    const none = fresh({ etagStyle: "none" });
    await none.put("/dav/f", "x");
    expect((await none.req("GET", "/dav/f", { "if-match": `"${"0".repeat(32)}"` })).status).toBe(412);
    expect((await none.req("GET", "/dav/f", { "if-match": "*" })).status).toBe(200);
  });

  it("POST /__config sets the ETag style per path prefix (longest prefix wins)", async () => {
    const { req, put, call, propfind } = fresh();
    await req("MKCOL", "/dav/w");
    await req("MKCOL", "/dav/w/s");
    await put("/dav/w/a", "a");
    await put("/dav/w/s/b", "b");
    await put("/dav/plain", "p");
    expect((await call("/__config", json({ pathPrefix: "/dav/w/", etagStyle: "weak" }))).status).toBe(204);
    expect((await call("/__config", json({ pathPrefix: "/dav/w/s/", etagStyle: "none" }))).status).toBe(204);
    expect((await call("/__config", json({ pathPrefix: "/dav/w/", etagStyle: "bogus" }))).status).toBe(400);
    expect((await req("HEAD", "/dav/w/a")).headers.get("etag")).toMatch(/^W\//);
    expect((await req("HEAD", "/dav/w/s/b")).headers.get("etag")).toBeNull();
    expect((await propfind("/dav/w/s/b", "0")).entries[0]!.etag).toBeNull();
    expect((await req("HEAD", "/dav/plain")).headers.get("etag")).toMatch(/^"/);
    const dump = await (await call("/__dump?prefix=/dav/w/")).json<any>();
    expect(dump.objects.map((o: any) => [o.path, o.etag === null ? null : o.etag.slice(0, 2)])).toEqual([
      ["/dav/w/a", 'W/'],
      ["/dav/w/s", null],
      ["/dav/w/s/b", null],
    ]);
    // A scoped reset drops the configuration under it.
    await call("/__reset", json({ pathPrefix: "/dav/w/" }));
    await req("MKCOL", "/dav/w");
    await put("/dav/w/a", "a");
    expect((await req("HEAD", "/dav/w/a")).headers.get("etag")).toMatch(/^"/);
  });

  it("a scoped reset of /dav/<dir>/ removes the directory itself too", async () => {
    const { req, call, propfind } = fresh();
    await req("MKCOL", "/dav/gone");
    await req("MKCOL", "/dav/gone2");
    await call("/__reset", json({ pathPrefix: "/dav/gone/" }));
    expect((await propfind("/dav/gone", "0")).status).toBe(404);
    expect((await propfind("/dav/gone2", "0")).status).toBe(207);
  });
});

describe("guarded control endpoints (the routed singletons)", () => {
  it("a guarded fake S3 refuses unscoped resets and short fault/reset prefixes", async () => {
    const f = createFakeS3({ guardControl: true });
    const call = direct((r) => f.handle(r), "https://s3.fake.test");
    const { put, req } = s3(call);
    await put("/b/k", "v");
    expect((await call("/__reset", { method: "POST" })).status).toBe(400);
    expect((await call("/__reset", json({}))).status).toBe(400);
    expect((await call("/__reset", json({ pathPrefix: "/b" }))).status).toBe(400);
    expect((await call("/__reset", json({ pathPrefix: "/" }))).status).toBe(400);
    for (const pathPrefix of ["", "/", "/b"]) {
      expect((await call("/__fault", json({ method: "GET", pathPrefix, status: 500, count: 1 }))).status).toBe(400);
    }
    expect((await req("GET", "/b/k")).status).toBe(200); // nothing was reset or armed
    expect((await call("/__fault", json({ method: "GET", pathPrefix: "/b/", status: 500, count: 1 }))).status).toBe(204);
    expect((await req("GET", "/b/k")).status).toBe(500);
    expect((await call("/__reset", json({ pathPrefix: "/b/" }))).status).toBe(204);
    await put("/b/k", "v");
    expect((await call("/__reset", json({ all: true }))).status).toBe(204);
    expect((await req("GET", "/b/k")).status).toBe(404);
  });

  it("a guarded fake WebDAV requires /dav/<dir>/ prefixes", async () => {
    const f = createFakeWebdav({ guardControl: true });
    const call = direct((r) => f.handle(r), "https://dav.fake.test");
    const { put, req } = dav(call);
    await put("/dav/k", "v");
    expect((await call("/__reset", { method: "POST" })).status).toBe(400);
    for (const pathPrefix of ["/", "/dav", "/dav/", "/dav/x"]) {
      expect((await call("/__reset", json({ pathPrefix }))).status).toBe(400);
      expect((await call("/__fault", json({ method: "GET", pathPrefix, status: 500, count: 1 }))).status).toBe(400);
      expect((await call("/__config", json({ pathPrefix, etagStyle: "weak" }))).status).toBe(400);
    }
    expect((await req("GET", "/dav/k")).status).toBe(200);
    expect((await call("/__fault", json({ method: "GET", pathPrefix: "/dav/x/", status: 500, count: 1 }))).status).toBe(204);
    expect((await call("/__reset", json({ all: true }))).status).toBe(204);
    expect((await req("GET", "/dav/k")).status).toBe(404);
  });

  it("the routed singletons are guarded (refusals only: nothing shared is touched)", async () => {
    const s3c = viaFetch("https://s3.fake.test");
    const davc = viaFetch("https://dav.fake.test");
    expect((await s3c("/__reset", { method: "POST" })).status).toBe(400);
    expect((await s3c("/__fault", json({ method: "*", pathPrefix: "/", status: 500, count: 1 }))).status).toBe(400);
    expect((await davc("/__reset", { method: "POST" })).status).toBe(400);
    expect((await davc("/__fault", json({ method: "*", pathPrefix: "/dav/", status: 500, count: 1 }))).status).toBe(400);
  });

  it("over outbound fetch, /__config selects the WebDAV ETag style for a test's own directory", async () => {
    const call = viaFetch("https://dav.fake.test");
    const { req, put } = dav(call);
    const D = "/dav/fakes-test-etag";
    await call("/__reset", json({ pathPrefix: `${D}/` }));
    await req("MKCOL", D);
    expect((await call("/__config", json({ pathPrefix: `${D}/`, etagStyle: "weak" }))).status).toBe(204);
    await put(`${D}/f`, "x");
    const etag = (await req("HEAD", `${D}/f`)).headers.get("etag")!;
    expect(etag).toMatch(/^W\//);
    expect((await req("GET", `${D}/f`, { "if-match": etag })).status).toBe(412);
    await call("/__reset", json({ pathPrefix: `${D}/` }));
  });
});
