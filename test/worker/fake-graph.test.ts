// The fake Microsoft Graph is the oracle for the OneDrive adapter, so it gets its own tests.
// Every case drives a private instance in this isolate (createFakeGraph().handle).
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../fakes/common.js";
import { createFakeGraph, createRoutedFakeGraph, GRAPH_FRAGMENT_ALIGN, type FakeGraphOptions } from "../fakes/fake-graph.js";
import { QuickXorHash, quickXorBase64 } from "../fakes/graph-helpers.js";

type J = Record<string, any>;
type Fake = ReturnType<typeof createFakeGraph>;

const API = "https://graph.microsoft.com/v1.0";
const DATA = "https://data.graph.fake.test/__data/";
const AUTH = { authorization: "Bearer at-1" };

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

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const bytesOf = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const json = async (r: Response) => (await r.json()) as J;

interface Call {
  method?: string;
  body?: BodyInit;
  headers?: Record<string, string>;
}

/** An API request (path after /v1.0, or a full URL such as a nextLink) with the bearer token. */
function api(fake: Fake, path: string, c: Call = {}): Promise<Response> {
  const url = path.startsWith("https://") ? path : API + path;
  const init: RequestInit = { method: c.method ?? "GET", headers: { ...AUTH, ...c.headers } };
  if (c.body !== undefined) init.body = c.body;
  return fake.handle(new Request(url, init));
}

function apiJson(fake: Fake, path: string, method: string, body: unknown): Promise<Response> {
  return api(fake, path, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
}

/** A request to a data URL (no token unless the test adds one). */
function data(fake: Fake, url: string, c: Call = {}): Promise<Response> {
  const init: RequestInit = { method: c.method ?? "GET" };
  if (c.headers) init.headers = c.headers;
  if (c.body !== undefined) init.body = c.body;
  return fake.handle(new Request(url, init));
}

function control(fake: Fake, name: string, body: unknown): Promise<Response> {
  return fake.handle(
    new Request(`https://graph.microsoft.com/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
}

async function mutate(fake: Fake, path: string, bytes: Uint8Array | null, extra: J = {}): Promise<void> {
  const body: J = { path, ...extra };
  if (bytes !== null) body.bytes = b64(bytes);
  const r = await control(fake, "__mutate", body);
  expect(r.status).toBe(204);
}

const mkdir = (fake: Fake, path: string) => mutate(fake, path, null, { kind: "folder" });

const putContent = (fake: Fake, path: string, bytes: Uint8Array, query = "") =>
  api(fake, `/me/drive/root:${path}:/content${query}`, { method: "PUT", body: bytes });

const fragment = (fake: Fake, uploadUrl: string, bytes: Uint8Array, range: string, headers: Record<string, string> = {}) =>
  data(fake, uploadUrl, { method: "PUT", body: bytes, headers: { "content-range": range, ...headers } });

async function session(fake: Fake, path: string, conflict?: string): Promise<string> {
  const item = conflict === undefined ? {} : { "@microsoft.graph.conflictBehavior": conflict };
  const r = await apiJson(fake, `/me/drive/root:${path}:/createUploadSession`, "POST", { item });
  expect(r.status).toBe(200);
  const j = await json(r);
  expect(typeof j.expirationDateTime).toBe("string");
  expect(j.uploadUrl.startsWith(DATA)).toBe(true);
  return j.uploadUrl as string;
}

const item = async (fake: Fake, path: string, query = "") => api(fake, `/me/drive/root:${path}:${query}`);

// ---------------------------------------------------------------------------------------------

describe("fake Graph: auth and addressing", () => {
  it("requires a live bearer token on /v1.0", async () => {
    const fake = createFakeGraph({ isLive: (t) => t === "at-1" });
    const none = await fake.handle(new Request(`${API}/me/drive`));
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).not.toBeNull();
    expect((await json(none)).error.code).toBe("InvalidAuthenticationToken");
    const stale = await fake.handle(new Request(`${API}/me/drive`, { headers: { authorization: "Bearer at-0" } }));
    expect(stale.status).toBe(401);
    const ok = await api(fake, "/me/drive?$select=id,driveType");
    expect(ok.status).toBe(200);
    const drive = await json(ok);
    expect(Object.keys(drive).sort()).toEqual(["driveType", "id"]);
    expect(drive.driveType).toBe("personal");
    expect((await api(fake, `/drives/${encodeURIComponent(drive.id)}/root`)).status).toBe(200);
    expect((await api(fake, "/drives/someone-else/root")).status).toBe(404);
  });

  it("addresses items by path (with or without the closing colon), by id, and by id-relative path", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/a/b/c.txt", pattern(5));
    const byPath = await json(await item(fake, "/a/b/c.txt"));
    const noColon = await json(await api(fake, "/me/drive/root:/a/b/c.txt"));
    expect(noColon.id).toBe(byPath.id);
    const byId = await json(await api(fake, `/me/drive/items/${encodeURIComponent(byPath.id)}`));
    expect(byId.name).toBe("c.txt");
    const folder = await json(await item(fake, "/a"));
    const rel = await json(await api(fake, `/me/drive/items/${encodeURIComponent(folder.id)}:/b/c.txt:`));
    expect(rel.id).toBe(byPath.id);
    expect(byPath.parentReference.path).toMatch(/\/root:\/a\/b$/);
    // Percent-encoded per segment, as Graph documents it.
    await mutate(fake, "/sp ace/\u00e9/x.txt", pattern(2));
    expect((await json(await item(fake, "/sp ace/\u00e9/x.txt"))).parentReference.path).toMatch(/\/root:\/sp%20ace\/%C3%A9$/);
    expect((await item(fake, "/a/missing.txt")).status).toBe(404);
    expect((await json(await item(fake, "/a/missing.txt"))).error.code).toBe("itemNotFound");
  });
});

describe("fake Graph: $select and children", () => {
  it("$select=name,size returns only id, name and size, on items and on children", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/s/a.txt", pattern(10));
    const full = await json(await item(fake, "/s/a.txt"));
    expect(full["@microsoft.graph.downloadUrl"]).toMatch(/^https:\/\/data\.graph\.fake\.test\//);
    expect(full.file.hashes.quickXorHash).toBe(quickXorBase64(pattern(10)));
    expect(full.fileSystemInfo.lastModifiedDateTime).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);

    const sel = await json(await item(fake, "/s/a.txt", "?$select=name,size"));
    expect(Object.keys(sel).sort()).toEqual(["id", "name", "size"]);
    expect(sel.size).toBe(10);

    const kids = await json(await api(fake, "/me/drive/root:/s:/children?$select=name,size"));
    expect(kids.value).toHaveLength(1);
    expect(Object.keys(kids.value[0]).sort()).toEqual(["id", "name", "size"]);

    const bad = await item(fake, "/s/a.txt", "?$select=name,nonsense");
    expect(bad.status).toBe(400);
    expect((await json(bad)).error.code).toBe("invalidRequest");
  });

  it("(plan 2026-11-23 Task 5b) an item read carries @microsoft.graph.downloadUrl only without $select, as Graph did at Gate 2: a file's address serves the bytes without authorization and /__expire-download still expires it; a folder has none", async () => {
    const DL = "@microsoft.graph.downloadUrl";
    const fake = createFakeGraph();
    const bytes = pattern(300, 11);
    await mutate(fake, "/dl5b/f.bin", bytes);
    await mkdir(fake, "/dl5b/sub");

    const whole = await json(await item(fake, "/dl5b/f.bin"));
    expect(whole[DL]).toMatch(/^https:\/\/data\.graph\.fake\.test\/__data\/download\//);
    expect(whole).toMatchObject({ name: "f.bin", size: 300 });
    expect(whole.file.hashes.quickXorHash).toBe(quickXorBase64(bytes));
    expect(DL in (await json(await item(fake, "/dl5b/sub")))).toBe(false);
    // With a $select, one that names the address too: no address, the rest as selected.
    const plain = await json(await item(fake, "/dl5b/f.bin", "?$select=id,name,size"));
    expect(Object.keys(plain).sort()).toEqual(["id", "name", "size"]);
    const named = await item(fake, "/dl5b/f.bin", "?$select=id,@microsoft.graph.downloadUrl");
    expect(named.status).toBe(200);
    expect(Object.keys(await json(named))).toEqual(["id"]);
    // By id as well as by path.
    expect(DL in (await json(await api(fake, `/me/drive/items/${encodeURIComponent(whole.id)}?$select=id,${DL}`)))).toBe(false);
    expect((await json(await api(fake, `/me/drive/items/${encodeURIComponent(whole.id)}`)))[DL]).toEqual(expect.any(String));

    // The address serves the bytes without authorization, refuses a token, and expires on request.
    const address = whole[DL] as string;
    const got = await data(fake, address);
    expect(got.status).toBe(200);
    expect(await bytesOf(got)).toEqual(bytes);
    expect((await data(fake, address, { headers: AUTH })).status).toBe(401);
    expect((await control(fake, "__expire-download", { url: address })).status).toBe(204);
    expect((await data(fake, address)).status).toBe(401);
    // The item answers a fresh one, which works.
    const fresh = (await json(await item(fake, "/dl5b/f.bin")))[DL] as string;
    expect(fresh).not.toBe(address);
    expect(await bytesOf(await data(fake, fresh))).toEqual(bytes);
  });

  it("children page with $top and an @odata.nextLink carrying a $skiptoken", async () => {
    const fake = createFakeGraph();
    for (const n of ["e", "B", "a", "d", "C"]) await mutate(fake, `/p/${n}.txt`, pattern(1));
    const names: string[] = [];
    let next: string | undefined = "/me/drive/root:/p:/children?$top=2&$select=name";
    let pages = 0;
    while (next !== undefined) {
      const r = await api(fake, next);
      expect(r.status).toBe(200);
      const page = await json(r);
      expect(page.value.length).toBeLessThanOrEqual(2);
      names.push(...page.value.map((v: J) => v.name as string));
      next = page["@odata.nextLink"] as string | undefined;
      if (next !== undefined) {
        expect(next.startsWith(`${API}/drives/`)).toBe(true);
        expect(new URL(next).searchParams.get("$skiptoken")).toBeTruthy();
      }
      pages++;
    }
    expect(pages).toBe(3);
    expect(names).toEqual(["a.txt", "B.txt", "C.txt", "d.txt", "e.txt"]);

    // A skip token from another folder is refused.
    await mutate(fake, "/q/x.txt", pattern(1));
    await mutate(fake, "/q/y.txt", pattern(1));
    const first = await json(await api(fake, "/me/drive/root:/q:/children?$top=1"));
    const token = new URL(first["@odata.nextLink"]).searchParams.get("$skiptoken")!;
    expect((await api(fake, `/me/drive/root:/p:/children?$skiptoken=${token}`)).status).toBe(400);
  });

  it("lists remote items with remoteItem and no file or folder facet, and OneNote packages with package", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/r/shared", null, { kind: "remoteItem" });
    await mutate(fake, "/r/notes", null, { kind: "package" });
    const kids = await json(await api(fake, "/me/drive/root:/r:/children"));
    const byName = Object.fromEntries(kids.value.map((v: J) => [v.name, v]));
    expect(byName.shared.remoteItem.folder).toBeDefined();
    expect(byName.shared.file).toBeUndefined();
    expect(byName.shared.folder).toBeUndefined();
    expect(byName.notes.package.type).toBe("oneNote");
    expect(byName.notes.file).toBeUndefined();
  });
});

describe("fake Graph: names", () => {
  it("looks names up case-insensitively and keeps the stored case", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/Docs/Report.TXT", pattern(3));
    const got = await json(await item(fake, "/docs/report.txt"));
    expect(got.name).toBe("Report.TXT");
    const r = await putContent(fake, "/DOCS/REPORT.txt", pattern(4, 9));
    expect(r.status).toBe(200);
    const replaced = await json(r);
    expect(replaced.id).toBe(got.id);
    expect(replaced.name).toBe("Report.TXT");
    expect(replaced.size).toBe(4);
    const dup = await apiJson(fake, "/me/drive/root:/docs:/children", "POST", { name: "report.txt", folder: {} });
    expect(dup.status).toBe(409);
    expect((await json(dup)).error.code).toBe("nameAlreadyExists");
  });

  it('refuses names with " * : < > ? \\ | or control characters, a trailing dot or space, a leading space, or a reserved name', async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/n/ok.txt", pattern(1));
    const bad = ['a"b', "a*b", "a:b", "a<b", "a>b", "a?b", "a\\b", "a|b", "x\u0001y", "trail.", "trail ", " lead", "CON", "con.txt", "LPT1"];
    for (const name of bad) {
      const put = await putContent(fake, `/n/${encodeURIComponent(name)}`, pattern(1));
      expect(put.status, name).toBe(400);
      expect((await json(put)).error.code, name).toBe("invalidRequest");
      const mk = await apiJson(fake, "/me/drive/root:/n:/children", "POST", { name, folder: {} });
      expect(mk.status, name).toBe(400);
      const ren = await apiJson(fake, "/me/drive/root:/n/ok.txt:", "PATCH", { name });
      expect(ren.status, name).toBe(400);
    }
    // Names that merely contain those words or dots are fine.
    expect((await putContent(fake, "/n/console.txt", pattern(1))).status).toBe(201);
    expect((await putContent(fake, "/n/.hidden", pattern(1))).status).toBe(201);
  });
});

describe("fake Graph: simple upload and download", () => {
  it("PUT content creates (201), replaces keeping the id (200), and refuses a body over simpleLimit (413)", async () => {
    const fake = createFakeGraph({ simpleLimit: 100 });
    await mkdir(fake, "/up/new");
    const created = await putContent(fake, "/up/new/deep.bin", pattern(50));
    expect(created.status).toBe(201);
    const first = await json(created);
    const again = await putContent(fake, "/up/new/deep.bin", pattern(60, 3));
    expect(again.status).toBe(200);
    const second = await json(again);
    expect(second.id).toBe(first.id);
    expect(second.size).toBe(60);
    expect(second.eTag).not.toBe(first.eTag);
    expect(second.cTag).not.toBe(first.cTag);
    expect((await putContent(fake, "/up/new/deep.bin", pattern(10), "?@microsoft.graph.conflictBehavior=fail")).status).toBe(409);
    const big = await putContent(fake, "/up/big.bin", pattern(101));
    expect(big.status).toBe(413);
    expect((await item(fake, "/up/big.bin")).status).toBe(404);
  });

  it("GET content is a 302 to a data URL that serves the bytes, honours Range and refuses Authorization", async () => {
    const fake = createFakeGraph();
    const bytes = pattern(1000);
    await mutate(fake, "/dl/f.bin", bytes);
    const r = await api(fake, "/me/drive/root:/dl/f.bin:/content", { headers: { range: "bytes=0-9" } });
    expect(r.status).toBe(302);
    const loc = r.headers.get("location")!;
    expect(loc.startsWith(DATA)).toBe(true);
    const whole = await data(fake, loc);
    expect(whole.status).toBe(200);
    expect(await bytesOf(whole)).toEqual(bytes);
    const part = await data(fake, loc, { headers: { range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(await bytesOf(part)).toEqual(bytes.slice(100, 200));
    expect((await data(fake, loc, { headers: { range: "bytes=5000-" } })).status).toBe(416);
    expect((await data(fake, loc, { headers: AUTH })).status).toBe(401);
    // The item's @microsoft.graph.downloadUrl is a data URL too.
    const meta = await json(await item(fake, "/dl/f.bin"));
    expect((await data(fake, meta["@microsoft.graph.downloadUrl"], { headers: AUTH })).status).toBe(401);
  });
});

describe("fake Graph: upload sessions", () => {
  it("three fragments: wrong offset → 416, status query, replace keeps the id and commits only at the end", async () => {
    const fake = createFakeGraph();
    const old = pattern(77, 1);
    await mutate(fake, "/us/big.bin", old);
    const before = await json(await item(fake, "/us/big.bin"));

    const bytes = pattern(2 * GRAPH_FRAGMENT_ALIGN + 1000);
    const total = bytes.length;
    const url = await session(fake, "/us/big.bin", "replace");
    const a = GRAPH_FRAGMENT_ALIGN;

    // With the token: refused, nothing stored.
    expect((await fragment(fake, url, bytes.slice(0, a), `bytes 0-${a - 1}/${total}`, AUTH)).status).toBe(401);

    const r1 = await fragment(fake, url, bytes.slice(0, a), `bytes 0-${a - 1}/${total}`);
    expect(r1.status).toBe(202);
    expect((await json(r1)).nextExpectedRanges).toEqual([`${a}-${total - 1}`]);

    const again = await fragment(fake, url, bytes.slice(0, a), `bytes 0-${a - 1}/${total}`);
    expect(again.status).toBe(416);
    expect((await json(again)).error.code).toBe("invalidRange");
    const gap = await fragment(fake, url, bytes.slice(2 * a), `bytes ${2 * a}-${total - 1}/${total}`);
    expect(gap.status).toBe(416);

    const status = await data(fake, url);
    expect(status.status).toBe(200);
    expect((await json(status)).nextExpectedRanges).toEqual([`${a}-${total - 1}`]);
    expect((await data(fake, url, { headers: AUTH })).status).toBe(401);

    expect((await fragment(fake, url, bytes.slice(a, 2 * a), `bytes ${a}-${2 * a - 1}/${total}`)).status).toBe(202);
    // Still the old file until the final fragment.
    expect((await json(await item(fake, "/us/big.bin"))).size).toBe(old.length);

    const done = await fragment(fake, url, bytes.slice(2 * a), `bytes ${2 * a}-${total - 1}/${total}`);
    expect(done.status).toBe(200);
    const after = await json(done);
    expect(after.id).toBe(before.id);
    expect(after.size).toBe(total);
    expect(after.file.hashes.quickXorHash).toBe(quickXorBase64(bytes));
    expect((await data(fake, url)).status).toBe(404);

    const loc = (await api(fake, "/me/drive/root:/us/big.bin:/content")).headers.get("location")!;
    expect(await bytesOf(await data(fake, loc))).toEqual(bytes);
  });

  it("a misaligned middle fragment is accepted but the commit fails 400, creates nothing and keeps the session", async () => {
    const fake = createFakeGraph();
    await mkdir(fake, "/mis");
    const bytes = pattern(150_000);
    const url = await session(fake, "/mis/f.bin", "replace");
    expect((await fragment(fake, url, bytes.slice(0, 100_000), `bytes 0-99999/150000`)).status).toBe(202);
    const done = await fragment(fake, url, bytes.slice(100_000), `bytes 100000-149999/150000`);
    expect(done.status).toBe(400);
    expect((await item(fake, "/mis/f.bin")).status).toBe(404);
    // The final fragment's bytes were ignored; the session lives on until it expires.
    const status = await data(fake, url);
    expect(status.status).toBe(200);
    expect((await json(status)).nextExpectedRanges).toEqual(["100000-149999"]);
    expect((await fragment(fake, url, bytes.slice(100_000), `bytes 100000-149999/150000`)).status).toBe(400);
  });

  it("a single final fragment of any size commits and creates the file (201) with the fileSystemInfo asked for", async () => {
    const fake = createFakeGraph();
    await mkdir(fake, "/one");
    const r = await apiJson(fake, "/me/drive/root:/one/f.bin:/createUploadSession", "POST", {
      item: { "@microsoft.graph.conflictBehavior": "replace", fileSystemInfo: { lastModifiedDateTime: "2020-01-02T03:04:05Z" } },
    });
    const url = (await json(r)).uploadUrl as string;
    const done = await fragment(fake, url, pattern(1234), "bytes 0-1233/1234");
    expect(done.status).toBe(201);
    expect((await json(done)).fileSystemInfo.lastModifiedDateTime).toBe("2020-01-02T03:04:05Z");
  });

  it("Content-Range rules: no total, a changed total, a short body → 400; 60 MiB or more → 413", async () => {
    const fake = createFakeGraph();
    await mkdir(fake, "/cr");
    const a = GRAPH_FRAGMENT_ALIGN;
    const url = await session(fake, "/cr/f.bin", "replace");
    const chunk = pattern(a);
    expect((await data(fake, url, { method: "PUT", body: chunk })).status).toBe(400);
    expect((await fragment(fake, url, chunk, `bytes 0-${a - 1}/*`)).status).toBe(400);
    expect((await fragment(fake, url, chunk, `bytes 0-${a}/${3 * a}`)).status).toBe(400);
    expect((await fragment(fake, url, chunk, `bytes 0-${a - 1}/${3 * a}`)).status).toBe(202);
    expect((await fragment(fake, url, chunk, `bytes ${a}-${2 * a - 1}/${3 * a + 1}`)).status).toBe(400);
    // The session is still usable after the refusals.
    expect((await json(await data(fake, url))).nextExpectedRanges).toEqual([`${a}-${3 * a - 1}`]);
    // Refused on the declared range alone, before the body is read: the limit is "less than 60 MiB".
    const fresh = await session(fake, "/cr/huge.bin", "replace");
    const sixty = 60 * 1024 * 1024;
    expect((await fragment(fake, fresh, chunk, `bytes 0-${sixty - 1}/${sixty + 10}`)).status).toBe(413);
  });

  it("conflictBehavior fail with an existing name → 409 at the commit; DELETE cancels; an expired session is 404", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/cf/taken.bin", pattern(5));
    const url = await session(fake, "/cf/taken.bin", "fail");
    const r = await fragment(fake, url, pattern(10), "bytes 0-9/10");
    expect(r.status).toBe(409);
    expect((await json(r)).error.code).toBe("nameAlreadyExists");
    expect((await json(await item(fake, "/cf/taken.bin"))).size).toBe(5);
    // The failed commit keeps the session; once the name is free the same final fragment commits.
    expect((await data(fake, url)).status).toBe(200);
    expect((await api(fake, "/me/drive/root:/cf/taken.bin:", { method: "DELETE" })).status).toBe(204);
    expect((await fragment(fake, url, pattern(10), "bytes 0-9/10")).status).toBe(201);

    const cancel = await session(fake, "/cf/other.bin", "replace");
    expect((await data(fake, cancel, { method: "DELETE" })).status).toBe(204);
    expect((await data(fake, cancel)).status).toBe(404);

    const exp = await session(fake, "/cf/later.bin", "replace");
    expect((await control(fake, "__expire-session", { uploadUrl: exp })).status).toBe(204);
    expect((await data(fake, exp)).status).toBe(404);
    expect((await fragment(fake, exp, pattern(10), "bytes 0-9/10")).status).toBe(404);
  });
});

describe("fake Graph: copy, move, delete", () => {
  async function driveId(fake: Fake): Promise<string> {
    return (await json(await api(fake, "/me/drive"))).id as string;
  }

  it("copy answers 202 with a monitor URL that answers 202 in every state: inProgress, then completed with the new item's id", async () => {
    const fake = createFakeGraph();
    const bytes = pattern(300);
    await mutate(fake, "/cp/src.txt", bytes);
    const dst = await json(await apiJson(fake, "/me/drive/root:/cp:/children", "POST", { name: "dst", folder: {} }));
    const src = await json(await item(fake, "/cp/src.txt"));
    const r = await apiJson(fake, `/me/drive/items/${encodeURIComponent(src.id)}/copy`, "POST", {
      parentReference: { driveId: await driveId(fake), id: dst.id },
      name: "copy.txt",
    });
    expect(r.status).toBe(202);
    expect(await r.text()).toBe("");
    const monitor = r.headers.get("location")!;
    expect(monitor.startsWith(DATA)).toBe(true);
    expect((await data(fake, monitor, { headers: AUTH })).status).toBe(401);

    const p1 = await data(fake, monitor);
    expect(p1.status).toBe(202);
    const first = await json(p1);
    expect(first.status).toBe("inProgress");
    expect(first.operation).toBeUndefined();
    expect((await item(fake, "/cp/dst/copy.txt")).status).toBe(404);
    const p2 = await data(fake, monitor);
    expect(p2.status).toBe(202);
    const done = await json(p2);
    expect(done.status).toBe("completed");
    const copied = await json(await api(fake, `/me/drive/items/${encodeURIComponent(done.resourceId)}`));
    expect(copied.name).toBe("copy.txt");
    expect(copied.file.hashes.quickXorHash).toBe(src.file.hashes.quickXorHash);
    expect(copied.id).not.toBe(src.id);
  });

  it("a copy onto an existing name fails nameAlreadyExists (personal ignores conflictBehavior)", async () => {
    const fake = createFakeGraph({ copyPolls: 1 });
    await mutate(fake, "/cx/a.txt", pattern(3));
    await mutate(fake, "/cx/b.txt", pattern(4));
    const a = await json(await item(fake, "/cx/a.txt"));
    const r = await apiJson(fake, `/me/drive/items/${encodeURIComponent(a.id)}/copy?@microsoft.graph.conflictBehavior=replace`, "POST", {
      name: "B.TXT",
    });
    expect(r.status).toBe(202);
    const failed = await data(fake, r.headers.get("location")!);
    expect(failed.status).toBe(202);
    const m = await json(failed);
    expect(m.status).toBe("failed");
    expect(m.error.code).toBe("nameAlreadyExists");
    expect((await json(await item(fake, "/cx/b.txt"))).size).toBe(4);
  });

  it("move onto an existing name is 409; a rename that only changes case and a move into another folder work; delete is 204 then 404", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/mv/a.txt", pattern(3));
    await mutate(fake, "/mv/b.txt", pattern(4));
    await mutate(fake, "/mv/sub/keep", pattern(1));
    const clash = await apiJson(fake, "/me/drive/root:/mv/a.txt:", "PATCH", { name: "B.txt" });
    expect(clash.status).toBe(409);
    expect((await json(clash)).error.code).toBe("nameAlreadyExists");
    expect((await apiJson(fake, "/me/drive/root:/mv/a.txt:", "PATCH", { name: "A.txt" })).status).toBe(200);
    const sub = await json(await item(fake, "/mv/sub"));
    const moved = await apiJson(fake, "/me/drive/root:/mv/a.txt:", "PATCH", { parentReference: { id: sub.id }, name: "c.txt" });
    expect(moved.status).toBe(200);
    expect((await json(await item(fake, "/mv/sub/c.txt"))).size).toBe(3);
    expect((await apiJson(fake, "/me/drive/root:/mv/sub:", "PATCH", { parentReference: { id: sub.id } })).status).toBe(400);

    expect((await api(fake, "/me/drive/root:/mv/sub:", { method: "DELETE" })).status).toBe(204);
    expect((await item(fake, "/mv/sub/c.txt")).status).toBe(404);
    expect((await api(fake, "/me/drive/root:/mv/sub:", { method: "DELETE" })).status).toBe(404);
  });
});

describe("fake Graph: hashes", () => {
  // From rclone's backend/onedrive/quickxorhash/quickxorhash_test.go (input and digest in base64).
  const VECTORS: [number, string, string][] = [
    [0, "", "AAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    [1, "Sg==", "SgAAAAAAAAAAAAAAAQAAAAAAAAA="],
    [2, "tbQ=", "taAFAAAAAAAAAAAAAgAAAAAAAAA="],
    [3, "0pZP", "0rDEEwAAAAAAAAAAAwAAAAAAAAA="],
    [16, "2fuxhBJXtpWFe8dOfdGeHw==", "O9tHLAghgSvYohKFyMMxnNCHaHg="],
    [20, "T6LYJIfDh81JrAK309H2JMJTXis=", "zBTHrspn3mEcohlJdIUAbjGNaNg="],
    [
      111,
      "jyibxJSzO6ZiZ0O1qe3tG/bvIAYssvukh9suIT5wEy1JBINVgPiqdsTW0cOpP0aUfP7mgqLfADkz" +
        "I/m/GgCuVhr8oFLrOCoTx1/psBOWwhltCbhUx51Icm9aH8tY4Z3ccU+6BKpYQkLCy0B/A9Zc",
      "hZfLIilSITC6N3e3tQ/iSgEzkto=",
    ],
    [
      222,
      "PfxMcUd0vIW6VbHG/uj/Y0W6qEoKmyBD0nYebEKazKaKG+UaDqBEcmQjbfQeVnVLuodMoPp7P7TR" +
        "1htX5n2VnkHh22xDyoJ8C/ZQKiSNqQfXvh83judf4RVr9exJCud8Uvgip6aVZTaPrJHVjQhMCp/d" +
        "EnGvqg0oN5OVkM2qqAXvA0teKUDhgNM71sDBVBCGXxNOR2bpbD1iM4dnuT0ey4L+loXEHTL0fqMe" +
        "UcEi2asgImnlNakwenDzz0x57aBwyq3AspCFGB1ncX4yYCr/OaCcS5OKi/00WH+wNQU3",
      "QX/YEpG0gDsmhEpCdWhsxDzsfVE=",
    ],
    [
      333,
      "w0LGhqU1WXFbdavqDE4kAjEzWLGGzmTNikzqnsiXHx2KRReKVTxkv27u3UcEz9+lbMvYl4xFf2Z4" +
        "aE1xRBBNd1Ke5C0zToSaYw5o4B/7X99nKK2/XaUX1byLow2aju2XJl2OpKpJg+tSJ2fmjIJTkfuY" +
        "Uz574dFX6/VXxSxwGH/xQEAKS5TCsBK3CwnuG1p5SAsQq3gGVozDWyjEBcWDMdy8/AIFrj/y03Lf" +
        "c/RNRCQTAfZbnf2QwV7sluw4fH3XJr07UoD0YqN+7XZzidtrwqMY26fpLZnyZjnBEt1FAZWO7RnK" +
        "G5asg8xRk9YaDdedXdQSJAOy6bWEWlABj+tVAigBxavaluUH8LOj+yfCFldJjNLdi90fVHkUD/m4" +
        "Mr5OtmupNMXPwuG3EQlqWUVpQoYpUYKLsk7a5Mvg6UFkiH596y5IbJEVCI1Kb3D1",
      "e3+wo77iKcILiZegnzyUNcjCdoQ=",
    ],
  ];

  it("QuickXorHash matches the published test vectors, whole and fed in blocks", () => {
    for (const [size, input, digest] of VECTORS) {
      const bytes = unb64(input);
      expect(bytes.length, `size ${size}`).toBe(size);
      expect(quickXorBase64(bytes), `size ${size}`).toBe(digest);
      for (const block of [1, 7, 64, 160, 161]) {
        const h = new QuickXorHash();
        for (let i = 0; i < bytes.length; i += block) h.update(bytes.subarray(i, i + block));
        expect(h.digestBase64(), `size ${size} block ${block}`).toBe(digest);
      }
    }
  });

  async function hashesOf(opts: FakeGraphOptions, bytes: Uint8Array): Promise<J | undefined> {
    const fake = createFakeGraph(opts);
    await mutate(fake, "/h/f.bin", bytes);
    return (await json(await item(fake, "/h/f.bin"))).file.hashes as J | undefined;
  }

  it("personal reports quickXorHash and sha256Hash, business quickXorHash only; the hashes option drops them", async () => {
    const bytes = pattern(500);
    const qx = quickXorBase64(bytes);
    const sha = (await sha256Hex(bytes)).toUpperCase();
    expect(await hashesOf({ driveType: "personal" }, bytes)).toEqual({ quickXorHash: qx, sha256Hash: sha });
    expect(await hashesOf({ driveType: "business" }, bytes)).toEqual({ quickXorHash: qx });
    expect(await hashesOf({ driveType: "personal", hashes: "sha256-only" }, bytes)).toEqual({ sha256Hash: sha });
    expect(await hashesOf({ driveType: "business", hashes: "sha256-only" }, bytes)).toBeUndefined();
    expect(await hashesOf({ driveType: "personal", hashes: "none" }, bytes)).toBeUndefined();
  });
});

describe("fake Graph: faults and control", () => {
  it("429 and 503 faults carry Retry-After (the given one, else 1) and Graph's error shape", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/f/a.txt", pattern(1));
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/f/", status: 429, count: 1, retryAfter: 7 });
    const r = await item(fake, "/f/a.txt");
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("7");
    expect((await json(r)).error.code).toBe("activityLimitReached");
    expect((await item(fake, "/f/a.txt")).status).toBe(200);

    await control(fake, "__fault", { method: "*", pathPrefix: "/__data/download/f/", status: 503, count: 1 });
    const loc = (await api(fake, "/me/drive/root:/f/a.txt:/content")).headers.get("location")!;
    const d = await data(fake, loc);
    expect(d.status).toBe(503);
    expect(d.headers.get("retry-after")).toBe("1");
    expect((await data(fake, loc)).status).toBe(200);
  });

  it("dump shows items, sessions and copies; a guarded instance only accepts scoped control", async () => {
    const fake = createFakeGraph({ guardControl: true });
    await mutate(fake, "/g1/a.txt", pattern(2));
    await mutate(fake, "/g2/b.txt", pattern(2));
    await session(fake, "/g1/up.bin", "replace");
    const dump = await json(await fake.handle(new Request("https://graph.microsoft.com/__dump?prefix=/g1/")));
    expect(dump.items.map((i: J) => i.path)).toEqual(["/g1/a.txt"]);
    expect(dump.sessions.map((s: J) => s.path)).toEqual(["/g1/up.bin"]);
    expect(dump.copies).toEqual([]);

    expect((await control(fake, "__reset", {})).status).toBe(400);
    expect((await control(fake, "__reset", { pathPrefix: "/" })).status).toBe(400);
    expect((await control(fake, "__fault", { method: "*", pathPrefix: "/v1.0/", status: 500, count: 1 })).status).toBe(400);
    expect((await control(fake, "__mutate", { path: "/top.txt", bytes: "AA==" })).status).toBe(400);
    expect((await control(fake, "__reset", { pathPrefix: "/g1/" })).status).toBe(204);
    expect((await item(fake, "/g1/a.txt")).status).toBe(404);
    expect((await item(fake, "/g2/b.txt")).status).toBe(200);
    const after = await json(await fake.handle(new Request("https://graph.microsoft.com/__dump")));
    expect(after.sessions).toEqual([]);
    expect((await control(fake, "__reset", { all: true })).status).toBe(204);
    expect((await item(fake, "/g2/b.txt")).status).toBe(404);
  });
});

describe("fake Graph: stricter cases", () => {
  const enc = encodeURIComponent;

  it("nextExpectedRanges is '<n>-' before the total is known, '<n>-<total-1>' after; the open and split options", async () => {
    const a = GRAPH_FRAGMENT_ALIGN;
    const total = 2 * a + 100;
    const closed = createFakeGraph();
    await mkdir(closed, "/rg");
    const u0 = await session(closed, "/rg/f.bin", "replace");
    expect((await json(await data(closed, u0))).nextExpectedRanges).toEqual(["0-"]);
    const r0 = await fragment(closed, u0, pattern(a), `bytes 0-${a - 1}/${total}`);
    expect((await json(r0)).nextExpectedRanges).toEqual([`${a}-${total - 1}`]);

    const split = createFakeGraph({ nextExpectedRanges: "split" });
    await mkdir(split, "/rg");
    const u1 = await session(split, "/rg/f.bin", "replace");
    const r1 = await fragment(split, u1, pattern(a), `bytes 0-${a - 1}/${total}`);
    const mid = a + Math.floor((total - 1 - a) / 2);
    expect((await json(r1)).nextExpectedRanges).toEqual([`${a}-${mid}`, `${mid + 1}-${total - 1}`]);

    const open = createFakeGraph({ nextExpectedRanges: "open" });
    await mkdir(open, "/rg");
    const u2 = await session(open, "/rg/f.bin", "replace");
    const r2 = await fragment(open, u2, pattern(a), `bytes 0-${a - 1}/${total}`);
    expect((await json(r2)).nextExpectedRanges).toEqual([`${a}-`]);
  });

  it("an upload session addressed by item id replaces that file and keeps its id; a folder id is refused", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/byid/f.bin", pattern(9));
    const before = await json(await item(fake, "/byid/f.bin"));
    const r = await apiJson(fake, `/me/drive/items/${enc(before.id)}/createUploadSession`, "POST", {
      item: { "@microsoft.graph.conflictBehavior": "replace" },
    });
    expect(r.status).toBe(200);
    const url = (await json(r)).uploadUrl as string;
    const done = await fragment(fake, url, pattern(20, 5), "bytes 0-19/20");
    expect(done.status).toBe(200);
    const after = await json(done);
    expect(after.id).toBe(before.id);
    expect(after.size).toBe(20);
    const folder = await json(await item(fake, "/byid"));
    expect((await apiJson(fake, `/me/drive/items/${enc(folder.id)}/createUploadSession`, "POST", {})).status).toBe(400);
  });

  it("rename by id keeps the id and cTag, changes the eTag, and frees the old path", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/rn/old.txt", pattern(6));
    const before = await json(await item(fake, "/rn/old.txt"));
    const r = await apiJson(fake, `/me/drive/items/${enc(before.id)}`, "PATCH", { name: "new.txt" });
    expect(r.status).toBe(200);
    const after = await json(r);
    expect(after.id).toBe(before.id);
    expect(after.name).toBe("new.txt");
    expect(after.cTag).toBe(before.cTag);
    expect(after.eTag).not.toBe(before.eTag);
    expect((await item(fake, "/rn/old.txt")).status).toBe(404);
    expect((await json(await item(fake, "/rn/new.txt"))).id).toBe(before.id);
  });

  it("missing parent folders: 404 by default (simple upload and session), created with autoCreateParents", async () => {
    const strict = createFakeGraph();
    const put = await putContent(strict, "/ap/x/y.bin", pattern(3));
    expect(put.status).toBe(404);
    expect((await json(put)).error.code).toBe("itemNotFound");
    const s = await apiJson(strict, "/me/drive/root:/ap/x/y.bin:/createUploadSession", "POST", {
      item: { "@microsoft.graph.conflictBehavior": "replace" },
    });
    expect(s.status).toBe(404);
    expect((await item(strict, "/ap")).status).toBe(404);

    const loose = createFakeGraph({ autoCreateParents: true });
    expect((await putContent(loose, "/ap/x/y.bin", pattern(3))).status).toBe(201);
    expect((await json(await item(loose, "/ap/x"))).folder).toBeDefined();
  });

  it("children of a file or a remote item → 400", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/ch/f.txt", pattern(1));
    await mutate(fake, "/ch/r", null, { kind: "remoteItem" });
    expect((await api(fake, "/me/drive/root:/ch/f.txt:/children")).status).toBe(400);
    expect((await api(fake, "/me/drive/root:/ch/r:/children")).status).toBe(400);
  });

  it("maxPageSize answers short pages with a nextLink whatever $top asks", async () => {
    const fake = createFakeGraph({ maxPageSize: 2 });
    for (const n of ["a", "b", "c", "d", "e"]) await mutate(fake, `/sp/${n}`, pattern(1));
    const names: string[] = [];
    let next: string | undefined = "/me/drive/root:/sp:/children?$top=999";
    let pages = 0;
    while (next !== undefined) {
      const page = await json(await api(fake, next));
      expect(page.value.length).toBeLessThanOrEqual(2);
      names.push(...page.value.map((v: J) => v.name as string));
      next = page["@odata.nextLink"] as string | undefined;
      if (next !== undefined) expect(new URL(next).searchParams.get("$top")).toBe("999");
      pages++;
    }
    expect(pages).toBe(3);
    expect(names).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("an expired download URL answers 401 (or 410); the item hands out a fresh one", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/ex/f.bin", pattern(10));
    const loc = (await api(fake, "/me/drive/root:/ex/f.bin:/content")).headers.get("location")!;
    expect((await control(fake, "__expire-download", { url: loc })).status).toBe(204);
    const gone = await data(fake, loc);
    expect(gone.status).toBe(401);
    const loc2 = (await api(fake, "/me/drive/root:/ex/f.bin:/content")).headers.get("location")!;
    expect(loc2).not.toBe(loc);
    expect((await data(fake, loc2)).status).toBe(200);
    expect((await control(fake, "__expire-download", { path: "/ex/f.bin", status: 410 })).status).toBe(204);
    expect((await data(fake, loc2)).status).toBe(410);
  });

  it("downloadTag: the file's download URLs (the …/content redirect's and @microsoft.graph.downloadUrl) carry the tag in their token and query, and still serve the bytes; an expired one's successor too", async () => {
    const fake = createFakeGraph();
    const bytes = pattern(50);
    await mutate(fake, "/tag/f.bin", bytes);
    const before = (await api(fake, "/me/drive/root:/tag/f.bin:/content")).headers.get("location")!;
    expect(before).not.toContain("tok7zq");
    await mutate(fake, "/tag/f.bin", bytes, { downloadTag: "tok7zq" });
    expect((await data(fake, before)).status).toBe(404); // the untagged URL is no longer served
    const loc = (await api(fake, "/me/drive/root:/tag/f.bin:/content")).headers.get("location")!;
    // The item read without $select (with one the address is left out: plan 2026-11-23 Task 5b).
    const selected = (await json(await item(fake, "/tag/f.bin")))["@microsoft.graph.downloadUrl"] as string;
    for (const u of [loc, selected]) {
      const url = new URL(u);
      expect(url.pathname.startsWith("/__data/download/tok7zq")).toBe(true);
      expect(url.search).toContain("tok7zq");
      expect(await bytesOf(await data(fake, u))).toEqual(bytes);
    }
    expect((await control(fake, "__expire-download", { url: loc })).status).toBe(204);
    expect((await data(fake, loc)).status).toBe(401);
    const next = (await api(fake, "/me/drive/root:/tag/f.bin:/content")).headers.get("location")!;
    expect(next).not.toBe(loc);
    expect(new URL(next).pathname.startsWith("/__data/download/tok7zq")).toBe(true);
    expect(await bytesOf(await data(fake, next))).toEqual(bytes);
    // Only letters and digits, and only on a file.
    for (const bad of [{ downloadTag: "a/b" }, { downloadTag: "" }, { downloadTag: 7 }, { kind: "folder", downloadTag: "x" }]) {
      expect((await control(fake, "__mutate", { path: "/tag/g", bytes: b64(bytes), ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it("If-Match and If-None-Match are refused 501 on the API and on download URLs, not ignored", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/im/f.bin", pattern(10));
    const meta = await json(await item(fake, "/im/f.bin"));
    const r = await api(fake, "/me/drive/root:/im/f.bin:", { headers: { "if-match": meta.eTag } });
    expect(r.status).toBe(501);
    expect((await json(r)).error.code).toBe("notSupported");
    expect((await api(fake, "/me/drive/root:/im/f.bin:", { method: "DELETE", headers: { "if-match": "*" } })).status).toBe(501);
    expect((await item(fake, "/im/f.bin")).status).toBe(200);
    expect((await data(fake, meta["@microsoft.graph.downloadUrl"], { headers: { "if-none-match": meta.eTag } })).status).toBe(501);
  });

  it("POST children with replace onto an existing folder is refused (501) and keeps its contents; rename picks a free name", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/pr/dir/keep.txt", pattern(1));
    const r = await apiJson(fake, "/me/drive/root:/pr:/children", "POST", {
      name: "dir",
      folder: {},
      "@microsoft.graph.conflictBehavior": "replace",
    });
    expect(r.status).toBe(501);
    expect((await item(fake, "/pr/dir/keep.txt")).status).toBe(200);
    const renamed = await apiJson(fake, "/me/drive/root:/pr:/children", "POST", {
      name: "dir",
      folder: {},
      "@microsoft.graph.conflictBehavior": "rename",
    });
    expect(renamed.status).toBe(201);
    expect((await json(renamed)).name).toBe("dir 1");
  });

  it("remote items can also carry the folder facet beside remoteItem", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/rf/shared", null, { kind: "remoteItem", facet: true });
    const kids = await json(await api(fake, "/me/drive/root:/rf:/children"));
    expect(kids.value[0].remoteItem.folder).toBeDefined();
    expect(kids.value[0].folder).toBeDefined();
  });

  it("a 401 fault answers InvalidAuthenticationToken with WWW-Authenticate; defaultRetryAfter null drops Retry-After", async () => {
    const fake = createFakeGraph({ defaultRetryAfter: null });
    await mutate(fake, "/af/a.txt", pattern(1));
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/af/", status: 401, count: 1 });
    const r = await item(fake, "/af/a.txt");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).not.toBeNull();
    expect((await json(r)).error.code).toBe("InvalidAuthenticationToken");
    expect((await item(fake, "/af/a.txt")).status).toBe(200);
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/af/", status: 429, count: 1 });
    const t = await item(fake, "/af/a.txt");
    expect(t.status).toBe(429);
    expect(t.headers.get("retry-after")).toBeNull();
  });

  it("routed instance: isLive is wired in, and a fault scoped to a folder path also hits items/<id> requests and nextLink pages", async () => {
    const fake = createRoutedFakeGraph({ isLive: (t) => t === "at-1" });
    expect((await fake.handle(new Request(`${API}/me/drive`, { headers: { authorization: "Bearer other" } }))).status).toBe(401);
    await mutate(fake, "/gid/a.txt", pattern(1));
    await mutate(fake, "/gid/sub/x1", pattern(1));
    await mutate(fake, "/gid/sub/x2", pattern(1));
    const a = await json(await item(fake, "/gid/a.txt"));

    const add = await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/gid/", status: 503, count: 1 });
    expect(add.status).toBe(204);
    expect((await api(fake, `/me/drive/items/${enc(a.id)}`)).status).toBe(503);
    expect((await api(fake, `/me/drive/items/${enc(a.id)}`)).status).toBe(200);

    const first = await json(await api(fake, "/me/drive/root:/gid/sub:/children?$top=1"));
    const next = first["@odata.nextLink"] as string;
    expect(next).toContain("/items/");
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/gid/sub:/children", status: 500, count: 1 });
    expect((await api(fake, next)).status).toBe(500);
    expect((await api(fake, next)).status).toBe(200);
    expect((await control(fake, "__reset", { pathPrefix: "/gid/" })).status).toBe(204);
  });
});

describe("fake Graph: monitor variants, download pruning, top-level faults", () => {
  const enc = encodeURIComponent;

  /** Copies /mv/src.txt to /mv/dst.txt (or onto the existing /mv/taken.txt) and returns the monitor URL. */
  async function startCopy(fake: Fake, name = "dst.txt"): Promise<string> {
    await mutate(fake, "/mv/src.txt", pattern(7));
    await mutate(fake, "/mv/taken.txt", pattern(1));
    const src = await json(await item(fake, "/mv/src.txt"));
    const r = await apiJson(fake, `/me/drive/items/${enc(src.id)}/copy`, "POST", { name });
    expect(r.status).toBe(202);
    return r.headers.get("location")!;
  }

  it("monitorStatus 202 (default): every state is 202", async () => {
    const fake = createFakeGraph();
    const m = await startCopy(fake);
    expect((await data(fake, m)).status).toBe(202);
    const done = await data(fake, m);
    expect(done.status).toBe(202);
    expect((await json(done)).status).toBe("completed");
    const fm = await startCopy(fake, "taken.txt");
    expect((await data(fake, fm)).status).toBe(202);
    const failed = await data(fake, fm);
    expect(failed.status).toBe(202);
    expect((await json(failed)).status).toBe("failed");
  });

  it("monitorStatus 200: 202 while in progress, 200 once completed or failed", async () => {
    const fake = createFakeGraph({ monitorStatus: "200" });
    const m = await startCopy(fake);
    const p1 = await data(fake, m);
    expect(p1.status).toBe(202);
    expect((await json(p1)).status).toBe("inProgress");
    const p2 = await data(fake, m);
    expect(p2.status).toBe(200);
    const done = await json(p2);
    expect(done.status).toBe("completed");
    expect((await json(await api(fake, `/me/drive/items/${enc(done.resourceId)}`))).name).toBe("dst.txt");

    const fm = await startCopy(fake, "taken.txt");
    expect((await data(fake, fm)).status).toBe(202);
    const failed = await data(fake, fm);
    expect(failed.status).toBe(200);
    expect((await json(failed)).status).toBe("failed");
  });

  it("monitorStatus 303-on-complete: 202 while in progress, then 303 with no body to the new item's API URL", async () => {
    const fake = createFakeGraph({ monitorStatus: "303-on-complete" });
    const m = await startCopy(fake);
    const p1 = await data(fake, m);
    expect(p1.status).toBe(202);
    expect((await json(p1)).status).toBe("inProgress");
    const p2 = await data(fake, m);
    expect(p2.status).toBe(303);
    expect(await p2.text()).toBe("");
    const loc = p2.headers.get("location")!;
    expect(loc.startsWith(`${API}/drives/`)).toBe(true);
    expect(loc).toContain("/items/");
    // The item URL is an API URL: it needs the token (a follow without one gets 401).
    expect((await fake.handle(new Request(loc))).status).toBe(401);
    const copied = await json(await api(fake, loc));
    expect(copied.name).toBe("dst.txt");
    expect(copied.size).toBe(7);

    // A failed copy is not redirected: 202 with the failure in the body.
    const fm = await startCopy(fake, "taken.txt");
    expect((await data(fake, fm)).status).toBe(202);
    const failed = await data(fake, fm);
    expect(failed.status).toBe(202);
    expect((await json(failed)).status).toBe("failed");
  });

  it("an expired download URL is forgotten with its file: after the delete it answers 404, not 401", async () => {
    const fake = createFakeGraph();
    await mutate(fake, "/xd/f.bin", pattern(4));
    const loc = (await api(fake, "/me/drive/root:/xd/f.bin:/content")).headers.get("location")!;
    expect((await control(fake, "__expire-download", { url: loc })).status).toBe(204);
    expect((await data(fake, loc)).status).toBe(401);
    expect((await api(fake, "/me/drive/root:/xd/f.bin:", { method: "DELETE" })).status).toBe(204);
    expect((await data(fake, loc)).status).toBe(404);

    // A scoped reset forgets them too.
    await mutate(fake, "/xd/g.bin", pattern(4));
    const loc2 = (await api(fake, "/me/drive/root:/xd/g.bin:/content")).headers.get("location")!;
    await control(fake, "__expire-download", { url: loc2 });
    expect((await control(fake, "__reset", { pathPrefix: "/xd/" })).status).toBe(204);
    expect((await data(fake, loc2)).status).toBe(404);
  });

  it("a guarded fault can target a top-level folder's own listing, and a reset of that folder disarms it", async () => {
    const fake = createRoutedFakeGraph();
    await mutate(fake, "/tl/a.txt", pattern(1));
    const add = await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/tl:/children", status: 500, count: 1 });
    expect(add.status).toBe(204);
    expect((await api(fake, "/me/drive/root:/tl:/children")).status).toBe(500);
    expect((await api(fake, "/me/drive/root:/tl:/children")).status).toBe(200);
    // Also reached by id.
    const tl = await json(await item(fake, "/tl"));
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/tl:/children", status: 500, count: 1 });
    expect((await api(fake, `/me/drive/items/${enc(tl.id)}/children`)).status).toBe(500);
    // Armed, then reset away with the folder.
    await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:/tl:/children", status: 500, count: 1 });
    expect((await control(fake, "__reset", { pathPrefix: "/tl/" })).status).toBe(204);
    await mutate(fake, "/tl/b.txt", pattern(1));
    expect((await api(fake, "/me/drive/root:/tl:/children")).status).toBe(200);
    // Still nothing outside one top-level folder.
    expect((await control(fake, "__fault", { method: "GET", pathPrefix: "/v1.0/me/drive/root:", status: 500, count: 1 })).status).toBe(400);
    expect((await control(fake, "__reset", { pathPrefix: "/tl/" })).status).toBe(204);
  });
});
