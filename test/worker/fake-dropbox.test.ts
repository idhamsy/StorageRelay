// The fake Dropbox is the oracle for the Dropbox adapter, so it gets its own tests (plan
// 2026-11-27-dropbox, Task 3a: account, hosts and request forms, paths and names, metadata,
// list_folder, download, upload, create_folder_v2, errors, control; Task 3b adds its part).
// Every case drives a private instance in this isolate (createFakeDropbox().handle).
import { describe, expect, it } from "vitest";
import { fromHex } from "../fakes/common.js";
import { combineBlockDigests, DROPBOX_HASH_BLOCK, dropboxBlockDigests, dropboxContentHash } from "../fakes/dropbox-helpers.js";
import { createFakeDropbox, createRoutedFakeDropbox, type FakeDropboxOptions, type FakeDropboxServer } from "../fakes/fake-dropbox.js";

type J = Record<string, any>;
type Fake = { handle(req: Request): Promise<Response> };

const API = "https://api.dropboxapi.com/2/";
const CONTENT = "https://content.dropboxapi.com/2/";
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

const utf8 = (s: string) => new TextEncoder().encode(s);
const bytesOf = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const json = async (r: Response) => (await r.json()) as J;

/** JSON for the Dropbox-API-Arg header, as an adapter must write it: every character above 0x7E as \uXXXX. */
const esc = (v: unknown) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function rpc(fake: Fake, route: string, args: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fake.handle(
    new Request(API + route, {
      method: "POST",
      body: JSON.stringify(args),
      headers: { ...AUTH, "content-type": "application/json", ...headers },
    }),
  );
}

function upload(fake: Fake, arg: J, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<Response> {
  return fake.handle(
    new Request(`${CONTENT}files/upload`, {
      method: "POST",
      body: bytes,
      headers: { ...AUTH, "content-type": "application/octet-stream", "dropbox-api-arg": esc(arg), ...headers },
    }),
  );
}

const put = (fake: Fake, path: string, bytes: Uint8Array, extra: J = {}) =>
  upload(fake, { path, mode: "add", autorename: false, mute: true, ...extra }, bytes);

function download(fake: Fake, path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fake.handle(new Request(`${CONTENT}files/download`, { method: "POST", headers: { ...AUTH, "dropbox-api-arg": esc({ path }), ...headers } }));
}

function control(fake: Fake, name: string, body: unknown): Promise<Response> {
  return fake.handle(
    new Request(`https://api.dropboxapi.com/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
}

async function seed(fake: Fake, path: string, bytes: Uint8Array | null): Promise<void> {
  const body: J = { path };
  if (bytes === null) body.kind = "folder";
  else body.bytes = b64(bytes);
  const r = await control(fake, "__seed", body);
  expect(r.status, `seed ${path}`).toBe(204);
}

async function ctl(fake: Fake, name: string, body: unknown): Promise<void> {
  const r = await control(fake, name, body);
  expect(r.status, name).toBe(204);
}

/** A 409 whose error_summary is `summary`, then "/", then 0 to 3 dots. */
async function err(r: Response, summary: string): Promise<J> {
  expect(r.status, summary).toBe(409);
  const j = await json(r);
  expect(j.error_summary).toMatch(new RegExp(`^${summary}/\\.{0,3}$`));
  return j;
}

/** A 401 or 429 body: its summary (then 0 to 3 dots, as on every error) and its error value. */
function bodyIs(j: J, summary: string, error: J): void {
  expect(Object.keys(j).sort()).toEqual(["error", "error_summary"]);
  expect(j.error_summary).toMatch(new RegExp(`^${summary}/\\.{0,3}$`));
  expect(j.error).toEqual(error);
}

const meta = (fake: Fake, path: string) => rpc(fake, "files/get_metadata", { path });
const list = (fake: Fake, args: J) => rpc(fake, "files/list_folder", args);
const more = (fake: Fake, cursor: string) => rpc(fake, "files/list_folder/continue", { cursor });
const names = (j: J) => (j.entries as J[]).map((e) => (e[".tag"] === "deleted" ? `-${e.name}` : e.name));
const mk = (fake: Fake, path: string) => rpc(fake, "files/create_folder_v2", { path, autorename: false });

/** A path of exactly `want` characters under /<top>, in names of at most 200 `ch`. */
function pathOf(want: number, top: string, ch: string): string {
  let p = `/${top}`;
  while (p.length + 1 < want) p += `/${ch.repeat(Math.min(200, want - p.length - 1))}`;
  return p;
}

// ---------------------------------------------------------------------------------------------

describe("Dropbox content hash (dropbox-helpers.ts)", () => {
  it("matches the worked example on Dropbox's content-hash page, the empty file, and what Dropbox answered at Gate 0 for the one byte 'x'", async () => {
    const blocks = [
      "2a846fa617c3361fc117e1c5c1e1838c336b6a5cef982c1a2d9bdf68f2f1992a",
      "c68469027410ea393eba6551b9fa1e26db775f00eae70a0c3c129a0011a39cf9",
      "7376192de020925ce6c5ef5a8a0405e931b0a9a8c75517aacd9ca24a8a56818b",
    ].map(fromHex);
    expect(await combineBlockDigests(blocks)).toBe("485291fa0ee50c016982abbfa943957bcd231aae0492ccbaa22c58e3997b35e0");
    // "There is no block for an empty file": SHA-256 of nothing.
    expect(await dropboxBlockDigests(new Uint8Array(0))).toEqual([]);
    expect(await dropboxContentHash(new Uint8Array(0))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    // Gate 0 step 1c: every one-byte "x" file came back with this content_hash.
    expect(await dropboxContentHash(utf8("x"))).toBe("0a325ca303eb3014c43ae004970f343634db176fa1697bcc8c9efac94626488d");
  });

  it("cuts blocks of exactly 4 MiB: one block at 4 MiB, two at 4 MiB + 1, three for the example's shape", async () => {
    expect(DROPBOX_HASH_BLOCK).toBe(4_194_304);
    expect((await dropboxBlockDigests(new Uint8Array(DROPBOX_HASH_BLOCK))).length).toBe(1);
    expect((await dropboxBlockDigests(new Uint8Array(DROPBOX_HASH_BLOCK + 1))).length).toBe(2);
    const data = pattern(2 * DROPBOX_HASH_BLOCK + 1_322_815);
    const by = async (a: number, b: number) => new Uint8Array(await crypto.subtle.digest("SHA-256", data.slice(a, b)));
    const want = await combineBlockDigests([
      await by(0, DROPBOX_HASH_BLOCK),
      await by(DROPBOX_HASH_BLOCK, 2 * DROPBOX_HASH_BLOCK),
      await by(2 * DROPBOX_HASH_BLOCK, data.length),
    ]);
    expect(await dropboxContentHash(data)).toBe(want);
  });
});

describe("fake Dropbox: auth, hosts and request forms", () => {
  it("needs a live bearer token (401 invalid_access_token); /__expire makes a token expired_access_token; a missing scope is missing_scope", async () => {
    const fake = createFakeDropbox({ isLive: (t) => t === "at-1" || t === "at-2" });
    const none = await fake.handle(new Request(`${API}users/get_current_account`, { method: "POST", body: "null", headers: { "content-type": "application/json" } }));
    expect(none.status).toBe(401);
    bodyIs(await json(none), "invalid_access_token", { ".tag": "invalid_access_token" });
    expect((await rpc(fake, "users/get_current_account", null, { authorization: "Bearer at-0" })).status).toBe(401);
    expect((await rpc(fake, "users/get_current_account", null)).status).toBe(200);
    await ctl(fake, "__expire", { accessToken: "at-2" });
    const expired = await rpc(fake, "users/get_current_account", null, { authorization: "Bearer at-2" });
    expect(expired.status).toBe(401);
    expect((await json(expired)).error[".tag"]).toBe("expired_access_token");

    const narrow = createFakeDropbox({ scopes: ["account_info.read", "files.metadata.read"] });
    const dl = await download(narrow, "/a");
    expect(dl.status).toBe(401);
    bodyIs(await json(dl), "missing_scope", { ".tag": "missing_scope", required_scope: "files.content.read" });
    expect((await json(await put(narrow, "/a", utf8("x")))).error.required_scope).toBe("files.content.write");
    expect((await json(await mk(narrow, "/a"))).error.required_scope).toBe("files.content.write");
    expect((await meta(narrow, "/a")).status).toBe(409); // has its scope: not found
  });

  it("serves RPC routes on the API host and content routes on the content host only; unknown routes are 501", async () => {
    const fake = createFakeDropbox();
    const post = (url: string) => fake.handle(new Request(url, { method: "POST", headers: AUTH }));
    for (const url of [
      `${CONTENT}files/get_metadata`,
      `${API}files/upload`,
      `${API}files/download`,
      `${CONTENT}files/delete_v2`,
      `${CONTENT}files/move_v2`,
      `${CONTENT}files/copy_v2`,
      `${API}files/upload_session/start`,
      `${API}files/upload_session/append_v2`,
      `${API}files/upload_session/finish`,
    ]) {
      expect((await post(url)).status, url).toBe(404);
    }
    for (const url of [`${API}files/permanently_delete`, `${API}files/list_folder/longpoll`, `${CONTENT}files/upload_session/finish_batch`]) {
      expect((await post(url)).status, url).toBe(501);
    }
    expect((await fake.handle(new Request(`${API}files/get_metadata`, { headers: AUTH }))).status).toBe(400); // GET
    expect((await post("https://www.dropbox.com/2/files/get_metadata")).status).toBe(404);
    expect((await post(`${API}files/get_metadata`.replace("/2/", "/1/"))).status).toBe(404);
  });

  it("RPC: a JSON body with application/json only; get_current_account takes null or no body at all; an unknown field or an argument header is 400 text", async () => {
    const fake = createFakeDropbox();
    const raw = (route: string, body: string | null, headers: Record<string, string>) =>
      fake.handle(new Request(API + route, { method: "POST", ...(body === null ? {} : { body }), headers: { ...AUTH, ...headers } }));
    const plain = await raw("files/get_metadata", '{"path":"/a"}', { "content-type": "text/plain" });
    expect(plain.status).toBe(400);
    expect(plain.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await plain.text()).toMatch(/^Error in call to API function "files\/get_metadata": /);
    expect((await raw("files/get_metadata", '{"path":', { "content-type": "application/json" })).status).toBe(400);
    expect((await raw("files/get_metadata", '{"path":"/a"}', { "content-type": "application/json; charset=utf-8" })).status).toBe(409);
    expect((await rpc(fake, "files/get_metadata", { path: "/a", bogus: true })).status).toBe(400);
    expect((await rpc(fake, "files/get_metadata", { path: 7 })).status).toBe(400);
    expect((await rpc(fake, "files/get_metadata", { path: "/a" }, { "dropbox-api-arg": '{"path":"/a"}' })).status).toBe(400);

    expect((await raw("users/get_current_account", "null", { "content-type": "application/json" })).status).toBe(200);
    expect((await raw("users/get_current_account", null, {})).status).toBe(200);
    expect((await raw("users/get_current_account", "", { "content-type": "application/json" })).status).toBe(400);
    expect((await raw("users/get_current_account", "{}", { "content-type": "application/json" })).status).toBe(400);
  });

  it("content: the argument header must be JSON with \\u escapes (a raw character above 0x7E is 400); upload needs application/octet-stream; download takes no body, the arg query instead of the header, never both", async () => {
    const fake = createFakeDropbox();
    const raw = (headers: Record<string, string>, body: BodyInit | null, query = "") =>
      fake.handle(new Request(`${CONTENT}files/upload${query}`, { method: "POST", ...(body === null ? {} : { body }), headers: { ...AUTH, ...headers } }));
    const octet = { "content-type": "application/octet-stream" };
    const arg = { path: "/c/\u00e9t\u00e9.txt", mode: "add" };
    // An adapter that forgets the escaping fails here: é is one byte above 0x7E, and DEL is 0x7F.
    expect((await raw({ ...octet, "dropbox-api-arg": JSON.stringify(arg) }, utf8("x"))).status).toBe(400);
    expect((await raw({ ...octet, "dropbox-api-arg": JSON.stringify({ path: "/c/a\u007fb" }) }, utf8("x"))).status).toBe(400);
    const good = await raw({ ...octet, "dropbox-api-arg": esc(arg) }, utf8("x"));
    expect(good.status).toBe(200);
    expect((await json(good)).name).toBe("\u00e9t\u00e9.txt");
    expect((await raw({ ...octet, "dropbox-api-arg": "{path:" }, utf8("x"))).status).toBe(400);
    expect((await raw(octet, utf8("x"))).status).toBe(400); // no argument
    expect((await raw({ ...octet }, utf8("x"), `?arg=${encodeURIComponent(esc(arg))}`)).status).toBe(400); // upload: header only
    expect((await raw({ "content-type": "application/json", "dropbox-api-arg": esc(arg) }, '{"a":1}')).status).toBe(400);
    expect((await raw({ "dropbox-api-arg": esc({ path: "/c/n" }) }, utf8("x"))).status).toBe(400); // no Content-Type

    await seed(fake, "/c/d.bin", utf8("data"));
    const dl = (headers: Record<string, string>, body: BodyInit | null, query = "") =>
      fake.handle(new Request(`${CONTENT}files/download${query}`, { method: "POST", ...(body === null ? {} : { body }), headers: { ...AUTH, ...headers } }));
    const q = `?arg=${encodeURIComponent(JSON.stringify({ path: "/c/d.bin" }))}`;
    const viaQuery = await dl({}, null, q);
    expect(viaQuery.status).toBe(200);
    expect(new TextDecoder().decode(await bytesOf(viaQuery))).toBe("data");
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }) }, null, q)).status).toBe(400);
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }) }, "x")).status).toBe(400);
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }), "content-type": "application/json" }, null)).status).toBe(400);
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }), "content-type": "application/x-www-form-urlencoded" }, null)).status).toBe(400);
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }), "content-type": "text/plain; charset=utf-8" }, null)).status).toBe(200);
    expect((await dl({ "dropbox-api-arg": esc({ path: "/c/d.bin" }), "content-type": "application/octet-stream" }, null)).status).toBe(200);
  });

  it("a request body over maxBody is 413, as Cloudflare answers it", async () => {
    const fake = createFakeDropbox({ maxBody: 10 });
    expect((await put(fake, "/big/ten", new Uint8Array(10))).status).toBe(200);
    const over = await put(fake, "/big/eleven", new Uint8Array(11));
    expect(over.status).toBe(413);
    // The cap is on every request body, so a get_metadata call (a JSON body over 10 bytes) would
    // be refused too: the fake's own state says what was stored.
    const dump = await json(await fake.handle(new Request("https://api.dropboxapi.com/__dump?prefix=/big/")));
    expect((dump.items as J[]).map((i) => i.path)).toEqual(["/big", "/big/ten"]);
  });
});

describe("fake Dropbox: account", () => {
  it("get_current_account answers the account with a user root; the team option names a team root", async () => {
    const j = await json(await rpc(createFakeDropbox(), "users/get_current_account", null));
    expect(j.account_id).toMatch(/^dbid:/);
    expect(j.email).toBe("dropbox.user@example.com");
    expect(j.name.display_name).toBe("Fake Dropbox User");
    expect(j.account_type).toEqual({ ".tag": "basic" });
    expect(j.root_info[".tag"]).toBe("user");
    expect(j.root_info.root_namespace_id).toBe(j.root_info.home_namespace_id);
    expect(j.team).toBeUndefined();

    const team = await json(
      await rpc(createFakeDropbox({ account: { accountId: "dbid:team-member", email: "m@example.com", displayName: "Team Member", team: true } }), "users/get_current_account", null),
    );
    expect(team.account_id).toBe("dbid:team-member");
    expect(team.account_type).toEqual({ ".tag": "business" });
    expect(team.root_info[".tag"]).toBe("team");
    expect(team.root_info.root_namespace_id).not.toBe(team.root_info.home_namespace_id);
    expect(typeof team.root_info.home_path).toBe("string");
    expect(typeof team.team_member_id).toBe("string");
  });
});

describe("fake Dropbox: paths and names", () => {
  it("'' is the root for list_folder only, where '/' is 400 with Dropbox's text; elsewhere '/' and malformed paths are path/malformed_path with a null member and no user_message; a relative path is 400, an id 501", async () => {
    const fake = createFakeDropbox();
    expect((await meta(fake, "")).status).toBe(400);
    expect((await download(fake, "")).status).toBe(400);
    expect((await list(fake, { path: "" })).status).toBe(200);
    const slash = await list(fake, { path: "/" });
    expect(slash.status).toBe(400);
    expect(await slash.text()).toBe('Error in call to API function "files/list_folder": request body: path: Specify the root folder as an empty string rather than as "/".');
    for (const p of ["/", "/a/", "/a ", "/a//b", "/a/./b", "/a/../b", "/a\\b", "/a\u0000b", "/dir /f", "/a\t"]) {
      const j = await err(await meta(fake, p), "path/malformed_path");
      expect(j.error, JSON.stringify(p)).toEqual({ ".tag": "path", path: { ".tag": "malformed_path", malformed_path: null } });
      expect(j.user_message).toBeUndefined();
    }
    expect((await meta(fake, "relative/path")).status).toBe(400);
    expect((await meta(fake, "id:a4ayc_80_OEAAAAAAAAAXw")).status).toBe(501);
    expect((await meta(fake, "rev:a1c10ce0dd78")).status).toBe(501);
  });

  it("a name of 255 UTF-8 bytes is accepted and 256 refused (Gate 0 1b, the strictest unit); a path of 4000 characters accepted and 4001 refused, counted in characters, not bytes (Gate 0 1a-1d)", async () => {
    const fake = createFakeDropbox();
    expect((await mk(fake, `/names/${"n".repeat(255)}`)).status).toBe(200);
    const long = await err(await mk(fake, `/names/${"n".repeat(256)}`), "path/malformed_path");
    expect(long.error).toEqual({ ".tag": "path", path: { ".tag": "malformed_path", malformed_path: null } });
    // "é" is 2 UTF-8 bytes: 127 of them and an "a" is 255 bytes; 128 of them is 256 bytes, 128 characters.
    const eAcute = String.fromCharCode(0xe9);
    expect(utf8(`${eAcute.repeat(127)}a`).length).toBe(255);
    expect((await mk(fake, `/names/${eAcute.repeat(127)}a`)).status).toBe(200);
    await err(await mk(fake, `/names/${eAcute.repeat(128)}`), "path/malformed_path");
    expect((await put(fake, `/names/f/${eAcute.repeat(128)}`, utf8("x"))).status).toBe(409);
    const p4000 = pathOf(4000, "p4000", "a");
    const p4001 = pathOf(4001, "q4001", "a");
    expect([p4000.length, p4001.length]).toEqual([4000, 4001]);
    expect((await mk(fake, p4000)).status).toBe(200);
    await err(await mk(fake, p4001), "path/malformed_path");
    expect((await put(fake, `${pathOf(4000, "f4000", "b")}`, utf8("x"))).status).toBe(200);
    // About 2,020 characters, over 4,000 UTF-8 bytes: accepted, as at Gate 0 step 1d.
    let p = "/u";
    for (let i = 0; i < 20; i++) p += `/${"\u00e9".repeat(100)}`;
    expect(utf8(p).length).toBeGreaterThan(4000);
    expect((await put(fake, p, utf8("x"))).status).toBe(200);
  });

  it("names are case-insensitive and case-preserving; a decomposed name is stored composed (NFC) and found by either form; answers escape non-ASCII", async () => {
    const fake = createFakeDropbox();
    const created = await mk(fake, "/Case/Nfd-e\u0301");
    expect(created.status).toBe(200);
    const raw = await created.text();
    expect(raw).toContain("\\u00e9");
    expect(raw).not.toContain("\u00e9");
    expect(raw).not.toContain("\u0301");
    const m = JSON.parse(raw).metadata as J;
    expect(m.name).toBe("Nfd-\u00e9");
    expect(m.path_lower).toBe("/case/nfd-\u00e9");
    for (const p of ["/case/NFD-\u00e9", "/CASE/nfd-e\u0301"]) {
      const r = await meta(fake, p);
      expect(r.status, p).toBe(200);
      expect((await json(r)).name).toBe("Nfd-\u00e9");
    }
  });

  it("disallowed names are refused on writes in any case; '? < > : * \" |' are stored; a read of such a name is simply not found", async () => {
    const fake = createFakeDropbox();
    const j = await err(await put(fake, "/w/Thumbs.db", utf8("x")), "path/disallowed_name");
    // upload's write errors are UploadWriteFailed: the WriteError is under `reason`, not `path`.
    expect(j.error[".tag"]).toBe("path");
    expect(j.error.reason).toEqual({ ".tag": "disallowed_name" });
    expect(typeof j.error.upload_session_id).toBe("string");
    expect(j.error.path).toBeUndefined();
    for (const name of ["desktop.ini", ".DS_Store", "Icon\r", ".dropbox", ".Dropbox.Attr"]) {
      const e = await err(await mk(fake, `/w/${name}`), "path/disallowed_name");
      expect(e.error, name).toEqual({ ".tag": "path", path: { ".tag": "disallowed_name" } });
    }
    await err(await mk(fake, "/w/thumbs.db/inner"), "path/disallowed_name");
    const odd = await put(fake, '/w/a?<>:*"|.txt', utf8("x"));
    expect(odd.status).toBe(200);
    expect((await json(odd)).name).toBe('a?<>:*"|.txt');
    await err(await meta(fake, "/w/thumbs.db"), "path/not_found");
  });
});

describe("fake Dropbox: metadata", () => {
  it("a file: no .tag in upload's answer, .tag in get_metadata's; rev of 21 hex new on every write, id kept; content_hash; whole-second times; inner path_display components lower-cased; keys sorted", async () => {
    const fake = createFakeDropbox();
    const bytes = utf8("hello");
    const up = await put(fake, "/Meta/Sub/File.TXT", bytes, { client_modified: "2020-01-02T03:04:05Z" });
    expect(up.status).toBe(200);
    const f = await json(up);
    expect(Object.keys(f)).toEqual([...Object.keys(f)].sort());
    expect(f[".tag"]).toBeUndefined();
    expect(f.name).toBe("File.TXT");
    expect(f.path_display).toBe("/meta/sub/File.TXT");
    expect(f.path_lower).toBe("/meta/sub/file.txt");
    expect(f.id).toMatch(/^id:[A-Za-z0-9_-]{22}$/);
    expect(f.rev).toMatch(/^[0-9a-f]{21}$/);
    expect(f.size).toBe(5);
    expect(f.content_hash).toBe(await dropboxContentHash(bytes));
    expect(f.is_downloadable).toBe(true);
    expect(f.client_modified).toBe("2020-01-02T03:04:05Z");
    expect(f.server_modified).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(f.export_info).toBeUndefined();
    expect(f.symlink_info).toBeUndefined();

    const got = await json(await meta(fake, "/meta/sub/file.txt"));
    expect(got[".tag"]).toBe("file");
    expect(got.rev).toBe(f.rev);
    const again = await json(await put(fake, "/Meta/Sub/File.TXT", utf8("other"), { mode: "overwrite" }));
    expect(again.id).toBe(f.id);
    expect(again.rev).not.toBe(f.rev);
    expect(again.rev).toMatch(/^[0-9a-f]{21}$/);

    const folder = await json(await meta(fake, "/META/sub"));
    expect(Object.keys(folder)).toEqual([".tag", "id", "name", "path_display", "path_lower", "property_groups"]);
    expect(folder).toMatchObject({ ".tag": "folder", name: "Sub", path_display: "/meta/Sub", path_lower: "/meta/sub" });
    const made = await json(await mk(fake, "/Meta/New"));
    expect(Object.keys(made)).toEqual(["metadata"]);
    expect(made.metadata[".tag"]).toBeUndefined();
    expect(made.metadata.name).toBe("New");
  });

  it("/__mutate marks a file not downloadable (export_info), drops its content_hash, or gives it symlink_info", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/m/paper", utf8("p"));
    await ctl(fake, "__mutate", { path: "/m/paper", downloadable: false, exportAs: "pdf" });
    const paper = await json(await meta(fake, "/m/paper"));
    expect(paper.is_downloadable).toBe(false);
    expect(paper.export_info).toEqual({ export_as: "pdf" });
    await seed(fake, "/m/nohash", utf8("n"));
    await ctl(fake, "__mutate", { path: "/m/nohash", contentHash: false });
    expect("content_hash" in (await json(await meta(fake, "/m/nohash")))).toBe(false);
    await seed(fake, "/m/link", utf8("l"));
    await ctl(fake, "__mutate", { path: "/m/link", symlink: "/elsewhere" });
    expect((await json(await meta(fake, "/m/link"))).symlink_info).toEqual({ target: "/elsewhere" });
    expect((await control(fake, "__mutate", { path: "/m", downloadable: false })).status).toBe(400); // a folder
  });
});

describe("fake Dropbox: list_folder", () => {
  it("lists one folder by folded name with .tag on each entry, in pages of limit, through continue", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/L/b", utf8("b"));
    await seed(fake, "/L/A", utf8("a"));
    await seed(fake, "/L/c", utf8("c"));
    await seed(fake, "/L/D/inner", utf8("i"));
    const first = await json(await list(fake, { path: "/l", limit: 2 }));
    expect(names(first)).toEqual(["A", "b"]);
    expect(first.has_more).toBe(true);
    expect(typeof first.cursor).toBe("string");
    expect((first.entries as J[]).map((e) => e[".tag"])).toEqual(["file", "file"]);
    const second = await json(await more(fake, first.cursor));
    expect(names(second)).toEqual(["c", "D"]);
    expect((second.entries as J[])[1]![".tag"]).toBe("folder");
    expect(second.has_more).toBe(false);
    expect(second.cursor).not.toBe(first.cursor);
  });

  it("limit is 1 to 2000 (else 400) and 500 by default; maxPage caps it; recursive and include_deleted are 501; a file is not_folder, nothing not_found", async () => {
    const fake = createFakeDropbox();
    for (let i = 0; i < 501; i++) await seed(fake, `/many/f${String(i).padStart(3, "0")}`, utf8("x"));
    const page = await json(await list(fake, { path: "/many" }));
    expect(page.entries.length).toBe(500);
    expect(page.has_more).toBe(true);
    expect((await json(await more(fake, page.cursor))).entries.length).toBe(1);
    expect((await list(fake, { path: "/many", limit: 0 })).status).toBe(400);
    expect((await list(fake, { path: "/many", limit: 2001 })).status).toBe(400);
    expect((await list(fake, { path: "/many", limit: 2000 })).status).toBe(200);
    expect((await list(fake, { path: "/many", recursive: true })).status).toBe(501);
    expect((await list(fake, { path: "/many", include_deleted: true })).status).toBe(501);
    expect((await list(fake, { path: "/many", recursive: false, include_deleted: false, include_mounted_folders: true })).status).toBe(200);
    await err(await list(fake, { path: "/many/f000" }), "path/not_folder");
    await err(await list(fake, { path: "/nothing" }), "path/not_found");

    const capped = createFakeDropbox({ maxPage: 1 });
    await seed(capped, "/cap/a", utf8("a"));
    await seed(capped, "/cap/b", utf8("b"));
    const one = await json(await list(capped, { path: "/cap", limit: 10 }));
    expect(names(one)).toEqual(["a"]);
    expect(one.has_more).toBe(true);
  });

  it("the cursor is a change feed: a file changed between pages comes again, a new one comes, a deleted one comes as deleted; a cursor can be used again", async () => {
    const fake = createFakeDropbox();
    for (const n of ["a", "b", "c"]) await seed(fake, `/F/${n}`, utf8(n));
    const p1 = await json(await list(fake, { path: "/F", limit: 1 }));
    expect(names(p1)).toEqual(["a"]);
    await seed(fake, "/F/a", utf8("changed"));
    await seed(fake, "/F/d", utf8("d"));
    await ctl(fake, "__delete", { path: "/F/b" });
    const p2 = await json(await more(fake, p1.cursor));
    expect(names(p2)).toEqual(["c"]); // b, deleted since, is not served from the first listing
    expect(p2.has_more).toBe(true);
    const seen: string[] = [];
    let cur = p2;
    while (cur.has_more) {
      cur = await json(await more(fake, cur.cursor));
      seen.push(...names(cur));
    }
    expect(seen).toEqual(["a", "d", "-b"]); // the same path "a" arrives twice across pages
    const again = await json(await more(fake, p1.cursor));
    expect(names(again)).toEqual(["c"]);
    // The deleted entry's shape.
    const del = createFakeDropbox();
    await seed(del, "/G/Gone", utf8("g"));
    const g = await json(await list(del, { path: "/G" }));
    await ctl(del, "__delete", { path: "/G/Gone" });
    expect((await json(await more(del, g.cursor))).entries).toEqual([{ ".tag": "deleted", name: "Gone", path_lower: "/g/gone", path_display: "/g/Gone" }]);
    // A drained cursor serves later changes.
    await seed(fake, "/F/e", utf8("e"));
    expect(names(await json(await more(fake, cur.cursor)))).toEqual(["e"]);
  });

  it("/__reset-cursors makes continue answer 409 reset; an unknown cursor is 400; the folder deleted is path/not_found", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/R/a", utf8("a"));
    await seed(fake, "/Q/a", utf8("a"));
    const r = await json(await list(fake, { path: "/R" }));
    const q = await json(await list(fake, { path: "/Q" }));
    await ctl(fake, "__reset-cursors", { pathPrefix: "/r/" });
    const reset = await err(await more(fake, r.cursor), "reset");
    expect(reset.error).toEqual({ ".tag": "reset" });
    expect((await more(fake, q.cursor)).status).toBe(200);
    expect((await more(fake, "AAFnot-a-cursor")).status).toBe(400);
    await ctl(fake, "__delete", { path: "/Q" });
    await err(await more(fake, q.cursor), "path/not_found");
  });

  it("two identical list calls in flight at once: one is 429 too_many_requests with Retry-After 1; different folders, or listRateLimit false, both pass", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/T/a", utf8("a"));
    await seed(fake, "/U/a", utf8("a"));
    const [x, y] = await Promise.all([list(fake, { path: "/T" }), list(fake, { path: "/T" })]);
    const limited = x.status === 429 ? x : y;
    expect([x.status, y.status].sort()).toEqual([200, 429]);
    expect(limited.headers.get("retry-after")).toBe("1");
    bodyIs(await json(limited), "too_many_requests", { reason: { ".tag": "too_many_requests" }, retry_after: 1 });
    const [t, u] = await Promise.all([list(fake, { path: "/T" }), list(fake, { path: "/U" })]);
    expect([t.status, u.status]).toEqual([200, 200]);
    const page = await json(await list(fake, { path: "/T" }));
    const [c1, c2] = await Promise.all([more(fake, page.cursor), more(fake, page.cursor)]);
    expect([c1.status, c2.status].sort()).toEqual([200, 429]);

    const calm = createFakeDropbox({ listRateLimit: false });
    await seed(calm, "/T/a", utf8("a"));
    const [m, n] = await Promise.all([list(calm, { path: "/T" }), list(calm, { path: "/T" })]);
    expect([m.status, n.status]).toEqual([200, 200]);
  });

  it("include_non_downloadable_files false leaves out files that cannot be downloaded (listed by default)", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/N/a", utf8("a"));
    await seed(fake, "/N/b", utf8("b"));
    await ctl(fake, "__mutate", { path: "/N/b", downloadable: false });
    expect(names(await json(await list(fake, { path: "/N" })))).toEqual(["a", "b"]);
    expect(names(await json(await list(fake, { path: "/N", include_non_downloadable_files: false })))).toEqual(["a"]);
  });
});

describe("fake Dropbox: download", () => {
  it("serves the bytes with Dropbox-API-Result (non-ASCII escaped, no .tag); a single Range is 206 with Content-Range; unsatisfiable 416; ignoreRange 200", async () => {
    const fake = createFakeDropbox();
    const data = pattern(1000);
    await seed(fake, "/D/\u00e9.bin", data);
    const whole = await download(fake, "/d/\u00c9.BIN");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("content-type")).toBe("application/octet-stream");
    const result = whole.headers.get("dropbox-api-result")!;
    expect(result).toContain("\\u00e9");
    expect(/[^\u0000-\u007e]/.test(result)).toBe(false);
    const parsed = JSON.parse(result) as J;
    expect(parsed[".tag"]).toBeUndefined();
    expect(parsed).toMatchObject({ name: "\u00e9.bin", size: 1000, content_hash: await dropboxContentHash(data) });
    expect(await bytesOf(whole)).toEqual(data);

    const part = await download(fake, "/D/\u00e9.bin", { range: "bytes=100-199" });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 100-199/1000");
    expect(part.headers.get("dropbox-api-result")).not.toBeNull();
    expect(await bytesOf(part)).toEqual(data.slice(100, 200));
    const beyond = await download(fake, "/D/\u00e9.bin", { range: "bytes=2000-" });
    expect(beyond.status).toBe(416);
    await beyond.body?.cancel();

    const ignoring = createFakeDropbox({ ignoreRange: true });
    await seed(ignoring, "/D/f", data);
    const all = await download(ignoring, "/D/f", { range: "bytes=100-199" });
    expect(all.status).toBe(200);
    expect(all.headers.get("content-range")).toBeNull();
    expect(await bytesOf(all)).toEqual(data);
  });

  it("a folder is path/not_file, nothing path/not_found, a restricted file path/restricted_content, a non-downloadable one unsupported_file", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/E/dir", null);
    await err(await download(fake, "/E/dir"), "path/not_file");
    const missing = await err(await download(fake, "/E/none"), "path/not_found");
    expect(missing.error).toEqual({ ".tag": "path", path: { ".tag": "not_found" } });
    await seed(fake, "/E/r", utf8("r"));
    await ctl(fake, "__restrict", { path: "/E/r" });
    await err(await download(fake, "/E/r"), "path/restricted_content");
    await ctl(fake, "__restrict", { path: "/E/r", restricted: false });
    expect((await download(fake, "/E/r")).status).toBe(200);
    await seed(fake, "/E/p", utf8("p"));
    await ctl(fake, "__mutate", { path: "/E/p", downloadable: false });
    const paper = await err(await download(fake, "/E/p"), "unsupported_file");
    expect(paper.error).toEqual({ ".tag": "unsupported_file" });
  });
});

describe("fake Dropbox: upload", () => {
  it("add creates the file and its parents; onto identical bytes it answers that file and rev; onto other bytes or a folder it conflicts, in UploadWriteFailed's shape", async () => {
    const fake = createFakeDropbox();
    const first = await json(await put(fake, "/A/sub/f", utf8("x")));
    expect((await json(await meta(fake, "/A/sub")))[".tag"]).toBe("folder");
    const same = await json(await put(fake, "/a/SUB/F", utf8("x")));
    expect([same.id, same.rev, same.name]).toEqual([first.id, first.rev, "f"]);
    const clash = await err(await put(fake, "/A/sub/f", utf8("y")), "path/conflict/file");
    expect(clash.error.reason).toEqual({ ".tag": "conflict", conflict: { ".tag": "file" } });
    expect(typeof clash.error.upload_session_id).toBe("string");
    expect(clash.user_message).toEqual({ locale: "en", text: "file" });
    const onFolder = await err(await put(fake, "/A/sub", utf8("x")), "path/conflict/folder");
    expect(onFolder.error.reason).toEqual({ ".tag": "conflict", conflict: { ".tag": "folder" } });
    const under = await err(await put(fake, "/A/sub/f/g", utf8("x")), "path/conflict/file_ancestor");
    expect(under.error.reason).toEqual({ ".tag": "conflict", conflict: { ".tag": "file_ancestor" } });
    expect((await json(await meta(fake, "/A/sub/f"))).rev).toBe(first.rev);
  });

  it("overwrite replaces, keeping the id and the stored name; update replaces only with the file's rev; onto identical bytes any rev answers the file; update of nothing writes", async () => {
    const fake = createFakeDropbox();
    const v1 = await json(await put(fake, "/U/f.txt", utf8("one")));
    const v2 = await json(await put(fake, "/u/F.TXT", utf8("two"), { mode: "overwrite" }));
    expect([v2.id, v2.name]).toEqual([v1.id, "f.txt"]);
    expect(v2.rev).not.toBe(v1.rev);
    await err(await put(fake, "/U/f.txt", utf8("three"), { mode: { ".tag": "update", update: v1.rev } }), "path/conflict/file");
    const v3 = await json(await put(fake, "/U/f.txt", utf8("three"), { mode: { ".tag": "update", update: v2.rev } }));
    expect([v3.id, v3.size]).toEqual([v1.id, 5]);
    expect(v3.rev).not.toBe(v2.rev);
    const stale = await json(await put(fake, "/U/f.txt", utf8("three"), { mode: { ".tag": "update", update: v1.rev } }));
    expect(stale.rev).toBe(v3.rev);
    const fresh = await put(fake, "/U/new.txt", utf8("n"), { mode: { ".tag": "update", update: "0123456789" } });
    expect(fresh.status).toBe(200);
  });

  it("strict_conflict: identical bytes conflict, and an update of a missing file conflicts", async () => {
    const fake = createFakeDropbox();
    await put(fake, "/S/f", utf8("x"));
    await err(await put(fake, "/S/f", utf8("x"), { strict_conflict: true }), "path/conflict/file");
    await err(await put(fake, "/S/missing", utf8("x"), { mode: { ".tag": "update", update: "0123456789" }, strict_conflict: true }), "path/conflict/file");
    expect((await put(fake, "/S/f", utf8("x"), { mode: "overwrite", strict_conflict: true })).status).toBe(200);
  });

  it("argument forms: the bare string 'update', an update without a rev, an unknown tag, a bad client_modified → 400; tagged add and overwrite accepted; autorename and property groups → 501", async () => {
    const fake = createFakeDropbox();
    for (const mode of ["update", { ".tag": "update" }, { ".tag": "update", update: "xyz" }, { ".tag": "bogus" }, 7]) {
      expect((await put(fake, "/M/f", utf8("x"), { mode })).status, JSON.stringify(mode)).toBe(400);
    }
    expect((await put(fake, "/M/f", utf8("x"), { mode: { ".tag": "add" } })).status).toBe(200);
    expect((await put(fake, "/M/f", utf8("y"), { mode: { ".tag": "overwrite" } })).status).toBe(200);
    expect((await put(fake, "/M/g", utf8("x"), { client_modified: "yesterday" })).status).toBe(400);
    expect((await put(fake, "/M/g", utf8("x"), { bogus: 1 })).status).toBe(400);
    expect((await put(fake, "/M/g", utf8("x"), { mute: "yes" })).status).toBe(400);
    expect((await put(fake, "/M/g", utf8("x"), { autorename: true })).status).toBe(501);
    expect((await put(fake, "/M/g", utf8("x"), { property_groups: [{ template_id: "t", fields: [] }] })).status).toBe(501);
    expect((await put(fake, "/M/g", utf8("x"), { property_groups: [] })).status).toBe(200);
  });

  it("quotaBytes → insufficient_space; a content_hash that is not the body's → content_hash_mismatch", async () => {
    const fake = createFakeDropbox({ quotaBytes: 10 });
    expect((await put(fake, "/Q/a", new Uint8Array(6))).status).toBe(200);
    const full = await err(await put(fake, "/Q/b", new Uint8Array(6)), "path/insufficient_space");
    expect(full.error.reason).toEqual({ ".tag": "insufficient_space" });
    expect((await put(fake, "/Q/a", new Uint8Array(10).fill(1), { mode: "overwrite" })).status).toBe(200);
    await err(await meta(fake, "/Q/b"), "path/not_found");

    const plain = createFakeDropbox();
    const mismatch = await err(await put(plain, "/H/f", utf8("x"), { content_hash: await dropboxContentHash(utf8("y")) }), "content_hash_mismatch");
    expect(mismatch.error).toEqual({ ".tag": "content_hash_mismatch" });
    expect((await put(plain, "/H/f", utf8("x"), { content_hash: await dropboxContentHash(utf8("x")) })).status).toBe(200);
  });
});

describe("fake Dropbox: create_folder_v2", () => {
  it("creates a folder and its parents; an existing folder (any case) is conflict/folder, a file conflict/file, a file on the way conflict/file_ancestor; autorename is 501", async () => {
    const fake = createFakeDropbox();
    expect((await mk(fake, "/C/x/y")).status).toBe(200);
    expect((await json(await meta(fake, "/C/x")))[".tag"]).toBe("folder");
    const again = await err(await mk(fake, "/c/X/Y"), "path/conflict/folder");
    expect(again.error).toEqual({ ".tag": "path", path: { ".tag": "conflict", conflict: { ".tag": "folder" } } });
    await seed(fake, "/C/f", utf8("f"));
    await err(await mk(fake, "/C/f"), "path/conflict/file");
    await err(await mk(fake, "/C/f/g"), "path/conflict/file_ancestor");
    expect((await rpc(fake, "files/create_folder_v2", { path: "/C/z", autorename: true })).status).toBe(501);
    expect((await rpc(fake, "files/create_folder_v2", { path: "" })).status).toBe(400);
  });
});

describe("fake Dropbox: error shapes", () => {
  it("error_summary ends in '/' then 0 to 3 dots, from a seeded sequence; user_message is the leaf tag, or the userMessage option, or absent", async () => {
    const counts = async (opts: FakeDropboxOptions) => {
      const fake = createFakeDropbox(opts);
      const out: number[] = [];
      for (let i = 0; i < 40; i++) {
        const j = await err(await meta(fake, "/none"), "path/not_found");
        out.push((j.error_summary as string).length - "path/not_found/".length);
      }
      return out;
    };
    const a = await counts({ dotsSeed: 5 });
    expect(new Set(a).size).toBeGreaterThan(1);
    expect(await counts({ dotsSeed: 5 })).toEqual(a);

    const leaf = await err(await meta(createFakeDropbox(), "/none"), "path/not_found");
    expect(leaf.user_message).toEqual({ locale: "en", text: "not_found" });
    const marked = await err(await meta(createFakeDropbox({ userMessage: "SECRET-USER-MESSAGE" }), "/none"), "path/not_found");
    expect(marked.user_message).toEqual({ locale: "en", text: "SECRET-USER-MESSAGE" });
    const silent = await err(await meta(createFakeDropbox({ userMessage: null }), "/none"), "path/not_found");
    expect(silent.user_message).toBeUndefined();
  });
});

describe("fake Dropbox: faults and control", () => {
  it("a fault answers before the token is checked: 429 too_many_requests with Retry-After, 500 text, 409 an unknown tag, 0 a network failure", async () => {
    const fake = createFakeDropbox({ isLive: (t) => t === "at-1" });
    const noToken = () => fake.handle(new Request(`${API}files/get_metadata`, { method: "POST", body: '{"path":"/a"}', headers: { "content-type": "application/json" } }));
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:", status: 429, count: 1, retryAfter: 7 });
    const limited = await noToken();
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("7");
    bodyIs(await json(limited), "too_many_requests", { reason: { ".tag": "too_many_requests" }, retry_after: 7 });
    expect((await noToken()).status).toBe(401); // consumed
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:", status: 500, count: 1 });
    const boom = await meta(fake, "/a");
    expect(boom.status).toBe(500);
    expect(boom.headers.get("content-type")).toMatch(/^text\/plain/);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:", status: 409, count: 1 });
    expect((await err(await meta(fake, "/a"), "injected_fault")).error).toEqual({ ".tag": "injected_fault" });
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/2/files/get_metadata:", status: 0, count: 1 });
    await expect(meta(fake, "/a")).rejects.toThrow(TypeError);
    await err(await meta(fake, "/a"), "path/not_found");
  });

  it("faults are keyed by route and folded path: '/2/files/upload:/dir/' hits uploads under /dir in any case, and nothing else", async () => {
    const fake = createFakeDropbox();
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload:/Dir/", status: 503, count: 5 });
    expect((await put(fake, "/dir/a", utf8("a"))).status).toBe(503);
    expect((await put(fake, "/DIR/sub/b", utf8("b"))).status).toBe(503);
    expect((await put(fake, "/dirt/a", utf8("a"))).status).toBe(200);
    expect((await put(fake, "/other/a", utf8("a"))).status).toBe(200);
    expect((await meta(fake, "/dir/a")).status).toBe(409);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/list_folder:/", status: 503, count: 1 });
    expect((await list(fake, { path: "" })).status).toBe(503);
  });

  it("a 2xx fault on download serves it ignoring Range; on another route it answers that status and changes nothing", async () => {
    const fake = createFakeDropbox();
    const data = pattern(300);
    await seed(fake, "/G/f", data);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/download:/g/", status: 200, count: 1 });
    const all = await download(fake, "/G/f", { range: "bytes=0-9" });
    expect(all.status).toBe(200);
    expect(await bytesOf(all)).toEqual(data);
    expect((await download(fake, "/G/f", { range: "bytes=0-9" })).status).toBe(206);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload:/g/", status: 200, count: 1 });
    const fakeOk = await put(fake, "/G/new", utf8("n"));
    expect(fakeOk.status).toBe(200);
    expect((await json(fakeOk)).error_summary).toBe("injected_fault/");
    await err(await meta(fake, "/G/new"), "path/not_found");
  });

  it("a guarded instance accepts only scoped control; a scoped reset removes items, cursors and faults under that folder only; dump lists them", async () => {
    const fake = createRoutedFakeDropbox();
    expect((await control(fake, "__reset", {})).status).toBe(400);
    expect((await control(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload:", status: 500, count: 1 })).status).toBe(400);
    expect((await control(fake, "__seed", { path: "/top.txt", bytes: b64(utf8("t")) })).status).toBe(400);
    expect((await control(fake, "__reset-cursors", {})).status).toBe(400);
    await ctl(fake, "__reset", { all: true });

    await seed(fake, "/x/a", utf8("a"));
    await seed(fake, "/y/a", utf8("a"));
    const cursor = (await json(await list(fake, { path: "/x" }))).cursor as string;
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload:/x/", status: 500, count: 9 });
    await ctl(fake, "__reset", { pathPrefix: "/X/" });
    await err(await meta(fake, "/x/a"), "path/not_found");
    expect((await meta(fake, "/y/a")).status).toBe(200);
    expect((await more(fake, cursor)).status).toBe(400);
    expect((await put(fake, "/x/b", utf8("b"))).status).toBe(200);

    const dump = await json(await fake.handle(new Request("https://api.dropboxapi.com/__dump?prefix=/y/")));
    expect((dump.items as J[]).map((i) => [i.path, i.kind])).toEqual([
      ["/y", "folder"],
      ["/y/a", "file"],
    ]);
  });
});

describe("fake Dropbox: more cases (review round 1)", () => {
  it("401, 403 and 400 faults answer in Dropbox's shapes", async () => {
    const fake = createFakeDropbox();
    for (const status of [401, 403, 400]) await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:", status, count: 1 });
    const unauth = await meta(fake, "/a");
    expect(unauth.status).toBe(401);
    bodyIs(await json(unauth), "invalid_access_token", { ".tag": "invalid_access_token" });
    const denied = await meta(fake, "/a");
    expect(denied.status).toBe(403);
    const dj = await json(denied);
    expect(dj.error).toEqual({ ".tag": "invalid_account_type", invalid_account_type: { ".tag": "endpoint" } });
    expect(dj.error_summary).toMatch(/^invalid_account_type\/endpoint\//);
    const bad = await meta(fake, "/a");
    expect(bad.status).toBe(400);
    expect(await bad.text()).toMatch(/^Error in call to API function "files\/get_metadata": /);
  });

  it("download: a suffix range is 206, a multi-range is ignored (200, everything), text/plain without a charset is accepted", async () => {
    const fake = createFakeDropbox();
    const data = pattern(1000);
    await seed(fake, "/V/f", data);
    const tail = await download(fake, "/V/f", { range: "bytes=-10" });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 990-999/1000");
    expect(await bytesOf(tail)).toEqual(data.slice(990));
    const multi = await download(fake, "/V/f", { range: "bytes=0-1,5-6" });
    expect(multi.status).toBe(200);
    expect(await bytesOf(multi)).toEqual(data);
    const plain = await download(fake, "/V/f", { "content-type": "text/plain" });
    expect(plain.status).toBe(200);
    await plain.body?.cancel();
  });

  it("an RPC body over maxBody is 413 too", async () => {
    const fake = createFakeDropbox({ maxBody: 10 });
    expect((await meta(fake, "/a-long-path")).status).toBe(413);
  });

  it("/__seed of a folder replaces a file, and of a file replaces a folder", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/S/x", utf8("x"));
    await seed(fake, "/S/x", null);
    expect((await json(await meta(fake, "/S/x")))[".tag"]).toBe("folder");
    await seed(fake, "/S/x", utf8("y"));
    const file = await json(await meta(fake, "/S/x"));
    expect([file[".tag"], file.size]).toEqual(["file", 1]);
  });

  it("continue after the folder was replaced by another folder at the same path is 409 reset", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/R2/a", utf8("a"));
    const page = await json(await list(fake, { path: "/R2" }));
    await ctl(fake, "__delete", { path: "/R2" });
    await seed(fake, "/R2", null);
    const reset = await err(await more(fake, page.cursor), "reset");
    expect(reset.error).toEqual({ ".tag": "reset" });
  });

  it("pageOverrun lets a page hold more entries than its limit", async () => {
    const fake = createFakeDropbox({ pageOverrun: 2 });
    for (const n of ["a", "b", "c", "d"]) await seed(fake, `/O/${n}`, utf8(n));
    const page = await json(await list(fake, { path: "/O", limit: 1 }));
    expect(names(page)).toEqual(["a", "b", "c"]);
    expect(page.has_more).toBe(true);
    expect(names(await json(await more(fake, page.cursor)))).toEqual(["d"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Round 3b: upload sessions, delete, move, copy, the lost answer, the write lock.

const DAY = 24 * 60 * 60 * 1000;
const text8 = async (fake: Fake, path: string) => new TextDecoder().decode(await bytesOf(await download(fake, path)));

function contentCall(fake: Fake, route: string, arg: unknown, bytes: Uint8Array = new Uint8Array(0)): Promise<Response> {
  return fake.handle(
    new Request(CONTENT + route, {
      method: "POST",
      body: bytes,
      headers: { ...AUTH, "content-type": "application/octet-stream", "dropbox-api-arg": esc(arg) },
    }),
  );
}

async function start(fake: Fake, bytes: Uint8Array = new Uint8Array(0), extra: J = {}): Promise<string> {
  const r = await contentCall(fake, "files/upload_session/start", { close: false, ...extra }, bytes);
  expect(r.status).toBe(200);
  const j = await json(r);
  expect(j.session_id).toMatch(/^pid_upload_session:[A-Za-z0-9_-]{48}$/);
  return j.session_id as string;
}

const append = (fake: Fake, id: string, offset: number, bytes: Uint8Array = new Uint8Array(0), extra: J = {}) =>
  contentCall(fake, "files/upload_session/append_v2", { cursor: { session_id: id, offset }, close: false, ...extra }, bytes);

const commitOf = (path: string, mode: unknown = "add"): J => ({ path, mode, autorename: false, mute: true });

const finish = (fake: Fake, id: string, offset: number, commit: J, bytes: Uint8Array = new Uint8Array(0)) =>
  contentCall(fake, "files/upload_session/finish", { cursor: { session_id: id, offset }, commit }, bytes);

/** A session holding `bytes`, committed to `path` with `mode`: its id and the first answer. */
async function sendFile(fake: Fake, path: string, bytes: Uint8Array, mode: unknown = "add"): Promise<{ id: string; first: J }> {
  const id = await start(fake);
  expect((await append(fake, id, 0, bytes)).status).toBe(200);
  const r = await finish(fake, id, bytes.length, commitOf(path, mode));
  expect(r.status).toBe(200);
  return { id, first: await json(r) };
}

const del = (fake: Fake, path: string, parentRev?: string) => rpc(fake, "files/delete_v2", parentRev === undefined ? { path } : { path, parent_rev: parentRev });
const relocate = (fake: Fake, route: "move_v2" | "copy_v2", from: string, to: string, extra: J = {}) =>
  rpc(fake, `files/${route}`, { from_path: from, to_path: to, autorename: false, ...extra });

describe("fake Dropbox: upload sessions (Gate 0 step 2)", () => {
  it("start, an empty append at 0, appends of any length, a finish with an empty body: the file appears only at the finish (2a, 2b, 2d, 2f)", async () => {
    const fake: FakeDropboxServer = createFakeDropbox();
    const id = await start(fake);
    expect(fake.pendingSessions()).toBe(1);
    const empty = await append(fake, id, 0);
    expect(empty.status).toBe(200);
    expect(await empty.text()).toBe("null");
    const a = pattern(1_000_003, 3);
    const b = pattern(5_000, 9);
    expect((await append(fake, id, 0, a)).status).toBe(200);
    expect((await append(fake, id, a.length, b)).status).toBe(200);
    expect((await append(fake, id, a.length + b.length)).status).toBe(200);
    await err(await meta(fake, "/S1/f.bin"), "path/not_found");
    const r = await finish(fake, id, a.length + b.length, commitOf("/S1/f.bin"));
    expect(r.status).toBe(200);
    const f = await json(r);
    const whole = new Uint8Array(a.length + b.length);
    whole.set(a);
    whole.set(b, a.length);
    expect(f[".tag"]).toBeUndefined();
    expect(f).toMatchObject({ name: "f.bin", size: whole.length, content_hash: await dropboxContentHash(whole) });
    expect(await bytesOf(await download(fake, "/S1/f.bin"))).toEqual(whole);
    expect(fake.pendingSessions()).toBe(0);
  });

  it("the offset rule: an append behind or beyond is incorrect_offset with the true offset at the top level; a finish nests it under lookup_failed (2c, 2e)", async () => {
    const fake = createFakeDropbox();
    const id = await start(fake);
    await append(fake, id, 0, pattern(5000));
    for (const off of [0, 4999, 5001, 6000]) {
      const j = await err(await append(fake, id, off), "incorrect_offset");
      expect(j.error).toEqual({ ".tag": "incorrect_offset", correct_offset: 5000 });
      expect(j.user_message).toEqual({ locale: "en", text: "incorrect_offset" });
    }
    await err(await append(fake, id, 0, utf8("x")), "incorrect_offset"); // adds nothing
    const n = await err(await finish(fake, id, 0, commitOf("/S2/f")), "lookup_failed/incorrect_offset");
    expect(n.error).toEqual({ ".tag": "lookup_failed", lookup_failed: { ".tag": "incorrect_offset", correct_offset: 5000 } });
    await err(await meta(fake, "/S2/f"), "path/not_found");
    expect((await finish(fake, id, 5000, commitOf("/S2/f"))).status).toBe(200);
    expect((await json(await meta(fake, "/S2/f"))).size).toBe(5000);
  });

  it("not_found (unknown, /__expire-session, 7 days old by the clock) and closed (committed, 2h; or close: true), in the two shapes", async () => {
    let t = Date.UTC(2026, 10, 1);
    const fake = createFakeDropbox({ now: () => t });
    const unknown = await err(await append(fake, "pid_upload_session:00", 0), "not_found");
    expect(unknown.error).toEqual({ ".tag": "not_found" });
    const nested = await err(await finish(fake, "pid_upload_session:00", 0, commitOf("/S3/x")), "lookup_failed/not_found");
    expect(nested.error).toEqual({ ".tag": "lookup_failed", lookup_failed: { ".tag": "not_found" } });

    const gone = await start(fake);
    await ctl(fake, "__expire-session", { sessionId: gone });
    await err(await append(fake, gone, 0), "not_found");
    expect(fake.pendingSessions()).toBe(0);

    const old = await start(fake);
    t += 7 * DAY - 1000;
    expect((await append(fake, old, 0, utf8("a"))).status).toBe(200);
    expect(fake.pendingSessions()).toBe(1);
    t += 1000;
    await err(await append(fake, old, 1), "not_found");
    await err(await finish(fake, old, 1, commitOf("/S3/old")), "lookup_failed/not_found");
    expect(fake.pendingSessions()).toBe(0);

    const aged = await start(fake);
    await ctl(fake, "__age-session", { sessionId: aged, ms: 7 * DAY });
    await err(await append(fake, aged, 0), "not_found");

    const closing = await start(fake);
    expect((await append(fake, closing, 0, utf8("ab"), { close: true })).status).toBe(200);
    expect((await err(await append(fake, closing, 2), "closed")).error).toEqual({ ".tag": "closed" });
    expect((await finish(fake, closing, 2, commitOf("/S3/closed"))).status).toBe(200);
    const after = await err(await append(fake, closing, 2), "closed");
    expect(after.user_message).toEqual({ locale: "en", text: "closed" });
  });

  it("a path error at the finish is path/<write error> and leaves the session usable, with the finish's own body kept", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/S4/taken", null);
    const id = await start(fake, utf8("abc"));
    const j = await err(await finish(fake, id, 3, commitOf("/S4/taken"), utf8("de")), "path/conflict/folder");
    expect(j.error).toEqual({ ".tag": "path", path: { ".tag": "conflict", conflict: { ".tag": "folder" } } });
    const behind = await err(await finish(fake, id, 3, commitOf("/S4/f")), "lookup_failed/incorrect_offset");
    expect(behind.error.lookup_failed.correct_offset).toBe(5);
    expect((await finish(fake, id, 5, commitOf("/S4/f"))).status).toBe(200);
    expect(await text8(fake, "/S4/f")).toBe("abcde");
    const id2 = await start(fake, utf8("x"));
    const dis = await err(await finish(fake, id2, 1, commitOf("/S4/Thumbs.db")), "path/disallowed_name");
    expect(dis.error).toEqual({ ".tag": "path", path: { ".tag": "disallowed_name" } });
    expect((await finish(fake, id2, 1, commitOf("/S4/new/sub/g"))).status).toBe(200); // parents created
  });

  it("a finish commits by upload's rules: a stale update rev conflicts, the file's rev replaces it (id and name kept), add onto identical bytes answers that file", async () => {
    const fake = createFakeDropbox();
    const v1 = await json(await put(fake, "/S5/f", utf8("one")));
    const id = await start(fake, utf8("two"));
    await err(await finish(fake, id, 3, commitOf("/S5/f", { ".tag": "update", update: "0123456789" })), "path/conflict/file");
    const v2 = await json(await finish(fake, id, 3, commitOf("/S5/f", { ".tag": "update", update: v1.rev })));
    expect([v2.id, v2.name]).toEqual([v1.id, "f"]);
    expect(v2.rev).not.toBe(v1.rev);
    const same = await start(fake, utf8("two"));
    expect((await json(await finish(fake, same, 3, commitOf("/S5/f")))).rev).toBe(v2.rev);
  });

  it("start: its body is the first bytes; session_type sequential, concurrent 501, else 400; content_hash checked; too_large past maxFileBytes in both shapes; cursor forms; emptyAppend refused", async () => {
    const fake = createFakeDropbox({ maxFileBytes: 10 });
    const id = await start(fake, utf8("abcd"), { session_type: { ".tag": "sequential" } });
    await err(await append(fake, id, 0), "incorrect_offset");
    expect((await contentCall(fake, "files/upload_session/start", { session_type: "concurrent" })).status).toBe(501);
    expect((await contentCall(fake, "files/upload_session/start", { session_type: { ".tag": "concurrent" } })).status).toBe(501);
    expect((await contentCall(fake, "files/upload_session/start", { session_type: "parallel" })).status).toBe(400);
    expect((await contentCall(fake, "files/upload_session/start", { close: false, bogus: 1 })).status).toBe(400);
    const mismatch = await err(
      await contentCall(fake, "files/upload_session/start", { content_hash: await dropboxContentHash(utf8("y")) }, utf8("x")),
      "content_hash_mismatch",
    );
    expect(mismatch.error).toEqual({ ".tag": "content_hash_mismatch" });
    expect((await append(fake, id, 4, utf8("efgh"), { content_hash: await dropboxContentHash(utf8("efgh")) })).status).toBe(200);
    expect((await err(await append(fake, id, 8, utf8("ijk")), "too_large")).error).toEqual({ ".tag": "too_large" });
    await err(await finish(fake, id, 8, commitOf("/S6/f"), utf8("ijk")), "lookup_failed/too_large");
    expect((await append(fake, id, 8, utf8("ij"))).status).toBe(200);
    for (const cursor of [{ session_id: id }, { session_id: id, offset: -1 }, { session_id: id, offset: 1.5 }, { session_id: "", offset: 0 }, { session_id: id, offset: 0, extra: 1 }]) {
      expect((await contentCall(fake, "files/upload_session/append_v2", { cursor })).status, JSON.stringify(cursor)).toBe(400);
    }
    expect((await contentCall(fake, "files/upload_session/finish", { cursor: { session_id: id, offset: 10 } })).status).toBe(400); // no commit
    const refusing = createFakeDropbox({ emptyAppend: "refused" });
    const r = await start(refusing);
    expect((await append(refusing, r, 0)).status).toBe(400);
    expect((await append(refusing, r, 0, utf8("x"))).status).toBe(200);
  });
});

describe("fake Dropbox: a finish of a committed session (R4: finishRepeat)", () => {
  it("is 501 without finishRepeat: no default a test may rely on", async () => {
    const fake = createFakeDropbox();
    const { id } = await sendFile(fake, "/R0/f", utf8("x"));
    expect((await finish(fake, id, 1, commitOf("/R0/f"))).status).toBe(501);
  });

  it("remembered: the same finish answers the first result, writing nothing, also after the file changed or was deleted; another commit or a body is lookup_failed/closed", async () => {
    const fake = createFakeDropbox({ finishRepeat: "remembered" });
    const { id, first } = await sendFile(fake, "/R1/f", utf8("five"));
    expect(await json(await finish(fake, id, 4, commitOf("/R1/f")))).toEqual(first); // Gate 0 2g: same id and rev
    await seed(fake, "/R1/f", utf8("changed"));
    expect(await json(await finish(fake, id, 4, commitOf("/R1/f")))).toEqual(first);
    expect(await text8(fake, "/R1/f")).toBe("changed");
    await ctl(fake, "__delete", { path: "/R1/f" });
    expect(await json(await finish(fake, id, 4, commitOf("/R1/f")))).toEqual(first);
    await err(await meta(fake, "/R1/f"), "path/not_found");
    const other = await err(await finish(fake, id, 4, commitOf("/R1/f", "overwrite")), "lookup_failed/closed");
    expect(other.error).toEqual({ ".tag": "lookup_failed", lookup_failed: { ".tag": "closed" } });
    await err(await finish(fake, id, 4, commitOf("/R1/other")), "lookup_failed/closed");
    await err(await finish(fake, id, 4, commitOf("/R1/f"), utf8("x")), "lookup_failed/closed");
  });

  it("recommit, add: the file unchanged answers it again (2g); other bytes there conflict; nothing there writes it again; a body or another offset is refused", async () => {
    const fake = createFakeDropbox({ finishRepeat: "recommit" });
    const { id, first } = await sendFile(fake, "/R2/f", utf8("five"));
    const again = await json(await finish(fake, id, 4, commitOf("/R2/f")));
    expect([again.id, again.rev]).toEqual([first.id, first.rev]);
    await seed(fake, "/R2/f", utf8("other"));
    await err(await finish(fake, id, 4, commitOf("/R2/f")), "path/conflict/file");
    await ctl(fake, "__delete", { path: "/R2/f" });
    const rewritten = await json(await finish(fake, id, 4, commitOf("/R2/f")));
    expect(rewritten.id).not.toBe(first.id);
    expect(await text8(fake, "/R2/f")).toBe("five");
    await err(await finish(fake, id, 3, commitOf("/R2/f")), "lookup_failed/incorrect_offset");
    await err(await finish(fake, id, 4, commitOf("/R2/f"), utf8("x")), "lookup_failed/closed");
  });

  it("recommit, update: a repeat whose rev is no longer the file's meets identical bytes ('same' answers the file, 'conflict' conflicts) or other bytes (conflict)", async () => {
    for (const updateOntoIdentical of ["same", "conflict"] as const) {
      const fake = createFakeDropbox({ finishRepeat: "recommit", updateOntoIdentical });
      const old = await json(await put(fake, "/R3/f", utf8("old")));
      const update = { ".tag": "update", update: old.rev };
      const { id, first } = await sendFile(fake, "/R3/f", utf8("new"), update);
      expect(first.rev).not.toBe(old.rev);
      const repeat = await finish(fake, id, 3, commitOf("/R3/f", update));
      if (updateOntoIdentical === "same") expect((await json(repeat)).rev, updateOntoIdentical).toBe(first.rev);
      else await err(repeat, "path/conflict/file");
      await seed(fake, "/R3/f", utf8("third"));
      await err(await finish(fake, id, 3, commitOf("/R3/f", update)), "path/conflict/file");
      expect(await text8(fake, "/R3/f")).toBe("third");
    }
  });

  it("finishMemory: a repeat that late is lookup_failed/not_found; 0 makes every repeat so", async () => {
    let t = Date.UTC(2026, 10, 1);
    const zero = createFakeDropbox({ finishRepeat: "remembered", finishMemory: 0, now: () => t });
    const a = await sendFile(zero, "/R4/a", utf8("a"));
    await err(await finish(zero, a.id, 1, commitOf("/R4/a")), "lookup_failed/not_found");
    const timed = createFakeDropbox({ finishRepeat: "recommit", finishMemory: 60_000, now: () => t });
    const b = await sendFile(timed, "/R4/b", utf8("b"));
    t += 59_000;
    expect((await finish(timed, b.id, 1, commitOf("/R4/b"))).status).toBe(200);
    t += 1_000;
    await err(await finish(timed, b.id, 1, commitOf("/R4/b")), "lookup_failed/not_found");
  });
});

describe("fake Dropbox: delete, move, copy", () => {
  it("delete_v2 answers the item as it was (with .tag); parent_rev must be the file's rev; parent_rev on a folder conflicts; a folder goes with its contents; cursors see it", async () => {
    const fake = createFakeDropbox();
    const f = await json(await put(fake, "/D1/f", utf8("f")));
    const page = await json(await list(fake, { path: "/D1" }));
    const stale = await err(await del(fake, "/D1/f", "0123456789"), "path_write/conflict/file");
    expect(stale.error).toEqual({ ".tag": "path_write", path_write: { ".tag": "conflict", conflict: { ".tag": "file" } } });
    const gone = await json(await del(fake, "/D1/f", f.rev));
    expect(gone.metadata).toMatchObject({ ".tag": "file", name: "f", id: f.id, rev: f.rev });
    expect(names(await json(await more(fake, page.cursor)))).toEqual(["-f"]);
    const missing = await err(await del(fake, "/D1/f"), "path_lookup/not_found");
    expect(missing.error).toEqual({ ".tag": "path_lookup", path_lookup: { ".tag": "not_found" } });
    await seed(fake, "/D1/dir/a", utf8("a"));
    await seed(fake, "/D1/dir/sub/b", utf8("b"));
    await err(await del(fake, "/D1/dir", "0123456789"), "path_write/conflict/folder");
    expect((await json(await del(fake, "/D1/dir"))).metadata[".tag"]).toBe("folder");
    await err(await meta(fake, "/D1/dir/sub/b"), "path/not_found");
    await err(await del(fake, "/D1/a/"), "path_lookup/malformed_path");
    expect((await del(fake, "/D1/x", "not-a-rev")).status).toBe(400);
    expect((await rpc(fake, "files/delete_v2", { path: "/D1/x", bogus: 1 })).status).toBe(400);
  });

  it("move_v2 keeps the id, gives a new rev, keeps content_hash and creates missing parents; it never overwrites; a case-only rename, the item itself and a folder into itself are refused", async () => {
    const fake = createFakeDropbox();
    const f = await json(await put(fake, "/M1/f", utf8("move me")));
    const r = await relocate(fake, "move_v2", "/M1/f", "/M1/new/sub/g");
    expect(r.status).toBe(200);
    const m = (await json(r)).metadata as J;
    expect(m).toMatchObject({ ".tag": "file", name: "g", id: f.id, content_hash: f.content_hash, path_lower: "/m1/new/sub/g" });
    expect(m.rev).not.toBe(f.rev);
    await err(await meta(fake, "/M1/f"), "path/not_found");
    await put(fake, "/M1/x", utf8("x"));
    const taken = await err(await relocate(fake, "move_v2", "/M1/new/sub/g", "/M1/x"), "to/conflict/file");
    expect(taken.error).toEqual({ ".tag": "to", to: { ".tag": "conflict", conflict: { ".tag": "file" } } });
    await err(await relocate(fake, "move_v2", "/M1/x", "/M1/new"), "to/conflict/folder");
    await err(await relocate(fake, "move_v2", "/M1/x", "/M1/X"), "to/conflict/file");
    await err(await relocate(fake, "move_v2", "/M1/x", "/M1/x"), "to/conflict/file");
    await err(await relocate(fake, "move_v2", "/M1/new", "/M1/x/inside"), "to/conflict/file_ancestor");
    await err(await relocate(fake, "move_v2", "/M1/new", "/M1/new/inner"), "cant_move_folder_into_itself");
    const missing = await err(await relocate(fake, "move_v2", "/M1/none", "/M1/z"), "from_lookup/not_found");
    expect(missing.error).toEqual({ ".tag": "from_lookup", from_lookup: { ".tag": "not_found" } });
    await err(await relocate(fake, "move_v2", "/M1/x", "/M1/desktop.ini"), "to/disallowed_name");
    await err(await relocate(fake, "move_v2", "/M1/x/", "/M1/z"), "from_lookup/malformed_path");
    expect((await relocate(fake, "move_v2", "/M1/x", "/M1/z", { autorename: true })).status).toBe(501);
    expect((await relocate(fake, "move_v2", "/M1/new", "/M1/moved")).status).toBe(200);
    expect((await json(await meta(fake, "/M1/moved/sub/g"))).id).toBe(f.id);
  });

  it("copy_v2 gives new ids and revs and keeps content_hash and client_modified; the source stays; folders copy with their contents; over the quota is insufficient_quota", async () => {
    const fake = createFakeDropbox({ quotaBytes: 25 });
    const f = await json(await put(fake, "/C1/f", utf8("0123456789"), { client_modified: "2020-01-02T03:04:05Z" }));
    const c = (await json(await relocate(fake, "copy_v2", "/C1/f", "/C1/g"))).metadata as J;
    expect(c).toMatchObject({ ".tag": "file", name: "g", content_hash: f.content_hash, client_modified: "2020-01-02T03:04:05Z", size: 10 });
    expect(c.id).not.toBe(f.id);
    expect(c.rev).not.toBe(f.rev);
    expect((await meta(fake, "/C1/f")).status).toBe(200);
    await err(await relocate(fake, "copy_v2", "/C1/f", "/C1/g"), "to/conflict/file");
    const full = await err(await relocate(fake, "copy_v2", "/C1/f", "/C1/h"), "insufficient_quota");
    expect(full.error).toEqual({ ".tag": "insufficient_quota" });

    const plain = createFakeDropbox();
    await seed(plain, "/C2/dir/a", utf8("a"));
    await seed(plain, "/C2/dir/sub/b", utf8("b"));
    expect(((await json(await relocate(plain, "copy_v2", "/C2/dir", "/C2/copy"))).metadata as J)[".tag"]).toBe("folder");
    expect(await text8(plain, "/C2/copy/sub/b")).toBe("b");
    expect((await meta(plain, "/C2/dir/sub/b")).status).toBe(200);
    await err(await relocate(plain, "copy_v2", "/C2/dir", "/C2/dir/inside"), "cant_move_folder_into_itself");
  });
});

describe("fake Dropbox: the lost answer, canned answers, the write lock", () => {
  it("a lost answer: the request takes effect and the caller gets a network error (append, finish, upload, move)", async () => {
    const fake = createFakeDropbox();
    const id = await start(fake);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: `/2/files/upload_session/append_v2:${id}/`, status: 200, count: 1, lost: true });
    await expect(append(fake, id, 0, utf8("abc"))).rejects.toThrow(TypeError);
    // The probe at the part's start says the bytes landed, and they landed once.
    expect((await err(await append(fake, id, 0), "incorrect_offset")).error.correct_offset).toBe(3);
    expect((await append(fake, id, 3)).status).toBe(200);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload_session/finish:/l/", status: 200, count: 1, lost: true });
    await expect(finish(fake, id, 3, commitOf("/L/f"))).rejects.toThrow(TypeError);
    expect(await text8(fake, "/L/f")).toBe("abc");
    expect(fake.pendingSessions()).toBe(0);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload:/l/", status: 200, count: 1, lost: true });
    await expect(put(fake, "/L/g", utf8("g"))).rejects.toThrow(TypeError);
    expect((await meta(fake, "/L/g")).status).toBe(200);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: "/2/files/move_v2:/l/", status: 200, count: 1, lost: true });
    await expect(relocate(fake, "move_v2", "/L/g", "/L/h")).rejects.toThrow(TypeError);
    await err(await meta(fake, "/L/g"), "path/not_found");
    expect((await meta(fake, "/L/h")).status).toBe(200);
    expect((await control(fake, "__fault", { method: "POST", pathPrefix: "/2/", status: 200, count: 1, lost: "yes" })).status).toBe(400);
  });

  it("canned answers: locked under the route's lookup tag (else at the top level), encryption_not_supported, closed in both shapes", async () => {
    const fake = createFakeDropbox();
    const arm = (pathPrefix: string, answer: string) => ctl(fake, "__fault", { method: "POST", pathPrefix, status: 409, count: 1, answer });
    await arm("/2/files/get_metadata:", "locked");
    expect((await err(await meta(fake, "/a"), "path/locked")).error).toEqual({ ".tag": "path", path: { ".tag": "locked" } });
    await arm("/2/files/delete_v2:", "locked");
    await err(await del(fake, "/a"), "path_lookup/locked");
    await arm("/2/files/move_v2:", "locked");
    await err(await relocate(fake, "move_v2", "/a", "/b"), "from_lookup/locked");
    await arm("/2/files/upload:", "locked");
    expect((await err(await put(fake, "/a", utf8("a")), "locked")).error).toEqual({ ".tag": "locked" });
    const id = await start(fake);
    await arm("/2/files/upload_session/finish:", "encryption_not_supported");
    expect((await err(await finish(fake, id, 0, commitOf("/a")), "encryption_not_supported")).error).toEqual({ ".tag": "encryption_not_supported" });
    await arm("/2/files/upload_session/finish:", "closed");
    await err(await finish(fake, id, 0, commitOf("/a")), "lookup_failed/closed");
    await arm("/2/files/upload_session/append_v2:", "closed");
    await err(await append(fake, id, 0), "closed");
    expect((await finish(fake, id, 0, commitOf("/a"))).status).toBe(200);
    expect((await control(fake, "__fault", { method: "POST", pathPrefix: "/2/", status: 409, count: 1, answer: "bogus" })).status).toBe(400);
  });

  it("writeLock: of four uploads at once one passes and three are 429 too_many_write_operations with Retry-After 0; appends and reads are not locked; without the option all pass", async () => {
    const fake = createFakeDropbox({ writeLock: true });
    const rs = await Promise.all(["a", "b", "c", "d"].map((n) => put(fake, `/W/${n}`, utf8(n))));
    expect(rs.map((r) => r.status).sort()).toEqual([200, 429, 429, 429]);
    const limited = rs.find((r) => r.status === 429)!;
    expect(limited.headers.get("retry-after")).toBe("0");
    bodyIs(await json(limited), "too_many_write_operations", { reason: { ".tag": "too_many_write_operations" }, retry_after: 0 });
    const id = await start(fake);
    const [x, y] = await Promise.all([append(fake, id, 0, utf8("x")), meta(fake, "/W/a"), put(fake, "/W/e", utf8("e"))]);
    expect(x.status).toBe(200);
    expect(y.status).not.toBe(429);
    const pair = await Promise.all([mk(fake, "/W/m1"), del(fake, "/W/a")]);
    expect(pair.filter((r) => r.status === 429).length).toBe(1);
    const calm = createFakeDropbox();
    const all = await Promise.all(["a", "b", "c", "d"].map((n) => put(calm, `/W/${n}`, utf8(n))));
    expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200]);
  });

  it("a guarded instance takes a fault scoped to a session and both session controls; dump lists sessions; a folder's reset drops the sessions committed under it", async () => {
    const fake = createRoutedFakeDropbox();
    const id = await start(fake);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: `/2/files/upload_session/append_v2:${id}/`, status: 503, count: 1 });
    expect((await append(fake, id, 0)).status).toBe(503);
    expect((await control(fake, "__fault", { method: "POST", pathPrefix: "/2/files/upload_session/append_v2:", status: 503, count: 1 })).status).toBe(400);
    await ctl(fake, "__age-session", { sessionId: id, ms: 1000 });
    expect((await control(fake, "__expire-session", { sessionId: "pid_upload_session:none" })).status).toBe(400);
    await sendFile(fake, "/g3b/f", utf8("x"));
    const dumped = async () => json(await fake.handle(new Request("https://api.dropboxapi.com/__dump?prefix=/g3b/")));
    expect(((await dumped()).sessions as J[]).map((s) => [s.committed, s.size, s.live])).toEqual([["/g3b/f", 1, true]]);
    await ctl(fake, "__reset", { pathPrefix: "/g3b/" });
    expect((await dumped()).sessions).toEqual([]);
    expect(fake.pendingSessions()).toBe(1);
    await ctl(fake, "__expire-session", { sessionId: id });
    await err(await append(fake, id, 0), "not_found");
    expect(fake.pendingSessions()).toBe(0);
  });
});

describe("fake Dropbox: round 3b, review fixes", () => {
  it("a refused upload leaves a real session (its upload_session_id): not counted by pendingSessions, shown by dump, and a finish of it commits the bytes", async () => {
    const fake = createFakeDropbox();
    await seed(fake, "/F1/dir", null);
    const j = await err(await put(fake, "/F1/dir", utf8("kept")), "path/conflict/folder");
    const id = j.error.upload_session_id as string;
    expect(id).toMatch(/^pid_upload_session:[A-Za-z0-9_-]{48}$/);
    expect(fake.pendingSessions()).toBe(0);
    const dump = await json(await fake.handle(new Request("https://api.dropboxapi.com/__dump")));
    expect((dump.sessions as J[]).filter((s) => s.sessionId === id)).toEqual([
      { sessionId: id, size: 4, closed: false, fromUpload: true, committed: null, live: true },
    ]);
    expect((await finish(fake, id, 4, commitOf("/F1/free"))).status).toBe(200);
    expect(await text8(fake, "/F1/free")).toBe("kept");
  });

  it("the 409 form of too_many_write_operations, placed as the specification types it on each route; a finish refused so lands when sent again", async () => {
    const fake = createFakeDropbox();
    const T = "too_many_write_operations";
    const arm = (pathPrefix: string) => ctl(fake, "__fault", { method: "POST", pathPrefix, status: 409, count: 1, answer: T });
    await arm("/2/files/upload:");
    const up = await err(await put(fake, "/T/a", utf8("a")), `path/${T}`);
    expect(up.error.reason).toEqual({ ".tag": T });
    expect(typeof up.error.upload_session_id).toBe("string");
    expect((await put(fake, "/T/a", utf8("a"))).status).toBe(200);
    await arm("/2/files/create_folder_v2:");
    expect((await err(await mk(fake, "/T/d"), `path/${T}`)).error).toEqual({ ".tag": "path", path: { ".tag": T } });
    await arm("/2/files/move_v2:");
    expect((await err(await relocate(fake, "move_v2", "/T/a", "/T/b"), `to/${T}`)).error).toEqual({ ".tag": "to", to: { ".tag": T } });
    await arm("/2/files/copy_v2:");
    await err(await relocate(fake, "copy_v2", "/T/a", "/T/b"), `to/${T}`);
    await arm("/2/files/delete_v2:");
    expect((await err(await del(fake, "/T/a"), T)).error).toEqual({ ".tag": T });
    const id = await start(fake);
    await arm("/2/files/upload_session/finish:");
    expect((await err(await finish(fake, id, 0, commitOf("/T/f")), T)).error).toEqual({ ".tag": T });
    expect((await finish(fake, id, 0, commitOf("/T/f"))).status).toBe(200);
    expect(fake.pendingSessions()).toBe(0);
  });

  it("a fault's query tells the probe (an empty append) from the data append at the same offset, and one offset from another", async () => {
    const fake = createFakeDropbox();
    const id = await start(fake);
    const prefix = `/2/files/upload_session/append_v2:${id}/`;
    await ctl(fake, "__fault", { method: "POST", pathPrefix: prefix, status: 200, count: 1, lost: true, query: ";bytes=3;" });
    expect((await append(fake, id, 0)).status).toBe(200); // the probe passes
    await expect(append(fake, id, 0, utf8("abc"))).rejects.toThrow(TypeError);
    expect((await err(await append(fake, id, 0), "incorrect_offset")).error.correct_offset).toBe(3);
    await ctl(fake, "__fault", { method: "POST", pathPrefix: prefix, status: 503, count: 1, query: ";offset=7;" });
    expect((await append(fake, id, 3, utf8("defg"))).status).toBe(200);
    expect((await append(fake, id, 7)).status).toBe(503);
  });

  it("a finish with a body on a session closed with close: true is lookup_failed/closed; a content_hash mismatch at the finish is top level and leaves the session as it was", async () => {
    const fake = createFakeDropbox();
    const closed = await start(fake, utf8("ab"), { close: true });
    await err(await finish(fake, closed, 2, commitOf("/C3/f"), utf8("c")), "lookup_failed/closed");
    expect((await finish(fake, closed, 2, commitOf("/C3/f"))).status).toBe(200);
    expect(await text8(fake, "/C3/f")).toBe("ab");
    const id = await start(fake, utf8("abc"));
    const arg = { cursor: { session_id: id, offset: 3 }, commit: commitOf("/C3/g"), content_hash: await dropboxContentHash(utf8("zz")) };
    const bad = await err(await contentCall(fake, "files/upload_session/finish", arg, utf8("de")), "content_hash_mismatch");
    expect(bad.error).toEqual({ ".tag": "content_hash_mismatch" });
    expect((await finish(fake, id, 3, commitOf("/C3/g"))).status).toBe(200);
    expect(await text8(fake, "/C3/g")).toBe("abc");
  });

  it("lost answers on delete_v2 and copy_v2 take effect; a lost answer of a refused request changes nothing", async () => {
    const fake = createFakeDropbox();
    await put(fake, "/LD/a", utf8("a"));
    const lose = (pathPrefix: string) => ctl(fake, "__fault", { method: "POST", pathPrefix, status: 200, count: 1, lost: true });
    await lose("/2/files/copy_v2:/ld/");
    await expect(relocate(fake, "copy_v2", "/LD/a", "/LD/b")).rejects.toThrow(TypeError);
    expect(await text8(fake, "/LD/b")).toBe("a");
    await lose("/2/files/delete_v2:/ld/");
    await expect(del(fake, "/LD/a")).rejects.toThrow(TypeError);
    await err(await meta(fake, "/LD/a"), "path/not_found");
    await lose("/2/files/delete_v2:/ld/");
    await expect(del(fake, "/LD/none")).rejects.toThrow(TypeError); // its 409 is lost too
    expect((await meta(fake, "/LD/b")).status).toBe(200);
  });

  it("writeLock covers a finish and a move begun together; finishMemory 0 needs no model; an append at a wrong offset to a committed session is closed; recommit with another path writes a second file", async () => {
    const locked = createFakeDropbox({ writeLock: true });
    await seed(locked, "/WL/a", utf8("a"));
    const sid = await start(locked, utf8("x"));
    const pair = await Promise.all([finish(locked, sid, 1, commitOf("/WL/f")), relocate(locked, "move_v2", "/WL/a", "/WL/b")]);
    expect(pair.filter((r) => r.status === 429).length).toBe(1);

    const forgetful = createFakeDropbox({ finishMemory: 0 });
    const { id } = await sendFile(forgetful, "/FM/f", utf8("x"));
    await err(await finish(forgetful, id, 1, commitOf("/FM/f")), "lookup_failed/not_found");
    await err(await append(forgetful, id, 0), "closed");

    const rc = createFakeDropbox({ finishRepeat: "recommit" });
    const sent = await sendFile(rc, "/RC/a", utf8("same"));
    expect((await finish(rc, sent.id, 4, commitOf("/RC/b"))).status).toBe(200);
    expect([await text8(rc, "/RC/a"), await text8(rc, "/RC/b")]).toEqual(["same", "same"]);
  });

  it("two uploads to the same new path at once create one file: the other meets it (no item left without a parent)", async () => {
    const fake = createFakeDropbox();
    const [a, b] = await Promise.all([put(fake, "/RACE/f", utf8("one")), put(fake, "/RACE/f", utf8("two"))]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const dump = await json(await fake.handle(new Request("https://api.dropboxapi.com/__dump?prefix=/race/")));
    expect((dump.items as J[]).map((i) => i.path)).toEqual(["/RACE", "/RACE/f"]);
  });
});
