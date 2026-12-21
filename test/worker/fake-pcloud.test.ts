// The fake pCloud is the oracle for the pCloud adapter, so it gets its own tests (plan
// 2026-11-29-pcloud-api, Task 3a: the account and the token check, the two regions, the request
// forms, names and paths, metadata, userinfo, listfolder, stat, createfolderifnotexists,
// uploadfile, readfile, checksumfile, the error shape, the faults, the controls; Task 3b: the
// upload sessions and their idle life, renamefile, copyfile, the deletions and the trash, the
// "answer lost" fault, write access refused first, the userid per token and the token-scoped
// userinfo faults). Every case drives a private instance in this isolate
// (createFakePcloud().handle), except the routed pair's own tests (createRoutedFakePcloud, also
// called directly, and once wired to a private OAuth fake as vitest.worker.config.ts wires it).
import { describe, expect, it } from "vitest";
import { createFakeOAuth } from "../fakes/fake-oauth.js";
import {
  createFakePcloud,
  createRoutedFakePcloud,
  ENDED_RESULT,
  type FakePcloudOptions,
  type FakePcloudServer,
  JSON_56,
  PCLOUD_FAKE_USERID,
  REFUSAL_AS_ANSWERED,
  REFUSAL_LOOKALIKE,
} from "../fakes/fake-pcloud.js";

type J = Record<string, any>;
type Fake = { handle(req: Request): Promise<Response> };

const US = "https://api.pcloud.com/";
const EU = "https://eapi.pcloud.com/";
const TOKEN = "tok-1";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const FORM = "application/x-www-form-urlencoded";

const utf8 = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const bytesOf = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const BACKSLASH = String.fromCodePoint(0x5c);
const CONTROL_CHAR = String.fromCodePoint(0x01);
const NUL = String.fromCodePoint(0);

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

interface CallOpts {
  origin?: string;
  headers?: Record<string, string>;
}

/** A POST form, as the adapter sends every call but the uploads and the reads (R5). */
function form(fake: Fake, method: string, params: Record<string, string>, o: CallOpts = {}): Promise<Response> {
  return fake.handle(
    new Request(`${o.origin ?? US}${method}`, {
      method: "POST",
      body: new URLSearchParams(params).toString(),
      headers: { ...AUTH, "content-type": FORM, ...o.headers },
    }),
  );
}

/** A GET with the parameters in the query (readfile, R10). */
function get(fake: Fake, method: string, params: Record<string, string>, o: CallOpts = {}): Promise<Response> {
  const q = new URLSearchParams(params).toString();
  return fake.handle(new Request(`${o.origin ?? US}${method}${q === "" ? "" : `?${q}`}`, { headers: { ...AUTH, ...o.headers } }));
}

/** `uploadfile`: a PUT, the parameters in the query, the body the file, with its Content-Length. */
function put(fake: Fake, params: Record<string, string>, body: Uint8Array, o: CallOpts = {}): Promise<Response> {
  return fake.handle(
    new Request(`${o.origin ?? US}uploadfile?${new URLSearchParams(params).toString()}`, {
      method: "PUT",
      body,
      headers: { ...AUTH, "content-length": String(body.length), ...o.headers },
    }),
  );
}

const ts = { timeformat: "timestamp" };

function control(fake: Fake, name: string, body: unknown, origin = US): Promise<Response> {
  return fake.handle(new Request(`${origin}${name}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }));
}

async function ctl(fake: Fake, name: string, body: unknown): Promise<void> {
  const r = await control(fake, name, body);
  expect(r.status, `${name} ${JSON.stringify(body).slice(0, 120)}`).toBe(204);
}

async function seed(fake: Fake, path: string, bytes: Uint8Array | null, extra: J = {}): Promise<void> {
  const body: J = { path, ...extra };
  if (bytes === null) body.kind = "folder";
  else body.bytes = b64(bytes);
  await ctl(fake, "__seed", body);
}

async function dump(fake: Fake, prefix = ""): Promise<J> {
  const r = await fake.handle(new Request(`${US}__dump${prefix === "" ? "" : `?prefix=${encodeURIComponent(prefix)}`}`));
  expect(r.status).toBe(200);
  return (await r.json()) as J;
}

/** The digits after `"<key>": ` in an answer's text, in order: the only way to read an id whole. */
const digitsOf = (body: string, key: string) => [...body.matchAll(new RegExp(`"${key}": (\\d+)`, "g"))].map((m) => m[1]!);

/** A success: HTTP 200, JSON, no X-Error, `result` 0 written first. */
async function ok(r: Response): Promise<{ body: string; j: J }> {
  const body = await r.text();
  expect(r.status, body.slice(0, 200)).toBe(200);
  expect(r.headers.get("x-error"), body.slice(0, 200)).toBeNull();
  expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(body.startsWith('{\n\t"result": 0,\n')).toBe(true);
  return { body, j: JSON.parse(body) as J };
}

/** pCloud's refusal: HTTP 200, JSON, `X-Error: <code>`, `{ result, error }` with `result` first. */
async function refusedWith(r: Response, code: number): Promise<J> {
  const body = await r.text();
  expect(r.status, body.slice(0, 200)).toBe(200);
  expect(r.headers.get("x-error"), body.slice(0, 200)).toBe(String(code));
  expect(r.headers.get("content-type")).toBe("application/json; charset=utf-8");
  expect(body.startsWith(`{\n\t"result": ${code},\n\t"error": `)).toBe(true);
  const j = JSON.parse(body) as J;
  expect(Object.keys(j)).toEqual(["result", "error"]);
  expect(typeof j.error).toBe("string");
  return j;
}

async function status400(r: Response): Promise<void> {
  expect(r.status).toBe(400);
  expect(r.headers.get("x-error")).toBeNull();
  await r.body?.cancel();
}

/** HTTP 501 `{ result: 1999, error: "not built: …" }`. */
async function notBuilt(r: Response): Promise<void> {
  expect(r.status).toBe(501);
  expect(r.headers.get("x-error")).toBe("1999");
  const j = (await r.json()) as J;
  expect(j.result).toBe(1999);
  expect(j.error).toMatch(/^not built: /);
}

const names = (j: J) => (j.metadata.contents as J[]).map((e) => e.name as string).sort();

/** The fileid of the file at `path`, as text. */
async function fileidOf(fake: Fake, path: string): Promise<string> {
  const { body } = await ok(await form(fake, "stat", { path }));
  return digitsOf(body, "fileid")[0]!;
}

async function read(fake: Fake, params: Record<string, string>, o: CallOpts = {}): Promise<Response> {
  return get(fake, "readfile", params, o);
}

/** A path of exactly `want` bytes under /<top>, in names of at most 200 "d". */
function pathOf(want: number, top: string): string {
  let p = `/${top}`;
  while (p.length < want) p += `/${"d".repeat(Math.min(200, want - p.length - 1))}`;
  return p;
}

// ---------------------------------------------------------------------------------------------

describe("fake pCloud: the account, the token check and the two regions", () => {
  it("userinfo: HTTP 200, JSON pretty-printed with result first, the userid as bare digits that JSON.parse cannot keep", async () => {
    const fake = createFakePcloud();
    const { body, j } = await ok(await form(fake, "userinfo", {}));
    const userid = digitsOf(body, "userid")[0]!;
    expect(userid).toBe(PCLOUD_FAKE_USERID.us);
    expect(userid).toMatch(/^\d{20}$/);
    expect(String(j.userid)).not.toBe(userid);
    expect(typeof j.email).toBe("string");
    expect(typeof j.quota).toBe("number");
    expect(j.usedquota).toBe(0);
    expect(body).toContain('\n\t"userid": ');
  });

  it("no token is 1000, a token that is not live is 2094, a live token on the other region's host is 2094 (G4)", async () => {
    const seen: [string, string][] = [];
    const fake = createFakePcloud({
      isLive: (t, region) => {
        seen.push([t, region]);
        return t === "good";
      },
    });
    const call = (headers: Record<string, string>, origin = US) =>
      fake.handle(new Request(`${origin}userinfo`, { method: "POST", body: "", headers: { "content-type": FORM, ...headers } }));
    await refusedWith(await call({}), 1000);
    await refusedWith(await call({ authorization: "Basic Z29vZA==" }), 1000);
    // Only exactly "Bearer <token>": another case of the scheme or two spaces → no token. (A trailing space
    // cannot be sent: the Fetch standard trims header values.)
    await refusedWith(await call({ authorization: "bearer good" }), 1000);
    await refusedWith(await call({ authorization: "Bearer  good" }), 1000);
    expect((await refusedWith(await call({ authorization: "Bearer made-up" }), 2094)).error).toBe("Invalid 'access_token' provided.");
    await ok(await call({ authorization: "Bearer good" }));
    await refusedWith(await call({ authorization: "Bearer good" }, EU), 2094);
    expect(seen.every(([, region]) => region === "us")).toBe(true);
    // An EU account answers on eapi.pcloud.com, and refuses its own token on api.pcloud.com.
    const eu = createFakePcloud({ region: "eu", isLive: (t) => t === "good" });
    const { body } = await ok(await form(eu, "userinfo", {}, { origin: EU, headers: { authorization: "Bearer good" } }));
    expect(digitsOf(body, "userid")[0]).toBe(PCLOUD_FAKE_USERID.eu);
    await refusedWith(await form(eu, "userinfo", {}, { origin: US, headers: { authorization: "Bearer good" } }), 2094);
  });

  it("/__revoke: that token answers 2095 from then on (G19), another one still works; revokedResult changes the code", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "userinfo", {}));
    await ctl(fake, "__revoke", { accessToken: TOKEN });
    await refusedWith(await form(fake, "userinfo", {}), 2095);
    await refusedWith(await read(fake, { path: "/x", offset: "0", count: "1" }), 2095);
    await ok(await form(fake, "userinfo", {}, { headers: { authorization: "Bearer other" } }));
    const other = createFakePcloud({ revokedResult: 2000 });
    await ctl(other, "__revoke", { accessToken: TOKEN });
    await refusedWith(await form(other, "userinfo", {}), 2000);
  });

  it("an access_token or auth parameter, in the query or in the form, is HTTP 400, readfile included, even beside a good header", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/t/f.bin", utf8("abc"));
    await status400(await get(fake, "userinfo", { access_token: TOKEN }));
    await status400(await form(fake, "userinfo", { access_token: TOKEN }));
    await status400(await form(fake, "stat", { path: "/t/f.bin", auth: TOKEN }));
    await status400(await read(fake, { path: "/t/f.bin", offset: "0", count: "3", access_token: TOKEN }));
    await status400(await form(fake, "readfile", { path: "/t/f.bin", offset: "0", count: "3", access_token: TOKEN }));
    // And without the header, the parameter still does not count as a token.
    await status400(await fake.handle(new Request(`${US}readfile?path=%2Ft%2Ff.bin&offset=0&count=3&access_token=${TOKEN}`)));
  });

  it("writeAccess false (an app granted no write access, support 2026-12-08): every write is 2003, reads work", async () => {
    const fake = createFakePcloud({ writeAccess: false });
    await seed(fake, "/w/f.bin", utf8("abc"));
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/w/new" }), 2003);
    // A folder that is there: 2003 as well, never created: false (refused before the existence check).
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/w" }), 2003);
    await refusedWith(await put(fake, { path: "/w", filename: "g.bin" }, utf8("x")), 2003);
    await ok(await form(fake, "listfolder", { path: "/w" }));
    expect(text(await bytesOf(await read(fake, { path: "/w/f.bin", offset: "0", count: "3" })))).toBe("abc");
  });

  it("the routed pair: a US account behind api.pcloud.com, an EU account behind eapi.pcloud.com, each token live in its own region only", async () => {
    const routed = createRoutedFakePcloud({ isLive: (t, region) => (t === "us-tok" && region === "us") || (t === "eu-tok" && region === "eu") });
    const as = (token: string) => ({ authorization: `Bearer ${token}` });
    const us = await ok(await form(routed, "userinfo", {}, { headers: as("us-tok") }));
    expect(digitsOf(us.body, "userid")[0]).toBe(PCLOUD_FAKE_USERID.us);
    await refusedWith(await form(routed, "userinfo", {}, { origin: EU, headers: as("us-tok") }), 2094);
    const eu = await ok(await form(routed, "userinfo", {}, { origin: EU, headers: as("eu-tok") }));
    expect(digitsOf(eu.body, "userid")[0]).toBe(PCLOUD_FAKE_USERID.eu);
    await refusedWith(await form(routed, "userinfo", {}, { headers: as("eu-tok") }), 2094);
    // Two accounts: what one holds the other does not.
    expect((await control(routed, "__seed", { path: "/r/only-us.bin", bytes: b64(utf8("u")) })).status).toBe(204);
    await ok(await form(routed, "stat", { path: "/r/only-us.bin" }, { headers: as("us-tok") }));
    await refusedWith(await form(routed, "stat", { path: "/r/only-us.bin" }, { origin: EU, headers: as("eu-tok") }), 2002);
    expect(routed.us.maxReadsInFlight("us-tok")).toBe(0);
  });

  it("a guarded instance accepts only scoped control: resets, seeds, faults, mutations, deletions and replacements under one top-level folder", async () => {
    const routed = createRoutedFakePcloud();
    const status = async (name: string, body: unknown) => {
      const r = await control(routed, name, body);
      await r.body?.cancel();
      return r.status;
    };
    expect(await status("__reset", {})).toBe(400);
    expect(await status("__reset", { pathPrefix: "/" })).toBe(400);
    expect(await status("__reset", { pathPrefix: "/g/" })).toBe(204);
    expect(await status("__seed", { path: "/top.bin", bytes: b64(utf8("x")) })).toBe(400);
    expect(await status("__seed", { path: "/g/a.bin", bytes: b64(utf8("x")) })).toBe(204);
    expect(await status("__fault", { method: "*", pathPrefix: "/stat:", count: 1, result: 5000 })).toBe(400);
    expect(await status("__fault", { method: "*", pathPrefix: "/stat:/g/", count: 1, result: 5000 })).toBe(204);
    expect(await status("__mutate", { pathPrefix: "", add: { hosts: ["h"] } })).toBe(400);
    expect(await status("__mutate", { pathPrefix: "/stat:/g/", add: { hosts: ["h"] } })).toBe(204);
    expect(await status("__delete", { path: "/g" })).toBe(400);
    expect(await status("__replace", { path: "/g/a.bin", bytes: b64(utf8("y")), afterReads: 1 })).toBe(204);
    expect(await status("__revoke", { accessToken: "any" })).toBe(204);
    expect(await status("__reset", { all: true })).toBe(204);
  });
});

describe("fake pCloud: requests and the error shape", () => {
  it("the method is the path; a GET with the query and a POST form answer alike", async () => {
    const fake = createFakePcloud({ now: () => 1_700_000_000_000 });
    await seed(fake, "/q/f.bin", utf8("abc"));
    const byGet = await ok(await get(fake, "stat", { path: "/q/f.bin", ...ts }));
    const byForm = await ok(await form(fake, "stat", { path: "/q/f.bin", ...ts }));
    expect(byGet.body).toBe(byForm.body);
    expect(byForm.j.metadata.name).toBe("f.bin");
  });

  it("a method pCloud does not have is HTTP 404 with an HTML page and no X-Error (support); one it has but the fake does not build is 501 / 1999", async () => {
    const fake = createFakePcloud();
    const unknown = await form(fake, "nosuchmethod", {});
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get("x-error")).toBeNull();
    expect(unknown.headers.get("content-type")).toBe("text/html");
    expect(await unknown.text()).toMatch(/^<html>/);
    // An Object.prototype name is no method either.
    expect((await form(fake, "constructor", {})).status).toBe(404);
    for (const m of [
      "getfilelink",
      "getvideolink",
      "gettextfile",
      "getzip",
      "logout",
      "listtokens",
      "createfolder",
      "renamefolder",
      "copyfolder",
      "upload_list",
      "upload_writefromfile",
      "file_open",
      "trash_list",
      "listrevisions",
    ]) {
      await notBuilt(await form(fake, m, { path: "/x" }));
    }
  });

  it("the fake's stricter refusals (HTTP 400): a cookie, a wrong HTTP method, a POST body that is not a form, a parameter named twice, a timeformat other than timestamp", async () => {
    const fake = createFakePcloud();
    await status400(await form(fake, "userinfo", {}, { headers: { cookie: "auth=x" } }));
    await status400(await fake.handle(new Request(`${US}stat?path=%2F`, { method: "PUT", body: "", headers: AUTH })));
    await status400(await fake.handle(new Request(`${US}stat?path=%2F`, { method: "DELETE", headers: AUTH })));
    await status400(await fake.handle(new Request(`${US}stat`, { method: "POST", body: '{"path":"/"}', headers: { ...AUTH, "content-type": "application/json" } })));
    await status400(
      await fake.handle(new Request(`${US}stat?path=%2F`, { method: "POST", body: "path=%2F", headers: { ...AUTH, "content-type": FORM } })),
    );
    await status400(await fake.handle(new Request(`${US}stat?path=%2F&path=%2Fx`, { headers: AUTH })));
    await status400(await form(fake, "stat", { path: "/", timeformat: "iso" }));
  });

  it("a parameter the method does not take is 501 / 1999: recursive, showdeleted and noshares on listfolder, anything unknown elsewhere", async () => {
    const fake = createFakePcloud();
    await notBuilt(await form(fake, "listfolder", { path: "/", recursive: "1" }));
    await notBuilt(await form(fake, "listfolder", { folderid: "0", recursive: "1" }));
    await notBuilt(await form(fake, "listfolder", { path: "/", showdeleted: "1" }));
    await notBuilt(await form(fake, "listfolder", { path: "/", noshares: "1" }));
    await notBuilt(await form(fake, "stat", { path: "/", folderid: "0" }));
    await notBuilt(await form(fake, "userinfo", { getauth: "1" }));
  });

  it("a URL longer than 4,000 bytes gets no answer (G5); one of 4,000 bytes is answered", async () => {
    const fake = createFakePcloud();
    const base = `${US}stat?path=%2F`;
    const at = (n: number) => fake.handle(new Request(`${base}${"a".repeat(n - base.length)}`, { headers: AUTH }));
    await refusedWith(await at(4000), 2055);
    await expect(at(4001)).rejects.toThrow(TypeError);
  });

  it("timeformat=timestamp gives whole seconds; without it the times are RFC 2822 text", async () => {
    const t = Date.UTC(2026, 11, 3, 9, 19, 0, 750);
    const fake = createFakePcloud({ now: () => t });
    await seed(fake, "/tf/f.bin", utf8("x"));
    const withTs = await ok(await form(fake, "stat", { path: "/tf/f.bin", ...ts }));
    expect(withTs.j.metadata.created).toBe(Math.floor(t / 1000));
    expect(withTs.j.metadata.modified).toBe(Math.floor(t / 1000));
    const without = await ok(await form(fake, "stat", { path: "/tf/f.bin" }));
    expect(without.j.metadata.created).toBe("Thu, 03 Dec 2026 09:19:00 +0000");
    expect(without.j.metadata.modified).toBe("Thu, 03 Dec 2026 09:19:00 +0000");
  });

  it("filtermeta: every metadata object holds only its own named fields; a folder's contents is kept whatever the list says (Gate 0)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/fm/f.bin", utf8("abc"));
    const st = await ok(await form(fake, "stat", { path: "/fm/f.bin", filtermeta: "name,size,hash" }));
    expect(Object.keys(st.j.metadata).sort()).toEqual(["hash", "name", "size"]);
    // Gate 0 listed contents under filtermeta=name,isfolder, which does not name contents.
    const listed = await ok(await form(fake, "listfolder", { path: "/fm", filtermeta: "name,isfolder" }));
    expect(Object.keys(listed.j.metadata).sort()).toEqual(["contents", "isfolder", "name"]);
    expect(listed.j.metadata.contents).toEqual([{ name: "f.bin", isfolder: false }]);
    const named = await ok(await form(fake, "listfolder", { path: "/fm", filtermeta: "name,contents" }));
    expect(named.j.metadata.contents).toEqual([{ name: "f.bin" }]);
  });

  it("the error shape: HTTP 200, application/json; charset=utf-8, X-Error, the exact text", async () => {
    const fake = createFakePcloud();
    const r = await form(fake, "stat", { path: "/none" });
    expect(r.headers.get("x-error")).toBe("2055");
    expect(await r.text()).toBe('{\n\t"result": 2055,\n\t"error": "File or folder not found."\n}');
  });

  it("option rateLimit (a test fault: support says no limit is imposed) answers every n-th call 4000", async () => {
    const fake = createFakePcloud({ rateLimit: 3 });
    const codes: (string | null)[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await form(fake, "userinfo", {});
      codes.push(r.headers.get("x-error"));
      await r.body?.cancel();
    }
    expect(codes).toEqual([null, null, "4000", null, null, "4000"]);
  });
});

describe("fake pCloud: names and paths", () => {
  it("names are case-sensitive and never normalised: A.txt and a.txt, a composed and a decomposed name, are two files each", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "createfolderifnotexists", { path: "/n" }));
    const composed = `caf${String.fromCodePoint(0xe9)}`;
    const decomposed = `cafe${String.fromCodePoint(0x301)}`;
    for (const name of ["A.txt", "a.txt", composed, decomposed]) await ok(await put(fake, { path: "/n", filename: name }, utf8(name)));
    const { j } = await ok(await form(fake, "listfolder", { path: "/n" }));
    expect(names(j)).toEqual(["A.txt", "a.txt", composed, decomposed].sort());
    expect(text(await bytesOf(await read(fake, { path: `/n/${decomposed}`, offset: "0", count: "100" })))).toBe(decomposed);
  });

  it("a name of 1,024 bytes is taken, one of 1,025 is 2001 (G8), in UTF-8 bytes", async () => {
    const fake = createFakePcloud();
    const mk = (name: string) => form(fake, "createfolderifnotexists", { folderid: "0", name });
    expect((await ok(await mk("n".repeat(1024)))).j.created).toBe(true);
    await refusedWith(await mk("n".repeat(1025)), 2001);
    const e = String.fromCodePoint(0xe9);
    expect((await ok(await mk(e.repeat(512)))).j.created).toBe(true);
    await refusedWith(await mk(`${e.repeat(512)}a`), 2001);
    await refusedWith(await put(fake, { folderid: "0", filename: "f".repeat(1025) }, utf8("x")), 2001);
    const small = createFakePcloud({ maxNameBytes: 3 });
    await refusedWith(await form(small, "createfolderifnotexists", { folderid: "0", name: "abcd" }), 2001);
  });

  it("a backslash and a control character are taken and kept (G8); NUL, '/', an empty name, '.' and '..' are 2001", async () => {
    const fake = createFakePcloud();
    const odd = `a${BACKSLASH}b${CONTROL_CHAR}c`;
    await ok(await put(fake, { folderid: "0", filename: odd }, utf8("x")));
    const { j } = await ok(await form(fake, "listfolder", { folderid: "0" }));
    expect(names(j)).toEqual([odd]);
    for (const bad of [`x${NUL}y`, "x/y", "", ".", ".."]) {
      await refusedWith(await put(fake, { folderid: "0", filename: bad }, utf8("x")), 2001);
      await refusedWith(await form(fake, "createfolderifnotexists", { folderid: "0", name: bad }), 2001);
    }
  });

  it("paths: no leading '/', a trailing '/', an empty, '.' or '..' segment → 2010; a missing parent 2002, folder 2005, file 2009", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/p/f.bin", utf8("abc"));
    for (const bad of ["p/f.bin", "/p/", "/p//f.bin", "/p/./f.bin", "/p/../p/f.bin", ""]) {
      await refusedWith(await form(fake, "stat", { path: bad }), 2010);
    }
    await refusedWith(await form(fake, "stat", { path: "/none/f.bin" }), 2002);
    await refusedWith(await form(fake, "listfolder", { path: "/none/deeper" }), 2002);
    await refusedWith(await form(fake, "listfolder", { path: "/none" }), 2005);
    await refusedWith(await form(fake, "listfolder", { path: "/p/f.bin" }), 2005);
    await refusedWith(await read(fake, { path: "/p/none.bin", offset: "0", count: "1" }), 2009);
    await refusedWith(await form(fake, "checksumfile", { path: "/p/none.bin" }), 2009);
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/none/x" }), 2002);
    await refusedWith(await put(fake, { path: "/none", filename: "f" }, utf8("x")), 2005);
  });

  it("a path of 4,057 bytes is answered; a longer one is 2002 although everything on it exists (G5)", async () => {
    const fake = createFakePcloud();
    const folder = pathOf(4057, "long");
    expect(utf8(folder).length).toBe(4057);
    await seed(fake, folder, null);
    await seed(fake, `${folder}/f.bin`, utf8("x"));
    expect((await ok(await form(fake, "stat", { path: folder }))).j.metadata.isfolder).toBe(true);
    await refusedWith(await form(fake, "stat", { path: `${folder}/f.bin` }), 2002);
    expect((await dump(fake, `${folder}/`)).items.map((i: J) => i.kind)).toEqual(["folder", "file"]);
    const tight = createFakePcloud({ maxPathBytes: 10 });
    await refusedWith(await form(tight, "stat", { path: "/0123456789" }), 2002);
  });

  it("a file and a folder may share a name: the listing shows both, stat answers the file, listfolder the folder (G8, G9)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/s/x", null);
    await seed(fake, "/s/x/inner.bin", utf8("i"));
    await seed(fake, "/s/x", utf8("file"));
    const { j } = await ok(await form(fake, "listfolder", { path: "/s" }));
    expect((j.metadata.contents as J[]).map((e) => `${e.name}:${e.isfolder}`).sort()).toEqual(["x:false", "x:true"]);
    expect((await ok(await form(fake, "stat", { path: "/s/x" }))).j.metadata.isfolder).toBe(false);
    expect(names((await ok(await form(fake, "listfolder", { path: "/s/x" }))).j)).toEqual(["inner.bin"]);
    // A folder made beside a file of its name is made (created: true).
    await seed(fake, "/s/y", utf8("file"));
    expect((await ok(await form(fake, "createfolderifnotexists", { path: "/s/y" }))).j.created).toBe(true);
  });
});

describe("fake pCloud: metadata and the big numbers", () => {
  it("ids are bare digits of 19 or 20 places; the root's folderid is 0; contents entries carry no path", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "createfolderifnotexists", { path: "/m" }));
    for (let i = 0; i < 4; i++) await ok(await put(fake, { path: "/m", filename: `f${i}` }, utf8(`c${i}`)));
    const { body, j } = await ok(await form(fake, "listfolder", { path: "/m" }));
    const ids = [...digitsOf(body, "folderid"), ...digitsOf(body, "fileid"), ...digitsOf(body, "hash")];
    expect(ids.length).toBe(1 + 4 + 4);
    for (const id of ids) expect(id).toMatch(/^\d{19,20}$/);
    expect(new Set(ids.map((id) => id.length))).toEqual(new Set([19, 20]));
    expect(j.metadata.path).toBe("/m");
    for (const e of j.metadata.contents as J[]) {
      expect(e.path).toBeUndefined();
      expect(e.id).toMatch(/^f\d{19,20}$/);
    }
    const root = await ok(await form(fake, "listfolder", { folderid: "0" }));
    expect(digitsOf(root.body, "folderid")[0]).toBe("0");
    expect(root.j.metadata.parentfolderid).toBeUndefined();
    expect(digitsOf(root.body, "parentfolderid")).toEqual(["0"]);
    const st = await ok(await form(fake, "stat", { path: "/m/f0" }));
    expect(Object.keys(st.j.metadata)).toEqual(
      expect.arrayContaining(["path", "name", "created", "modified", "isfolder", "ismine", "isshared", "id", "fileid", "parentfolderid", "size", "hash"]),
    );
    expect(st.j.metadata.ismine).toBe(true);
  });

  it("a 20-digit hash survives a round trip only when read as text; an id read through JSON.parse names no file", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "createfolderifnotexists", { path: "/h" }));
    let found: { hash: string; fileid: string; j: J } | null = null;
    for (let i = 0; i < 64 && found === null; i++) {
      const { body, j } = await ok(await put(fake, { path: "/h", filename: `f${i}` }, utf8(`content ${i}`)));
      const hash = digitsOf(body, "hash")[0]!;
      const fileid = digitsOf(body, "fileid")[0]!;
      const lossy = (s: string) => String(Number(s)) !== s;
      if (hash.length === 20 && lossy(hash) && lossy(fileid)) found = { hash, fileid, j };
    }
    expect(found).not.toBeNull();
    const { hash, fileid, j } = found!;
    expect(String(j.metadata[0].hash)).not.toBe(hash);
    // Read as text, the hash is the same in stat and in the listing; read as a number, it is not.
    const name = j.metadata[0].name as string;
    const st = await ok(await form(fake, "stat", { path: `/h/${name}` }));
    expect(digitsOf(st.body, "hash")[0]).toBe(hash);
    await ok(await form(fake, "stat", { fileid }));
    await refusedWith(await form(fake, "stat", { fileid: String(Number(fileid)) }), 2009);
  });

  it("a file named x\"hash\": 5 and one named \"fileid\": 7 list correctly: names are escaped text, never fields", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "createfolderifnotexists", { path: "/esc" }));
    const tricky = ['x"hash": 5', '"fileid": 7'];
    for (const name of tricky) await ok(await put(fake, { path: "/esc", filename: name }, utf8(name)));
    const { body, j } = await ok(await form(fake, "listfolder", { path: "/esc" }));
    expect(names(j)).toEqual([...tricky].sort());
    expect(digitsOf(body, "hash").length).toBe(2);
    expect(digitsOf(body, "fileid").length).toBe(2);
    const statHashes: string[] = [];
    for (const name of tricky) statHashes.push(digitsOf((await ok(await form(fake, "stat", { path: `/esc/${name}` }))).body, "hash")[0]!);
    expect(digitsOf(body, "hash").sort()).toEqual(statHashes.sort());
  });
});

describe("fake pCloud: userinfo, listfolder, stat, createfolderifnotexists", () => {
  it("listfolder: contents in no particular order (it changes between listings), one answer; nofiles; by folderid", async () => {
    const fake = createFakePcloud();
    const all = ["a", "b", "c", "d", "e", "f", "g", "h"];
    for (const n of all) await seed(fake, `/o/${n}`, utf8(n));
    await seed(fake, "/o/sub", null);
    const orders = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const { j } = await ok(await form(fake, "listfolder", { path: "/o" }));
      const got = (j.metadata.contents as J[]).map((e) => e.name as string);
      expect([...got].sort()).toEqual([...all, "sub"].sort());
      orders.add(got.join(","));
    }
    expect(orders.size).toBeGreaterThan(1);
    expect(names((await ok(await form(fake, "listfolder", { path: "/o", nofiles: "1" }))).j)).toEqual(["sub"]);
    const sub = await ok(await form(fake, "stat", { path: "/o/sub" }));
    const folderid = digitsOf(sub.body, "folderid")[0]!;
    expect((await ok(await form(fake, "listfolder", { folderid }))).j.metadata.name).toBe("sub");
    await refusedWith(await form(fake, "listfolder", { folderid: "12345678901234567890" }), 2005);
    expect(names((await ok(await form(fake, "listfolder", { folderid: "0" }))).j)).toEqual(["o"]);
  });

  it("a seeded Crypto folder shows encrypted: true and is not listed (2003); a seeded share shows ismine false and its four flags, and refuses the writes they forbid", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/c", null, { encrypted: true });
    await seed(fake, "/sh", null, { share: { canread: true, canmodify: false, candelete: false, cancreate: false } });
    await seed(fake, "/sh/f.bin", utf8("s"));
    await seed(fake, "/sh2", null, { share: { canread: true, canmodify: true, candelete: true, cancreate: true } });
    const { j } = await ok(await form(fake, "listfolder", { path: "/" }));
    const byName = new Map((j.metadata.contents as J[]).map((e) => [e.name as string, e] as const));
    expect(byName.get("c")!.encrypted).toBe(true);
    expect(byName.get("sh")!.ismine).toBe(false);
    expect([byName.get("sh")!.canread, byName.get("sh")!.canmodify, byName.get("sh")!.candelete, byName.get("sh")!.cancreate]).toEqual([true, false, false, false]);
    expect(byName.get("sh2")!.ismine).toBe(false);
    await refusedWith(await form(fake, "listfolder", { path: "/c" }), 2003);
    expect((await ok(await form(fake, "stat", { path: "/c" }))).j.metadata.encrypted).toBe(true);
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/c/x" }), 2003);
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/sh/new" }), 2003);
    await refusedWith(await put(fake, { path: "/sh", filename: "g.bin" }, utf8("x")), 2003);
    await refusedWith(await put(fake, { path: "/sh", filename: "f.bin" }, utf8("y")), 2003);
    expect(text(await bytesOf(await read(fake, { path: "/sh/f.bin", offset: "0", count: "9" })))).toBe("s");
    expect((await ok(await form(fake, "listfolder", { path: "/sh" }))).j.metadata.contents[0].ismine).toBe(false);
    expect((await ok(await form(fake, "createfolderifnotexists", { path: "/sh2/new" }))).j.created).toBe(true);
  });

  it("stat: a file, a folder, the root, by fileid; a missing name 2055 (G9), an unknown fileid 2009", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/st/f.bin", utf8("abc"));
    const f = await ok(await form(fake, "stat", { path: "/st/f.bin" }));
    expect(f.j.metadata.isfolder).toBe(false);
    expect(f.j.metadata.size).toBe(3);
    expect(f.j.metadata.path).toBe("/st/f.bin");
    expect(Object.keys(f.j)).toEqual(["result", "metadata"]);
    expect((await ok(await form(fake, "stat", { path: "/st" }))).j.metadata.isfolder).toBe(true);
    const root = await ok(await form(fake, "stat", { path: "/" }));
    expect(root.j.metadata.isfolder).toBe(true);
    expect(digitsOf(root.body, "folderid")[0]).toBe("0");
    const byId = await ok(await form(fake, "stat", { fileid: digitsOf(f.body, "fileid")[0]! }));
    expect(byId.body).toBe(f.body);
    await refusedWith(await form(fake, "stat", { path: "/st/none" }), 2055);
    await refusedWith(await form(fake, "stat", { fileid: "12345678901234567890" }), 2009);
  });

  it("createfolderifnotexists: created true, then false with the same id (G6); by folderid and name; a missing parent 2002, an unknown folderid 2005", async () => {
    const fake = createFakePcloud();
    const first = await ok(await form(fake, "createfolderifnotexists", { path: "/cf" }));
    expect(first.j.created).toBe(true);
    expect(Object.keys(first.j)).toEqual(["result", "created", "metadata"]);
    const again = await ok(await form(fake, "createfolderifnotexists", { path: "/cf" }));
    expect(again.j.created).toBe(false);
    expect(digitsOf(again.body, "folderid")).toEqual(digitsOf(first.body, "folderid"));
    const folderid = digitsOf(first.body, "folderid")[0]!;
    const inner = await ok(await form(fake, "createfolderifnotexists", { folderid, name: "inner" }));
    expect(inner.j.metadata.path).toBe("/cf/inner");
    expect(digitsOf(inner.body, "parentfolderid")[0]).toBe(folderid);
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/none/x" }), 2002);
    await refusedWith(await form(fake, "createfolderifnotexists", { folderid: "12345678901234567890", name: "x" }), 2005);
  });
});

describe("fake pCloud: uploadfile", () => {
  it("a PUT by folderid or by path: fileids and metadata arrays; the same name replaces the file, keeps its fileid and records a revision (G7)", async () => {
    let t = 1_700_000_000_000;
    const fake = createFakePcloud({ now: () => t });
    const dir = await ok(await form(fake, "createfolderifnotexists", { path: "/u" }));
    const folderid = digitsOf(dir.body, "folderid")[0]!;
    const one = await ok(await put(fake, { folderid, filename: "f.bin", nopartial: "1", ...ts }, utf8("one")));
    expect(Object.keys(one.j)).toEqual(["result", "fileids", "metadata"]);
    const fileid = digitsOf(one.body, "fileid")[0]!;
    expect(one.body).toContain(`"fileids": [\n\t\t${fileid}\n\t]`);
    expect(one.j.metadata[0].size).toBe(3);
    expect(one.j.metadata[0].name).toBe("f.bin");
    t += 5000;
    const two = await ok(await put(fake, { path: "/u", filename: "f.bin", ...ts }, utf8("two!")));
    expect(digitsOf(two.body, "fileid")[0]).toBe(fileid);
    expect(digitsOf(two.body, "hash")[0]).not.toBe(digitsOf(one.body, "hash")[0]);
    expect((await dump(fake, "/u/")).items.find((i: J) => i.path === "/u/f.bin").revisions).toBe(1);
    // The same bytes again change nothing but modified.
    t += 5000;
    const same = await ok(await put(fake, { path: "/u", filename: "f.bin", ...ts }, utf8("two!")));
    expect(digitsOf(same.body, "hash")).toEqual(digitsOf(two.body, "hash"));
    expect(same.j.metadata[0].modified).toBe(two.j.metadata[0].modified + 5);
    expect((await dump(fake, "/u/")).items.find((i: J) => i.path === "/u/f.bin").revisions).toBe(1);
    // Equal bytes in two files: one hash (G10).
    const other = await ok(await put(fake, { path: "/u", filename: "g.bin" }, utf8("two!")));
    expect(digitsOf(other.body, "hash")).toEqual(digitsOf(two.body, "hash"));
  });

  it("no Content-Length is HTTP 501 with an HTML body and no JSON (G7); an empty body with Content-Length: 0 is a file of size 0; emptyPut refused is 501", async () => {
    const fake = createFakePcloud();
    const chunked = await fake.handle(
      new Request(`${US}uploadfile?folderid=0&filename=c.bin`, {
        method: "PUT",
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(utf8("abc"));
            c.close();
          },
        }),
        headers: AUTH,
      }),
    );
    expect(chunked.status).toBe(501);
    expect(chunked.headers.get("x-error")).toBeNull();
    expect(chunked.headers.get("content-type")).toBe("text/html");
    expect(await chunked.text()).toMatch(/^<html>/);
    await refusedWith(await form(fake, "stat", { path: "/c.bin" }), 2055);
    const empty = await ok(await put(fake, { folderid: "0", filename: "e.bin" }, new Uint8Array(0)));
    expect(empty.j.metadata[0].size).toBe(0);
    const refusing = createFakePcloud({ emptyPut: "refused" });
    const r = await put(refusing, { folderid: "0", filename: "e.bin" }, new Uint8Array(0));
    expect(r.status).toBe(501);
    await r.body?.cancel();
  });

  it("a body over maxBody is 413; over the quota is 2008; a form body, a GET and a POST (the multipart form) are refused", async () => {
    const small = createFakePcloud({ maxBody: 4 });
    const big = await put(small, { folderid: "0", filename: "b.bin" }, utf8("12345"));
    expect(big.status).toBe(413);
    await big.body?.cancel();
    await ok(await put(small, { folderid: "0", filename: "b.bin" }, utf8("1234")));
    // The body's real length counts, not only the header's: over the cap → 413, another length → 400.
    const under = await put(small, { folderid: "0", filename: "c.bin" }, utf8("12345"), { headers: { "content-length": "2" } });
    expect(under.status).toBe(413);
    await under.body?.cancel();
    const fake0 = createFakePcloud();
    await status400(await put(fake0, { folderid: "0", filename: "d.bin" }, utf8("12345"), { headers: { "content-length": "3" } }));
    await refusedWith(await form(fake0, "stat", { path: "/d.bin" }), 2055);
    const quota = createFakePcloud({ quotaBytes: 10 });
    await ok(await put(quota, { folderid: "0", filename: "a.bin" }, utf8("123456")));
    await refusedWith(await put(quota, { folderid: "0", filename: "b.bin" }, utf8("12345")), 2008);
    // Replacing counts the old size out.
    await ok(await put(quota, { folderid: "0", filename: "a.bin" }, utf8("1234567890")));
    const fake = createFakePcloud();
    await status400(
      await fake.handle(new Request(`${US}uploadfile`, { method: "PUT", body: "folderid=0&filename=x", headers: { ...AUTH, "content-type": FORM } })),
    );
    await status400(await get(fake, "uploadfile", { folderid: "0", filename: "x" }));
    await notBuilt(await form(fake, "uploadfile", { folderid: "0", filename: "x" }));
    await refusedWith(await put(fake, { folderid: "0" }, utf8("x")), 2001);
    await refusedWith(await put(fake, { folderid: "12345678901234567890", filename: "x" }, utf8("x")), 2005);
  });

  it("fault kept: n saves the first n bytes under the name, replacing a file there, whatever nopartial says, and the caller gets a network error (G7)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/k/f.bin", utf8("0123456789"));
    const fileid = await fileidOf(fake, "/k/f.bin");
    await ctl(fake, "__fault", { method: "PUT", pathPrefix: "/uploadfile:/k/f.bin/", count: 1, kept: 3 });
    await expect(put(fake, { path: "/k", filename: "f.bin", nopartial: "1" }, utf8("abcdefgh"))).rejects.toThrow(TypeError);
    expect(await fileidOf(fake, "/k/f.bin")).toBe(fileid);
    expect(text(await bytesOf(await read(fake, { fileid, offset: "0", count: "100" })))).toBe("abc");
    // Spent: the next upload is whole.
    await ok(await put(fake, { path: "/k", filename: "f.bin" }, utf8("abcdefgh")));
    expect((await control(fake, "__fault", { method: "PUT", pathPrefix: "/stat:/k/", count: 1, kept: 3 })).status).toBe(400);
  });
});

describe("fake pCloud: readfile", () => {
  async function bytesAnswer(r: Response): Promise<Uint8Array> {
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/octet-stream");
    expect(r.headers.get("x-error")).toBeNull();
    expect(r.headers.get("content-range")).toBeNull();
    expect(r.headers.get("etag")).toBeNull();
    const b = await bytesOf(r);
    expect(r.headers.get("content-length")).toBe(String(b.length));
    return b;
  }

  it("a GET with the query or a POST form; by fileid or by path; the bytes [offset, min(offset + count, size)) with exactly the recorded headers (G17)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/r/f.bin", utf8("0123456789"));
    const fileid = await fileidOf(fake, "/r/f.bin");
    expect(text(await bytesAnswer(await read(fake, { fileid, offset: "2", count: "3" })))).toBe("234");
    expect(text(await bytesAnswer(await read(fake, { path: "/r/f.bin", offset: "0", count: "10" })))).toBe("0123456789");
    expect(text(await bytesAnswer(await form(fake, "readfile", { fileid, offset: "7", count: "2" })))).toBe("78");
    // A count past the end is cut to the file; count 0 and an offset at or past the end are 0 bytes (support, G17).
    expect(text(await bytesAnswer(await read(fake, { fileid, offset: "8", count: "1000" })))).toBe("89");
    expect((await bytesAnswer(await read(fake, { fileid, offset: "3", count: "0" }))).length).toBe(0);
    expect((await bytesAnswer(await read(fake, { fileid, offset: "10", count: "5" }))).length).toBe(0);
    expect((await bytesAnswer(await read(fake, { fileid, offset: "99999999999999999999", count: "5" }))).length).toBe(0);
    expect(text(await bytesAnswer(await read(fake, { fileid, offset: "9", count: "99999999999999999999" })))).toBe("9");
    await seed(fake, "/r/empty.bin", new Uint8Array(0));
    expect((await bytesAnswer(await read(fake, { path: "/r/empty.bin", offset: "0", count: "1000" }))).length).toBe(0);
  });

  it("no count is 1011, also without offset and with only a Range header; count without offset is 1009 (G16); not decimal digits likewise", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/r/f.bin", utf8("0123456789"));
    const p = { path: "/r/f.bin" };
    expect((await refusedWith(await read(fake, p), 1011)).error).toBe("Please provide 'count'.");
    await refusedWith(await read(fake, { ...p, offset: "0" }), 1011);
    await refusedWith(await read(fake, p, { headers: { range: "bytes=0-3" } }), 1011);
    expect((await refusedWith(await read(fake, { ...p, count: "4" }), 1009)).error).toBe("Please provide 'offset'.");
    await refusedWith(await read(fake, { ...p, offset: "0", count: "x" }), 1011);
    await refusedWith(await read(fake, { ...p, offset: "0", count: "-1" }), 1011);
    await refusedWith(await read(fake, { ...p, offset: "-1", count: "4" }), 1009);
    await refusedWith(await read(fake, { ...p, offset: "1.5", count: "4" }), 1009);
  });

  it("2009: a path that is not there, a folder's path, a deleted file's id, an unknown id (G17)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/r/f.bin", utf8("abc"));
    const fileid = await fileidOf(fake, "/r/f.bin");
    const q = { offset: "0", count: "3" };
    expect((await refusedWith(await read(fake, { path: "/r/none.bin", ...q }), 2009)).error).toBe("File not found.");
    await refusedWith(await read(fake, { path: "/r", ...q }), 2009);
    await refusedWith(await read(fake, { path: "/", ...q }), 2009);
    await ctl(fake, "__delete", { path: "/r/f.bin" });
    await refusedWith(await read(fake, { fileid, ...q }), 2009);
    await refusedWith(await read(fake, { fileid: "12345678901234567890", ...q }), 2009);
  });

  it("a Range header beside offset and count is not acted on, and /__dump keeps it with the header names and the Authorization value", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/r/f.bin", utf8("0123456789"));
    expect(text(await bytesAnswer(await read(fake, { path: "/r/f.bin", offset: "1", count: "2" }, { headers: { range: "bytes=5-9" } })))).toBe("12");
    const d = await dump(fake, "/r/");
    const rec = (d.requests as J[]).find((x) => x.method === "GET" && String(x.url).includes("readfile"))!;
    expect(rec.range).toBe("bytes=5-9");
    expect(rec.authorization).toBe(`Bearer ${TOKEN}`);
    expect(rec.headers).toEqual(expect.arrayContaining(["authorization", "range"]));
    expect(rec.key).toBe("/readfile:/r/f.bin/");
    expect(d.readCalls).toBe(1);
  });

  it("the calls in flight are counted per token, until each body has ended, been cancelled or broken", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/r/f.bin", new Uint8Array(200_000).fill(7));
    const q = { path: "/r/f.bin", offset: "0", count: "200000" };
    const a = await read(fake, q);
    const b = await read(fake, q);
    expect(fake.maxReadsInFlight(TOKEN)).toBe(2);
    expect((await bytesOf(a)).length).toBe(200_000);
    await b.body?.cancel();
    const other = { authorization: "Bearer tok-2" };
    for (let i = 0; i < 3; i++) expect((await bytesOf(await read(fake, q, { headers: other }))).length).toBe(200_000);
    expect(fake.maxReadsInFlight("tok-2")).toBe(1);
    expect((await dump(fake)).maxReadsInFlight).toEqual({ [TOKEN]: 2, "tok-2": 1 });
    // A refusal is never in flight.
    await refusedWith(await read(fake, { path: "/r/f.bin" }, { headers: { authorization: "Bearer tok-3" } }), 1011);
    expect(fake.maxReadsInFlight("tok-3")).toBe(0);
  });

  it("faults: status 0, a result code, an HTTP status with an HTML body and no X-Error; nth picks the call; each answers before the token", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/f/a.bin", utf8("0123456789"));
    const q = { path: "/f/a.bin", offset: "0", count: "10" };
    const arm = (spec: J) => ctl(fake, "__fault", { method: "*", pathPrefix: "/readfile:/f/", count: 1, ...spec });
    await arm({ status: 0 });
    await expect(read(fake, q)).rejects.toThrow(TypeError);
    for (const code of [4000, 5000, 2094, 2095, 2009, 1009, 1011, 2041]) {
      await arm({ result: code });
      await refusedWith(await read(fake, q), code);
    }
    for (const status of [429, 500, 502, 206, 302, 401, 403, 404, 416]) {
      await arm({ status, retryAfter: 3 });
      const r = await read(fake, q);
      expect(r.status, String(status)).toBe(status);
      expect(r.headers.get("x-error")).toBeNull();
      expect(r.headers.get("content-type")).toBe("text/html");
      expect(r.headers.get("retry-after")).toBe("3");
      expect(await r.text()).toMatch(/^<html>/);
    }
    // nth: the second matching call, once.
    await arm({ result: 5000, nth: 2 });
    expect(text(await bytesAnswer(await read(fake, q)))).toBe("0123456789");
    await refusedWith(await read(fake, q), 5000);
    expect(text(await bytesAnswer(await read(fake, q)))).toBe("0123456789");
    // Before the token: no header at all, and the fault still answers.
    await arm({ result: 4000 });
    await refusedWith(await fake.handle(new Request(`${US}readfile?path=%2Ff%2Fa.bin&offset=0&count=10`)), 4000);
    // 204, 205 and 304 carry no body: refused when armed.
    for (const status of [204, 205, 304]) {
      const r = await control(fake, "__fault", { method: "*", pathPrefix: "/readfile:/f/", count: 1, status });
      expect(r.status, String(status)).toBe(400);
      await r.body?.cancel();
    }
    // A fault elsewhere does not touch this file.
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/readfile:/other/", count: 1, result: 5000 });
    expect(text(await bytesAnswer(await read(fake, q)))).toBe("0123456789");
  });

  it("faults shaping the bytes: cut, short, long (match, range, none), asType, noLength, encoding, badLength", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/f/a.bin", utf8("0123456789ABCDEF"));
    const q = { path: "/f/a.bin", offset: "2", count: "8" };
    const arm = (spec: J) => ctl(fake, "__fault", { method: "GET", pathPrefix: "/readfile:/f/a.bin/", count: 1, ...spec });

    await arm({ cut: 3 });
    const cut = await read(fake, q);
    expect(cut.status).toBe(200);
    expect(cut.headers.get("content-length")).toBe("8");
    await expect(cut.arrayBuffer()).rejects.toThrow();
    await arm({ short: 5 });
    const short = await read(fake, q);
    expect(short.headers.get("content-length")).toBe("5");
    expect(text(await bytesOf(short))).toBe("23456");
    for (const [length, want] of [
      ["match", "11"],
      ["range", "8"],
      ["none", null],
    ] as const) {
      await arm({ long: 3, length });
      const long = await read(fake, q);
      expect(long.headers.get("content-length"), length).toBe(want);
      expect(text(await bytesOf(long)), length).toBe("23456789ABC");
    }
    await arm({ asType: "text/html" });
    const typed = await read(fake, q);
    expect(typed.headers.get("content-type")).toBe("text/html");
    expect(text(await bytesOf(typed))).toBe("23456789");
    await arm({ noLength: true });
    const noLength = await read(fake, q);
    expect(noLength.headers.get("content-length")).toBeNull();
    expect(text(await bytesOf(noLength))).toBe("23456789");
    await arm({ encoding: "gzip" });
    const encoded = await read(fake, q);
    expect(encoded.headers.get("content-encoding")).toBe("gzip");
    expect(text(await bytesOf(encoded))).toBe("23456789");
    await arm({ badLength: "8x" });
    const bad = await read(fake, q);
    expect(bad.headers.get("content-length")).toBe("8x");
    await bad.body?.cancel();
    // Nothing was left in flight by a broken or a cancelled body.
    expect(fake.maxReadsInFlight(TOKEN)).toBe(1);
    // A bytes kind belongs to readfile.
    expect((await control(fake, "__fault", { method: "*", pathPrefix: "/stat:/f/", count: 1, cut: 1 })).status).toBe(400);
    expect((await control(fake, "__fault", { method: "*", pathPrefix: "/readfile:/f/", count: 1, cut: 1, short: 1 })).status).toBe(400);
  });

  it("faults for R10 step 5: noXError (the refusal's JSON without X-Error), xErrorOnBytes, bigRefusal (over 64 KiB)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/f/a.bin", utf8("abc"));
    const q = { path: "/f/a.bin", offset: "0", count: "3" };
    const arm = (spec: J) => ctl(fake, "__fault", { method: "*", pathPrefix: "/readfile:/f/", count: 1, ...spec });
    await arm({ noXError: 2009 });
    const no = await read(fake, q);
    expect(no.status).toBe(200);
    expect(no.headers.get("x-error")).toBeNull();
    expect(no.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(((await no.json()) as J).result).toBe(2009);
    await arm({ xErrorOnBytes: 2009 });
    const on = await read(fake, q);
    expect(on.headers.get("x-error")).toBe("2009");
    expect(on.headers.get("content-type")).toBe("application/octet-stream");
    expect(((await on.json()) as J).result).toBe(2009);
    await arm({ bigRefusal: 5000 });
    const big = await read(fake, q);
    expect(big.headers.get("x-error")).toBe("5000");
    const body = await big.text();
    expect(body.length).toBeGreaterThan(65_536);
    expect((JSON.parse(body) as J).result).toBe(5000);
  });

  it("/__replace: after the n-th call the content changes in place (the same fileid, another hash); /__rename-over: the old id is gone (2009), the path holds another id", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/rp/a.bin", utf8("old-a"));
    const idA = await fileidOf(fake, "/rp/a.bin");
    const hashA = digitsOf((await ok(await form(fake, "stat", { path: "/rp/a.bin" }))).body, "hash")[0];
    await ctl(fake, "__replace", { path: "/rp/a.bin", bytes: b64(utf8("new-a!")), afterReads: 1 });
    expect(text(await bytesOf(await read(fake, { fileid: idA, offset: "0", count: "100" })))).toBe("old-a");
    const after = await ok(await form(fake, "stat", { path: "/rp/a.bin" }));
    expect(digitsOf(after.body, "fileid")[0]).toBe(idA);
    expect(digitsOf(after.body, "hash")[0]).not.toBe(hashA);
    expect(after.j.metadata.size).toBe(6);
    expect(text(await bytesOf(await read(fake, { fileid: idA, offset: "0", count: "100" })))).toBe("new-a!");

    await seed(fake, "/rp/b.bin", utf8("old-b"));
    const idB = await fileidOf(fake, "/rp/b.bin");
    await ctl(fake, "__rename-over", { path: "/rp/b.bin", bytes: b64(utf8("new-b")), afterReads: 2 });
    for (let i = 0; i < 2; i++) expect(text(await bytesOf(await read(fake, { fileid: idB, offset: "0", count: "100" })))).toBe("old-b");
    await refusedWith(await read(fake, { fileid: idB, offset: "0", count: "100" }), 2009);
    const idB2 = await fileidOf(fake, "/rp/b.bin");
    expect(idB2).not.toBe(idB);
    expect(text(await bytesOf(await read(fake, { path: "/rp/b.bin", offset: "0", count: "100" })))).toBe("new-b");
    // afterReads 0: at once.
    await ctl(fake, "__replace", { path: "/rp/b.bin", bytes: b64(utf8("now")), afterReads: 0 });
    expect(text(await bytesOf(await read(fake, { fileid: idB2, offset: "0", count: "100" })))).toBe("now");
  });

  it("a file holding the bytes of a pCloud refusal (the plan's text, and the fake's own answer), and one of valid JSON of 56 bytes, are served as bytes like any other", async () => {
    const fake = createFakePcloud();
    expect(utf8(JSON_56).length).toBe(56);
    expect(() => JSON.parse(JSON_56)).not.toThrow();
    expect(REFUSAL_LOOKALIKE).toBe('{ "result": 2009, "error": "File not found." }');
    await seed(fake, "/look/refusal.bin", utf8(REFUSAL_LOOKALIKE));
    await seed(fake, "/look/answered.bin", utf8(REFUSAL_AS_ANSWERED));
    await seed(fake, "/look/j56.json", utf8(JSON_56));
    // REFUSAL_AS_ANSWERED is the fake's own 2009 refusal, byte for byte.
    const refusal = await read(fake, { path: "/look/none.bin", offset: "0", count: "1" });
    expect(refusal.headers.get("x-error")).toBe("2009");
    expect(await refusal.text()).toBe(REFUSAL_AS_ANSWERED);
    for (const [path, content] of [
      ["/look/refusal.bin", REFUSAL_LOOKALIKE],
      ["/look/answered.bin", REFUSAL_AS_ANSWERED],
      ["/look/j56.json", JSON_56],
    ] as const) {
      const r = await read(fake, { path, offset: "0", count: "1000" });
      expect(r.headers.get("content-type")).toBe("application/octet-stream");
      expect(r.headers.get("x-error")).toBeNull();
      expect(text(await bytesOf(r))).toBe(content);
    }
  });

  it("/__mutate adds fields (a hosts array and a path, as a link answer had them) to the JSON answers of the calls under its prefix", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/mu/f.bin", utf8("abc"));
    await seed(fake, "/other/f.bin", utf8("abc"));
    await ctl(fake, "__mutate", { pathPrefix: "/stat:/mu/", add: { hosts: ["evil.example"], path: "/evil" } });
    const { j } = await ok(await form(fake, "stat", { path: "/mu/f.bin" }));
    expect(j.hosts).toEqual(["evil.example"]);
    expect(j.path).toBe("/evil");
    expect(j.metadata.path).toBe("/mu/f.bin");
    expect((await ok(await form(fake, "stat", { path: "/other/f.bin" }))).j.hosts).toBeUndefined();
    await ctl(fake, "__mutate", { pathPrefix: "/readfile:/mu/", add: { hosts: ["evil.example"] } });
    expect((await refusedWithExtra(await read(fake, { path: "/mu/f.bin" }), 1011)).hosts).toEqual(["evil.example"]);
    // The bytes of a read are never touched.
    expect(text(await bytesOf(await read(fake, { path: "/mu/f.bin", offset: "0", count: "3" })))).toBe("abc");
    expect((await control(fake, "__mutate", { pathPrefix: "/stat:/mu/", add: { result: 5 } })).status).toBe(400);
  });
});

/** A refusal that may carry fields `/__mutate` added. */
async function refusedWithExtra(r: Response, code: number): Promise<J> {
  expect(r.headers.get("x-error")).toBe(String(code));
  const j = (await r.json()) as J;
  expect(j.result).toBe(code);
  return j;
}

describe("fake pCloud: checksumfile", () => {
  it("sha1 always; md5 in the US region only, sha256 in the EU only; real digests", async () => {
    const opts: FakePcloudOptions = {};
    const us: FakePcloudServer = createFakePcloud(opts);
    const eu = createFakePcloud({ region: "eu" });
    for (const fake of [us, eu]) await seed(fake, "/cs/abc.txt", utf8("abc"));
    const a = await ok(await form(us, "checksumfile", { path: "/cs/abc.txt" }));
    expect(a.j.sha1).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(a.j.md5).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(a.j.sha256).toBeUndefined();
    expect(a.j.metadata.name).toBe("abc.txt");
    const b = await ok(await form(eu, "checksumfile", { path: "/cs/abc.txt" }, { origin: EU }));
    expect(b.j.sha1).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(b.j.sha256).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(b.j.md5).toBeUndefined();
    await refusedWith(await form(us, "checksumfile", { path: "/cs" }), 2009);
    await ok(await form(us, "checksumfile", { fileid: await fileidOf(us, "/cs/abc.txt") }));
  });
});

describe("fake pCloud: controls", () => {
  it("/__dump records every request: method, URL, key, header names, the Authorization value, the form's pairs", async () => {
    const fake = createFakePcloud();
    await ok(await form(fake, "createfolderifnotexists", { path: "/d", ...ts }));
    await form(fake, "nosuchmethod", { a: "1" });
    const d = await dump(fake);
    const reqs = d.requests as J[];
    expect(reqs.length).toBe(2);
    expect(reqs[0]).toMatchObject({
      method: "POST",
      url: `${US}createfolderifnotexists`,
      key: "/createfolderifnotexists:/d/",
      authorization: `Bearer ${TOKEN}`,
      range: null,
      contentType: FORM,
      form: [
        ["path", "/d"],
        ["timeformat", "timestamp"],
      ],
    });
    const headers0 = (reqs[0]?.headers ?? []) as string[];
    expect(headers0).toEqual(expect.arrayContaining(["authorization", "content-type"]));
    expect(headers0).toEqual([...headers0].sort());
    expect(reqs[1]?.url).toBe(`${US}nosuchmethod`);
    expect(d.items).toEqual([expect.objectContaining({ path: "/d", kind: "folder", revisions: 0, encrypted: false, share: null })]);
  });

  it("a scoped reset removes the items, faults, mutations and requests under one folder only; a full reset everything", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/a/f.bin", utf8("a"));
    await seed(fake, "/b/f.bin", utf8("b"));
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/stat:/a/", count: 1, result: 5000 });
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/stat:/b/", count: 1, result: 5000 });
    await ctl(fake, "__reset", { pathPrefix: "/a/" });
    expect((await dump(fake)).items.map((i: J) => i.path)).toEqual(["/b", "/b/f.bin"]);
    await refusedWith(await form(fake, "stat", { path: "/a/f.bin" }), 2002);
    await refusedWith(await form(fake, "stat", { path: "/b/f.bin" }), 5000);
    await ctl(fake, "__reset", {});
    expect((await dump(fake)).items).toEqual([]);
    expect((await dump(fake)).requests).toEqual([]);
  });

  it("/__seed and /__delete: a file onto a file keeps its id; a missing parent is made beside a file of its name; a deletion makes the ids unknown", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/sd/x", utf8("file x"));
    await seed(fake, "/sd/x/inner.bin", utf8("i"));
    const items = (await dump(fake, "/sd/")).items as J[];
    expect(items.map((i) => `${i.path}:${i.kind}`)).toEqual(["/sd:folder", "/sd/x:file", "/sd/x:folder", "/sd/x/inner.bin:file"]);
    const id = await fileidOf(fake, "/sd/x/inner.bin");
    await seed(fake, "/sd/x/inner.bin", utf8("again"));
    expect(await fileidOf(fake, "/sd/x/inner.bin")).toBe(id);
    await ctl(fake, "__delete", { path: "/sd/x", kind: "folder" });
    await refusedWith(await form(fake, "stat", { fileid: id }), 2009);
    expect((await ok(await form(fake, "stat", { path: "/sd/x" }))).j.metadata.isfolder).toBe(false);
    expect((await control(fake, "__seed", { path: `/sd/${NUL}`, bytes: "" })).status).toBe(400);
  });
});

// --------------------------------------------------------------------------------------------- round 3b

const DAY = 24 * 60 * 60 * 1000;
const PCLOUD_HOST = { us: "api.pcloud.com", eu: "eapi.pcloud.com" } as const;

/** The folderid of the folder at `path`, as text. */
async function folderidOf(fake: Fake, path: string): Promise<string> {
  return digitsOf((await ok(await form(fake, "stat", { path }))).body, "folderid")[0]!;
}

/** `upload_write`: a PUT, `uploadid` and `uploadoffset` in the query, the body the bytes, with its Content-Length. */
function write(fake: Fake, uploadid: string, offset: number | string, body: Uint8Array, o: CallOpts = {}): Promise<Response> {
  const q = new URLSearchParams({ uploadid, uploadoffset: String(offset) }).toString();
  return fake.handle(new Request(`${o.origin ?? US}upload_write?${q}`, { method: "PUT", body, headers: { ...AUTH, "content-length": String(body.length), ...o.headers } }));
}

/** A success that carries nothing but `result` 0. */
async function bare(r: Response): Promise<void> {
  const body = await r.text();
  expect(r.status, body.slice(0, 200)).toBe(200);
  expect(r.headers.get("x-error"), body.slice(0, 200)).toBeNull();
  expect(body).toBe('{\n\t"result": 0\n}');
}

/** A new upload session's id, as text. */
async function session(fake: Fake, filesize = 0, o: CallOpts = {}): Promise<string> {
  return digitsOf((await ok(await form(fake, "upload_create", { filesize: String(filesize) }, o))).body, "uploadid")[0]!;
}

async function sizeOf(fake: Fake, uploadid: string, o: CallOpts = {}): Promise<number> {
  return (await ok(await form(fake, "upload_info", { uploadid }, o))).j.size as number;
}

const lossy = (digits: string) => String(Number(digits)) !== digits;

describe("fake pCloud: upload sessions (round 3b)", () => {
  it("create, info, writes only at the session's size (behind and beyond: 2068, nothing written), save; uploadid as bare digits JSON.parse cannot keep (G12)", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/up", null);
    const folderid = await folderidOf(fake, "/up");
    const created = await ok(await form(fake, "upload_create", { filesize: "10" }));
    expect(Object.keys(created.j)).toEqual(["result", "uploadid"]);
    const id = digitsOf(created.body, "uploadid")[0]!;
    expect(id).toMatch(/^\d{19,20}$/);
    expect(lossy(id)).toBe(true);
    expect(await sizeOf(fake, id)).toBe(0);
    await bare(await write(fake, id, 0, utf8("01234")));
    expect((await refusedWith(await write(fake, id, 0, utf8("xx")), 2068)).error).toBe("Error writing to upload.");
    await refusedWith(await write(fake, id, 7, utf8("xx")), 2068);
    expect(await sizeOf(fake, id)).toBe(5);
    await bare(await write(fake, id, 5, utf8("56789")));
    // The destination is absent until the save.
    await refusedWith(await form(fake, "stat", { path: "/up/ten.bin" }), 2055);
    const saved = await ok(await form(fake, "upload_save", { uploadid: id, folderid, name: "ten.bin", ...ts }));
    expect(Object.keys(saved.j)).toEqual(["result", "metadata"]);
    expect(saved.j.metadata.size).toBe(10);
    expect(saved.j.metadata.path).toBe("/up/ten.bin");
    expect(text(await bytesOf(await read(fake, { path: "/up/ten.bin", offset: "0", count: "100" })))).toBe("0123456789");
    // A GET form works as well (the parameters are a method's, not a transport's).
    expect((await ok(await get(fake, "upload_info", { uploadid: id }))).j.size).toBe(10);
  });

  it("a write or a save while a write to the session is still being received is 2068 (9w); a write to a saved session gets no answer (9m)", async () => {
    const fake = createFakePcloud();
    const id = await session(fake, 6);
    let release = (): void => {};
    const slowBody = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(utf8("abc"));
        release = () => c.close();
      },
    });
    const slow = fake.handle(
      new Request(`${US}upload_write?uploadid=${id}&uploadoffset=0`, { method: "PUT", body: slowBody, headers: { ...AUTH, "content-length": "3" } }),
    );
    await new Promise((r) => setTimeout(r, 20));
    await refusedWith(await write(fake, id, 0, utf8("abc")), 2068);
    // A save while the write is still being received: 2068 too (not measured; the strict side), nothing saved.
    await refusedWith(await form(fake, "upload_save", { uploadid: id, folderid: "0", name: "early.bin" }), 2068);
    release();
    await bare(await slow);
    expect(await sizeOf(fake, id)).toBe(3);
    await refusedWith(await form(fake, "stat", { path: "/early.bin" }), 2055);
    await bare(await write(fake, id, 3, utf8("def")));
    await seed(fake, "/s9", null);
    await ok(await form(fake, "upload_save", { uploadid: id, folderid: await folderidOf(fake, "/s9"), name: "f.bin" }));
    await expect(write(fake, id, 6, utf8("g"))).rejects.toThrow(TypeError);
    expect(await sizeOf(fake, id)).toBe(6);
  });

  it("upload_save makes or replaces like uploadfile; the bytes as they are (short, long, empty); saveRepeat again (default) and gone; pendingSessions", async () => {
    let t = 1_700_000_000_000;
    const fake = createFakePcloud({ now: () => t });
    await seed(fake, "/sv/old.bin", utf8("old"));
    const folderid = await folderidOf(fake, "/sv");
    const oldId = await fileidOf(fake, "/sv/old.bin");
    const saveAs = (uploadid: string, name: string, f: Fake = fake, dir = folderid) => form(f, "upload_save", { uploadid, folderid: dir, name, ...ts });
    // Onto an existing name: the same fileid, a revision (9r).
    const a = await session(fake, 3);
    await bare(await write(fake, a, 0, utf8("new")));
    const first = await ok(await saveAs(a, "old.bin"));
    expect(digitsOf(first.body, "fileid")[0]).toBe(oldId);
    expect((await dump(fake, "/sv/")).items.find((i: J) => i.path === "/sv/old.bin").revisions).toBe(1);
    // "again" (measured, 9k to 9n): the session stays; a second save is 0 with the same file; the same bytes change only modified.
    t += 5000;
    expect(await sizeOf(fake, a)).toBe(3);
    const second = await ok(await saveAs(a, "old.bin"));
    expect(digitsOf(second.body, "fileid")).toEqual(digitsOf(first.body, "fileid"));
    expect(digitsOf(second.body, "hash")).toEqual(digitsOf(first.body, "hash"));
    expect(second.j.metadata.modified).toBe(first.j.metadata.modified + 5);
    expect((await dump(fake, "/sv/")).items.find((i: J) => i.path === "/sv/old.bin").revisions).toBe(1);
    // Under another name: a second file (9n).
    const other = await ok(await saveAs(a, "other.bin"));
    expect(digitsOf(other.body, "fileid")[0]).not.toBe(oldId);
    // The declared filesize is not enforced (9p, 9q); an empty session is saved (9u).
    const short = await session(fake, 30);
    await bare(await write(fake, short, 0, utf8("0123456789")));
    expect((await ok(await saveAs(short, "short.bin"))).j.metadata.size).toBe(10);
    const long = await session(fake, 5);
    await bare(await write(fake, long, 0, utf8("0123456789")));
    expect((await ok(await saveAs(long, "long.bin"))).j.metadata.size).toBe(10);
    const empty = await session(fake, 0);
    expect((await ok(await saveAs(empty, "empty.bin"))).j.metadata.size).toBe(0);
    // Refusals as uploadfile's: no name, a bad name, a missing folder, the quota.
    const c = await session(fake, 1);
    await bare(await write(fake, c, 0, utf8("c")));
    await refusedWith(await form(fake, "upload_save", { uploadid: c, folderid }), 2001);
    await refusedWith(await saveAs(c, "a/b"), 2001);
    await refusedWith(await saveAs(c, "x", fake, "12345678901234567890"), 2005);
    await notBuilt(await form(fake, "upload_save", { uploadid: c, path: "/sv", name: "x" }));
    const tight = createFakePcloud({ quotaBytes: 4 });
    const q = await session(tight, 5);
    await bare(await write(tight, q, 0, utf8("12345")));
    await refusedWith(await saveAs(q, "q.bin", tight, "0"), 2008);
    // pendingSessions: c and q's instance aside, every session of `fake` was saved; c is still open.
    expect(fake.pendingSessions()).toBe(1);
    await bare(await form(fake, "upload_delete", { uploadid: c }));
    expect(fake.pendingSessions()).toBe(0);
    await refusedWith(await form(fake, "upload_info", { uploadid: c }), 2067);
    // "gone": the save ends the session.
    const gone = createFakePcloud({ saveRepeat: "gone" });
    const g = await session(gone, 1);
    await bare(await write(gone, g, 0, utf8("g")));
    expect(gone.pendingSessions()).toBe(1);
    await ok(await saveAs(g, "g.bin", gone, "0"));
    expect(gone.pendingSessions()).toBe(0);
    await refusedWith(await saveAs(g, "g.bin", gone, "0"), 2067);
    await refusedWith(await form(gone, "upload_info", { uploadid: g }), 2067);
    await refusedWith(await write(gone, g, 1, utf8("h")), 2067);
  });

  it("a session is its token's own: another token, an id nobody made (9t), a deleted one (9s) are 2067; missing or non-digit parameters are 400; upload_write is a sized PUT", async () => {
    const fake = createFakePcloud();
    const id = await session(fake, 10);
    const other = { headers: { authorization: "Bearer tok-2" } };
    await refusedWith(await form(fake, "upload_info", { uploadid: id }, other), 2067);
    await refusedWith(await write(fake, id, 0, utf8("x"), other), 2067);
    await refusedWith(await form(fake, "upload_save", { uploadid: id, folderid: "0", name: "x" }, other), 2067);
    await refusedWith(await form(fake, "upload_delete", { uploadid: id }, other), 2067);
    expect(await sizeOf(fake, id)).toBe(0);
    expect((await refusedWith(await form(fake, "upload_info", { uploadid: "1" }), 2067)).error).toBe("Could not find 'uploadid'.");
    // Over the cap: 413, nothing written (a private fake whose cap is 4 bytes; its calls carry no form body).
    const small = createFakePcloud({ maxBody: 4 });
    const sid = digitsOf((await ok(await get(small, "upload_create", { filesize: "9" }))).body, "uploadid")[0]!;
    const big = await write(small, sid, 0, utf8("12345"));
    expect(big.status).toBe(413);
    await big.body?.cancel();
    expect((await ok(await get(small, "upload_info", { uploadid: sid }))).j.size).toBe(0);
    // No Content-Length: HTTP 501 with an HTML body, as uploadfile (G7); another length than declared: 400.
    const chunked = await fake.handle(
      new Request(`${US}upload_write?uploadid=${id}&uploadoffset=0`, {
        method: "PUT",
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(utf8("ab"));
            c.close();
          },
        }),
        headers: AUTH,
      }),
    );
    expect(chunked.status).toBe(501);
    expect(chunked.headers.get("x-error")).toBeNull();
    expect(await chunked.text()).toMatch(/^<html>/);
    await status400(await write(fake, id, 0, utf8("abc"), { headers: { "content-length": "2" } }));
    expect(await sizeOf(fake, id)).toBe(0);
    await status400(await form(fake, "upload_write", { uploadid: id, uploadoffset: "0" }));
    await status400(await get(fake, "upload_write", { uploadid: id, uploadoffset: "0" }));
    await status400(await form(fake, "upload_create", {}));
    await status400(await form(fake, "upload_create", { filesize: "-1" }));
    await status400(await form(fake, "upload_info", { uploadid: "abc" }));
    await status400(await form(fake, "upload_info", {}));
    await status400(await fake.handle(new Request(`${US}upload_write?uploadid=${id}`, { method: "PUT", body: utf8("a"), headers: { ...AUTH, "content-length": "1" } })));
    await bare(await form(fake, "upload_delete", { uploadid: id }));
    for (const r of [
      await form(fake, "upload_info", { uploadid: id }),
      await write(fake, id, 0, utf8("a")),
      await form(fake, "upload_save", { uploadid: id, folderid: "0", name: "x" }),
      await form(fake, "upload_delete", { uploadid: id }),
    ]) {
      await refusedWith(r, 2067);
    }
  });

  it("a session lives 10 days from its last use (support): written on day 9, it answers on day 18; idle 10 days and 1 ms, every call is 2067; a refused call is no use, a write whose answer was lost (lost, kept) is", async () => {
    let t = 1_700_000_000_000;
    const fake = createFakePcloud({ now: () => t });
    const kept = await session(fake, 9);
    await bare(await write(fake, kept, 0, utf8("abc")));
    t += 9 * DAY;
    await bare(await write(fake, kept, 3, utf8("def")));
    t += 9 * DAY;
    expect(await sizeOf(fake, kept)).toBe(6);
    // Exactly 10 days idle: still there.
    t += 10 * DAY;
    expect(await sizeOf(fake, kept)).toBe(6);
    // Idle 10 days and 1 ms: gone for each of the four calls.
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await session(fake, 1);
      await bare(await write(fake, id, 0, utf8("x")));
      ids.push(id);
    }
    expect(fake.pendingSessions()).toBe(5);
    t += 10 * DAY + 1;
    expect(fake.pendingSessions()).toBe(0);
    await refusedWith(await form(fake, "upload_info", { uploadid: ids[0]! }), 2067);
    await refusedWith(await write(fake, ids[1]!, 1, utf8("y")), 2067);
    await refusedWith(await form(fake, "upload_save", { uploadid: ids[2]!, folderid: "0", name: "late.bin" }), 2067);
    await refusedWith(await form(fake, "upload_delete", { uploadid: ids[3]! }), 2067);
    await refusedWith(await form(fake, "stat", { path: "/late.bin" }), 2055);
    // A refused call (2068) is no use: the clock runs from the write before it.
    const refusedUse = await session(fake, 2);
    await bare(await write(fake, refusedUse, 0, utf8("a")));
    t += 6 * DAY;
    await refusedWith(await write(fake, refusedUse, 0, utf8("a")), 2068);
    t += 4 * DAY + 1;
    await refusedWith(await form(fake, "upload_info", { uploadid: refusedUse }), 2067);
    // A write under `lost` or `kept` landed its bytes: a use.
    for (const fault of [{ lost: true }, { kept: 1 }]) {
      const id = await session(fake, 2);
      t += 6 * DAY;
      await ctl(fake, "__fault", { method: "PUT", pathPrefix: "/upload_write:", count: 1, ...fault });
      await expect(write(fake, id, 0, utf8("ab"))).rejects.toThrow(TypeError);
      t += 6 * DAY;
      expect(await sizeOf(fake, id), JSON.stringify(fault)).toBe("lost" in fault ? 2 : 1);
    }
    // /__expire-session: at once.
    const now = await session(fake, 1);
    await ctl(fake, "__expire-session", { uploadid: now });
    await refusedWith(await form(fake, "upload_info", { uploadid: now }), 2067);
    expect((await control(fake, "__expire-session", { uploadid: now })).status).toBe(400);
    // The option changes the life.
    let t2 = 0;
    const brief = createFakePcloud({ now: () => t2, sessionIdleMs: 1000 });
    const b = await session(brief, 1);
    t2 = 1001;
    await refusedWith(await form(brief, "upload_info", { uploadid: b }), 2067);
  });

  it("staleSizeAfterSave: n: the save's answer and the next n stat answers carry the size before the save (rclone); then the real one", async () => {
    const fake = createFakePcloud({ staleSizeAfterSave: 2 });
    await seed(fake, "/ss/f.bin", utf8("abc"));
    const folderid = await folderidOf(fake, "/ss");
    const id = await session(fake, 10);
    await bare(await write(fake, id, 0, utf8("0123456789")));
    const saved = await ok(await form(fake, "upload_save", { uploadid: id, folderid, name: "f.bin" }));
    expect(saved.j.metadata.size).toBe(3);
    const sizes: number[] = [];
    for (let i = 0; i < 3; i++) sizes.push((await ok(await form(fake, "stat", { path: "/ss/f.bin" }))).j.metadata.size as number);
    expect(sizes).toEqual([3, 3, 10]);
    // A file the save made: 0 before.
    const fresh = await ok(await form(fake, "upload_save", { uploadid: id, folderid, name: "g.bin" }));
    expect(fresh.j.metadata.size).toBe(0);
    // Without the option, the answer is right at once.
    const plain = createFakePcloud();
    const p = await session(plain, 2);
    await bare(await write(plain, p, 0, utf8("ab")));
    expect((await ok(await form(plain, "upload_save", { uploadid: p, folderid: "0", name: "p.bin" }))).j.metadata.size).toBe(2);
  });

  it("faults: kept: n on upload_write appends the first n bytes and breaks the call (9f2); lost on upload_save applies the save, under both saveRepeat models", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/fl", null);
    const folderid = await folderidOf(fake, "/fl");
    const id = await session(fake, 5);
    await ctl(fake, "__fault", { method: "PUT", pathPrefix: "/upload_write:", count: 1, kept: 2 });
    await expect(write(fake, id, 0, utf8("abcde"))).rejects.toThrow(TypeError);
    expect(await sizeOf(fake, id)).toBe(2);
    await bare(await write(fake, id, 2, utf8("cde")));
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/upload_save:/fl/", count: 1, lost: true });
    await expect(form(fake, "upload_save", { uploadid: id, folderid, name: "f.bin" })).rejects.toThrow(TypeError);
    const fileid = await fileidOf(fake, "/fl/f.bin");
    expect(text(await bytesOf(await read(fake, { fileid, offset: "0", count: "9" })))).toBe("abcde");
    // "again": the save sent again is 0, the same file.
    expect(digitsOf((await ok(await form(fake, "upload_save", { uploadid: id, folderid, name: "f.bin" }))).body, "fileid")[0]).toBe(fileid);
    // "gone": the save sent again is 2067, and the file is there.
    const gone = createFakePcloud({ saveRepeat: "gone" });
    const g = await session(gone, 1);
    await bare(await write(gone, g, 0, utf8("g")));
    await ctl(gone, "__fault", { method: "*", pathPrefix: "/upload_save:/", count: 1, lost: true });
    await expect(form(gone, "upload_save", { uploadid: g, folderid: "0", name: "g.bin" })).rejects.toThrow(TypeError);
    await refusedWith(await form(gone, "upload_save", { uploadid: g, folderid: "0", name: "g.bin" }), 2067);
    expect((await ok(await form(gone, "stat", { path: "/g.bin" }))).j.metadata.size).toBe(1);
    // kept belongs to the uploads; lost takes true only.
    expect((await control(fake, "__fault", { method: "*", pathPrefix: "/upload_save:/fl/", count: 1, kept: 1 })).status).toBe(400);
    expect((await control(fake, "__fault", { method: "*", pathPrefix: "/upload_save:/fl/", count: 1, lost: false })).status).toBe(400);
  });
});

describe("fake pCloud: renamefile, copyfile, the deletions (round 3b)", () => {
  it("renamefile: keeps the fileid; onto a file replaces it and answers deletedfileid as bare digits (10b); by fileid, tofolderid and toname; 2009, 2005, 2002, 2001", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/mv/a.txt", utf8("A"));
    await seed(fake, "/mv/b.txt", utf8("B"));
    await seed(fake, "/mv/sub", null);
    const idA = await fileidOf(fake, "/mv/a.txt");
    const idB = await fileidOf(fake, "/mv/b.txt");
    const moved = await ok(await form(fake, "renamefile", { path: "/mv/a.txt", topath: "/mv/moved.txt" }));
    expect(Object.keys(moved.j)).toEqual(["result", "metadata"]);
    expect(digitsOf(moved.body, "fileid")[0]).toBe(idA);
    expect(moved.j.metadata.path).toBe("/mv/moved.txt");
    await refusedWith(await form(fake, "stat", { path: "/mv/a.txt" }), 2055);
    const onto = await ok(await form(fake, "renamefile", { fileid: idA, topath: "/mv/b.txt" }));
    expect(Object.keys(onto.j)).toEqual(["result", "metadata", "deletedfileid"]);
    expect(digitsOf(onto.body, "deletedfileid")[0]).toBe(idB);
    expect(lossy(idB)).toBe(true);
    expect(text(await bytesOf(await read(fake, { path: "/mv/b.txt", offset: "0", count: "9" })))).toBe("A");
    await refusedWith(await form(fake, "stat", { fileid: idB }), 2009);
    expect((await dump(fake, "/mv/")).trash).toEqual([{ path: "/mv/b.txt", kind: "file", id: idB, size: 1, hash: expect.any(String) }]);
    const subid = await folderidOf(fake, "/mv/sub");
    const byIds = await ok(await form(fake, "renamefile", { fileid: idA, tofolderid: subid, toname: "c.txt" }));
    expect(byIds.j.metadata.path).toBe("/mv/sub/c.txt");
    expect(digitsOf(byIds.body, "fileid")[0]).toBe(idA);
    expect(digitsOf(byIds.body, "parentfolderid")[0]).toBe(subid);
    // Onto itself: 0, nothing changes.
    const self = await ok(await form(fake, "renamefile", { path: "/mv/sub/c.txt", topath: "/mv/sub/c.txt" }));
    expect(self.j.deletedfileid).toBeUndefined();
    expect(digitsOf(self.body, "fileid")[0]).toBe(idA);
    await refusedWith(await form(fake, "renamefile", { path: "/mv/none", topath: "/mv/x" }), 2009);
    await refusedWith(await form(fake, "renamefile", { path: "/mv/sub", topath: "/mv/x" }), 2009);
    await refusedWith(await form(fake, "renamefile", { path: "/mv/sub/c.txt", topath: "/mv/nofolder/c.txt" }), 2005);
    await refusedWith(await form(fake, "renamefile", { path: "/mv/sub/c.txt", topath: "/mv/no/deeper/c.txt" }), 2002);
    await refusedWith(await form(fake, "renamefile", { fileid: idA, tofolderid: "12345678901234567890", toname: "x" }), 2005);
    await refusedWith(await form(fake, "renamefile", { fileid: idA, tofolderid: subid, toname: "" }), 2001);
    // Strict: the target named in full, in one form.
    await status400(await form(fake, "renamefile", { fileid: idA, tofolderid: subid }));
    await status400(await form(fake, "renamefile", { fileid: idA, topath: "/mv/" }));
    await status400(await form(fake, "renamefile", { fileid: idA, topath: "/mv/x", tofolderid: subid, toname: "x" }));
    await status400(await form(fake, "renamefile", { fileid: idA }));
    await notBuilt(await form(fake, "renamefile", { fileid: idA, topath: "/mv/x", renameifexists: "1" }));
    await notBuilt(await form(fake, "renamefile", { fileid: idA, topath: "/mv/x", mtime: "1" }));
    expect(await fileidOf(fake, "/mv/sub/c.txt")).toBe(idA);
  });

  it("copyfile with copyOntoKeepsFileId (measured before Gate A step 4, 2026-12-10; the pCloud plan's 10.14): onto a file that is there the target keeps its fileid, its content and hash become the source's, nothing goes to the trash, and a revision is recorded; onto a new name a new fileid as ever; off by default", async () => {
    const fake = createFakePcloud({ copyOntoKeepsFileId: true });
    await seed(fake, "/cp/a.txt", utf8("AAA"));
    await seed(fake, "/cp/c1.txt", utf8("old"));
    const a = await ok(await form(fake, "stat", { path: "/cp/a.txt" }));
    const idA = digitsOf(a.body, "fileid")[0]!;
    const idC1 = await fileidOf(fake, "/cp/c1.txt");
    const replaced = await ok(await form(fake, "copyfile", { fileid: idA, topath: "/cp/c1.txt" }));
    expect(digitsOf(replaced.body, "fileid")[0]).toBe(idC1);
    expect(digitsOf(replaced.body, "hash")).toEqual(digitsOf(a.body, "hash"));
    expect(text(await bytesOf(await read(fake, { fileid: idC1, offset: "0", count: "9" })))).toBe("AAA");
    const after = await dump(fake, "/cp/");
    expect(after.trash).toEqual([]);
    expect(after.items.find((i: J) => i.path === "/cp/c1.txt").revisions).toBe(1);
    const fresh = await ok(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/new.txt" }));
    expect(digitsOf(fresh.body, "fileid")[0]).not.toBe(idA);
    expect(digitsOf(fresh.body, "fileid")[0]).not.toBe(idC1);
    // The default is the strict side: a new fileid, the old file to the trash.
    const strict = createFakePcloud();
    await seed(strict, "/cp/a.txt", utf8("AAA"));
    await seed(strict, "/cp/c1.txt", utf8("old"));
    const before = await fileidOf(strict, "/cp/c1.txt");
    await ok(await form(strict, "copyfile", { path: "/cp/a.txt", topath: "/cp/c1.txt" }));
    expect(await fileidOf(strict, "/cp/c1.txt")).not.toBe(before);
    expect((await dump(strict, "/cp/")).trash).toHaveLength(1);
  });

  it("copyfile: a new fileid with the source's bytes and hash; onto a file the old one goes to the trash and the copy has a new fileid (strict side); noover=1 is 2004 (10g); quota 2008", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/cp/a.txt", utf8("AAA"));
    await seed(fake, "/cp/c1.txt", utf8("old"));
    await seed(fake, "/cp/b.txt", utf8("B"));
    const a = await ok(await form(fake, "stat", { path: "/cp/a.txt" }));
    const idA = digitsOf(a.body, "fileid")[0]!;
    const copy = await ok(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/new.txt" }));
    expect(Object.keys(copy.j)).toEqual(["result", "metadata"]);
    expect(digitsOf(copy.body, "fileid")[0]).not.toBe(idA);
    expect(digitsOf(copy.body, "hash")).toEqual(digitsOf(a.body, "hash"));
    expect(text(await bytesOf(await read(fake, { path: "/cp/new.txt", offset: "0", count: "9" })))).toBe("AAA");
    expect(await fileidOf(fake, "/cp/a.txt")).toBe(idA);
    const idC1 = await fileidOf(fake, "/cp/c1.txt");
    const replaced = await ok(await form(fake, "copyfile", { fileid: idA, topath: "/cp/c1.txt" }));
    const idC1b = digitsOf(replaced.body, "fileid")[0]!;
    expect(idC1b).not.toBe(idC1);
    expect(idC1b).not.toBe(idA);
    expect(digitsOf(replaced.body, "hash")).toEqual(digitsOf(a.body, "hash"));
    await refusedWith(await form(fake, "stat", { fileid: idC1 }), 2009);
    expect(text(await bytesOf(await read(fake, { fileid: idC1b, offset: "0", count: "9" })))).toBe("AAA");
    const afterCopy = await dump(fake, "/cp/");
    expect(afterCopy.items.find((i: J) => i.path === "/cp/c1.txt").revisions).toBe(0);
    expect(afterCopy.trash).toEqual([{ path: "/cp/c1.txt", kind: "file", id: idC1, size: 3, hash: expect.any(String) }]);
    // Onto itself: 0, the id stays, nothing goes to the trash.
    await ok(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/a.txt" }));
    expect(await fileidOf(fake, "/cp/a.txt")).toBe(idA);
    expect((await dump(fake, "/cp/")).trash).toHaveLength(1);
    expect((await refusedWith(await form(fake, "copyfile", { path: "/cp/b.txt", topath: "/cp/c1.txt", noover: "1" }), 2004)).error).toBe(
      "File or folder already exists.",
    );
    expect(text(await bytesOf(await read(fake, { fileid: idC1b, offset: "0", count: "9" })))).toBe("AAA");
    await ok(await form(fake, "copyfile", { path: "/cp/b.txt", topath: "/cp/fresh.txt", noover: "1" }));
    const byIds = await ok(await form(fake, "copyfile", { fileid: idA, tofolderid: await folderidOf(fake, "/cp"), toname: "d.txt" }));
    expect(byIds.j.metadata.path).toBe("/cp/d.txt");
    await refusedWith(await form(fake, "copyfile", { path: "/cp/none", topath: "/cp/x" }), 2009);
    await refusedWith(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/nofolder/x" }), 2005);
    await status400(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/x", noover: "yes" }));
    await notBuilt(await form(fake, "copyfile", { path: "/cp/a.txt", topath: "/cp/x", revisionid: "1" }));
    const tight = createFakePcloud({ quotaBytes: 5 });
    await seed(tight, "/q/a.bin", utf8("1234"));
    await refusedWith(await form(tight, "copyfile", { path: "/q/a.bin", topath: "/q/b.bin" }), 2008);
  });

  it("deletefile (isdeleted; again 2009), deletefolder (2006 when not empty), deletefolderrecursive (the counts); deleted items go to the trash /__dump lists", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/del/f.bin", utf8("abc"));
    await seed(fake, "/del/full/x.bin", utf8("x"));
    await seed(fake, "/del/empty", null);
    await seed(fake, "/del/tree/a/b.bin", utf8("b"));
    await seed(fake, "/del/tree/c.bin", utf8("c"));
    const id = await fileidOf(fake, "/del/f.bin");
    const gone = await ok(await form(fake, "deletefile", { path: "/del/f.bin" }));
    expect(Object.keys(gone.j)).toEqual(["result", "metadata"]);
    expect(gone.j.metadata.isdeleted).toBe(true);
    expect(gone.j.metadata.name).toBe("f.bin");
    await refusedWith(await form(fake, "deletefile", { fileid: id }), 2009);
    await refusedWith(await form(fake, "deletefile", { path: "/del/f.bin" }), 2009);
    expect((await refusedWith(await form(fake, "deletefolder", { path: "/del/full" }), 2006)).error).toBe("Folder is not empty.");
    await ok(await form(fake, "stat", { path: "/del/full/x.bin" }));
    const emptyGone = await ok(await form(fake, "deletefolder", { folderid: await folderidOf(fake, "/del/empty") }));
    expect(emptyGone.j.metadata.isdeleted).toBe(true);
    const tree = await ok(await form(fake, "deletefolderrecursive", { path: "/del/tree" }));
    expect(Object.keys(tree.j)).toEqual(["result", "deletedfiles", "deletedfolders"]);
    expect([tree.j.deletedfiles, tree.j.deletedfolders]).toEqual([2, 2]);
    await refusedWith(await form(fake, "stat", { path: "/del/tree" }), 2055);
    await refusedWith(await form(fake, "deletefolder", { path: "/del/none" }), 2005);
    await refusedWith(await form(fake, "deletefolderrecursive", { path: "/del/none/deeper" }), 2002);
    const trash = (await dump(fake, "/del/")).trash as J[];
    expect(trash.map((x) => `${x.path}:${x.kind}`).sort()).toEqual(
      ["/del/f.bin:file", "/del/empty:folder", "/del/tree:folder", "/del/tree/a:folder", "/del/tree/a/b.bin:file", "/del/tree/c.bin:file"].sort(),
    );
    // The root is never deleted (the fake's own 400).
    await status400(await form(fake, "deletefolder", { path: "/" }));
    await status400(await form(fake, "deletefolderrecursive", { folderid: "0" }));
    // A scoped reset empties that folder's part of the trash.
    await ctl(fake, "__reset", { pathPrefix: "/del/" });
    expect((await dump(fake)).trash).toEqual([]);
  });

  it("in a share, taking out needs candelete, putting in cancreate, replacing canmodify; in a Crypto folder every move, copy and deletion is 2003", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/sh", null, { share: { canread: true, canmodify: false, candelete: false, cancreate: true } });
    await seed(fake, "/sh/f.bin", utf8("s"));
    await seed(fake, "/ok/g.bin", utf8("g"));
    await refusedWith(await form(fake, "deletefile", { path: "/sh/f.bin" }), 2003);
    await refusedWith(await form(fake, "renamefile", { path: "/sh/f.bin", topath: "/ok/f.bin" }), 2003);
    await refusedWith(await form(fake, "copyfile", { path: "/ok/g.bin", topath: "/sh/f.bin" }), 2003);
    await refusedWith(await form(fake, "deletefolderrecursive", { path: "/sh" }), 2003);
    await ok(await form(fake, "copyfile", { path: "/ok/g.bin", topath: "/sh/g.bin" }));
    await ok(await form(fake, "copyfile", { path: "/sh/f.bin", topath: "/ok/f.bin" }));
    await seed(fake, "/c", null, { encrypted: true });
    await seed(fake, "/c/x.bin", utf8("x"));
    await refusedWith(await form(fake, "deletefile", { path: "/c/x.bin" }), 2003);
    await refusedWith(await form(fake, "renamefile", { path: "/ok/g.bin", topath: "/c/g.bin" }), 2003);
    await refusedWith(await form(fake, "copyfile", { path: "/c/x.bin", topath: "/ok/x.bin" }), 2003);
    await refusedWith(await form(fake, "deletefolderrecursive", { path: "/c" }), 2003);
    await ok(await form(fake, "stat", { path: "/sh/f.bin" }));
  });

  it("lost on renamefile and deletefile: the call is applied, the caller gets a network error", async () => {
    const fake = createFakePcloud();
    await seed(fake, "/lo/a.bin", utf8("a"));
    await seed(fake, "/lo/b.bin", utf8("b"));
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/renamefile:/lo/a.bin/", count: 1, lost: true });
    await expect(form(fake, "renamefile", { path: "/lo/a.bin", topath: "/lo/moved.bin" })).rejects.toThrow(TypeError);
    await refusedWith(await form(fake, "stat", { path: "/lo/a.bin" }), 2055);
    await ok(await form(fake, "stat", { path: "/lo/moved.bin" }));
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/deletefile:/lo/", count: 1, lost: true });
    await expect(form(fake, "deletefile", { path: "/lo/b.bin" })).rejects.toThrow(TypeError);
    await refusedWith(await form(fake, "deletefile", { path: "/lo/b.bin" }), 2009);
    expect(((await dump(fake, "/lo/")).trash as J[]).map((x) => x.path)).toEqual(["/lo/b.bin"]);
  });
});

describe("fake pCloud: write access, the userid per token, token-scoped userinfo faults (round 3b)", () => {
  it("writeAccess false: every write is 2003 before anything else of the call, createfolderifnotexists of / and upload_info included; reads work", async () => {
    const fake = createFakePcloud({ writeAccess: false });
    await seed(fake, "/w/f.bin", utf8("abc"));
    await seed(fake, "/w/d", null);
    await refusedWith(await form(fake, "createfolderifnotexists", { path: "/" }), 2003);
    await refusedWith(await form(fake, "createfolderifnotexists", { folderid: "0", name: "w" }), 2003);
    for (const [method, params] of [
      ["upload_create", { filesize: "1" }],
      ["upload_create", {}],
      ["upload_info", { uploadid: "1" }],
      ["upload_save", { uploadid: "1", folderid: "0", name: "x" }],
      ["upload_delete", { uploadid: "not-digits" }],
      ["renamefile", { path: "/w/f.bin", topath: "/w/g.bin" }],
      ["renamefile", { path: "/w/none", topath: "/w/g.bin" }],
      ["copyfile", { path: "/w/f.bin", topath: "/w/g.bin" }],
      ["deletefile", { path: "/w/f.bin" }],
      ["deletefolder", { path: "/w/d" }],
      ["deletefolderrecursive", { path: "/w" }],
      ["deletefolder", { path: "/" }],
    ] as const) {
      await refusedWith(await form(fake, method, params as Record<string, string>), 2003);
    }
    await refusedWith(await write(fake, "1", 0, utf8("x")), 2003);
    await refusedWith(await put(fake, { path: "/none", filename: "g.bin" }, utf8("x")), 2003);
    await ok(await form(fake, "stat", { path: "/w/f.bin" }));
    await ok(await form(fake, "listfolder", { path: "/w" }));
    await ok(await form(fake, "checksumfile", { path: "/w/f.bin" }));
    expect(text(await bytesOf(await read(fake, { path: "/w/f.bin", offset: "0", count: "3" })))).toBe("abc");
    expect(fake.pendingSessions()).toBe(0);
  });

  it("useridOf: userinfo answers the userid the option gives for the token, else the account's own", async () => {
    const fake = createFakePcloud({ useridOf: (t) => (t === "tok-a" ? "12345678901234567891" : null) });
    const a = await ok(await form(fake, "userinfo", {}, { headers: { authorization: "Bearer tok-a" } }));
    expect(digitsOf(a.body, "userid")[0]).toBe("12345678901234567891");
    expect(digitsOf((await ok(await form(fake, "userinfo", {}))).body, "userid")[0]).toBe(PCLOUD_FAKE_USERID.us);
    // An answer that is neither null nor decimal digits is the test's own mistake: it throws, as account.userid does.
    const broken = createFakePcloud({ useridOf: () => "12a" });
    await expect(form(broken, "userinfo", {})).rejects.toThrow(/decimal digits/);
  });

  it("the routed pair wired to the OAuth fake (pcloudRegionOf, pcloudUseridOf): userinfo answers the userid each token's code was registered with", async () => {
    const oauth = createFakeOAuth();
    const issue = async (region: "us" | "eu", userid?: string): Promise<string> => {
      const clientId = `c-${crypto.randomUUID()}`;
      const code = `code-${clientId}`;
      const reg = await oauth.handle(
        new Request("https://oauth2.googleapis.com/__pcloud_code", {
          method: "POST",
          body: JSON.stringify({ code, clientId, clientSecret: "s", region, ...(userid === undefined ? {} : { userid }) }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(reg.status).toBe(204);
      const exchange = await oauth.handle(
        new Request(`https://${PCLOUD_HOST[region]}/oauth2_token`, {
          method: "POST",
          body: new URLSearchParams({ client_id: clientId, client_secret: "s", code }).toString(),
          headers: { "content-type": FORM },
        }),
      );
      const token = /"access_token": "([^"]+)"/.exec(await exchange.text())?.[1];
      expect(token).toBeDefined();
      return token!;
    };
    const routed = createRoutedFakePcloud({ isLive: (t, region) => oauth.pcloudRegionOf(t) === region, useridOf: (t) => oauth.pcloudUseridOf(t) });
    const a = await issue("us", "12345678901234567891");
    const b = await issue("us", "98765432109876543211");
    const c = await issue("eu");
    expect(oauth.pcloudUseridOf(a)).toBe("12345678901234567891");
    expect(oauth.pcloudUseridOf("not-issued")).toBeNull();
    const as = (token: string) => ({ authorization: `Bearer ${token}` });
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, { headers: as(a) }))).body, "userid")[0]).toBe("12345678901234567891");
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, { headers: as(b) }))).body, "userid")[0]).toBe("98765432109876543211");
    const cId = digitsOf((await ok(await form(routed, "userinfo", {}, { origin: EU, headers: as(c) }))).body, "userid")[0];
    expect(cId).toBe(oauth.pcloudUseridOf(c));
    expect(cId).toMatch(/^\d{20}$/);
    await refusedWith(await form(routed, "userinfo", {}, { headers: as(c) }), 2094);
  });

  it("R22 (10.3): one live token for each app and account; a later token of the same client ID and userid ends the earlier one, which answers ENDED_RESULT (2095: the code was not recorded at Gate A; 10.R reads it); another client, another account or the other region keeps its token", async () => {
    expect(ENDED_RESULT).toBe(2095);
    const oauth = createFakeOAuth();
    const issue = async (clientId: string, userid: string, region: "us" | "eu" = "us"): Promise<string> => {
      const code = `code-${crypto.randomUUID()}`;
      const reg = await oauth.handle(
        new Request("https://oauth2.googleapis.com/__pcloud_code", {
          method: "POST",
          body: JSON.stringify({ code, clientId, clientSecret: "s", region, userid }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(reg.status).toBe(204);
      const exchange = await oauth.handle(
        new Request(`https://${PCLOUD_HOST[region]}/oauth2_token`, {
          method: "POST",
          body: new URLSearchParams({ client_id: clientId, client_secret: "s", code }).toString(),
          headers: { "content-type": FORM },
        }),
      );
      const token = /"access_token": "([^"]+)"/.exec(await exchange.text())?.[1];
      expect(token).toBeDefined();
      return token!;
    };
    const routed = createRoutedFakePcloud({
      isLive: (t, region) => oauth.pcloudRegionOf(t) === region,
      useridOf: (t) => oauth.pcloudUseridOf(t),
      isEnded: (t) => oauth.pcloudEnded(t),
    });
    const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    const [app, otherApp] = [`c-${crypto.randomUUID()}`, `c-${crypto.randomUUID()}`];
    const [one, two] = ["12345678901234567891", "98765432109876543211"];

    const first = await issue(app, one);
    const elsewhere = await issue(otherApp, one); // the same account through another app
    const otherAccount = await issue(app, two); // the same app with another account
    expect(oauth.pcloudEnded(first)).toBe(false);
    await ok(await form(routed, "userinfo", {}, as(first)));

    const second = await issue(app, one);
    expect(oauth.pcloudEnded(first)).toBe(true);
    expect(oauth.pcloudEnded(second)).toBe(false);
    expect(oauth.pcloudEnded("not-issued")).toBe(false);
    await refusedWith(await form(routed, "userinfo", {}, as(first)), ENDED_RESULT);
    await refusedWith(await form(routed, "listfolder", { path: "/", nofiles: "1" }, as(first)), ENDED_RESULT);
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, as(second)))).body, "userid")[0]).toBe(one);
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, as(elsewhere)))).body, "userid")[0]).toBe(one);
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, as(otherAccount)))).body, "userid")[0]).toBe(two);

    // The same client ID and userid in the other region is another token store: it keeps its token.
    const inEu = await issue(app, one, "eu");
    const second2 = await issue(app, one);
    expect(oauth.pcloudEnded(inEu)).toBe(false);
    expect(digitsOf((await ok(await form(routed, "userinfo", {}, { origin: EU, ...as(inEu) }))).body, "userid")[0]).toBe(one);
    await refusedWith(await form(routed, "userinfo", {}, as(second)), ENDED_RESULT);
    await ok(await form(routed, "userinfo", {}, as(second2)));

    // And back: signing in again for the first remote ends the second's token (Gate A step 11 (c)).
    const third = await issue(app, one);
    await refusedWith(await form(routed, "userinfo", {}, as(second2)), ENDED_RESULT);
    await ok(await form(routed, "userinfo", {}, as(third)));

    // Without the option no token is ended.
    const plain = createFakePcloud();
    await ok(await form(plain, "userinfo", {}));
  });

  it("a guarded instance takes a userinfo fault or mutation scoped to one token, and /__reset { accessToken } clears them", async () => {
    const routed = createRoutedFakePcloud();
    const status = async (name: string, body: unknown) => {
      const r = await control(routed, name, body);
      await r.body?.cancel();
      return r.status;
    };
    const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
    expect(await status("__fault", { method: "*", pathPrefix: "/userinfo:", count: 1, result: 5000 })).toBe(400);
    expect(await status("__fault", { method: "*", pathPrefix: "/stat:", accessToken: "t-1", count: 1, result: 5000 })).toBe(400);
    expect(await status("__mutate", { pathPrefix: "/userinfo:", add: { extra: "x" } })).toBe(400);
    expect(await status("__fault", { method: "*", pathPrefix: "/userinfo:", accessToken: "", count: 1, result: 5000 })).toBe(400);
    expect(await status("__fault", { method: "*", pathPrefix: "/userinfo:", accessToken: "t-1", count: 2, result: 5000 })).toBe(204);
    expect(await status("__mutate", { pathPrefix: "/userinfo:", accessToken: "t-1", add: { extra: "x" } })).toBe(204);
    expect((await refusedWithExtra(await form(routed, "userinfo", {}, as("t-1")), 5000)).extra).toBe("x");
    const other = await ok(await form(routed, "userinfo", {}, as("t-2")));
    expect(other.j.extra).toBeUndefined();
    // The fault had one more call; the reset by token clears it and the mutation.
    expect(await status("__reset", { accessToken: "t-1" })).toBe(204);
    expect((await ok(await form(routed, "userinfo", {}, as("t-1")))).j.extra).toBeUndefined();
    expect(await status("__reset", { accessToken: "" })).toBe(400);
    // A scoped reset by folder does not reach them; the token's reset does (private fake, unguarded).
    const fake = createFakePcloud();
    await ctl(fake, "__fault", { method: "*", pathPrefix: "/userinfo:", accessToken: TOKEN, count: 2, result: 5000 });
    await ctl(fake, "__reset", { pathPrefix: "/any/" });
    await refusedWith(await form(fake, "userinfo", {}), 5000);
    await ctl(fake, "__reset", { accessToken: TOKEN });
    await ok(await form(fake, "userinfo", {}));
    // The token's reset also ends its upload sessions, saved or not; another token's stay.
    const mine = await session(fake, 1);
    const saved = await session(fake, 0);
    await ok(await form(fake, "upload_save", { uploadid: saved, folderid: "0", name: "s.bin" }));
    const theirs = await session(fake, 1, { headers: { authorization: "Bearer tok-2" } });
    expect(fake.pendingSessions()).toBe(2);
    await ctl(fake, "__reset", { accessToken: TOKEN });
    expect(fake.pendingSessions()).toBe(1);
    await refusedWith(await form(fake, "upload_info", { uploadid: mine }), 2067);
    await refusedWith(await form(fake, "upload_info", { uploadid: saved }), 2067);
    expect(await sizeOf(fake, theirs, { headers: { authorization: "Bearer tok-2" } })).toBe(0);
  });
});

