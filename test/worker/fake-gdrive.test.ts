// The fake Google Drive (test/fakes/fake-gdrive.ts) is the oracle for the Drive adapter (Task 7)
// and the export code (Task 10), so it gets its own tests. Every case drives a private instance
// in this isolate through `handle`, with the host the adapter will use.
import { describe, expect, it } from "vitest";
import { md5Hex } from "../fakes/common.js";
import { createFakeGdrive, type FakeGdriveOptions } from "../fakes/fake-gdrive.js";

const ORIGIN = "https://www.googleapis.com";
const LIVE = "live-token";
const FOLDER = "application/vnd.google-apps.folder";
const DOC = "application/vnd.google-apps.document";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const ALIGN = 256 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();

interface DFile {
  kind?: string;
  id: string;
  name?: string;
  mimeType?: string;
  parents?: string[];
  size?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  createdTime?: string;
  version?: string;
  trashed?: boolean;
  explicitlyTrashed?: boolean;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
}
interface FileList {
  kind?: string;
  incompleteSearch?: boolean;
  nextPageToken?: string;
  files?: DFile[];
}
interface DriveError {
  error: { code: number; message: string; errors: { reason: string; domain: string }[] };
}
interface Dump {
  files: { id: string; path: string; name: string; size: number | null; md5Checksum: string | null; trashed: boolean }[];
  sessions: { uploadId: string; kind: string; fileId: string | null; path: string | null; received: number; total: number | null }[];
}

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

const reasonOf = async (r: Response) => ((await r.json()) as DriveError).error.errors[0]!.reason;

function fresh(opts: FakeGdriveOptions = {}) {
  const f = createFakeGdrive({ isLive: (t) => t === LIVE, ...opts });
  const call = (path: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) =>
    f.handle(
      new Request(ORIGIN + path, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${LIVE}`, ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
      }),
    );
  const json = (method: string, path: string, body: unknown) =>
    call(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const control = (path: string, body?: unknown) =>
    f.handle(
      new Request(ORIGIN + path, {
        method: body === undefined ? "GET" : "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      }),
    );
  const mutate = async (body: Record<string, unknown>): Promise<string> => {
    const r = await control("/__mutate", body);
    expect(r.status).toBe(200);
    return ((await r.json()) as { id: string }).id;
  };
  const folder = async (name: string, parent = "root"): Promise<string> => {
    const r = await json("POST", "/drive/v3/files?fields=id", { name, mimeType: FOLDER, parents: [parent] });
    expect(r.status).toBe(200);
    return ((await r.json()) as DFile).id;
  };
  const list = async (q: string, extra = ""): Promise<FileList> => {
    const r = await call(`/drive/v3/files?q=${encodeURIComponent(q)}${extra}`);
    expect(r.status).toBe(200);
    return (await r.json()) as FileList;
  };
  /** Opens a create session; returns the session path (relative to ORIGIN). */
  const openCreate = async (meta: Record<string, unknown>, query = "") => {
    const r = await json("POST", `/upload/drive/v3/files?uploadType=resumable${query}`, meta);
    expect(r.status).toBe(200);
    const loc = r.headers.get("location")!;
    expect(loc.startsWith(`${ORIGIN}/upload/drive/v3/files?`)).toBe(true);
    expect(new URL(loc).searchParams.get("upload_id")).toBeTruthy();
    return loc.slice(ORIGIN.length);
  };
  const chunk = (session: string, data: Uint8Array, start: number, total: number | "*") =>
    call(session, {
      method: "PUT",
      headers: {
        "content-length": String(data.length),
        "content-range": `bytes ${start}-${start + data.length - 1}/${total}`,
      },
      body: data.slice(), // a copy: never send a view into a larger buffer
    });
  const status = (session: string, total: number | "*") =>
    call(session, { method: "PUT", headers: { "content-range": `bytes */${total}` } });
  /** A whole file through one resumable create; returns the final resource (fields=*). */
  const upload = async (parent: string, name: string, data: Uint8Array): Promise<DFile> => {
    const s = await openCreate({ name, parents: [parent] }, "&fields=*");
    const r = data.length === 0 ? await status(s, 0) : await chunk(s, data, 0, data.length);
    expect([200, 201]).toContain(r.status);
    return (await r.json()) as DFile;
  };
  return { f, call, json, control, mutate, folder, list, openCreate, chunk, status, upload };
}

describe("fake Google Drive: auth and errors", () => {
  it("answers 401 authError for a missing bearer token and for one that is not live", async () => {
    const { f, call } = fresh();
    const none = await f.handle(new Request(`${ORIGIN}/drive/v3/files`));
    expect(none.status).toBe(401);
    expect(await reasonOf(none)).toBe("authError");
    const dead = await call("/drive/v3/files", { headers: { authorization: "Bearer revoked" } });
    expect(dead.status).toBe(401);
    const body = (await dead.json()) as DriveError;
    expect(body.error.code).toBe(401);
    expect(body.error.errors[0]!.reason).toBe("authError");
  });

  it("an unknown id is 404 notFound; an unknown field selection is 400", async () => {
    const { call } = fresh();
    const r = await call("/drive/v3/files/nope");
    expect(r.status).toBe(404);
    expect(await reasonOf(r)).toBe("notFound");
    expect((await call("/drive/v3/files?fields=files(id,bogus)")).status).toBe(400);
  });

  it("about needs a fields selection and returns only what was asked", async () => {
    const { call } = fresh({ user: { emailAddress: "me@example.com", permissionId: "perm-1" } });
    expect((await call("/drive/v3/about")).status).toBe(400);
    const r = await call("/drive/v3/about?fields=user(emailAddress,permissionId)");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ user: { emailAddress: "me@example.com", permissionId: "perm-1" } });
  });

  it("a fault with a reason answers 403 with that reason and Retry-After, then serves normally", async () => {
    const { call, control } = fresh();
    const add = await control("/__fault", {
      method: "GET",
      pathPrefix: "/drive/v3/files",
      status: 403,
      count: 1,
      reason: "userRateLimitExceeded",
      retryAfter: 2,
    });
    expect(add.status).toBe(204);
    const r = await call("/drive/v3/files");
    expect(r.status).toBe(403);
    expect(r.headers.get("retry-after")).toBe("2");
    const err = ((await r.json()) as DriveError).error.errors[0]!;
    expect(err.reason).toBe("userRateLimitExceeded");
    expect(err.domain).toBe("usageLimits");
    expect((await call("/drive/v3/files")).status).toBe(200);
  });
});

describe("fake Google Drive: files.list and fields", () => {
  it("without fields returns only Drive's defaults; with files(id,size) only those", async () => {
    const { folder, upload, list } = fresh();
    const dir = await folder("d");
    await upload(dir, "a.bin", pattern(10));
    const plain = await list(`'${dir}' in parents`);
    expect(Object.keys(plain).sort()).toEqual(["files", "incompleteSearch", "kind"]);
    expect(plain.kind).toBe("drive#fileList");
    expect(Object.keys(plain.files![0]!).sort()).toEqual(["id", "kind", "mimeType", "name"]);
    const narrow = await list(`'${dir}' in parents`, "&fields=files(id,size)");
    expect(Object.keys(narrow)).toEqual(["files"]);
    expect(Object.keys(narrow.files![0]!).sort()).toEqual(["id", "size"]);
    expect(narrow.files![0]!.size).toBe("10");
  });

  it("lists one parent's children in pages; nextPageToken only when asked for in fields", async () => {
    const { folder, upload, list, call } = fresh({ pageSize: 2 });
    const dir = await folder("paged");
    const other = await folder("other");
    await upload(other, "x", pattern(1));
    for (const n of ["e", "c", "a", "d", "b"]) await upload(dir, n, pattern(3));
    const names: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await list(
        `'${dir}' in parents`,
        `&orderBy=name&fields=nextPageToken,files(name)${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`,
      );
      expect(page.files!.length).toBeLessThanOrEqual(2);
      names.push(...page.files!.map((f) => f.name!));
      token = page.nextPageToken;
      pages++;
    } while (token);
    expect(pages).toBe(3);
    expect(names).toEqual(["a", "b", "c", "d", "e"]);
    // Without nextPageToken in fields the token is not returned, as Drive does.
    const first = await list(`'${dir}' in parents`, "&fields=files(name)");
    expect(first.nextPageToken).toBeUndefined();
    expect(first.files).toHaveLength(2);
    // A token is bound to its query.
    const p1 = await list(`'${dir}' in parents`, "&fields=nextPageToken");
    const wrong = await call(
      `/drive/v3/files?q=${encodeURIComponent(`'${other}' in parents`)}&pageToken=${encodeURIComponent(p1.nextPageToken!)}`,
    );
    expect(wrong.status).toBe(400);
    expect((await call("/drive/v3/files?pageSize=1001")).status).toBe(400);
  });

  it("name = matches case-insensitively, and quotes and backslashes are escaped", async () => {
    const { folder, upload, list, call } = fresh();
    const dir = await folder("names");
    const hello = await upload(dir, "Hello", pattern(2));
    await upload(dir, "it's a\\b", pattern(2));
    const hits = await list(`'${dir}' in parents and name = 'hello' and trashed = false`, "&fields=files(id,name)");
    expect(hits.files).toEqual([{ id: hello.id, name: "Hello" }]);
    const esc = await list(`'${dir}' in parents and name = 'it\\'s a\\\\b'`, "&fields=files(name)");
    expect(esc.files).toEqual([{ name: "it's a\\b" }]);
    // An unescaped quote, or a term the fake does not implement, is 400 invalid.
    expect((await call(`/drive/v3/files?q=${encodeURIComponent("name = 'it's'")}`)).status).toBe(400);
    expect((await call(`/drive/v3/files?q=${encodeURIComponent("name contains 'a'")}`)).status).toBe(400);
  });

  it("two files of one name live side by side with different ids", async () => {
    const { folder, upload, list, mutate } = fresh();
    const dir = await folder("dups");
    const one = await upload(dir, "same.txt", enc.encode("one"));
    const two = await upload(dir, "same.txt", enc.encode("two"));
    const viaMutate = await mutate({ parent: dir, name: "same.txt", bytes: b64(enc.encode("three")) });
    expect(new Set([one.id, two.id, viaMutate]).size).toBe(3);
    const hits = await list(`'${dir}' in parents and name = 'same.txt'`, "&fields=files(id,md5Checksum)");
    expect(hits.files!.map((f) => f.id).sort()).toEqual([one.id, two.id, viaMutate].sort());
  });

  it("files carry Drive's field shapes: size as a string, md5, RFC 3339 times, folders without size", async () => {
    const { folder, upload, call, mutate } = fresh();
    const dir = await folder("shapes");
    const data = pattern(1234);
    const file = await upload(dir, "f.bin", data);
    expect(file.size).toBe("1234");
    expect(file.md5Checksum).toBe(md5Hex(data));
    expect(file.parents).toEqual([dir]);
    expect(file.modifiedTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(typeof file.version).toBe("string");
    const d = (await (await call(`/drive/v3/files/${dir}?fields=*`)).json()) as DFile;
    expect(d.mimeType).toBe(FOLDER);
    expect(d.size).toBeUndefined();
    expect(d.md5Checksum).toBeUndefined();
    const sc = await mutate({ parent: dir, name: "link", mimeType: SHORTCUT, targetId: file.id });
    const s = (await (await call(`/drive/v3/files/${sc}?fields=id,mimeType,shortcutDetails/targetId`)).json()) as DFile;
    expect(s).toEqual({ id: sc, mimeType: SHORTCUT, shortcutDetails: { targetId: file.id } });
    // The parents of a top-level item are the real root id, not the alias.
    const root = (await (await call("/drive/v3/files/root?fields=id")).json()) as DFile;
    const top = (await (await call(`/drive/v3/files/${dir}?fields=parents`)).json()) as DFile;
    expect(top.parents).toEqual([root.id]);
    expect(root.id).not.toBe("root");
  });
});

describe("fake Google Drive: resumable uploads", () => {
  it("create in three chunks: a misaligned middle chunk is 400, status queries report progress, completion returns md5", async () => {
    const { openCreate, chunk, status, folder, control } = fresh();
    const dir = await folder("up");
    const data = pattern(2 * ALIGN + 1000, 3);
    const s = await openCreate({ name: "big.bin", parents: [dir] }, "&fields=id,size,md5Checksum");
    const fresh0 = await status(s, data.length);
    expect(fresh0.status).toBe(308);
    expect(fresh0.headers.get("range")).toBeNull();

    const r1 = await chunk(s, data.subarray(0, ALIGN), 0, data.length);
    expect(r1.status).toBe(308);
    expect(r1.headers.get("range")).toBe(`bytes=0-${ALIGN - 1}`);

    const bad = await chunk(s, data.subarray(ALIGN, ALIGN + 1000), ALIGN, data.length);
    expect(bad.status).toBe(400);
    expect(bad.headers.get("content-type")).toMatch(/^text\/plain/); // session errors are not JSON
    const st = await status(s, data.length);
    expect(st.status).toBe(308);
    expect(st.headers.get("range")).toBe(`bytes=0-${ALIGN - 1}`);

    // Out of order: nothing is stored, the answer says where the session is.
    const skip = await chunk(s, data.subarray(2 * ALIGN), 2 * ALIGN, data.length);
    expect(skip.status).toBe(308);
    expect(skip.headers.get("range")).toBe(`bytes=0-${ALIGN - 1}`);

    const r2 = await chunk(s, data.subarray(ALIGN, 2 * ALIGN), ALIGN, data.length);
    expect(r2.status).toBe(308);
    expect(r2.headers.get("range")).toBe(`bytes=0-${2 * ALIGN - 1}`);
    expect(((await (await control("/__dump")).json()) as Dump).sessions).toHaveLength(1);

    const r3 = await chunk(s, data.subarray(2 * ALIGN), 2 * ALIGN, data.length);
    expect(r3.status).toBe(200); // a create completes with 200 by default (live v3), see createStatus
    const done = (await r3.json()) as DFile;
    expect(Object.keys(done).sort()).toEqual(["id", "md5Checksum", "size"]);
    expect(done.size).toBe(String(data.length));
    expect(done.md5Checksum).toBe(md5Hex(data));

    // A completed session answers its status query with the file (a lost answer is recoverable).
    const again = await status(s, data.length);
    expect(again.status).toBe(200);
    expect(((await again.json()) as DFile).id).toBe(done.id);
    expect(((await (await control("/__dump")).json()) as Dump).sessions).toHaveLength(0);
  });

  it("an update session keeps the file id and changes the content and md5", async () => {
    const { folder, upload, json, chunk, call } = fresh();
    const dir = await folder("upd");
    const before = await upload(dir, "f.txt", enc.encode("old content"));
    const init = await json("PATCH", `/upload/drive/v3/files/${before.id}?uploadType=resumable&fields=id,md5Checksum,size,version`, {});
    expect(init.status).toBe(200);
    const s = init.headers.get("location")!.slice(ORIGIN.length);
    const data = enc.encode("new content!");
    const r = await chunk(s, data, 0, data.length);
    expect([200, 201]).toContain(r.status);
    const after = (await r.json()) as DFile;
    expect(after.id).toBe(before.id);
    expect(after.md5Checksum).toBe(md5Hex(data));
    expect(after.md5Checksum).not.toBe(before.md5Checksum);
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    const media = await call(`/drive/v3/files/${before.id}?alt=media`);
    expect(dec.decode(await media.arrayBuffer())).toBe("new content!");
  });

  it("an update session whose file was deleted fails 404 at commit", async () => {
    const { folder, upload, json, chunk, call } = fresh();
    const dir = await folder("gone");
    const f = await upload(dir, "f", enc.encode("x"));
    const init = await json("PATCH", `/upload/drive/v3/files/${f.id}?uploadType=resumable`, {});
    const s = init.headers.get("location")!.slice(ORIGIN.length);
    expect((await call(`/drive/v3/files/${f.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await chunk(s, enc.encode("y"), 0, 1)).status).toBe(404);
  });

  it("an expired or unknown session is 404; DELETE cancels with 499", async () => {
    const { openCreate, chunk, control, call, folder } = fresh();
    const dir = await folder("exp");
    const s = await openCreate({ name: "a", parents: [dir] });
    const uploadId = new URL(ORIGIN + s).searchParams.get("upload_id")!;
    expect((await control("/__expire-session", { uploadId })).status).toBe(204);
    const expired = await chunk(s, pattern(ALIGN), 0, 2 * ALIGN);
    expect(expired.status).toBe(404);
    expect(expired.headers.get("content-type")).toMatch(/^text\/plain/);
    expect((await call("/upload/drive/v3/files?uploadType=resumable&upload_id=nope", { method: "PUT", headers: { "content-range": "bytes */1" } })).status).toBe(404);

    const s2 = await openCreate({ name: "b", parents: [dir] });
    expect((await call(s2, { method: "DELETE" })).status).toBe(499);
    expect((await chunk(s2, pattern(1), 0, 1)).status).toBe(404);
    expect(((await (await control("/__dump")).json()) as Dump).sessions).toHaveLength(0);
  });

  it("an empty file completes with a status query of total 0", async () => {
    const { upload, folder } = fresh();
    const dir = await folder("empty");
    const f = await upload(dir, "zero", new Uint8Array(0));
    expect(f.size).toBe("0");
    expect(f.md5Checksum).toBe("d41d8cd98f00b204e9800998ecf8427e");
  });
});

describe("fake Google Drive: media, copy, trash, export", () => {
  it("alt=media honours Range; a Google-native file is 403 fileNotDownloadable", async () => {
    const { folder, upload, call, mutate } = fresh();
    const dir = await folder("media");
    const data = pattern(5000);
    const f = await upload(dir, "f.bin", data);
    const r = await call(`/drive/v3/files/${f.id}?alt=media`, { headers: { range: "bytes=100-199" } });
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe("bytes 100-199/5000");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(data.slice(100, 200));
    const doc = await mutate({ parent: dir, name: "Report", mimeType: DOC, exportBytes: b64(enc.encode("docx")) });
    const n = await call(`/drive/v3/files/${doc}?alt=media`);
    expect(n.status).toBe(403);
    expect(await reasonOf(n)).toBe("fileNotDownloadable");
  });

  it("copy makes a new file with the same bytes in the given folder", async () => {
    const { folder, upload, json, call } = fresh();
    const a = await folder("a");
    const b = await folder("b");
    const src = await upload(a, "src.bin", pattern(300));
    const r = await json("POST", `/drive/v3/files/${src.id}/copy?fields=id,name,parents,md5Checksum`, { name: "dst.bin", parents: [b] });
    expect(r.status).toBe(200);
    const c = (await r.json()) as DFile;
    expect(c.id).not.toBe(src.id);
    expect(c).toEqual({ id: c.id, name: "dst.bin", parents: [b], md5Checksum: src.md5Checksum });
    const bytes = new Uint8Array(await (await call(`/drive/v3/files/${c.id}?alt=media`)).arrayBuffer());
    expect(bytes).toEqual(pattern(300));
  });

  it("trash hides a file, and the contents of a trashed folder, from trashed = false", async () => {
    const { folder, upload, list, json } = fresh();
    const dir = await folder("t");
    const sub = await folder("sub", dir);
    const f = await upload(dir, "f", pattern(1));
    const inner = await upload(sub, "inner", pattern(1));
    expect((await json("PATCH", `/drive/v3/files/${f.id}`, { trashed: true })).status).toBe(200);
    expect((await json("PATCH", `/drive/v3/files/${sub}`, { trashed: true })).status).toBe(200);
    expect((await list(`'${dir}' in parents and trashed = false`)).files).toEqual([]);
    expect((await list(`'${dir}' in parents`)).files).toHaveLength(2); // trashed items are listed by default
    const innerNow = await list(`'${sub}' in parents`, "&fields=files(id,trashed,explicitlyTrashed)");
    expect(innerNow.files).toEqual([{ id: inner.id, trashed: true, explicitlyTrashed: false }]);
  });

  it("parents are changed with addParents/removeParents, never in the body; one parent per file", async () => {
    const { folder, upload, json } = fresh();
    const a = await folder("pa");
    const b = await folder("pb");
    const f = await upload(a, "f", pattern(1));
    const body = await json("PATCH", `/drive/v3/files/${f.id}`, { parents: [b] });
    expect(body.status).toBe(403);
    expect(await reasonOf(body)).toBe("fieldNotWritable");
    expect((await json("PATCH", `/drive/v3/files/${f.id}?addParents=${b}`, {})).status).toBe(403);
    const moved = await json("PATCH", `/drive/v3/files/${f.id}?addParents=${b}&removeParents=${a}&fields=name,parents`, { name: "g" });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ name: "g", parents: [b] });
  });

  it("export returns the document's bytes; over the export limit it is 403 exportSizeLimitExceeded", async () => {
    const { folder, mutate, call } = fresh({ exportLimit: 10 });
    const dir = await folder("docs");
    const small = await mutate({ parent: dir, name: "Small", mimeType: DOC, exportBytes: b64(enc.encode("tiny")) });
    const big = await mutate({ parent: dir, name: "Big", mimeType: DOC, exportBytes: b64(pattern(11)) });
    const ok = await call(`/drive/v3/files/${small}/export?mimeType=${encodeURIComponent(DOCX)}`);
    expect(ok.status).toBe(200);
    expect(dec.decode(await ok.arrayBuffer())).toBe("tiny");
    const tooBig = await call(`/drive/v3/files/${big}/export?mimeType=${encodeURIComponent(DOCX)}`);
    expect(tooBig.status).toBe(403);
    expect(await reasonOf(tooBig)).toBe("exportSizeLimitExceeded");
  });
});

describe("fake Google Drive: control endpoints", () => {
  it("a guarded instance refuses unscoped resets and faults; a scoped reset removes only that subtree", async () => {
    const { control, mutate, list, folder, call } = fresh({ guardControl: true });
    expect((await control("/__reset", {})).status).toBe(400);
    expect((await control("/__fault", { method: "*", pathPrefix: "/", status: 500, count: 1 })).status).toBe(400);
    const keep = await mutate({ parent: "/keep", name: "k", bytes: b64(pattern(1)) });
    await mutate({ parent: "/drop/sub", name: "d", bytes: b64(pattern(1)) });
    expect((await control("/__reset", { pathPrefix: "/drop/" })).status).toBe(204);
    expect((await control("/__dump")).status).toBe(400); // a guarded dump names its folder
    expect((await control("/__mutate", { parent: "root", name: "loose" })).status).toBe(400);
    expect((await control("/__mutate", { parent: "/", name: "loose" })).status).toBe(400);
    const dump = (await (await control("/__dump?prefix=/keep/")).json()) as Dump;
    expect(dump.files.map((f) => f.path).sort()).toEqual(["/keep", "/keep/k"]);
    expect(dump.files.find((f) => f.path === "/keep/k")!.id).toBe(keep);
    // A scoped fault hits only requests that touch its subtree.
    const other = await folder("other");
    const keepDir = dump.files.find((f) => f.path === "/keep")!.id;
    expect((await control("/__fault", { method: "GET", pathPrefix: "/drive/v3/files", path: "/keep/", status: 503, count: 1 })).status).toBe(204);
    expect((await list(`'${other}' in parents`)).files).toEqual([]);
    const hit = await call(`/drive/v3/files?q=${encodeURIComponent(`'${keepDir}' in parents`)}`);
    expect(hit.status).toBe(503);
    expect(await reasonOf(hit)).toBe("backendError");
    expect((await call(`/drive/v3/files?q=${encodeURIComponent(`'${keepDir}' in parents`)}`)).status).toBe(200);
    expect((await control("/__reset", { all: true })).status).toBe(204);
    expect(((await (await control("/__dump?prefix=/keep/")).json()) as Dump).files).toEqual([]);
  });

  it("__mutate with an id changes that file in place: new bytes, md5 and version, later modifiedTime", async () => {
    const { folder, upload, mutate, call } = fresh();
    const dir = await folder("m");
    const before = await upload(dir, "f", enc.encode("aaa"));
    expect(await mutate({ id: before.id, bytes: b64(enc.encode("bbbb")) })).toBe(before.id);
    const after = (await (await call(`/drive/v3/files/${before.id}?fields=*`)).json()) as DFile;
    expect(after.md5Checksum).toBe(md5Hex(enc.encode("bbbb")));
    expect(after.size).toBe("4");
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
    expect(Date.parse(after.modifiedTime!)).toBeGreaterThan(Date.parse(before.modifiedTime!));
  });
});

describe("fake Google Drive: review fixes (round 1)", () => {
  const sessionId = (s: string) => new URL(ORIGIN + s).searchParams.get("upload_id")!;

  it("a create completes with 200 by default and 201 with createStatus: 201; an update always with 200", async () => {
    const def = fresh();
    const d = await def.folder("cs");
    const s = await def.openCreate({ name: "a", parents: [d] });
    expect((await def.chunk(s, enc.encode("x"), 0, 1)).status).toBe(200);

    const alt = fresh({ createStatus: 201 });
    const dir = await alt.folder("cs");
    const s2 = await alt.openCreate({ name: "a", parents: [dir] }, "&fields=id");
    const created = await alt.chunk(s2, enc.encode("x"), 0, 1);
    expect(created.status).toBe(201);
    const id = ((await created.json()) as DFile).id;
    const init = await alt.json("PATCH", `/upload/drive/v3/files/${id}?uploadType=resumable`, {});
    const u = init.headers.get("location")!.slice(ORIGIN.length);
    expect((await alt.chunk(u, enc.encode("y"), 0, 1)).status).toBe(200);
  });

  it("copy without a name is named 'Copy of <name>' in the source's folder", async () => {
    const { folder, upload, json } = fresh();
    const a = await folder("ca");
    const src = await upload(a, "src.bin", pattern(10));
    const r = await json("POST", `/drive/v3/files/${src.id}/copy?fields=name,parents`, {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: "Copy of src.bin", parents: [a] });
  });

  it("an after fault (503) on a chunk stores the chunk and then fails: the status query shows the bytes", async () => {
    const { folder, openCreate, chunk, status, control } = fresh();
    const dir = await folder("af");
    const s = await openCreate({ name: "f", parents: [dir] });
    const add = await control("/__fault", { method: "PUT", pathPrefix: "/upload/", status: 503, count: 1, after: true });
    expect(add.status).toBe(204);
    const r = await chunk(s, pattern(ALIGN), 0, 2 * ALIGN);
    expect(r.status).toBe(503);
    const st = await status(s, 2 * ALIGN);
    expect(st.status).toBe(308);
    expect(st.headers.get("range")).toBe(`bytes=0-${ALIGN - 1}`);
    // An after fault needs a status that cannot be mistaken for success.
    expect((await control("/__fault", { method: "PUT", pathPrefix: "/upload/", status: 200, count: 1, after: true })).status).toBe(400);
  });

  it("an after fault with status 0 on the final chunk: committed, answer lost; the status query returns the file", async () => {
    const { folder, openCreate, chunk, status, control } = fresh();
    const dir = await folder("lost");
    const data = pattern(1000, 9);
    const s = await openCreate({ name: "f", parents: [dir] }, "&fields=id,md5Checksum");
    await control("/__fault", { method: "PUT", pathPrefix: "/upload/", status: 0, count: 1, after: true });
    await expect(chunk(s, data, 0, data.length)).rejects.toThrow(TypeError);
    const st = await status(s, data.length);
    expect(st.status).toBe(200);
    expect(((await st.json()) as DFile).md5Checksum).toBe(md5Hex(data));
    const dump = (await (await control("/__dump")).json()) as Dump;
    expect(dump.files.filter((f) => f.name === "f")).toHaveLength(1);
  });

  it("faults before the handler: 429 with usageLimits and Retry-After; status 0 rejects like a network failure", async () => {
    const { call, control } = fresh();
    await control("/__fault", { method: "GET", pathPrefix: "/drive/v3/files", status: 429, count: 1, retryAfter: 1 });
    const r = await call("/drive/v3/files");
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("1");
    const err = ((await r.json()) as DriveError).error.errors[0]!;
    expect(err).toMatchObject({ reason: "rateLimitExceeded", domain: "usageLimits" });
    await control("/__fault", { method: "GET", pathPrefix: "/drive/v3/about", status: 0, count: 1 });
    await expect(call("/drive/v3/about?fields=kind")).rejects.toThrow(TypeError);
    expect((await call("/drive/v3/about?fields=kind")).status).toBe(200);
  });

  it("a session PUT without a bearer token is 401", async () => {
    const { f, folder, openCreate } = fresh();
    const dir = await folder("nb");
    const s = await openCreate({ name: "f", parents: [dir] });
    const r = await f.handle(
      new Request(ORIGIN + s, { method: "PUT", headers: { "content-length": "1", "content-range": "bytes 0-0/1" }, body: enc.encode("x") }),
    );
    expect(r.status).toBe(401);
  });

  it("an unsatisfiable Range is 416 with Content-Range bytes */size", async () => {
    const { folder, upload, call } = fresh();
    const dir = await folder("r");
    const f = await upload(dir, "f", pattern(5000));
    const r = await call(`/drive/v3/files/${f.id}?alt=media`, { headers: { range: "bytes=5000-" } });
    expect(r.status).toBe(416);
    expect(r.headers.get("content-range")).toBe("bytes */5000");
  });

  it("an update session after /__expire-session is 404", async () => {
    const { folder, upload, json, chunk, control } = fresh();
    const dir = await folder("ux");
    const f = await upload(dir, "f", enc.encode("a"));
    const init = await json("PATCH", `/upload/drive/v3/files/${f.id}?uploadType=resumable`, {});
    const s = init.headers.get("location")!.slice(ORIGIN.length);
    expect((await control("/__expire-session", { uploadId: sessionId(s) })).status).toBe(204);
    expect((await chunk(s, enc.encode("b"), 0, 1)).status).toBe(404);
  });

  it("guarded: a scoped fault hits a session PUT aimed at its folder; a scoped reset removes a session whose file is gone", async () => {
    const { control, mutate, openCreate, chunk, json, call } = fresh({ guardControl: true });
    await mutate({ parent: "/sc", name: "seed", bytes: b64(pattern(1)) });
    const scDump = (await (await control("/__dump?prefix=/sc/")).json()) as Dump;
    const sc = scDump.files.find((f) => f.path === "/sc")!.id;
    const seed = scDump.files.find((f) => f.path === "/sc/seed")!.id;

    const s = await openCreate({ name: "new", parents: [sc] });
    expect((await control("/__fault", { method: "PUT", pathPrefix: "/upload/", path: "/sc/", status: 503, count: 1 })).status).toBe(204);
    expect((await chunk(s, enc.encode("x"), 0, 1)).status).toBe(503);
    expect((await chunk(s, enc.encode("x"), 0, 1)).status).toBe(200);

    const init = await json("PATCH", `/upload/drive/v3/files/${seed}?uploadType=resumable`, {});
    const u = init.headers.get("location")!.slice(ORIGIN.length);
    expect((await call(`/drive/v3/files/${seed}`, { method: "DELETE" })).status).toBe(204);
    const before = (await (await control("/__dump?prefix=/sc/")).json()) as Dump;
    expect(before.sessions.map((x) => x.uploadId)).toEqual([sessionId(u)]);
    expect((await control("/__reset", { pathPrefix: "/sc/" })).status).toBe(204);
    expect(((await (await control("/__dump?prefix=/sc/")).json()) as Dump).sessions).toEqual([]);
  });

  it("listOrder: 'reverse' changes the unspecified order; orderBy=name still sorts", async () => {
    const { folder, upload, list } = fresh({ listOrder: "reverse" });
    const dir = await folder("lo");
    for (const n of ["a", "b", "c"]) await upload(dir, n, pattern(1));
    expect((await list(`'${dir}' in parents`, "&fields=files(name)")).files!.map((f) => f.name)).toEqual(["c", "b", "a"]);
    expect((await list(`'${dir}' in parents`, "&orderBy=name&fields=files(name)")).files!.map((f) => f.name)).toEqual(["a", "b", "c"]);
  });

  it("a rename moves modifiedTime; a move alone does not", async () => {
    const { folder, upload, json } = fresh();
    const a = await folder("ra");
    const b = await folder("rb");
    const f = await upload(a, "f", pattern(1));
    const moved = (await (await json("PATCH", `/drive/v3/files/${f.id}?addParents=${b}&removeParents=${a}&fields=modifiedTime`, {})).json()) as DFile;
    expect(moved.modifiedTime).toBe(f.modifiedTime);
    const renamed = (await (await json("PATCH", `/drive/v3/files/${f.id}?fields=modifiedTime`, { name: "g" })).json()) as DFile;
    expect(Date.parse(renamed.modifiedTime!)).toBeGreaterThan(Date.parse(f.modifiedTime!));
  });
});
