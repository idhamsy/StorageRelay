// The pCloud adapter, pCloud plan Tasks 4 and 5: the JSON reader, the error table, requests, listing,
// stat, reads through `readfile` (R10), the connection test and the region (Task 4); folders (R13),
// whole-file writes under temp names (R11), delete, move and copy (R16), and an app without write
// access (R14) (Task 5). After every test, no `uploadfile` request named anything but a temp name
// in `filename` (G7: a cut-off PUT replaces the file at its name with a part). It runs against
// private instances of the fake pCloud (test/fakes/fake-pcloud.ts), whose `handle` is injected as
// fetch behind a recorder that also wraps every answer's body, so a test can see whether (and how
// much of) a body the adapter pulled (the fake cannot see that). Where the fake has no fault for an
// answer (a 206 typed application/octet-stream, an X-Error that disagrees with the body, an X-Error
// over the file's own bytes, a 404 over a JSON refusal), the recorder's `after` hook rewrites the
// fake's answer. `classifyPcloud`, `readfileAnswerKind` and `parsePcloudJson` are also driven
// directly. Task 6: the upload sessions (R14, R15), on private fakes whose faults on `upload_*`
// (they name no path) and clock (`now`, for the 10 idle days) only a private fake takes; after
// every test no `upload_write` request carried anything but `uploadid` and `uploadoffset`.
import { afterEach, describe, expect, it, vi } from "vitest";
import { isTempName } from "../../../src/engine/streams.js";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import { fixedAccessTokens, PCLOUD_AUTH_EXPIRED } from "../../../src/oauth/fixed-token.js";
import { staticTokens, tokenOrigin, type AccessTokens, type StoredTokens } from "../../../src/oauth/tokens.js";
import { BODY_HEADERS_TIMEOUT_MS, HEADERS_TIMEOUT_MS, MAX_LISTING_BYTES, uploadDeadlineMs } from "../../../src/providers/http.js";
import {
  classifyPcloud,
  createPcloudProvider,
  MAX_FORM_BYTES,
  parsePcloudJson,
  PCLOUD_MAX_LISTING_BYTES,
  PCLOUD_PATH_FORM_BYTES,
  PCLOUD_CASE_SENSITIVE_NAMES,
  PCLOUD_MAX_NAME_BYTES,
  PCLOUD_SESSION_GONE,
  READ_CALL_BYTES,
  STAT_NOTE_MS,
  STAT_NOTES_MAX,
  READFILE_REFUSAL_BYTES,
  readfileAnswerKind,
  uploadHeadersMs,
  type PcloudConfig,
  type PcloudDeps,
} from "../../../src/providers/pcloud.js";
import { pathFormBytes } from "../../../src/providers/form-length.js";
import { SIZE_CHANGED } from "../../../src/providers/upload.js";
import {
  AuthExpired,
  Fatal,
  isConnectFatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  RateLimited,
  Transient,
  type PartReceipt,
  type Provider,
  type UploadSession,
} from "../../../src/providers/types.js";
import { STEP_CONFIG } from "../../../src/workflows/transfer-run.js";
import {
  createFakePcloud,
  JSON_56,
  PCLOUD_FAKE_USERID,
  REFUSAL_AS_ANSWERED,
  REFUSAL_LOOKALIKE,
  type FakePcloudOptions,
  type PcloudRegion,
} from "../../fakes/fake-pcloud.js";
import { memoryTokenStore } from "../../fakes/oauth-helpers.js";
import { collect, streamOf, testBytes } from "./contract.js";

const TOKEN = "pc-token-A-NeverLeak";
const TOKEN_B = "pc-token-B-NeverLeak";
const HOSTS: Record<PcloudRegion, string> = { us: "api.pcloud.com", eu: "eapi.pcloud.com" };
const KiB = 1024;
const MiB = 1024 * 1024;
/** The seam of most read tests: a file of 300 KiB takes three calls. */
const CALL = 100 * KiB;
const FILE_SIZE = 300 * KiB;
/** A name the error texts must never show. */
const SECRET_NAME = "secret-NeverLeak.bin";
/** The methods `api` sends (Tasks 4, 5 and 6), and the parameters each may carry (the fake's lists; R5). */
const API_PARAMS: Record<string, readonly string[]> = {
  stat: ["path", "timeformat", "filtermeta"],
  listfolder: ["path", "nofiles", "timeformat", "filtermeta"],
  userinfo: ["timeformat"],
  createfolderifnotexists: ["path", "timeformat", "filtermeta"],
  renamefile: ["path", "topath", "fileid", "tofolderid", "toname", "timeformat", "filtermeta"],
  copyfile: ["path", "topath", "fileid", "tofolderid", "toname", "timeformat"],
  deletefile: ["path", "fileid", "timeformat"],
  deletefolder: ["folderid", "timeformat"],
  upload_create: ["filesize", "timeformat"],
  upload_info: ["uploadid", "timeformat"],
  upload_save: ["uploadid", "folderid", "name", "timeformat", "filtermeta"],
  upload_delete: ["uploadid", "timeformat"],
};
/** The query of an `uploadfile` PUT (R5, R11): ids, a temp name, and nothing of the user's. */
const UPLOAD_QUERY = ["folderid", "filename", "nopartial", "timeformat", "filtermeta"];

function config(region: PcloudRegion = "us", over: Partial<PcloudConfig> = {}): PcloudConfig {
  return {
    clientId: "pc-client-0001",
    clientSecret: "pc-client-secret-NeverLeak",
    accessToken: TOKEN,
    region,
    userId: PCLOUD_FAKE_USERID[region],
    account: "someone@example.com",
    ...over,
  };
}

interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  redirect: string;
  /** The cache mode the adapter asked for: the init's, else the Request's (bug 2026-11-30). */
  cache: string | undefined;
  contentType: string | null;
  /** The Content-Length the request carries (an upload must, G7). */
  contentLength: string | null;
  range: string | null;
  /** The form of a POST (decoded), "" for any other request. */
  body: string;
  status: number;
  /** The host every request of this harness must go to. */
  host: string;
  /** How often the adapter pulled the answer's body, and how many bytes it got. */
  reads: number;
  pulled: number;
}

/** Every request of every harness of the current test (checked after each test). */
const ALL_SEEN: Seen[] = [];

afterEach(() => {
  // R5, Global Constraints: one host, the token in the header only, the readfile GET with
  // `cache: "no-store"` and no POST or PUT with a cache mode, `redirect: "manual"`, forms of the
  // fake's parameters only, `filtermeta` never naming `contents`.
  for (const s of ALL_SEEN) {
    const label = `${s.method} ${s.url.pathname}`;
    expect(s.url.protocol, label).toBe("https:");
    expect(s.url.hostname, label).toBe(s.host);
    expect(s.redirect, label).toBe("manual");
    expect(s.auth, label).toMatch(/^Bearer \S+$/);
    expect(s.range, label).toBeNull();
    expect(s.url.searchParams.has("access_token"), label).toBe(false);
    expect(s.url.searchParams.has("auth"), label).toBe(false);
    if (s.method === "GET") {
      expect(s.url.pathname, label).toBe("/readfile");
      expect(s.cache, label).toBe("no-store");
      expect([...s.url.searchParams.keys()], label).toEqual(["fileid", "offset", "count"]);
      for (const v of s.url.searchParams.values()) expect(v, label).toMatch(/^[0-9]+$/);
    } else if (s.method === "PUT" && s.url.pathname === "/upload_write") {
      // R14: the session's id and the offset in the query, nothing else (no name, no path); a Content-Length always.
      expect(s.cache, label).toBeUndefined();
      expect([...s.url.searchParams.keys()], label).toEqual(["uploadid", "uploadoffset"]);
      for (const v of s.url.searchParams.values()) expect(v, label).toMatch(/^[0-9]+$/);
      expect(s.contentLength, label).toMatch(/^[0-9]+$/);
    } else if (s.method === "PUT") {
      // R11, G7: only ever a temp name; the parameters in the query, never a path; a Content-Length always.
      expect(s.url.pathname, label).toBe("/uploadfile");
      expect(s.cache, label).toBeUndefined();
      for (const k of s.url.searchParams.keys()) expect(UPLOAD_QUERY, `${label} ${k}`).toContain(k);
      expect(isTempName(s.url.searchParams.get("filename") ?? ""), `${label}: filename is a temp name`).toBe(true);
      expect(s.url.searchParams.get("folderid"), label).toMatch(/^[0-9]+$/);
      expect(s.url.searchParams.get("timeformat"), label).toBe("timestamp");
      expect(s.contentLength, label).toMatch(/^[0-9]+$/);
      expect(s.url.search, label).not.toContain(TOKEN);
    } else {
      expect(s.method, label).toBe("POST");
      expect(s.cache, label).toBeUndefined();
      expect(s.url.search, label).toBe("");
      expect(s.contentType, label).toBe("application/x-www-form-urlencoded");
      const form = new URLSearchParams(s.body);
      const allowed = API_PARAMS[s.url.pathname.slice(1)];
      expect(allowed, label).toBeDefined();
      for (const k of form.keys()) expect(allowed, `${label} ${k}`).toContain(k);
      expect(form.get("timeformat"), label).toBe("timestamp");
      expect((form.get("filtermeta") ?? "").split(","), label).not.toContain("contents");
      expect(s.body.length, label).toBeLessThanOrEqual(MAX_FORM_BYTES);
      expect(s.body, label).not.toContain(TOKEN);
      expect(s.body, label).not.toContain(TOKEN_B);
    }
  }
  ALL_SEEN.length = 0;
});

/** Answers a request instead of the fake (null: let the fake answer). */
type Hook = (req: Request) => Promise<Response | null> | Response | null;
/** Rewrites the fake's answer. */
type After = (res: Response, req: Request) => Response | Promise<Response>;

interface HarnessOptions {
  fake?: FakePcloudOptions;
  region?: PcloudRegion;
  tokens?: AccessTokens;
  attempts?: number;
  readCallBytes?: number;
  maxListingBytes?: number;
  maxRequestBody?: number;
  /** Bodies are handed to the adapter in pieces of at most this many bytes (default: as the fake sends them). */
  rechunk?: number;
}

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A token source that records what was rejected. */
function spyTokens(inner: AccessTokens): AccessTokens & { rejected: string[] } {
  const rejected: string[] = [];
  return {
    get: () => inner.get(),
    reject: (t: string) => {
      rejected.push(t);
      inner.reject(t);
    },
    rejected,
  };
}

/** The answer with its body wrapped: the wrapper counts what the adapter pulls, and pulls nothing ahead. */
function counted(res: Response, s: Seen, rechunk: number | undefined): Response {
  if (res.body === null) return res;
  const reader = res.body.getReader();
  let rest: Uint8Array | null = null;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        s.reads++;
        let chunk: Uint8Array;
        if (rest !== null) {
          chunk = rest;
          rest = null;
        } else {
          const r = await reader.read();
          if (r.done) {
            c.close();
            return;
          }
          chunk = r.value;
        }
        if (rechunk !== undefined && chunk.length > rechunk) {
          rest = chunk.subarray(rechunk);
          chunk = chunk.subarray(0, rechunk);
        }
        s.pulled += chunk.length;
        c.enqueue(chunk);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status: res.status, headers: res.headers });
}

/** A private fake pCloud, a recording fetch, and a provider over it. */
function harness(o: HarnessOptions = {}) {
  const region = o.region ?? "us";
  const fake = createFakePcloud({ region, ...o.fake });
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  let hook: Hook | null = null;
  let after: After | null = null;
  const tokens = spyTokens(o.tokens ?? staticTokens(TOKEN));

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const s: Seen = {
      method: req.method,
      url: new URL(req.url),
      auth: req.headers.get("authorization"),
      redirect: req.redirect,
      cache: init?.cache ?? (input instanceof Request ? input.cache : undefined),
      contentType: req.headers.get("content-type"),
      contentLength: req.headers.get("content-length"),
      range: req.headers.get("range"),
      body: req.method === "POST" ? await req.clone().text() : "",
      status: 0,
      host: HOSTS[region],
      reads: 0,
      pulled: 0,
    };
    seen.push(s);
    ALL_SEEN.push(s);
    const h = hook;
    const hooked = h === null ? null : await h(req);
    let res = hooked ?? (await fake.handle(req));
    if (hooked === null && after !== null) res = await after(res, req);
    s.status = res.status;
    return counted(res, s, o.rechunk);
  }) as typeof fetch;

  const make = (extra: { cfg?: Partial<PcloudConfig>; tokens?: AccessTokens; deps?: Partial<PcloudDeps> } = {}): Provider => {
    const deps: PcloudDeps = {
      fetch: fetchFn,
      tokens: extra.tokens ?? tokens,
      retry: {
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        ...(o.attempts === undefined ? {} : { attempts: o.attempts }),
      },
      ...(o.readCallBytes === undefined ? {} : { readCallBytes: o.readCallBytes }),
      ...(o.maxListingBytes === undefined ? {} : { maxListingBytes: o.maxListingBytes }),
      ...(o.maxRequestBody === undefined ? {} : { maxRequestBody: o.maxRequestBody }),
      ...extra.deps,
    };
    return createPcloudProvider(config(region, extra.cfg), deps);
  };

  const ctl = async (name: string, body: unknown): Promise<void> => {
    const r = await fake.handle(
      new Request(`https://${HOSTS[region]}/${name}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    );
    const text = await r.text();
    expect(r.status, `${name}: ${text}`).toBe(204);
  };

  return {
    fake,
    /** The recording fetch every provider of this harness sends through (a test may wrap it). */
    fetch: fetchFn,
    seen,
    sleeps,
    tokens,
    make,
    provider: make(),
    ctl,
    setHook(x: Hook | null) {
      hook = x;
    },
    setAfter(x: After | null) {
      after = x;
    },
    async seed(path: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
      await ctl("__seed", { path: `/${path}`, bytes: b64(bytes), ...extra });
    },
    async folder(path: string, extra: Record<string, unknown> = {}) {
      await ctl("__seed", { path: `/${path}`, kind: "folder", ...extra });
    },
    /** A fault (`/__fault`): `count` 1 and `method` "*" unless given. */
    async fault(spec: Record<string, unknown>) {
      await ctl("__fault", { method: "*", count: 1, ...spec });
    },
    /** The fake's items under `/<prefix>/`. */
    async items(prefix: string): Promise<{ path: string; kind: string; id: string; size: number | null; hash: string | null }[]> {
      const r = await fake.handle(new Request(`https://${HOSTS[region]}/__dump?prefix=${encodeURIComponent(`/${prefix}/`)}`));
      return ((await r.json()) as { items: { path: string; kind: string; id: string; size: number | null; hash: string | null }[] }).items;
    },
    /** The fake's items and trash under `/<prefix>/` (Task 5: what a write left behind). */
    async dump(prefix: string): Promise<{ items: DumpedItem[]; trash: DumpedItem[] }> {
      const r = await fake.handle(new Request(`https://${HOSTS[region]}/__dump?prefix=${encodeURIComponent(`/${prefix}/`)}`));
      return (await r.json()) as { items: DumpedItem[]; trash: DumpedItem[] };
    },
    /** Requests sent to `method`. */
    calls(method: string): Seen[] {
      return seen.filter((s) => s.url.pathname === `/${method}`);
    },
    paths(): string[] {
      return seen.map((s) => s.url.pathname.slice(1));
    },
  };
}

type Harness = ReturnType<typeof harness>;

interface DumpedItem {
  path: string;
  kind: string;
  id: string;
  size: number | null;
  hash: string | null;
}

/** The error `p` rejects with (fails the test when it resolves). */
async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

/** Every text an error could show: its message, String() and own fields, with its causes'. */
function textOf(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  while (cur instanceof Error) {
    parts.push(String(cur), cur.message, JSON.stringify(cur));
    cur = cur.cause;
  }
  return parts.join("\n");
}

/** No token, no secret, no path, no name and no id of `h`'s fake in the error's text. */
async function expectClean(e: unknown, h: Harness, prefix = "t"): Promise<void> {
  const text = textOf(e);
  expect(text).not.toBe("");
  for (const s of [TOKEN, TOKEN_B, "NeverLeak", SECRET_NAME]) expect(text).not.toContain(s);
  for (const it of await h.items(prefix)) {
    expect(text).not.toContain(it.id);
    if (it.kind !== "file") continue;
    if (it.hash !== null) expect(text).not.toContain(it.hash);
    expect(text).not.toContain(it.path);
    expect(text).not.toContain(it.path.slice(it.path.lastIndexOf("/") + 1));
  }
}

async function sha256(b: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Bytes compared by length and digest (never arrays: megabytes through toEqual are slow). */
async function expectSameBytes(actual: Uint8Array, expected: Uint8Array): Promise<void> {
  expect(actual.length).toBe(expected.length);
  expect(await sha256(actual)).toBe(await sha256(expected));
}

/** Reads `stream` until it ends or errors: what the consumer got, and how it ended. */
async function readUntilEnd(stream: ReadableStream<Uint8Array>): Promise<{ data: Uint8Array; error: unknown; closed: boolean }> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  const data = () => {
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  };
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return { data: data(), error: null, closed: true };
      parts.push(r.value);
      n += r.value.length;
    }
  } catch (e) {
    return { data: data(), error: e, closed: false };
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

/** The answer `res` with its status replaced (and headers added); the body is the same stream. */
const restatus = (res: Response, status: number, add: Record<string, string> = {}) => {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(add)) headers.set(k, v);
  return new Response(res.body, { status, headers });
};

/** The offsets of the recorded readfile calls, in order. */
const offsets = (h: Harness) => h.calls("readfile").map((s) => Number(s.url.searchParams.get("offset")));
const counts = (h: Harness) => h.calls("readfile").map((s) => Number(s.url.searchParams.get("count")));

/** A harness with a file of FILE_SIZE bytes at t/f.bin, read in calls of CALL bytes. */
async function threeCalls(o: HarnessOptions = {}) {
  const h = harness({ readCallBytes: CALL, ...o });
  const bytes = testBytes(FILE_SIZE, 41);
  await h.seed("t/f.bin", bytes);
  return { h, bytes, p: h.provider };
}

/** The validator of the file at `path`, as stat answers it. */
async function validatorOf(p: Provider, path: string): Promise<string> {
  const e = await p.stat(path);
  expect(e?.validator).toMatch(/^pc:[0-9]+$/);
  return e!.validator!;
}

// ------------------------------------------------------------------------------- parsePcloudJson

describe("parsePcloudJson (R5: one reader of ids)", () => {
  it("keeps every id and hash of 20 digits exactly, at any depth (contents included); other numbers stay numbers", () => {
    const text = [
      "{",
      '\t"result": 0,',
      '\t"userid": 10000000000000012345,',
      '\t"uid": 9007199254740993,',
      '\t"uploadid": 18446744073709551615,',
      '\t"deletedfileid": 12345678901234567891,',
      '\t"metadata": {',
      '\t\t"folderid": 0, "parentfolderid": 98765432109876543219, "size": 12,',
      '\t\t"contents": [',
      '\t\t\t{ "fileid": 10000000000000000003, "hash": 17000000000000000017, "size": 5, "modified": 1764751140 },',
      '\t\t\t{ "folderid": 10000000000000000005, "isfolder": true }',
      "\t\t]",
      "\t}",
      "}",
    ].join("\n");
    const v = parsePcloudJson(text) as Record<string, any>;
    expect(v.result).toBe(0);
    expect(v.userid).toBe("10000000000000012345");
    expect(v.uid).toBe("9007199254740993");
    expect(v.uploadid).toBe("18446744073709551615");
    expect(v.deletedfileid).toBe("12345678901234567891");
    expect(v.metadata.folderid).toBe("0");
    expect(v.metadata.parentfolderid).toBe("98765432109876543219");
    expect(v.metadata.size).toBe(12);
    expect(v.metadata.contents[0]).toEqual({ fileid: "10000000000000000003", hash: "17000000000000000017", size: 5, modified: 1764751140 });
    expect(v.metadata.contents[1]).toEqual({ folderid: "10000000000000000005", isfolder: true });
  });

  it("the hostile names: the same text inside a string value is a name, never an id; a key with an escape in its text is not matched", () => {
    const BS = String.fromCharCode(92);
    for (const name of [
      'x", "hash": 11111111111111111111, "fileid": 2, "y',
      '"hash": 22222222222222222222',
      `q${BS}`,
      `q${BS}", "hash": 33333333333333333333, "z`,
      "hash",
      '{"fileid": 44444444444444444444}',
    ]) {
      const text = `{"result": 0, "metadata": {"name": ${JSON.stringify(name)}, "hash": 12345678901234567890, "fileid": 98765432109876543210}}`;
      const v = parsePcloudJson(text) as { metadata: Record<string, unknown> };
      expect(v.metadata.name, name).toBe(name);
      expect(v.metadata.hash, name).toBe("12345678901234567890");
      expect(v.metadata.fileid, name).toBe("98765432109876543210");
    }
    // A key that only ends in a listed name: its own number becomes a string, which nothing reads.
    expect(parsePcloudJson(`{"a${BS}"hash": 5}`)).toEqual({ 'a"hash': "5" });
    // A key spelt with an escape: not matched, so its value stays a number and a reader refuses it.
    expect(parsePcloudJson(`{"${BS}u0068ash": 5}`)).toEqual({ hash: 5 });
  });

  it("a value that is already a string is left as it is; a fraction, an exponent or a sign is kept as text (and refused by the readers)", () => {
    expect(parsePcloudJson('{"userid": "123", "hash": "77", "fileid": "x"}')).toEqual({ userid: "123", hash: "77", fileid: "x" });
    expect(parsePcloudJson('{"hash": 1.5, "fileid": -3, "userid": 1e3, "folderid": [1, 2]}')).toEqual({
      hash: "1.5",
      fileid: "-3",
      userid: "1e3",
      folderid: [1, 2],
    });
    expect(() => parsePcloudJson("<html>not json</html>")).toThrow();
    expect(() => parsePcloudJson('{"hash": 01}')).toThrow();
  });
});

// ------------------------------------------------------------------------------- classifyPcloud

describe("classifyPcloud (R6, with its revision 7.3 and 7.3.1 notes)", () => {
  type Row = [status: number, result: number | null, cls: new (...a: never[]) => ProviderError, code: string | null, statusField: number | null];
  const rows: Row[] = [
    // The body's result, under HTTP 2xx.
    [200, null, Transient, null, null],
    [200, 1000, AuthExpired, "r1000", null],
    [200, 2000, AuthExpired, "r2000", null],
    [200, 2094, AuthExpired, "r2094", null],
    [200, 2095, AuthExpired, "r2095", null],
    [200, 2002, NotFound, "r2002", null],
    [200, 2005, NotFound, "r2005", null],
    [200, 2009, NotFound, "r2009", null],
    [200, 2055, NotFound, "r2055", null],
    [200, 2067, NotFound, "r2067", null],
    [200, 2008, Fatal, "quota", null],
    [200, 2001, Fatal, "name_refused", null],
    [200, 2003, Fatal, "access_denied", null],
    [200, 2004, Fatal, "r2004", 409],
    [200, 2068, Transient, "r2068", null],
    [200, 4000, RateLimited, "r4000", null],
    [200, 4999, RateLimited, "r4999", null],
    [200, 5000, Transient, "r5000", null],
    [200, 5999, Transient, "r5999", null],
    [200, 2041, Transient, "r2041", null],
    [200, 1009, Fatal, "r1009", null],
    [200, 1011, Fatal, "r1011", null],
    [200, 2093, Fatal, "r2093", null],
    [200, 2074, Fatal, "r2074", null],
    [200, 1999, Fatal, "r1999", null],
    [204, 7777, Fatal, "r7777", null],
    // The HTTP status first: a non-2xx is never success, whatever its body.
    [429, null, RateLimited, null, 429],
    [509, 0, RateLimited, null, 509],
    [408, null, Transient, null, 408],
    [500, 0, Transient, null, 500],
    [502, 2009, Transient, null, 502],
    [503, null, Transient, null, 503],
    [501, null, Fatal, null, 501],
    [301, null, Fatal, null, 301],
    [302, 0, Fatal, null, 302],
    [304, null, Fatal, null, 304],
    [401, null, AuthExpired, null, 401],
    // A 4xx without a row: Fatal with the status, a result of 0 included; never NotFound, never a token refusal.
    [400, 0, Fatal, null, 400],
    [403, 0, Fatal, null, 403],
    [404, null, Fatal, null, 404],
    [404, 0, Fatal, null, 404],
    [404, 2009, Fatal, null, 404],
    [409, 2094, Fatal, null, 409],
    [413, null, Fatal, null, 413],
    [416, null, Fatal, null, 416],
  ];

  it("every row: the class, the code and the status field", () => {
    for (const [status, result, cls, code, statusField] of rows) {
      const label = `HTTP ${status} result ${String(result)}`;
      const e = classifyPcloud(status, result, "pcloud stat");
      expect(e, label).toBeInstanceOf(cls);
      expect(e!.code, label).toBe(code);
      expect(e!.status, label).toBe(statusField);
      expect(e!.message, label).toMatch(/^pcloud stat failed: |^pcloud upload session gone$/);
    }
  });

  it("HTTP 2xx with result 0 is the only success", () => {
    expect(classifyPcloud(200, 0, "pcloud stat")).toBeNull();
    expect(classifyPcloud(204, 0, "pcloud stat")).toBeNull();
    for (const status of [199, 300, 400, 401, 403, 404, 500, 501]) expect(classifyPcloud(status, 0, "pcloud stat"), String(status)).not.toBeNull();
  });

  it("2067 is NotFound with the session text, no status; a 429 and a 503 keep the Retry-After they are given; 4xxx gives no delay", () => {
    const gone = classifyPcloud(200, 2067, "pcloud upload_save")!;
    expect(gone).toBeInstanceOf(NotFound);
    expect(gone.message).toBe(PCLOUD_SESSION_GONE);
    expect(gone.status).toBeNull();
    expect(classifyPcloud(429, null, "pcloud stat", 3000)!.retryAfterMs).toBe(3000);
    expect(classifyPcloud(503, null, "pcloud stat", 2000)!.retryAfterMs).toBe(2000);
    expect(classifyPcloud(200, 4000, "pcloud stat", 9000)!.retryAfterMs).toBeNull();
  });
});

// ------------------------------------------------------------------------------- readfileAnswerKind

describe("readfileAnswerKind (R10 step 5)", () => {
  const hdrs = (h: Record<string, string>) => new Headers(h);
  const OCTET = "application/octet-stream";

  it("an X-Error header makes a refusal whatever the status and the type", () => {
    for (const status of [200, 206, 302, 401, 404, 500]) {
      for (const type of [OCTET, "application/json", "text/html", ""]) {
        const headers: Record<string, string> = { "x-error": "2009", "content-length": "100" };
        if (type !== "") headers["content-type"] = type;
        expect(readfileAnswerKind(status, hdrs(headers), 100), `${status} ${type}`).toBe("refusal");
      }
    }
  });

  it("HTTP 200 with the media type application/json is a refusal without X-Error, in any case and with parameters", () => {
    for (const type of ["application/json", "Application/JSON; charset=utf-8", " application/json ;charset=x"]) {
      expect(readfileAnswerKind(200, hdrs({ "content-type": type, "content-length": "100" }), 100), type).toBe("refusal");
    }
  });

  it("without X-Error, a status other than 200 is other whatever its type and length, application/json included", () => {
    for (const status of [201, 204, 206, 301, 302, 400, 401, 403, 404, 416, 429, 500, 501, 509]) {
      for (const type of [OCTET, "application/json", "text/html"]) {
        expect(readfileAnswerKind(status, hdrs({ "content-type": type, "content-length": "100" }), 100), `${status} ${type}`).toBe("other");
      }
    }
  });

  it("HTTP 200 without X-Error is other unless application/octet-stream, without Content-Encoding (identity included), with a Content-Length absent or digits", () => {
    expect(readfileAnswerKind(200, hdrs({ "content-type": "text/html", "content-length": "100" }), 100)).toBe("other");
    expect(readfileAnswerKind(200, hdrs({ "content-length": "100" }), 100)).toBe("other");
    expect(readfileAnswerKind(200, hdrs({ "content-type": "application/octet-streamx", "content-length": "100" }), 100)).toBe("other");
    for (const enc of ["gzip", "identity", "br"]) {
      expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": "100", "content-encoding": enc }), 100), enc).toBe("other");
    }
    for (const len of ["12x", "-1", "1.0", "1e2", "0x64"]) {
      expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": len }), 100), len).toBe("other");
    }
  });

  it("bytes, short and long by Content-Length against the count; Application/Octet-Stream; charset=x is the media type", () => {
    expect(readfileAnswerKind(200, hdrs({ "content-type": "Application/Octet-Stream; charset=x", "content-length": "100" }), 100)).toBe("bytes");
    expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET }), 100)).toBe("bytes");
    expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": "99" }), 100)).toBe("short");
    expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": "0" }), 100)).toBe("short");
    expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": "101" }), 100)).toBe("long");
    expect(readfileAnswerKind(200, hdrs({ "content-type": OCTET, "content-length": "99999999999999999999999" }), 100)).toBe("long");
  });
});

// ------------------------------------------------------------------------------- the provider as built

describe("the provider as built: region, seams, capabilities", () => {
  it("a region that is not an own key of the origin table is Fatal before any request", () => {
    for (const region of ["__proto__", "toString", "constructor", "ca", "", "US"]) {
      const h = harness();
      expect(() => h.make({ cfg: { region: region as PcloudRegion } }), region).toThrow(Fatal);
      expect(h.seen, region).toHaveLength(0);
    }
  });

  it("a readCallBytes seam above READ_CALL_BYTES, or not a positive whole number, is Fatal when built", () => {
    for (const n of [READ_CALL_BYTES + 1, 0, -1, 1.5, Number.NaN]) {
      const h = harness();
      expect(() => h.make({ deps: { readCallBytes: n } }), String(n)).toThrow(Fatal);
    }
    expect(() => harness().make({ deps: { readCallBytes: READ_CALL_BYTES } })).not.toThrow();
    expect(() => harness().make({ deps: { maxListingBytes: PCLOUD_MAX_LISTING_BYTES + 1 } })).toThrow(Fatal);
    expect(() => harness().make({ deps: { maxListingBytes: PCLOUD_MAX_LISTING_BYTES } })).not.toThrow();
  });

  it("declares the capabilities of the plan; maxSingleUpload stays above maxRequestBody (revision 7.2: never tidied to one value)", () => {
    const c = harness().provider.capabilities;
    expect(c).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: false,
      minPartSize: 1,
      maxParts: 10_000,
      maxSingleUpload: Number.MAX_SAFE_INTEGER,
      maxRequestBody: MAX_REQUEST_BODY,
      maxNameBytes: PCLOUD_MAX_NAME_BYTES,
      maxPathBytes: 4000,
      // 10.1, R21: MAX_FORM_BYTES less the longest fixed part of a one-path form, computed.
      maxPathFormBytes: PCLOUD_PATH_FORM_BYTES,
      atomicMove: true,
      backslashInNames: false,
      caseSensitiveNames: PCLOUD_CASE_SENSITIVE_NAMES,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      // 10.16, OQ-12 (2026-12-17): two listings of 8 MiB at once fit the measured budget; four did not.
      scanConcurrency: 2,
      smallReads: 4,
      // 10.4b (R23): E2 measured 6 clean (2026-12-17).
      smallWrites: 6,
      // Plan 10.7 (R26): the upload's own deadline, as plain data.
      uploadDeadline: { bytesPerSecond: 125_000, floorMs: 300_000 },
    });
    expect(c.maxSingleUpload).toBeGreaterThan(c.maxRequestBody);
    expect(c.atomicConditionalRead).toBeUndefined();
    expect(PCLOUD_MAX_NAME_BYTES).toBe(1000);
    expect(PCLOUD_CASE_SENSITIVE_NAMES).toBe(true);
    expect(READ_CALL_BYTES).toBe(8 * MiB);
    // Gate A, E1 (2026-12-17): pCloud counts the path's own bytes; 12,288 holds every path of 4,000 bytes.
    expect(MAX_FORM_BYTES).toBe(12_288);
    expect(READFILE_REFUSAL_BYTES).toBe(64 * KiB);
  });
});

// ------------------------------------------------------------------------------- requests

describe("requests (R5) and errors through api (R6)", () => {
  it("stat and list send a form to the region's origin: path, timeformat and filtermeta only, the token in the header", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    await h.provider.stat("t/a.bin");
    await h.provider.list("t");
    const [st, ls] = h.seen;
    expect(st!.url.href).toBe("https://api.pcloud.com/stat");
    expect(Object.fromEntries(new URLSearchParams(st!.body))).toEqual({ path: "/t/a.bin", timeformat: "timestamp", filtermeta: "name,isfolder,fileid,size,hash,modified" });
    expect(ls!.url.href).toBe("https://api.pcloud.com/listfolder");
    expect(Object.fromEntries(new URLSearchParams(ls!.body))).toEqual({ path: "/t", timeformat: "timestamp", filtermeta: "name,isfolder,size,hash,modified,encrypted" });
    for (const s of h.seen) expect(s.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("a path over 4,000 bytes is Fatal path_too_long before any request (with MAX_FORM_BYTES at 12,288 no shorter path is over a form); so is an empty, '.' or '..' segment (Fatal)", async () => {
    const h = harness();
    // 2,000 two-byte characters: 4,000 bytes, 4,002 with "t/".
    const long = "é".repeat(2000);
    for (const call of [() => h.provider.stat(`t/${long}`), () => h.provider.list(`t/${long}`), () => h.provider.read(`t/${long}`)]) {
      const e = await failure(call());
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe("path_too_long");
      expect((e as Error).message).not.toContain("é");
    }
    const tooLong = await failure(h.provider.stat(`t/${"a".repeat(3999)}`));
    expect((tooLong as Fatal).code).toBe("path_too_long");
    for (const bad of ["t//a", "t/./a", "t/../a", "/t", "t/"]) expect(await failure(h.provider.stat(bad)), bad).toBeInstanceOf(Fatal);
    expect(h.seen).toHaveLength(0);
  });

  it("10.1: PCLOUD_PATH_FORM_BYTES is MAX_FORM_BYTES less the longest fixed part of a one-path form; a path of 4,000 bytes whose form is the largest any can be (every byte 3) is sent by stat, list, mkdirs, delete, and a write under the engine's temp name and its move", async () => {
    const fixed = Math.max(
      ...[
        "name,isfolder,fileid,size,hash,modified",
        "name,isfolder,size,hash,modified,encrypted",
        "folderid",
        undefined,
      ].map((f) => {
        const form = new URLSearchParams({ path: "" });
        form.set("timeformat", "timestamp");
        if (f !== undefined) form.set("filtermeta", f);
        return form.toString().length;
      }),
    );
    expect(PCLOUD_PATH_FORM_BYTES).toBe(MAX_FORM_BYTES - fixed);
    expect(3 * 4001).toBeLessThanOrEqual(PCLOUD_PATH_FORM_BYTES);
    // Four folders of 300 three-byte letters and a name of 396 bytes: 4,000 bytes, every byte 3 as sent.
    const dir = Array.from({ length: 4 }, () => "日".repeat(300)).join("/");
    const name = `${"日".repeat(131)}abc`;
    const path = `${dir}/${name}`;
    expect(new TextEncoder().encode(path).length).toBe(4000);
    expect(pathFormBytes(path)).toBeGreaterThan(11_900);
    expect(pathFormBytes(path)).toBeLessThanOrEqual(PCLOUD_PATH_FORM_BYTES);
    const h = harness();
    const p = h.provider;
    await p.mkdirs(dir);
    expect(h.calls("createfolderifnotexists").length).toBeGreaterThan(0);
    const temp = `${dir}/${TEMP}`;
    await put(p, temp, testBytes(20, 90));
    await p.move(temp, path);
    expect((await p.stat(path))?.size).toBe(20);
    expect((await p.list(dir)).entries.map((e) => e.path)).toEqual([path]);
    await p.delete(path);
    expect(await p.stat(path)).toBeNull();
    for (const m of ["createfolderifnotexists", "stat", "listfolder", "renamefile", "deletefile"]) expect(h.calls(m).length, m).toBeGreaterThan(0);
    expect(h.calls("uploadfile")).toHaveLength(1);
    // One byte more: path_too_long before any request.
    const n = h.seen.length;
    const over = `${dir}/${name}d`;
    for (const op of [() => p.stat(over), () => p.list(over), () => p.mkdirs(over), () => p.delete(over), () => put(p, `${over}/${TEMP}`, testBytes(1, 1))]) {
      const e = await failure(op());
      expect((e as Fatal).code).toBe("path_too_long");
    }
    expect(h.seen).toHaveLength(n);
  });

  it("a 404 HTML answer to stat and to listfolder (an unknown method, support): Fatal with the status, not retried, never NotFound", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    for (const [method, call] of [
      ["stat", () => h.provider.stat("t/a.bin")],
      ["listfolder", () => h.provider.list("t")],
    ] as const) {
      await h.fault({ pathPrefix: `/${method}:`, status: 404 });
      const before = h.calls(method).length;
      const e = await failure(call());
      expect(e, method).toBeInstanceOf(Fatal);
      expect(e, method).not.toBeInstanceOf(NotFound);
      expect((e as Fatal).status, method).toBe(404);
      expect(h.calls(method).length - before, method).toBe(1);
      // Its body was never read.
      expect(h.calls(method).at(-1)!.reads, method).toBe(0);
    }
  });

  it("a non-2xx is never success: result 0 under a 403 and a 404 is Fatal with the status; a 500 is retried and then Transient", async () => {
    const h = harness({ attempts: 2 });
    await h.seed("t/a.bin", testBytes(10, 1));
    for (const status of [403, 404]) {
      h.setAfter((res, req) => (new URL(req.url).pathname === "/stat" ? restatus(res, status) : res));
      const e = await failure(h.provider.stat("t/a.bin"));
      expect(e, String(status)).toBeInstanceOf(Fatal);
      expect((e as Fatal).status, String(status)).toBe(status);
    }
    h.setAfter(null);
    await h.fault({ pathPrefix: "/stat:", status: 500, count: 2 });
    const before = h.calls("stat").length;
    const e = await failure(h.provider.stat("t/a.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).status).toBe(500);
    expect(h.calls("stat").length - before).toBe(2);
  });

  it("an HTTP 200 answer that is not JSON is Transient and retried (an edge's page); then the call succeeds", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    let n = 0;
    h.setHook((req) => (new URL(req.url).pathname === "/stat" && n++ === 0 ? new Response("<html>edge</html>", { status: 200, headers: { "content-type": "text/html" } }) : null));
    expect((await h.provider.stat("t/a.bin"))?.size).toBe(10);
    expect(h.calls("stat")).toHaveLength(2);
  });

  it("a refused token (2094) then a reconnect's token in the store: the call goes again with it and succeeds; nothing is marked", async () => {
    const store = memoryTokenStore(await pcloudSet(TOKEN));
    const h = harness({ tokens: fixedAccessTokens(TOKEN, store) });
    await h.seed("t/a.bin", testBytes(10, 1));
    store.force(await pcloudSet(TOKEN_B));
    await h.fault({ pathPrefix: "/stat:", result: 2094 });
    expect((await h.provider.stat("t/a.bin"))?.size).toBe(10);
    expect(h.calls("stat").map((s) => s.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN_B}`]);
    expect(store.marks).toEqual([]);
  });

  it("two refusals: the reconnect error (connect-fatal, the remote marked once); with a fixed token and nothing newer, one refusal is enough", async () => {
    const store = memoryTokenStore(await pcloudSet(TOKEN));
    const h = harness({ tokens: fixedAccessTokens(TOKEN, store) });
    await h.seed("t/a.bin", testBytes(10, 1));
    store.force(await pcloudSet(TOKEN_B));
    await h.fault({ pathPrefix: "/stat:", result: 2095, count: 2 });
    const e = await failure(h.provider.stat("t/a.bin"));
    expect(isConnectFatal(e)).toBe(true);
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as Error).message).toBe(PCLOUD_AUTH_EXPIRED);
    expect(h.calls("stat")).toHaveLength(2);
    expect(store.marks.map((m) => m.why)).toEqual(["revoked"]);
    await expectClean(e, h);

    const store2 = memoryTokenStore(await pcloudSet(TOKEN));
    const h2 = harness({ tokens: fixedAccessTokens(TOKEN, store2) });
    await h2.seed("t/a.bin", testBytes(10, 1));
    await h2.fault({ pathPrefix: "/stat:", result: 2094 });
    const e2 = await failure(h2.provider.stat("t/a.bin"));
    expect(isConnectFatal(e2)).toBe(true);
    expect(h2.calls("stat")).toHaveLength(1);
  });

  it("with a token source that answers again, a second refusal is the AuthExpired itself, after two requests", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    await h.ctl("__revoke", { accessToken: TOKEN });
    const e = await failure(h.provider.stat("t/a.bin"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBe("r2095");
    expect(h.calls("stat")).toHaveLength(2);
    expect(h.tokens.rejected).toEqual([TOKEN, TOKEN]);
  });

  it("a hostile answer that also carries hosts and path (/__mutate): read, stat and list work, and no request goes anywhere but the API origin", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(1000, 2));
    await h.ctl("__mutate", { pathPrefix: "/stat:/t/", add: { hosts: ["evil.example", "c123.pcloud.com"], path: "/elsewhere/x.bin" } });
    await h.ctl("__mutate", { pathPrefix: "/listfolder:/t/", add: { hosts: ["evil.example"], path: "/elsewhere" } });
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), testBytes(1000, 2));
    expect((await h.provider.stat("t/a.bin"))?.path).toBe("t/a.bin");
    expect((await h.provider.list("t")).entries.map((e) => e.path)).toEqual(["t/a.bin"]);
    for (const s of h.seen) expect(s.url.hostname).toBe("api.pcloud.com");
  });
});

/** A pCloud remote's sealed set (R3): the token in both slots, an expiry ten years on. */
async function pcloudSet(token: string): Promise<StoredTokens> {
  return { accessToken: token, refreshToken: token, expiresAt: Date.now() + 10 * 365 * 86_400_000, origin: await tokenOrigin(token) };
}

// ------------------------------------------------------------------------------- listing

describe("list (R7, R8)", () => {
  it("a big folder in shuffled order: every entry once, whatever the order; sizes, mtimes and validators as stat answers them", async () => {
    const h = harness();
    const names: string[] = [];
    for (let i = 0; i < 120; i++) {
      const name = `f${String(i).padStart(3, "0")}.bin`;
      names.push(name);
      await h.seed(`big/${name}`, testBytes(i, i + 1), { modified: 1_700_000_000_000 + i * 1000 });
    }
    for (let i = 0; i < 6; i++) await h.folder(`big/d${i}`);
    const first = await h.provider.list("big");
    const second = await h.provider.list("big");
    expect(first.unsupported).toBeUndefined();
    const sorted = (p: typeof first) => [...p.entries].sort((a, b) => (a.path < b.path ? -1 : 1));
    expect(sorted(first)).toEqual(sorted(second));
    expect(first.entries).toHaveLength(126);
    expect(first.cursor).toBeUndefined();
    const items = new Map((await h.items("big")).map((it) => [it.path, it]));
    for (const [i, name] of names.entries()) {
      const e = first.entries.find((x) => x.path === `big/${name}`);
      expect(e, name).toEqual({ path: `big/${name}`, size: i, mtime: 1_700_000_000_000 + i * 1000, isDir: false, validator: `pc:${items.get(`/big/${name}`)!.hash}` });
    }
    for (let i = 0; i < 6; i++) expect(first.entries).toContainEqual({ path: `big/d${i}`, size: 0, mtime: null, isDir: true, validator: null });
    // The fake shuffles on every listing: the two answers came in another order (126 entries: a tie is not credible).
    expect(first.entries.map((e) => e.path)).not.toEqual(second.entries.map((e) => e.path));
    expect(h.calls("listfolder")).toHaveLength(2);
  });

  it("10.16: pCloud's own listing cap, PCLOUD_MAX_LISTING_BYTES, is at most MAX_LISTING_BYTES (shared with S3 and WebDAV) and is the default: an answer over it is Fatal folder_too_large in one request, its body cancelled, not read to its end", async () => {
    expect(PCLOUD_MAX_LISTING_BYTES).toBeLessThanOrEqual(MAX_LISTING_BYTES);
    // 10.16 round 2 (measured 2026-12-17; OQ-12): 8 MiB, two folders at once.
    expect(PCLOUD_MAX_LISTING_BYTES).toBe(8 * MiB);
    const h = harness();
    const piece = new Uint8Array(64 * KiB).fill(0x20);
    let made = 0;
    h.setHook((req) => {
      if (new URL(req.url).pathname !== "/listfolder") return null;
      // Spaces, piece by piece, four pieces past the cap; no Content-Length.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(c) {
            const left = PCLOUD_MAX_LISTING_BYTES + 4 * piece.length - made;
            if (left <= 0) {
              c.close();
              return;
            }
            const n = Math.min(piece.length, left);
            made += n;
            c.enqueue(piece.subarray(0, n));
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    });
    const e = await failure(h.provider.list("big"));
    expect((e as Fatal).code).toBe("folder_too_large");
    expect(h.calls("listfolder")).toHaveLength(1);
    // Read one piece past the cap at most, then cancelled.
    expect(made).toBeGreaterThan(PCLOUD_MAX_LISTING_BYTES);
    expect(made).toBeLessThanOrEqual(PCLOUD_MAX_LISTING_BYTES + 2 * piece.length);
  });

  it("10.16: an answer of exactly the cap (the seam) is listed; one byte more is Fatal folder_too_large, not retried, its body cancelled", async () => {
    const entry = (i: number) => `{"name":"f${String(i).padStart(5, "0")}.bin","isfolder":false,"size":1,"hash":${1e18 + i},"modified":1700000000}`;
    const answerOf = (n: number) => `{"result":0,"metadata":{"name":"x","isfolder":true,"contents":[${Array.from({ length: n }, (_, i) => entry(i)).join(",")}]}}`;
    const text = answerOf(30);
    const cap = new TextEncoder().encode(text).length;
    for (const [extra, ok] of [
      [0, true],
      [1, false],
    ] as const) {
      const h = harness({ maxListingBytes: cap });
      h.setHook((req) => {
        if (new URL(req.url).pathname !== "/listfolder") return null;
        return new Response(`${text}${" ".repeat(extra)}`, { status: 200, headers: { "content-type": "application/json" } });
      });
      if (ok) {
        expect((await h.provider.list("x")).entries).toHaveLength(30);
      } else {
        const e = await failure(h.provider.list("x"));
        expect((e as Fatal).code).toBe("folder_too_large");
        expect(h.calls("listfolder")).toHaveLength(1);
      }
    }
  });

  it("10.16: testConnection's folders-only listing of the root uses the same cap", async () => {
    const h = harness({ maxListingBytes: 200 });
    h.setHook((req) => {
      if (new URL(req.url).pathname !== "/listfolder") return null;
      return new Response(`{"result":0,"metadata":{"name":"/","isfolder":true,"contents":[]}}${" ".repeat(200)}`, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const r = await h.provider.testConnection();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("too large");
    expect(h.calls("listfolder")).toHaveLength(1);
  });

  it("a folder whose answer is over the listing limit (a small injected one) is Fatal folder_too_large, not retried", async () => {
    const h = harness({ maxListingBytes: 4000 });
    for (let i = 0; i < 40; i++) await h.seed(`many/file-with-a-long-name-${i}.bin`, testBytes(1, i));
    const e = await failure(h.provider.list("many"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("folder_too_large");
    expect(h.calls("listfolder")).toHaveLength(1);
  });

  it("a file and a folder of one name: both unsupported 'duplicate', neither picked", async () => {
    const h = harness();
    await h.folder("t/dup");
    await h.seed("t/dup", testBytes(5, 1));
    await h.seed("t/other.bin", testBytes(5, 2));
    const page = await h.provider.list("t");
    expect(page.entries.map((e) => e.path)).toEqual(["t/other.bin"]);
    expect([...(page.unsupported ?? [])].sort((a, b) => Number(a.isDir) - Number(b.isDir))).toEqual([
      { path: "t/dup", isDir: false, reason: "duplicate" },
      { path: "t/dup", isDir: true, reason: "duplicate" },
    ]);
  });

  it("a Crypto folder is unsupported 'native'; a share is an ordinary folder that lists", async () => {
    const h = harness();
    await h.folder("t/vault", { encrypted: true });
    await h.folder("t/shared", { share: { canread: true, canmodify: false, candelete: false, cancreate: false } });
    await h.seed("t/shared/in.bin", testBytes(7, 3));
    const page = await h.provider.list("t");
    expect(page.entries).toEqual([{ path: "t/shared", size: 0, mtime: null, isDir: true, validator: null }]);
    expect(page.unsupported).toEqual([{ path: "t/vault", isDir: true, reason: "native" }]);
    expect((await h.provider.list("t/shared")).entries.map((e) => [e.path, e.size])).toEqual([["t/shared/in.bin", 7]]);
  });

  it("an empty root lists empty with dir ''; a missing folder and a file's path are NotFound; a cursor is Fatal before any request", async () => {
    const h = harness();
    expect(await h.provider.list("")).toEqual({ entries: [] });
    expect(new URLSearchParams(h.calls("listfolder")[0]!.body).get("path")).toBe("/");
    expect(await failure(h.provider.list("nothere"))).toBeInstanceOf(NotFound);
    await h.seed("t/a.bin", testBytes(3, 1));
    expect(await failure(h.provider.list("t/a.bin"))).toBeInstanceOf(NotFound);
    expect(await failure(h.provider.list("t/missing/deeper"))).toBeInstanceOf(NotFound);
    const before = h.seen.length;
    expect(await failure(h.provider.list("t", "cursor"))).toBeInstanceOf(Fatal);
    expect(h.seen.length).toBe(before);
  });
});

// ------------------------------------------------------------------------------- stat

describe("stat (R9)", () => {
  it("a file, a folder, nothing (2055), a missing parent (2002) and a name a file and a folder share, each with exactly one request; the root with none", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(33, 1), { modified: 1_700_000_123_000 });
    await h.folder("t/d");
    await h.folder("t/dup");
    await h.seed("t/dup", testBytes(4, 2));
    const hash = (await h.items("t")).find((it) => it.path === "/t/a.bin")!.hash;
    const one = async <T>(fn: () => Promise<T>): Promise<T> => {
      const before = h.seen.length;
      const out = await fn();
      expect(h.seen.length - before).toBe(1);
      return out;
    };
    expect(await one(() => h.provider.stat("t/a.bin"))).toEqual({ path: "t/a.bin", size: 33, mtime: 1_700_000_123_000, isDir: false, validator: `pc:${hash}` });
    expect(await one(() => h.provider.stat("t/d"))).toEqual({ path: "t/d", size: 0, mtime: null, isDir: true, validator: null });
    expect(await one(() => h.provider.stat("t/nothing"))).toBeNull();
    expect(await one(() => h.provider.stat("t/no/such/file"))).toBeNull();
    expect(await one(() => h.provider.stat("t/dup"))).toMatchObject({ path: "t/dup", size: 4, isDir: false });
    const before = h.seen.length;
    expect(await h.provider.stat("")).toEqual({ path: "", size: 0, mtime: null, isDir: true, validator: null });
    expect(h.seen.length).toBe(before);
  });
});

// ------------------------------------------------------------------------------- reads

describe("read (R10): the calls", () => {
  it("a whole file in one call: two requests in all (stat, readfile), no second stat", async () => {
    const h = harness();
    const bytes = testBytes(70 * KiB, 5);
    await h.seed("t/a.bin", bytes);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
    expect(h.paths()).toEqual(["stat", "readfile"]);
    const [rf] = h.calls("readfile");
    const fileid = (await h.items("t")).find((it) => it.path === "/t/a.bin")!.id;
    expect(rf!.url.search).toBe(`?fileid=${fileid}&offset=0&count=${70 * KiB}`);
  });

  it("a whole file in several calls: GET, the query exactly fileid, offset, count, each offset where the last ended, no count above the seam, then the second stat", async () => {
    const { h, bytes, p } = await threeCalls();
    await expectSameBytes(await collect(await p.read("t/f.bin")), bytes);
    expect(h.paths()).toEqual(["stat", "readfile", "readfile", "readfile", "stat"]);
    expect(offsets(h)).toEqual([0, CALL, 2 * CALL]);
    expect(counts(h)).toEqual([CALL, CALL, CALL]);
    for (const s of h.calls("readfile")) expect(s.method).toBe("GET");
    expect(h.fake.maxReadsInFlight(TOKEN)).toBe(1);
  });

  it("a range inside one call (no second stat) and one across three calls", async () => {
    const { h, bytes, p } = await threeCalls();
    await expectSameBytes(await collect(await p.read("t/f.bin", { start: 1000, end: 50_000 })), bytes.slice(1000, 50_000));
    expect(h.paths()).toEqual(["stat", "readfile"]);
    expect(counts(h)).toEqual([49_000]);
    h.seen.length = 0;
    await expectSameBytes(await collect(await p.read("t/f.bin", { start: 50_000, end: 280_000 })), bytes.slice(50_000, 280_000));
    expect(h.paths()).toEqual(["stat", "readfile", "readfile", "readfile", "stat"]);
    expect(offsets(h)).toEqual([50_000, 50_000 + CALL, 50_000 + 2 * CALL]);
    expect(counts(h)).toEqual([CALL, CALL, 280_000 - 50_000 - 2 * CALL]);
  });

  it("a range that runs past the end: the last count stops at the size", async () => {
    const { h, bytes, p } = await threeCalls();
    await expectSameBytes(await collect(await p.read("t/f.bin", { start: 250_000, end: 10 * MiB })), bytes.slice(250_000));
    expect(counts(h)).toEqual([FILE_SIZE - 250_000]);
  });

  it("a range that starts at the size or beyond it, an empty range and an empty file: no readfile call, an empty stream", async () => {
    const { h, p } = await threeCalls();
    await h.seed("t/empty.bin", new Uint8Array(0));
    for (const [path, range] of [
      ["t/f.bin", { start: FILE_SIZE, end: FILE_SIZE + 10 }],
      ["t/f.bin", { start: FILE_SIZE + 5, end: FILE_SIZE + 500 }],
      ["t/f.bin", { start: 10, end: 10 }],
      ["t/empty.bin", undefined],
      ["t/empty.bin", { start: 0, end: 100 }],
    ] as const) {
      expect((await collect(await p.read(path, range))).length, `${path} ${JSON.stringify(range)}`).toBe(0);
    }
    expect(h.calls("readfile")).toHaveLength(0);
    expect(h.calls("stat")).toHaveLength(5);
    expect(await failure(p.read("t/f.bin", { start: 10, end: 5 }))).toBeInstanceOf(Fatal);
    expect(await failure(p.read("t/f.bin", { start: -1, end: 5 }))).toBeInstanceOf(Fatal);
  });

  it("with the real READ_CALL_BYTES, a file of 20 MiB comes in three calls of at most 8 MiB, byte for byte", async () => {
    const h = harness();
    const bytes = testBytes(20 * MiB, 77);
    await h.seed("t/big.bin", bytes);
    await expectSameBytes(await collect(await h.provider.read("t/big.bin")), bytes);
    expect(offsets(h)).toEqual([0, 8 * MiB, 16 * MiB]);
    expect(counts(h)).toEqual([8 * MiB, 8 * MiB, 4 * MiB]);
    expect(h.paths()).toEqual(["stat", "readfile", "readfile", "readfile", "stat"]);
  });

  it("ifMatch: the validator that matches reads; another is PreconditionFailed with no readfile call", async () => {
    const { h, bytes, p } = await threeCalls();
    const v = await validatorOf(p, "t/f.bin");
    await expectSameBytes(await collect(await p.read("t/f.bin", { start: 0, end: 10 }, { ifMatch: v })), bytes.slice(0, 10));
    h.seen.length = 0;
    expect(await failure(p.read("t/f.bin", undefined, { ifMatch: "pc:1" }))).toBeInstanceOf(PreconditionFailed);
    expect(await failure(p.read("t/f.bin", { start: 0, end: 0 }, { ifMatch: "pc:1" }))).toBeInstanceOf(PreconditionFailed);
    expect(h.calls("readfile")).toHaveLength(0);
  });

  it("a stat answer without hash, without size or without fileid is Fatal, and nothing is read", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    const base = { name: "a.bin", isfolder: false, fileid: "123", size: 10, hash: "4567", modified: 1 };
    for (const drop of ["hash", "size", "fileid"] as const) {
      const meta: Record<string, unknown> = { ...base };
      delete meta[drop];
      h.setHook((req) => (new URL(req.url).pathname === "/stat" ? json(200, { result: 0, metadata: meta }) : null));
      expect(await failure(h.provider.read("t/a.bin")), drop).toBeInstanceOf(Fatal);
    }
    // An id that is not decimal digits (the reader keeps it as the text "1.5") is not taken either.
    h.setHook((req) => (new URL(req.url).pathname === "/stat" ? json(200, { result: 0, metadata: { ...base, fileid: 1.5 } }) : null));
    expect(await failure(h.provider.read("t/a.bin"))).toBeInstanceOf(Fatal);
    expect(h.calls("readfile")).toHaveLength(0);
  });

  it("a missing path is NotFound after one request; a folder is Fatal; the file deleted between the stat and the first call is NotFound", async () => {
    const h = harness();
    expect(await failure(h.provider.read(`t/${SECRET_NAME}`))).toBeInstanceOf(NotFound);
    expect(h.seen).toHaveLength(1);
    await h.folder("t/d");
    expect(await failure(h.provider.read("t/d"))).toBeInstanceOf(Fatal);
    await h.seed(`t/${SECRET_NAME}`, testBytes(10, 1));
    let deleted = false;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === "/readfile" && !deleted) {
        deleted = true;
        await h.ctl("__delete", { path: `/t/${SECRET_NAME}` });
      }
      return null;
    });
    const e = await failure(h.provider.read(`t/${SECRET_NAME}`));
    expect(e).toBeInstanceOf(NotFound);
    await expectClean(e, h);
  });

  it("the file and the JSON file whose content is the text of a pCloud refusal, and the JSON file of 56 bytes, are read byte for byte", async () => {
    const h = harness();
    const enc = (s: string) => new TextEncoder().encode(s);
    for (const [name, text] of [
      ["lookalike.json", REFUSAL_LOOKALIKE],
      ["answered.json", REFUSAL_AS_ANSWERED],
      ["j56.json", JSON_56],
    ] as const) {
      await h.seed(`t/${name}`, enc(text));
      expect(new TextDecoder().decode(await collect(await h.provider.read(`t/${name}`))), name).toBe(text);
    }
    expect(enc(JSON_56).length).toBe(56);
  });

  it("noLength with the right bytes: read, and counted", async () => {
    const h = harness();
    const bytes = testBytes(5000, 9);
    await h.seed("t/a.bin", bytes);
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noLength: true });
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
  });

  it("a stream cancelled after the first call: the call in flight is aborted and no further call is made", async () => {
    // Bodies in pieces of 4 KiB: the first piece read leaves most of the first call's body unread.
    const { h, p } = await threeCalls({ rechunk: 4 * KiB });
    const reader = (await p.read("t/f.bin")).getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    expect(h.calls("readfile")).toHaveLength(1);
    expect(h.calls("stat")).toHaveLength(1);
    // Aborted in flight: its body was not read to its end (CALL bytes), it was let go.
    expect(h.calls("readfile")[0]!.pulled).toBeLessThan(CALL);
  });

  it("a stream cancelled while its last call's body ends makes no closing stat (Task 4 review M1)", async () => {
    const { h, p } = await threeCalls();
    // The last call's body hands over all its bytes, then its end waits until the read is cancelled.
    h.setAfter((res, req) => {
      const url = new URL(req.url);
      if (url.pathname !== "/readfile" || url.searchParams.get("offset") !== String(2 * CALL) || res.body === null) return res;
      const r = res.body.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(c) {
            const x = await r.read();
            if (x.done) {
              await new Promise<never>(() => {}); // only a cancel ends this body
              return;
            }
            c.enqueue(x.value);
          },
          cancel: (reason) => r.cancel(reason),
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: res.status, headers: res.headers });
    });
    const reader = (await p.read("t/f.bin")).getReader();
    let got = 0;
    // The fake sends a call's 100 KiB in pieces of 64 and 36 KiB: every piece but the last, which a
    // read of several calls withholds until the closing stat.
    while (got < FILE_SIZE - 36 * KiB) {
      const r = await reader.read();
      expect(r.done).toBe(false);
      got += r.value!.length;
    }
    expect(got).toBe(FILE_SIZE - 36 * KiB);
    let settled = false;
    const pending = reader.read().then((r) => {
      settled = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 5));
    // The pull is waiting for the last call's end: the race the cancel must win.
    expect(settled).toBe(false);
    await reader.cancel();
    await pending;
    await new Promise((r) => setTimeout(r, 5));
    expect(h.calls("readfile")).toHaveLength(3);
    expect(h.calls("stat")).toHaveLength(1);
  });

  it("maxReadsInFlight is 1 for one read and 4 for four reads at once", async () => {
    const h = harness();
    for (let i = 0; i < 4; i++) await h.seed(`t/f${i}.bin`, testBytes(50 * KiB, i));
    const streams = await Promise.all([0, 1, 2, 3].map((i) => h.provider.read(`t/f${i}.bin`)));
    for (const [i, s] of streams.entries()) await expectSameBytes(await collect(s), testBytes(50 * KiB, i));
    expect(h.fake.maxReadsInFlight(TOKEN)).toBe(4);
    const { h: h1, p } = await threeCalls();
    await collect(await p.read("t/f.bin"));
    expect(h1.fake.maxReadsInFlight(TOKEN)).toBe(1);
  });
});

describe("read (R10): a file that changes while it is read (point 7)", () => {
  /**
   * A read of the whole file (three calls), drained: it must error, never close, and withhold its
   * last piece (the consumer got fewer bytes than the range). `prefix`: what came is a prefix of
   * the first version (not so when the file was replaced in place: its later calls read the new bytes).
   */
  async function expectBroken(stream: ReadableStream<Uint8Array>, bytes: Uint8Array, cls: new (...a: never[]) => ProviderError, prefix = true) {
    const r = await readUntilEnd(stream);
    expect(r.closed).toBe(false);
    expect(r.error).toBeInstanceOf(cls);
    expect(r.data.length).toBeLessThan(FILE_SIZE);
    if (prefix) await expectSameBytes(r.data, bytes.slice(0, r.data.length));
    return r;
  }

  it("replaced in place after the first of three calls (/__replace): PreconditionFailed under ifMatch, Transient without; never closes cleanly", async () => {
    for (const withIfMatch of [true, false]) {
      const { h, bytes, p } = await threeCalls();
      const v = await validatorOf(p, "t/f.bin");
      await h.ctl("__replace", { path: "/t/f.bin", bytes: b64(testBytes(FILE_SIZE + 1000, 99)), afterReads: 1 });
      const stream = await p.read("t/f.bin", undefined, withIfMatch ? { ifMatch: v } : {});
      const r = await expectBroken(stream, bytes, withIfMatch ? PreconditionFailed : Transient, false);
      // The first call's bytes are the old version's; the calls after the replacement read the new one.
      expect(r.data.length).toBeGreaterThanOrEqual(CALL);
      if (!withIfMatch) expect((r.error as Transient).code).toBe("read_changed");
      // With ifMatch the read takes the note of the stat just made for its opening stat (10.6, R25);
      // the closing stat after the last call is always asked of pCloud (point 7).
      expect(h.paths()).toEqual(
        withIfMatch ? ["stat", "readfile", "readfile", "readfile", "stat"] : ["stat", "stat", "readfile", "readfile", "readfile", "stat"],
      );
    }
  });

  it("replaced through a rename after the first call (/__rename-over: 2009 at the second call): PreconditionFailed under ifMatch, Transient without", async () => {
    for (const withIfMatch of [true, false]) {
      const { h, bytes, p } = await threeCalls();
      const v = await validatorOf(p, "t/f.bin");
      await h.ctl("__rename-over", { path: "/t/f.bin", bytes: b64(testBytes(FILE_SIZE, 98)), afterReads: 1 });
      const stream = await p.read("t/f.bin", undefined, withIfMatch ? { ifMatch: v } : {});
      await expectBroken(stream, bytes, withIfMatch ? PreconditionFailed : Transient);
      expect(h.calls("readfile")).toHaveLength(2);
    }
  });

  it("replaced in place by one of the same size: caught by the second stat", async () => {
    const { h, bytes, p } = await threeCalls();
    await h.ctl("__replace", { path: "/t/f.bin", bytes: b64(testBytes(FILE_SIZE, 97)), afterReads: 2 });
    await expectBroken(await p.read("t/f.bin"), bytes, Transient, false);
    expect(h.paths()).toEqual(["stat", "readfile", "readfile", "readfile", "stat"]);
  });

  it("the closing stat answers 2055 (the file deleted after the last call): PreconditionFailed under ifMatch, Transient without", async () => {
    for (const withIfMatch of [true, false]) {
      const { h, bytes, p } = await threeCalls();
      const v = await validatorOf(p, "t/f.bin");
      // Counted from when the fault is armed. Without ifMatch the read's opening stat is the first and
      // its closing stat the second; with it the read takes the stat's note for its opening stat
      // (10.6, R25), so the closing stat, which always asks pCloud (point 7), is the first.
      await h.fault({ pathPrefix: "/stat:/t/f.bin/", result: 2055, nth: withIfMatch ? 1 : 2 });
      await expectBroken(await p.read("t/f.bin", undefined, withIfMatch ? { ifMatch: v } : {}), bytes, withIfMatch ? PreconditionFailed : Transient);
    }
  });

  it("the closing stat answers 2095 twice: the reconnect error (here the AuthExpired itself); the stream errors and withholds the last piece", async () => {
    const { h, bytes, p } = await threeCalls();
    await h.fault({ pathPrefix: "/stat:/t/f.bin/", result: 2095, nth: 2, count: 2 });
    await expectBroken(await p.read("t/f.bin"), bytes, AuthExpired);
    expect(h.tokens.rejected).toEqual([TOKEN, TOKEN]);
  });

  it("the closing stat answers 5000 on every try: Transient after the retries; the stream errors", async () => {
    const { h, bytes, p } = await threeCalls();
    await h.fault({ pathPrefix: "/stat:/t/f.bin/", result: 5000, nth: 2, count: 4 });
    const r = await expectBroken(await p.read("t/f.bin"), bytes, Transient);
    expect((r.error as Transient).code).toBe("r5000");
    expect(h.calls("stat")).toHaveLength(5);
  });
});

describe("read (R10): answers that are not bytes (point 5) and the retry rule (point 8)", () => {
  it("cut in the first call and in a later one: Transient read_cut, not asked again; the bytes passed on before it are a prefix of the file", async () => {
    for (const nth of [1, 2]) {
      const { h, bytes, p } = await threeCalls();
      await h.fault({ pathPrefix: "/readfile:/t/f.bin/", cut: 5000, nth });
      let r: { data: Uint8Array; error: unknown; closed: boolean };
      try {
        r = await readUntilEnd(await p.read("t/f.bin"));
      } catch (e) {
        r = { data: new Uint8Array(0), error: e, closed: false };
      }
      expect(r.closed, `nth ${nth}`).toBe(false);
      expect(r.error, `nth ${nth}`).toBeInstanceOf(Transient);
      expect((r.error as Transient).code).toBe("read_cut");
      await expectSameBytes(r.data, bytes.slice(0, r.data.length));
      expect(h.calls("readfile"), `nth ${nth}`).toHaveLength(nth);
    }
  });

  it("short at the first call and at a later one: Transient read_short, one readfile request for that offset, the body never pulled", async () => {
    for (const nth of [1, 2]) {
      const { h, p } = await threeCalls();
      await h.fault({ pathPrefix: "/readfile:/t/f.bin/", short: 500, nth });
      const e = nth === 1 ? await failure(p.read("t/f.bin")) : (await readUntilEnd(await p.read("t/f.bin"))).error;
      expect(e, `nth ${nth}`).toBeInstanceOf(Transient);
      expect((e as Transient).code).toBe("read_short");
      expect(offsets(h), `nth ${nth}`).toEqual(nth === 1 ? [0] : [0, CALL]);
      expect(h.calls("readfile").at(-1)!.reads).toBe(0);
    }
  });

  it("long with a matching Content-Length: Fatal read_length, the body never pulled; without one: Fatal read_length at the first byte too many, none of it passed on", async () => {
    const h = harness();
    const bytes = testBytes(3000, 4);
    await h.seed("t/a.bin", bytes);
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", long: 10 });
    const e = await failure(h.provider.read("t/a.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("read_length");
    expect(h.calls("readfile")[0]!.reads).toBe(0);
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", long: 10, length: "none" });
    const r = await readUntilEnd(await h.provider.read("t/a.bin"));
    expect(r.closed).toBe(false);
    expect((r.error as Fatal).code).toBe("read_length");
    expect(r.data.length).toBeLessThanOrEqual(bytes.length);
    await expectSameBytes(r.data, bytes.slice(0, r.data.length));
  });

  it("asType text/html: Transient read_type, not asked again, the body never pulled; asType application/json: read_type, at most 64 KiB read, none passed on", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", asType: "text/html" });
    const e = await failure(h.provider.read("t/a.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("read_type");
    expect(h.calls("readfile")).toHaveLength(1);
    expect(h.calls("readfile")[0]!.reads).toBe(0);
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", asType: "application/json" });
    const e2 = await failure(h.provider.read("t/a.bin"));
    expect((e2 as Transient).code).toBe("read_type");
    expect(h.calls("readfile")).toHaveLength(2);
    expect(h.calls("readfile")[1]!.pulled).toBeLessThanOrEqual(READFILE_REFUSAL_BYTES);
  });

  it("encoding gzip with the right bytes: read_type, never a clean stream", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", encoding: "gzip" });
    const e = await failure(h.provider.read("t/a.bin"));
    expect((e as Transient).code).toBe("read_type");
    expect(h.calls("readfile")[0]!.reads).toBe(0);
  });

  it("the refusal rule, row by row: noXError 2009 is NotFound at the first call and a moved file at a later one", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noXError: 2009 });
    expect(await failure(h.provider.read("t/a.bin"))).toBeInstanceOf(NotFound);
    for (const withIfMatch of [true, false]) {
      const { h: h3, bytes, p } = await threeCalls();
      const v = await validatorOf(p, "t/f.bin");
      await h3.fault({ pathPrefix: "/readfile:/t/f.bin/", noXError: 2009, nth: 2 });
      const r = await readUntilEnd(await p.read("t/f.bin", undefined, withIfMatch ? { ifMatch: v } : {}));
      expect(r.error).toBeInstanceOf(withIfMatch ? PreconditionFailed : Transient);
      await expectSameBytes(r.data, bytes.slice(0, r.data.length));
    }
  });

  it("noXError 5000 and 4000 are asked again and the read is clean; noXError 1011 is Fatal r1011", async () => {
    for (const code of [5000, 4000]) {
      const { h, bytes, p } = await threeCalls();
      await h.fault({ pathPrefix: "/readfile:/t/f.bin/", noXError: code, nth: 2 });
      await expectSameBytes(await collect(await p.read("t/f.bin")), bytes);
      expect(offsets(h), String(code)).toEqual([0, CALL, CALL, 2 * CALL]);
    }
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noXError: 1011 });
    const e = await failure(h.provider.read("t/a.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("r1011");
    expect(h.calls("readfile")).toHaveLength(1);
  });

  it("noXError 2094 and 2095: Transient read_type, the token not rejected, not asked again inside the adapter", async () => {
    for (const code of [2094, 2095, 1000, 2000]) {
      const h = harness();
      await h.seed("t/a.bin", testBytes(3000, 4));
      await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noXError: code });
      const e = await failure(h.provider.read("t/a.bin"));
      expect(e, String(code)).toBeInstanceOf(Transient);
      expect((e as Transient).code, String(code)).toBe("read_type");
      expect(h.tokens.rejected, String(code)).toEqual([]);
      expect(h.calls("readfile"), String(code)).toHaveLength(1);
      // The fake's token is still the one in use.
      for (const s of h.seen) expect(s.auth).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("xErrorOnBytes 2009: a refusal (the header makes it a candidate, the body's result agrees): NotFound at the first call", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", xErrorOnBytes: 2009 });
    expect(await failure(h.provider.read("t/a.bin"))).toBeInstanceOf(NotFound);
  });

  it("an X-Error that names another code than the body's result, and an X-Error over the file's own bytes: Transient read_type each", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    const onReadfile = (add: Record<string, string>) =>
      h.setAfter((res, req) => (new URL(req.url).pathname === "/readfile" ? restatus(res, res.status, add) : res));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noXError: 2009 });
    onReadfile({ "x-error": "5000" });
    expect(((await failure(h.provider.read("t/a.bin"))) as Transient).code).toBe("read_type");
    onReadfile({ "x-error": "2009" });
    expect(((await failure(h.provider.read("t/a.bin"))) as Transient).code).toBe("read_type");
    onReadfile({ "x-error": "abc" });
    expect(((await failure(h.provider.read("t/a.bin"))) as Transient).code).toBe("read_type");
    expect(h.tokens.rejected).toEqual([]);
  });

  it("an HTTP 200 application/json answer whose result is 0 (a file holding JSON_56), one whose body is not an object, and one without result: read_type, never bytes", async () => {
    const h = harness();
    await h.seed("t/j56.json", new TextEncoder().encode(JSON_56));
    await h.fault({ pathPrefix: "/readfile:/t/j56.json/", asType: "application/json" });
    expect(((await failure(h.provider.read("t/j56.json"))) as Transient).code).toBe("read_type");
    for (const body of ["[1, 2, 3]", '{"error": "x"}', '"text"', "null", '{"result": "2009"}', '{"result": 2009.5}']) {
      h.setHook((req) => (new URL(req.url).pathname === "/readfile" ? new Response(body, { status: 200, headers: { "content-type": "application/json" } }) : null));
      const e = await failure(h.provider.read("t/j56.json"));
      expect((e as Transient).code, body).toBe("read_type");
    }
  });

  it("bigRefusal: Transient read_type, and at most 64 KiB (and one piece) were read", async () => {
    const h = harness({ rechunk: 4 * KiB });
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", bigRefusal: 2009 });
    const e = await failure(h.provider.read("t/a.bin"));
    expect((e as Transient).code).toBe("read_type");
    expect(h.calls("readfile")).toHaveLength(1);
    expect(h.calls("readfile")[0]!.pulled).toBeLessThanOrEqual(READFILE_REFUSAL_BYTES + 4 * KiB);
  });

  it("a 404 over a JSON body that says 2009, without X-Error: Fatal read_status_404, no status field, the body never pulled", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", noXError: 2009 });
    h.setAfter((res, req) => (new URL(req.url).pathname === "/readfile" ? restatus(res, 404) : res));
    const e = await failure(h.provider.read("t/a.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).not.toBeInstanceOf(NotFound);
    expect((e as Fatal).code).toBe("read_status_404");
    expect((e as Fatal).status).toBeNull();
    expect(h.calls("readfile")[0]!.reads).toBe(0);
  });

  it("an HTTP 500 and a 429 without X-Error at the second call: asked again by the status alone; the read is clean", async () => {
    for (const status of [500, 429, 503, 408]) {
      const { h, bytes, p } = await threeCalls();
      await h.fault({ pathPrefix: "/readfile:/t/f.bin/", status, nth: 2 });
      await expectSameBytes(await collect(await p.read("t/f.bin")), bytes);
      expect(offsets(h), String(status)).toEqual([0, CALL, CALL, 2 * CALL]);
    }
  });

  it("the default verdict: a 404, 403, 401, 416 and 206 without X-Error, at the first call and at a later one, are Fatal read_status_<n> without a status field", async () => {
    for (const status of [404, 403, 401, 416, 206]) {
      for (const nth of [1, 2]) {
        const label = `${status} at call ${nth}`;
        const { h, bytes, p } = await threeCalls();
        if (status === 206) {
          // The fake has no fault for a 206 typed application/octet-stream: its own answer, rewritten.
          let n = 0;
          h.setAfter((res, req) => (new URL(req.url).pathname === "/readfile" && ++n === nth ? restatus(res, 206) : res));
        } else {
          await h.fault({ pathPrefix: "/readfile:/t/f.bin/", status, nth });
        }
        let e: unknown;
        let data: Uint8Array = new Uint8Array(0);
        if (nth === 1) {
          e = await failure(p.read("t/f.bin"));
        } else {
          const r = await readUntilEnd(await p.read("t/f.bin"));
          expect(r.closed, label).toBe(false);
          e = r.error;
          data = r.data;
        }
        expect(e, label).toBeInstanceOf(Fatal);
        expect(e, label).not.toBeInstanceOf(NotFound);
        expect((e as Fatal).code, label).toBe(`read_status_${status}`);
        expect((e as Fatal).status, label).toBeNull();
        expect((e as Error).message, label).toContain(String(status));
        // One readfile request for that offset, never asked again; the token not rejected; the body never pulled.
        expect(offsets(h), label).toEqual(nth === 1 ? [0] : [0, CALL]);
        expect(h.tokens.rejected, label).toEqual([]);
        expect(h.calls("readfile").at(-1)!.reads, label).toBe(0);
        await expectSameBytes(data, bytes.slice(0, data.length));
        await expectClean(e, h);
      }
    }
  });

  it("a 302 is Fatal by R6's own row (with its status) and its Location is not followed", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(3000, 4));
    await h.fault({ pathPrefix: "/readfile:/t/a.bin/", status: 302 });
    h.setAfter((res, req) => (new URL(req.url).pathname === "/readfile" ? restatus(res, res.status, { location: "https://evil.example/x" }) : res));
    const e = await failure(h.provider.read("t/a.bin"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).status).toBe(302);
    expect(h.calls("readfile")).toHaveLength(1);
    for (const s of h.seen) expect(s.url.hostname).toBe("api.pcloud.com");
  });

  it("a 5000 and a 4000 with X-Error at the second call before any of its bytes: asked again, the read is clean, each byte once", async () => {
    for (const result of [5000, 4000, 2041]) {
      const { h, bytes, p } = await threeCalls();
      await h.fault({ pathPrefix: "/readfile:/t/f.bin/", result, nth: 2 });
      await expectSameBytes(await collect(await p.read("t/f.bin")), bytes);
      expect(offsets(h), String(result)).toEqual([0, CALL, CALL, 2 * CALL]);
    }
  });

  it("1011 and 1009 forced by the fake: Fatal r1011 and r1009, not retried", async () => {
    for (const result of [1011, 1009]) {
      const h = harness();
      await h.seed("t/a.bin", testBytes(3000, 4));
      await h.fault({ pathPrefix: "/readfile:/t/a.bin/", result });
      const e = await failure(h.provider.read("t/a.bin"));
      expect(e, String(result)).toBeInstanceOf(Fatal);
      expect((e as Fatal).code).toBe(`r${result}`);
      expect(h.calls("readfile")).toHaveLength(1);
    }
  });

  it("2094 at the first call, then a reconnect's token: the read is clean; 2095 twice: the reconnect error", async () => {
    const store = memoryTokenStore(await pcloudSet(TOKEN));
    const { h, bytes, p } = await threeCalls({ tokens: fixedAccessTokens(TOKEN, store) });
    store.force(await pcloudSet(TOKEN_B));
    await h.fault({ pathPrefix: "/readfile:/t/f.bin/", result: 2094 });
    await expectSameBytes(await collect(await p.read("t/f.bin")), bytes);
    expect(h.calls("readfile").map((s) => s.auth)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`, `Bearer ${TOKEN_B}`]);
    expect(offsets(h)).toEqual([0, 0, CALL, 2 * CALL]);
    expect(store.marks).toEqual([]);

    const store2 = memoryTokenStore(await pcloudSet(TOKEN));
    const { h: h2, p: p2 } = await threeCalls({ tokens: fixedAccessTokens(TOKEN, store2) });
    store2.force(await pcloudSet(TOKEN_B));
    await h2.fault({ pathPrefix: "/readfile:/t/f.bin/", result: 2095, count: 2 });
    const e = await failure(p2.read("t/f.bin"));
    expect(isConnectFatal(e)).toBe(true);
    expect((e as Error).message).toBe(PCLOUD_AUTH_EXPIRED);
    expect(h2.calls("readfile")).toHaveLength(2);
    expect(store2.marks.map((m) => m.why)).toEqual(["revoked"]);
  });

  it("no error of a failing read holds a path, a name, an id, a hash or the token", async () => {
    const h = harness({ readCallBytes: CALL });
    await h.seed(`t/${SECRET_NAME}`, testBytes(FILE_SIZE, 3));
    const errors: unknown[] = [];
    for (const spec of [{ short: 10 }, { cut: 10 }, { noXError: 2009, nth: 2 }, { status: 404 }, { asType: "text/html" }, { result: 1011 }]) {
      await h.fault({ pathPrefix: `/readfile:/t/${SECRET_NAME}/`, ...spec });
      try {
        errors.push((await readUntilEnd(await h.provider.read(`t/${SECRET_NAME}`))).error);
      } catch (e) {
        errors.push(e);
      }
    }
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      await expectClean(e, h);
    }
  });
});

// ------------------------------------------------------------------------------- testConnection

describe("testConnection (R19) and checkAccess", () => {
  it("userinfo's userid must be the config's, then the root is listed with nofiles=1; checkAccess is userinfo alone", async () => {
    const h = harness();
    expect(await h.provider.testConnection()).toEqual({ ok: true });
    expect(h.paths()).toEqual(["userinfo", "listfolder"]);
    const list = new URLSearchParams(h.calls("listfolder")[0]!.body);
    expect(list.get("path")).toBe("/");
    expect(list.get("nofiles")).toBe("1");
    h.seen.length = 0;
    await h.provider.checkAccess();
    expect(h.paths()).toEqual(["userinfo"]);
  });

  it("another account: ok false, no listing; a refused token: ok false with the reconnect advice", async () => {
    const h = harness();
    const other = h.make({ cfg: { userId: "10000000000000099999" } });
    const r = await other.testConnection();
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toContain("another account");
    expect(h.calls("listfolder")).toHaveLength(0);
    await h.ctl("__revoke", { accessToken: TOKEN });
    const revoked = await h.provider.testConnection();
    expect(revoked.ok).toBe(false);
    expect(JSON.stringify(revoked)).toContain("reconnect");
    expect(JSON.stringify(revoked)).not.toContain(TOKEN);
    expect(await failure(h.provider.checkAccess())).toBeInstanceOf(AuthExpired);
  });
});

// ------------------------------------------------------------------------------- regions

describe("both regions (R1)", () => {
  it("an EU remote sends every request to eapi.pcloud.com only: stat, list, read and the connection test", async () => {
    const h = harness({ region: "eu", readCallBytes: CALL });
    const bytes = testBytes(FILE_SIZE, 6);
    await h.seed("t/f.bin", bytes);
    expect(await h.provider.testConnection()).toEqual({ ok: true });
    expect((await h.provider.stat("t/f.bin"))?.size).toBe(FILE_SIZE);
    expect((await h.provider.list("t")).entries).toHaveLength(1);
    await expectSameBytes(await collect(await h.provider.read("t/f.bin")), bytes);
    for (const s of h.seen) expect(s.url.hostname).toBe("eapi.pcloud.com");
  });

  it("a US remote whose account is in the EU is refused (2094 at the other host): the reconnect advice, nothing read", async () => {
    const h = harness({ region: "eu" });
    await h.seed("t/a.bin", testBytes(10, 1));
    // The provider is built for "us" against the EU fake: its requests go to api.pcloud.com.
    const us = createPcloudProvider(config("us"), {
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => h.fake.handle(new Request(input, init))) as typeof fetch,
      tokens: staticTokens(TOKEN),
      retry: { sleep: async () => {} },
    });
    const e = await failure(us.stat("t/a.bin"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBe("r2094");
  });
});

// ------------------------------------------------------------------------------- Task 5: folders, writes, move, copy, delete

/** A name the engine's `tempPathFor` makes (`isTempName`). */
const TEMP = ".ecs-tmp-0123abcd-0123456789abcdef";

async function put(p: Provider, path: string, bytes: Uint8Array): Promise<void> {
  await p.write(path, streamOf(bytes), bytes.length);
}

/** The methods requested since `from` (an index into `h.seen`). */
const since = (h: Harness, from: number) => h.seen.slice(from).map((s) => s.url.pathname.slice(1));

/** The decoded form of a recorded POST. */
const formOfSeen = (s: Seen) => new URLSearchParams(s.body);

/** The fake's items under `/<prefix>/` whose name is a temp name. */
async function temps(h: Harness, prefix = "t"): Promise<string[]> {
  return (await h.dump(prefix)).items.filter((it) => isTempName(it.path.slice(it.path.lastIndexOf("/") + 1))).map((it) => it.path);
}

/** A folder path of about 2,930 bytes under t/<tag>: alone it fits a form, two such paths do not (revision 7.1). */
/** A folder of about 2,900 bytes of two-byte letters (29 folders of 50): about 8,800 bytes as sent, so two such paths do not fit one form. */
const wideDir = (tag: string) => `t/${tag}/${Array.from({ length: 29 }, () => "é".repeat(50)).join("/")}`;

describe("folders (R13): folderIdOf and mkdirs", () => {
  it("mkdirs makes the missing parents (2002: the parent first, then once more), a stat after each folder made; again: no request; another instance: one request", async () => {
    const h = harness();
    await h.provider.mkdirs("t/a/b");
    expect(h.paths()).toEqual([
      "createfolderifnotexists",
      "createfolderifnotexists",
      "createfolderifnotexists",
      "stat",
      "createfolderifnotexists",
      "stat",
      "createfolderifnotexists",
      "stat",
    ]);
    expect(h.calls("createfolderifnotexists").map((s) => formOfSeen(s).get("path"))).toEqual(["/t/a/b", "/t/a", "/t", "/t/a", "/t/a/b"]);
    expect((await h.dump("t")).items.filter((i) => i.kind === "folder").map((i) => i.path).sort()).toEqual(["/t", "/t/a", "/t/a/b"]);
    const n = h.seen.length;
    await h.provider.mkdirs("t/a/b");
    await h.provider.mkdirs("t/a");
    await h.provider.mkdirs("");
    expect(h.seen).toHaveLength(n);
    // A folder that is there: created false, so no stat.
    await h.make().mkdirs("t/a/b");
    expect(since(h, n)).toEqual(["createfolderifnotexists"]);
  });

  it("concurrent mkdirs of one folder share one request and one stat", async () => {
    const h = harness();
    await h.folder("t");
    await Promise.all([h.provider.mkdirs("t/d"), h.provider.mkdirs("t/d"), h.provider.mkdirs("t/d")]);
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat"]);
  });

  it("a first mkdirs that fails and a second that then works: the rejection was not cached", async () => {
    const h = harness();
    await h.folder("t");
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/d/", result: 2003 });
    const e = await failure(h.provider.mkdirs("t/d"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("access_denied");
    await h.provider.mkdirs("t/d");
    expect(h.calls("createfolderifnotexists")).toHaveLength(2);
  });

  it("a write of x/y where a file x exists: Fatal not_a_folder, no folder x left, exactly two extra calls (stat, deletefolder), no upload", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 1));
    const e = await failure(put(h.provider, "t/x/y.bin", testBytes(3, 2)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_folder");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "deletefolder"]);
    const { items } = await h.dump("t");
    expect(items.map((i) => [i.path, i.kind])).toEqual([
      ["/t", "folder"],
      ["/t/x", "file"],
    ]);
    await expectClean(e, h);
  });

  it("two concurrent writes under x/: both fail not_a_folder on one shared lookup, and the fake holds no folder x", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 1));
    const results = await Promise.allSettled([put(h.provider, "t/x/a.bin", testBytes(3, 2)), put(h.provider, "t/x/b.bin", testBytes(3, 3))]);
    for (const r of results) {
      expect(r.status).toBe("rejected");
      expect(((r as PromiseRejectedResult).reason as Fatal).code).toBe("not_a_folder");
    }
    expect(h.calls("createfolderifnotexists")).toHaveLength(1);
    expect(h.calls("uploadfile")).toHaveLength(0);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind)).toEqual(["file"]);
  });

  it("the same with a deletefolder the fake refuses: still not_a_folder", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 1));
    await h.fault({ pathPrefix: "/deletefolder:/t/x/", result: 2003 });
    const e = await failure(put(h.provider, "t/x/y.bin", testBytes(3, 2)));
    expect((e as Fatal).code).toBe("not_a_folder");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "deletefolder"]);
  });

  it("a write that makes a folder with no file of its name makes one extra call (stat); a second write under it makes none (each write onto a final name has its own stat of that name, R7)", async () => {
    const h = harness();
    await h.folder("t");
    await put(h.provider, "t/d/a.bin", testBytes(3, 1));
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "stat", "uploadfile", "renamefile"]);
    const n = h.seen.length;
    await put(h.provider, "t/d/b.bin", testBytes(3, 2));
    expect(since(h, n)).toEqual(["stat", "uploadfile", "renamefile"]);
  });

  it("a folder deleted after its id was cached: the write fails Transient folder_gone (the body is spent), the id is evicted, and the next write lands with one more createfolderifnotexists", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/d");
    await h.ctl("__delete", { path: "/t/d", kind: "folder" });
    const n = h.seen.length;
    const e = await failure(put(h.provider, "t/d/a.bin", testBytes(3, 1)));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("folder_gone");
    expect(since(h, n)).toEqual(["stat", "uploadfile"]);
    const m = h.seen.length;
    await put(h.provider, "t/d/a.bin", testBytes(3, 1));
    expect(since(h, m)).toEqual(["createfolderifnotexists", "stat", "stat", "uploadfile", "renamefile"]);
    await expectSameBytes(await collect(await h.provider.read("t/d/a.bin")), testBytes(3, 1));
    expect(await temps(h)).toEqual([]);
  });
});

describe("write (R11): only ever under a temp name", () => {
  it("a write to an engine temp name is one PUT: folderid, filename, nopartial in the query, the Content-Length, the token in the header", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(10, 1);
    await put(h.provider, `t/${TEMP}`, bytes);
    expect(h.paths()).toEqual(["createfolderifnotexists", "uploadfile"]);
    const [up] = h.calls("uploadfile");
    expect(up!.method).toBe("PUT");
    expect(up!.url.searchParams.get("filename")).toBe(TEMP);
    expect(up!.url.searchParams.get("nopartial")).toBe("1");
    expect(up!.contentLength).toBe("10");
    expect(up!.auth).toBe(`Bearer ${TOKEN}`);
    await expectSameBytes(await collect(await h.provider.read(`t/${TEMP}`)), bytes);
  });

  it("a write to any other name: a stat of the name (no folder there, R7), a PUT under the adapter's own temp name, then a rename by ids onto the path; no temp name is left", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(1000, 2);
    await put(h.provider, "t/a.bin", bytes);
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile", "renamefile"]);
    const filename = h.calls("uploadfile")[0]!.url.searchParams.get("filename") ?? "";
    expect(isTempName(filename)).toBe(true);
    expect(filename.endsWith(`-${(await sha256(new TextEncoder().encode("t/a.bin"))).slice(0, 16)}`)).toBe(true);
    const form = formOfSeen(h.calls("renamefile")[0]!);
    expect([...form.keys()].sort()).toEqual(["fileid", "timeformat", "tofolderid", "toname"]);
    expect(form.get("toname")).toBe("a.bin");
    expect(await temps(h)).toEqual([]);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
  });

  it("replace: the new bytes at the path, the old ones in the fake's trash; the same bytes twice", async () => {
    const h = harness();
    const old = testBytes(100, 3);
    const next = testBytes(50, 4);
    await h.seed("t/a.bin", old);
    await put(h.provider, "t/a.bin", next);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), next);
    const { trash } = await h.dump("t");
    expect(trash.some((x) => x.path === "/t/a.bin" && x.size === 100)).toBe(true);
    await put(h.provider, "t/a.bin", next);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), next);
    expect((await h.provider.stat("t/a.bin"))?.size).toBe(50);
    expect(await temps(h)).toEqual([]);
  });

  it("a 0-byte file: the PUT carries Content-Length: 0, to a temp name and to any other name", async () => {
    const h = harness();
    await h.folder("t");
    await put(h.provider, "t/empty.bin", new Uint8Array(0));
    await put(h.provider, `t/${TEMP}`, new Uint8Array(0));
    expect(h.calls("uploadfile").map((s) => s.contentLength)).toEqual(["0", "0"]);
    expect((await h.provider.stat("t/empty.bin"))?.size).toBe(0);
    expect((await h.provider.stat(`t/${TEMP}`))?.size).toBe(0);
  });

  it("a file of exactly the request cap (a small injected one) lands; one byte more is refused before any request (the fake's 413 never seen)", async () => {
    const CAP = 1000;
    const h = harness({ maxRequestBody: CAP, fake: { maxBody: CAP } });
    await h.folder("t");
    await put(h.provider, "t/cap.bin", testBytes(CAP, 5));
    expect((await h.provider.stat("t/cap.bin"))?.size).toBe(CAP);
    const n = h.seen.length;
    const e = await failure(put(h.provider, "t/over.bin", testBytes(CAP + 1, 6)));
    expect(e).toBeInstanceOf(Fatal);
    expect(h.seen).toHaveLength(n);
    expect(h.seen.every((s) => s.status !== 413)).toBe(true);
    expect(() => harness().make({ deps: { maxRequestBody: MAX_REQUEST_BODY + 1 } })).toThrow(Fatal);
  });

  it("a body whose stream ends early: Fatal SIZE_CHANGED, and no temp name is left", async () => {
    const h = harness();
    await h.folder("t");
    const e = await failure(h.provider.write("t/a.bin", streamOf(testBytes(5, 7)), 10));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe(SIZE_CHANGED);
    expect(await temps(h)).toEqual([]);
    expect(await h.provider.stat("t/a.bin")).toBeNull();
  });

  it("an existing file whose replacement breaks after a part arrived (kept): the old file is whole and unchanged, and no temp name is left", async () => {
    const h = harness();
    const old = testBytes(300, 8);
    await h.seed("t/a.bin", old);
    await h.fault({ method: "PUT", pathPrefix: "/uploadfile:/t/", kept: 4 });
    const e = await failure(put(h.provider, "t/a.bin", testBytes(200, 9)));
    expect(e).toBeInstanceOf(Transient);
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile", "deletefile"]);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), old);
    expect(await temps(h)).toEqual([]);
    await expectClean(e, h);
  });

  it("the same with a rename that fails: the old file is whole and unchanged, and the temp is deleted", async () => {
    const h = harness();
    const old = testBytes(300, 10);
    await h.seed("t/a.bin", old);
    await h.fault({ pathPrefix: "/renamefile:/t/", result: 5000, count: 10 });
    const e = await failure(put(h.provider, "t/a.bin", testBytes(200, 11)));
    expect(e).toBeInstanceOf(Transient);
    expect(h.calls("renamefile")).toHaveLength(4);
    expect(h.paths().at(-1)).toBe("deletefile");
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), old);
    expect(await temps(h)).toEqual([]);
  });

  it("an answer whose size is smaller than was sent: Fatal size_differs, the uploaded file deleted, nothing at the path", async () => {
    const h = harness();
    await h.folder("t");
    h.setAfter(async (res, req) => {
      if (new URL(req.url).pathname !== "/uploadfile") return res;
      const text = (await res.text()).replace(/"size": (\d+)/, (_, n: string) => `"size": ${Number(n) - 1}`);
      return new Response(text, { status: res.status, headers: res.headers });
    });
    const e = await failure(put(h.provider, "t/a.bin", testBytes(20, 12)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("size_differs");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile", "deletefile"]);
    expect(formOfSeen(h.calls("deletefile")[0]!).has("fileid")).toBe(true);
    h.setAfter(null);
    expect(await temps(h)).toEqual([]);
    expect(await h.provider.stat("t/a.bin")).toBeNull();
    // An engine temp name too: the uploaded name is deleted.
    h.setAfter(async (res, req) => {
      if (new URL(req.url).pathname !== "/uploadfile") return res;
      const text = (await res.text()).replace(/"size": (\d+)/, (_, n: string) => `"size": ${Number(n) - 1}`);
      return new Response(text, { status: res.status, headers: res.headers });
    });
    expect(((await failure(put(h.provider, `t/${TEMP}`, testBytes(20, 12)))) as Fatal).code).toBe("size_differs");
    h.setAfter(null);
    expect(await temps(h)).toEqual([]);
  });

  it("a write under folders that do not exist lands", async () => {
    const h = harness();
    const bytes = testBytes(77, 13);
    await put(h.provider, "t/a/b/c.bin", bytes);
    await expectSameBytes(await collect(await h.provider.read("t/a/b/c.bin")), bytes);
    expect(await temps(h)).toEqual([]);
  });

  it("quota (2008): Fatal quota, one upload, nothing left", async () => {
    const h = harness({ fake: { quotaBytes: 5 } });
    await h.folder("t");
    const e = await failure(put(h.provider, "t/a.bin", testBytes(10, 14)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("quota");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile"]);
    expect((await h.dump("t")).items.filter((i) => i.kind === "file")).toEqual([]);
  });

  it("a refused name (2001 from a fake with a small maxNameBytes): Fatal name_refused at the rename, the temp deleted", async () => {
    const h = harness({ fake: { maxNameBytes: 40 } });
    await h.folder("t");
    const e = await failure(put(h.provider, `t/${"n".repeat(50)}.bin`, testBytes(10, 15)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("name_refused");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile", "renamefile", "deletefile"]);
    expect((await h.dump("t")).items.filter((i) => i.kind === "file")).toEqual([]);
  });

  it("a share that refuses writes: Fatal access_denied at the upload, not retried, nothing left", async () => {
    const h = harness();
    await h.folder("t/share", { share: { canread: true, canmodify: false, candelete: false, cancreate: false } });
    const e = await failure(put(h.provider, "t/share/a.bin", testBytes(10, 16)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("access_denied");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "uploadfile"]);
    expect(h.sleeps).toEqual([]);
  });

  it("a 4000 at the rename, then success: waited out and asked again; a 4000 at the upload: RateLimited, the body not sent again", async () => {
    const h = harness();
    await h.folder("t");
    await h.fault({ pathPrefix: "/renamefile:/t/", result: 4000 });
    await put(h.provider, "t/a.bin", testBytes(10, 17));
    expect(h.calls("renamefile")).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
    await h.fault({ method: "PUT", pathPrefix: "/uploadfile:/t/", result: 4000 });
    const e = await failure(put(h.provider, "t/b.bin", testBytes(10, 18)));
    expect(e).toBeInstanceOf(RateLimited);
    expect(h.calls("uploadfile")).toHaveLength(2);
    // A retryable result on the adapter's own temp deletes that temp, by its path (review m4).
    expect(h.paths().at(-1)).toBe("deletefile");
    expect(formOfSeen(h.calls("deletefile").at(-1)!).get("path")).toMatch(/^\/t\/\.ecs-tmp-/);
    expect(await temps(h)).toEqual([]);
  });

  it("a refused token at the upload: rejected; with a token source that answers the same token, the AuthExpired itself; after a reconnect, Transient (the step sends the file again)", async () => {
    const h = harness();
    await h.folder("t");
    await h.fault({ method: "PUT", pathPrefix: "/uploadfile:/t/", result: 2094 });
    const e = await failure(put(h.provider, `t/${TEMP}`, testBytes(10, 19)));
    expect(e).toBeInstanceOf(AuthExpired);
    expect(h.tokens.rejected).toEqual([TOKEN]);
    expect(h.calls("uploadfile")).toHaveLength(1);
    let current = TOKEN;
    const moving: AccessTokens = {
      get: async () => current,
      reject: () => {
        current = TOKEN_B;
      },
    };
    const p = h.make({ tokens: moving });
    await h.fault({ method: "PUT", pathPrefix: "/uploadfile:/t/", result: 2094 });
    const t = await failure(put(p, `t/${TEMP}`, testBytes(10, 19)));
    expect(t).toBeInstanceOf(Transient);
  });
});

describe("move, copy, delete (R16)", () => {
  it("a move of a just-written temp name goes by ids; a move of a name the adapter did not write goes by paths; both replace the target", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 20));
    const fresh = testBytes(30, 21);
    await put(h.provider, `t/${TEMP}`, fresh);
    await h.provider.move(`t/${TEMP}`, "t/a.bin");
    const byIds = formOfSeen(h.calls("renamefile")[0]!);
    expect([...byIds.keys()].sort()).toEqual(["fileid", "timeformat", "tofolderid", "toname"]);
    expect(byIds.get("toname")).toBe("a.bin");
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), fresh);
    await h.seed("t/b.bin", testBytes(40, 22));
    await h.provider.move("t/b.bin", "t/a.bin");
    const byPaths = formOfSeen(h.calls("renamefile")[1]!);
    expect([...byPaths.keys()].sort()).toEqual(["path", "timeformat", "topath"]);
    expect(byPaths.get("path")).toBe("/t/b.bin");
    expect(byPaths.get("topath")).toBe("/t/a.bin");
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), testBytes(40, 22));
    expect(await h.provider.stat("t/b.bin")).toBeNull();
    expect(await temps(h)).toEqual([]);
  });

  it("a move and a copy whose two paths are about 3,000 bytes each of two-byte letters (about 9,000 each as sent): by ids after one stat each, no form over MAX_FORM_BYTES; a path alone over the limit: path_too_long, nothing requested", async () => {
    const h = harness();
    const d1 = wideDir("one");
    const d2 = wideDir("two");
    const bytes = testBytes(64, 23);
    await h.seed(`${d1}/f.bin`, bytes);
    await h.folder(d2);
    expect(new URLSearchParams({ path: `/${d1}/f.bin`, topath: `/${d2}/f.bin` }).toString().length).toBeGreaterThan(MAX_FORM_BYTES);
    expect(new URLSearchParams({ path: `/${d1}/f.bin` }).toString().length).toBeLessThan(MAX_FORM_BYTES - 200);
    await h.provider.move(`${d1}/f.bin`, `${d2}/f.bin`);
    // The target's own stat (R7), then the source's (its ids).
    expect(h.paths()).toEqual(["stat", "stat", "createfolderifnotexists", "renamefile"]);
    const n = h.seen.length;
    await h.provider.copy(`${d2}/f.bin`, `${d1}/g.bin`);
    expect(since(h, n)).toEqual(["stat", "stat", "createfolderifnotexists", "copyfile"]);
    for (const s of [...h.calls("renamefile"), ...h.calls("copyfile")]) {
      const form = formOfSeen(s);
      expect([...form.keys()].sort()).toEqual(["fileid", "timeformat", "tofolderid", "toname"]);
    }
    expect(h.seen.every((s) => s.body.length <= MAX_FORM_BYTES)).toBe(true);
    await expectSameBytes(await collect(await h.provider.read(`${d2}/f.bin`)), bytes);
    await expectSameBytes(await collect(await h.provider.read(`${d1}/g.bin`)), bytes);
    expect(await h.provider.stat(`${d1}/f.bin`)).toBeNull();
    // Alone over the limit: 4,001 bytes, ASCII or not (with MAX_FORM_BYTES at 12,288 no path of
    // 4,000 bytes is over a form, E1).
    const m = h.seen.length;
    for (const long of [`t/${"b".repeat(3999)}`, `t/${String.fromCharCode(0xe9).repeat(1999)}a`]) {
      for (const op of [() => h.provider.move(long, "t/x.bin"), () => h.provider.move("t/x.bin", long), () => h.provider.copy(long, "t/x.bin")]) {
        const e = await failure(op());
        expect(e).toBeInstanceOf(Fatal);
        expect((e as Fatal).code).toBe("path_too_long");
      }
    }
    expect(h.seen).toHaveLength(m);
  });

  it("move: without a target; with the answer lost after it was applied (by paths: move_unconfirmed; by ids: done); with from missing: NotFound", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 24));
    await h.provider.move("t/a.bin", "t/b.bin");
    expect(await h.provider.stat("t/a.bin")).toBeNull();
    expect((await h.provider.stat("t/b.bin"))?.size).toBe(10);
    // By paths: the repeat answers 2009 and nothing proves the first one landed.
    await h.fault({ pathPrefix: "/renamefile:/t/b.bin/", lost: true });
    const e = await failure(h.provider.move("t/b.bin", "t/c.bin"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("move_unconfirmed");
    expect((await h.provider.stat("t/c.bin"))?.size).toBe(10);
    // By ids (a temp name this instance wrote): the repeat lands onto itself.
    await put(h.provider, `t/${TEMP}`, testBytes(12, 25));
    await h.fault({ pathPrefix: `/renamefile:/t/${TEMP}/`, lost: true });
    const before = h.calls("renamefile").length;
    await h.provider.move(`t/${TEMP}`, "t/d.bin");
    expect(h.calls("renamefile").length - before).toBe(2);
    await expectSameBytes(await collect(await h.provider.read("t/d.bin")), testBytes(12, 25));
    // From missing: NotFound after the target's stat and one rename.
    const n = h.seen.length;
    expect(await failure(h.provider.move("t/none.bin", "t/x.bin"))).toBeInstanceOf(NotFound);
    expect(since(h, n)).toEqual(["stat", "renamefile"]);
  });

  it("a move by ids into a folder whose cached id went (2005): evicted, resolved and sent once more", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/e");
    await put(h.provider, `t/${TEMP}`, testBytes(9, 26));
    await h.ctl("__delete", { path: "/t/e", kind: "folder" });
    const n = h.seen.length;
    await h.provider.move(`t/${TEMP}`, "t/e/a.bin");
    expect(since(h, n)).toEqual(["stat", "renamefile", "createfolderifnotexists", "stat", "renamefile"]);
    await expectSameBytes(await collect(await h.provider.read("t/e/a.bin")), testBytes(9, 26));
  });

  it("copy: without and with a target (replaced), with the answer lost after it was applied (sent again, harmless), with from missing (NotFound, no target made)", async () => {
    const h = harness();
    const src = testBytes(30, 27);
    await h.seed("t/a.bin", src);
    await h.provider.copy("t/a.bin", "t/b.bin");
    await h.seed("t/c.bin", testBytes(5, 28));
    await h.provider.copy("t/a.bin", "t/c.bin");
    for (const p of ["t/a.bin", "t/b.bin", "t/c.bin"]) await expectSameBytes(await collect(await h.provider.read(p)), src);
    await h.fault({ pathPrefix: "/copyfile:/t/a.bin/", lost: true });
    const n = h.seen.length;
    await h.provider.copy("t/a.bin", "t/d.bin");
    expect(since(h, n)).toEqual(["stat", "copyfile", "copyfile"]);
    await expectSameBytes(await collect(await h.provider.read("t/d.bin")), src);
    expect(await failure(h.provider.copy("t/none.bin", "t/e.bin"))).toBeInstanceOf(NotFound);
    expect(await h.provider.stat("t/e.bin")).toBeNull();
    expect(formOfSeen(h.calls("copyfile")[0]!).get("topath")).toBe("/t/b.bin");
  });

  it("delete: a file, a missing file and a file under a missing folder each succeed with one request (2009, 2002 are 'gone')", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(4, 29));
    for (const path of ["t/a.bin", "t/a.bin", "t/missing/a.bin"]) {
      const n = h.seen.length;
      await h.provider.delete(path);
      expect(since(h, n), path).toEqual(["deletefile"]);
    }
    expect(await h.provider.stat("t/a.bin")).toBeNull();
  });
});

describe("moveWithEntry (10.5, R24): the rename's own answer proves the placed file", () => {
  const FIELDS = "name,size,fileid,parentfolderid,isfolder,hash,modified";

  /** A harness whose provider has just uploaded `t/<TEMP>` (30 bytes). */
  async function uploaded() {
    const h = harness();
    await put(h.provider, `t/${TEMP}`, testBytes(30, 70));
    return h;
  }

  /** The renamefile answers rewritten: `edit` changes the answer's `metadata` (ids as strings). */
  function rewriteRename(h: Harness, edit: (m: Record<string, unknown>) => void) {
    h.setAfter(async (res, req) => {
      if (new URL(req.url).pathname !== "/renamefile") return res;
      const body = parsePcloudJson(await res.text()) as Record<string, unknown>;
      const m = body["metadata"];
      if (typeof m === "object" && m !== null) edit(m as Record<string, unknown>);
      return json(200, body);
    });
  }

  it("of a temp this instance uploaded: the entry stat would answer (path, size, pc:<hash>), from exactly stat (noFolderAt) and renamefile, which names the fields it reads", async () => {
    const h = await uploaded();
    const n = h.seen.length;
    const entry = await h.provider.moveWithEntry!(`t/${TEMP}`, "t/a.bin");
    expect(since(h, n)).toEqual(["stat", "renamefile"]);
    const form = formOfSeen(h.calls("renamefile")[0]!);
    expect([...form.keys()].sort()).toEqual(["fileid", "filtermeta", "timeformat", "tofolderid", "toname"]);
    expect(form.get("filtermeta")).toBe(FIELDS);
    expect(entry).not.toBeNull();
    expect(entry).toEqual(await h.provider.stat("t/a.bin"));
    expect(entry).toMatchObject({ path: "t/a.bin", size: 30, isDir: false, validator: expect.stringMatching(/^pc:[0-9]+$/) });
    // `move` itself is unchanged: no filtermeta.
    await put(h.provider, `t/${TEMP}`, testBytes(31, 71));
    await h.provider.move(`t/${TEMP}`, "t/b.bin");
    expect(formOfSeen(h.calls("renamefile").at(-1)!).has("filtermeta")).toBe(false);
  });

  it("null when an answered field is missing or not the one expected (fileid, hash, name, parentfolderid, size, modified, isfolder); the file is moved all the same", async () => {
    const rows: [string, (m: Record<string, unknown>) => void][] = [
      ["no fileid", (m) => {
        m["fileid"] = undefined;
      }],
      ["another fileid", (m) => {
        m["fileid"] = "12345678901234567890";
      }],
      ["no hash", (m) => {
        m["hash"] = undefined;
      }],
      ["another hash, the right fileid", (m) => {
        m["hash"] = "98765432109876543210";
      }],
      ["no name", (m) => {
        m["name"] = undefined;
      }],
      ["another name", (m) => {
        m["name"] = "other.bin";
      }],
      ["no parentfolderid", (m) => {
        m["parentfolderid"] = undefined;
      }],
      ["another parentfolderid", (m) => {
        m["parentfolderid"] = "11111111111111111111";
      }],
      ["no size", (m) => {
        m["size"] = undefined;
      }],
      ["another size", (m) => {
        m["size"] = 29;
      }],
      ["no modified", (m) => {
        m["modified"] = undefined;
      }],
      ["a modified that is no time", (m) => {
        m["modified"] = "Thu, 03 Dec 2026 09:19:00 +0000";
      }],
      ["isfolder true", (m) => {
        m["isfolder"] = true;
      }],
      ["no isfolder", (m) => {
        m["isfolder"] = undefined;
      }],
    ];
    for (const [label, edit] of rows) {
      const h = await uploaded();
      rewriteRename(h, edit);
      expect(await h.provider.moveWithEntry!(`t/${TEMP}`, "t/a.bin"), label).toBeNull();
      h.setAfter(null);
      expect((await h.provider.stat("t/a.bin"))?.size, label).toBe(30);
    }
  });

  it("null when the rename was sent more than once (its first answer lost), and when it ended through holds() (a repeat that answered 2009): no answer of the rename itself was read", async () => {
    const lost = await uploaded();
    await lost.fault({ pathPrefix: `/renamefile:/t/${TEMP}/`, lost: true });
    expect(await lost.provider.moveWithEntry!(`t/${TEMP}`, "t/a.bin")).toBeNull();
    expect(lost.calls("renamefile")).toHaveLength(2);
    expect((await lost.provider.stat("t/a.bin"))?.size).toBe(30);

    const held = await uploaded();
    let k = 0;
    held.setHook(async (req) => {
      if (new URL(req.url).pathname !== "/renamefile") return null;
      k++;
      if (k === 1) {
        // It lands, and its answer never comes back.
        await held.fake.handle(req);
        throw new TypeError("network connection lost");
      }
      if (k === 2) return json(200, { result: 2009, error: "File not found." }, { "x-error": "2009" });
      return null;
    });
    const n = held.seen.length;
    expect(await held.provider.moveWithEntry!(`t/${TEMP}`, "t/a.bin")).toBeNull();
    expect(since(held, n)).toEqual(["stat", "renamefile", "renamefile", "stat"]);
    expect((await held.provider.stat("t/a.bin"))?.size).toBe(30);
  });

  it("a first round refused with 2005 (the target folder went after its id was cached) and a second round sent once and answered: the entry, with the new folder's id", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/e");
    await put(h.provider, `t/${TEMP}`, testBytes(9, 72));
    await h.ctl("__delete", { path: "/t/e", kind: "folder" });
    const n = h.seen.length;
    const entry = await h.provider.moveWithEntry!(`t/${TEMP}`, "t/e/a.bin");
    expect(since(h, n)).toEqual(["stat", "renamefile", "createfolderifnotexists", "stat", "renamefile"]);
    expect(entry).toEqual(await h.provider.stat("t/e/a.bin"));
    expect(entry?.size).toBe(9);
  });

  it("null for a source this instance did not upload (moved by paths, or by a stat's ids)", async () => {
    const h = harness();
    await h.seed("t/b.bin", testBytes(12, 73));
    const n = h.seen.length;
    expect(await h.provider.moveWithEntry!("t/b.bin", "t/c.bin")).toBeNull();
    expect(since(h, n)).toEqual(["stat", "renamefile"]);
    expect(formOfSeen(h.calls("renamefile").at(-1)!).get("topath")).toBe("/t/c.bin");
    const d1 = wideDir("one");
    const d2 = wideDir("two");
    await h.seed(`${d1}/f.bin`, testBytes(13, 74));
    await h.folder(d2);
    expect(await h.provider.moveWithEntry!(`${d1}/f.bin`, `${d2}/f.bin`)).toBeNull();
    expect((await h.provider.stat(`${d2}/f.bin`))?.size).toBe(13);
  });
});

describe("read after stat (10.6, R25): verify asks stat once, not twice", () => {
  /** A clock the test moves (the adapter's `now` seam). */
  function clock() {
    let t = 1_000_000;
    return {
      now: () => t,
      move: (ms: number) => {
        t += ms;
      },
    };
  }

  /** A harness with `t/a.bin` (1,000 bytes) and a provider on the test's clock. */
  async function noted() {
    const h = harness();
    await h.seed("t/a.bin", testBytes(1000, 80));
    const c = clock();
    const p = h.make({ deps: { now: c.now } });
    return { h, p, c };
  }

  /** The validator of the file at `path` as the fake holds it, without asking the provider. */
  async function heldValidator(h: Harness, path: string): Promise<string> {
    const it = (await h.items("t")).find((i) => i.path === `/${path}`);
    expect(it?.hash).toMatch(/^[0-9]+$/);
    return `pc:${it!.hash}`;
  }

  it("stat and then read with that stat's validator: the calls are stat and readfile (they were stat, stat, readfile); a second such read stats again (the note is used once)", async () => {
    const { h, p } = await noted();
    const n = h.seen.length;
    const st = await p.stat("t/a.bin");
    await expectSameBytes(await collect(await p.read("t/a.bin", undefined, { ifMatch: st!.validator! })), testBytes(1000, 80));
    expect(since(h, n)).toEqual(["stat", "readfile"]);
    const m = h.seen.length;
    await collect(await p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
    expect(since(h, m)).toEqual(["stat", "readfile"]);
  });

  it("a read without ifMatch, and one whose ifMatch is another hash, stat as today (the second is PreconditionFailed from that stat)", async () => {
    const { h, p } = await noted();
    await p.stat("t/a.bin");
    let n = h.seen.length;
    await collect(await p.read("t/a.bin"));
    expect(since(h, n)).toEqual(["stat", "readfile"]);
    await p.stat("t/a.bin");
    n = h.seen.length;
    expect(await failure(p.read("t/a.bin", undefined, { ifMatch: "pc:12345" }))).toBeInstanceOf(PreconditionFailed);
    expect(since(h, n)).toEqual(["stat"]);
  });

  it("the note is the path's: two files of the same content, stat(a) and a read of b with its validator stats b itself; the note of a is still there for a", async () => {
    const { h, p } = await noted();
    await h.seed("t/b.bin", testBytes(1000, 80));
    const st = await p.stat("t/a.bin");
    let n = h.seen.length;
    await collect(await p.read("t/b.bin", undefined, { ifMatch: st!.validator! }));
    expect(since(h, n)).toEqual(["stat", "readfile"]);
    n = h.seen.length;
    await collect(await p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
    expect(since(h, n)).toEqual(["readfile"]);
  });

  it("only the public stat notes: after a move (its noFolderAt), a copy, a rename by ids and a move by a stat's ids (knownFile), a read with a matching ifMatch stats", async () => {
    const { h, p } = await noted();
    await p.move("t/a.bin", "t/b.bin");
    await p.copy("t/b.bin", "t/c.bin");
    await put(p, `t/${TEMP}`, testBytes(20, 81));
    await p.move(`t/${TEMP}`, "t/d.bin");
    const d1 = wideDir("one");
    const d2 = wideDir("two");
    await h.seed(`${d1}/f.bin`, testBytes(13, 82));
    await h.folder(d2);
    await p.move(`${d1}/f.bin`, `${d2}/f.bin`);
    for (const path of ["t/b.bin", "t/c.bin", "t/d.bin", `${d2}/f.bin`, `${d1}/f.bin`]) {
      if ((await h.items("t")).every((i) => i.path !== `/${path}`)) continue; // gone (the move's source)
      const n = h.seen.length;
      await collect(await p.read(path, undefined, { ifMatch: await heldValidator(h, path) }));
      expect(since(h, n), path).toEqual(["stat", "readfile"]);
    }
  });

  it("this instance's own write, move (both paths), copy onto it, delete and finishUpload drop the note: the read stats and answers what it answers without a note", async () => {
    const rows: [string, (p: Provider, h: Harness) => Promise<unknown>, "PreconditionFailed" | "NotFound"][] = [
      ["write(p)", (p) => put(p, "t/a.bin", testBytes(1000, 83)), "PreconditionFailed"],
      ["move(x, p)", async (p, h) => {
        await h.seed("t/x.bin", testBytes(1000, 84));
        await p.move("t/x.bin", "t/a.bin");
      }, "PreconditionFailed"],
      ["move(p, x)", (p) => p.move("t/a.bin", "t/x.bin"), "NotFound"],
      ["copy(x, p)", async (p, h) => {
        await h.seed("t/x.bin", testBytes(1000, 85));
        await p.copy("t/x.bin", "t/a.bin");
      }, "PreconditionFailed"],
      ["delete(p)", (p) => p.delete("t/a.bin"), "NotFound"],
      ["finishUpload(p)", async (p) => {
        const bytes = testBytes(25, 86);
        const s = await begun(p, "t/a.bin", HINT);
        const receipts: PartReceipt[] = [];
        for (const n of [1, 2, 3]) receipts.push(await sendPart(p, s, bytes, HINT.partSize, n));
        await p.finishUpload(s, receipts);
      }, "PreconditionFailed"],
    ];
    for (const [label, op, expected] of rows) {
      const { h, p } = await noted();
      const st = await p.stat("t/a.bin");
      await op(p, h);
      const n = h.seen.length;
      const e = await failure(p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
      expect(e, label).toBeInstanceOf(expected === "NotFound" ? NotFound : PreconditionFailed);
      // The read's first call is its own stat, never a readfile by the noted id.
      expect(since(h, n)[0], label).toBe("stat");
      expect(since(h, n), label).not.toContain("readfile");
    }
  });

  it("(with 10.14's switch: a copy onto a file keeps its fileid, as measured) a copy onto the noted path drops the note: the read stats and refuses; without the drop it would hand out the new bytes under the old validator", async () => {
    const h = harness({ fake: { copyOntoKeepsFileId: true } });
    await h.seed("t/a.bin", testBytes(1000, 80));
    await h.seed("t/x.bin", testBytes(1000, 90));
    const p = h.make({ deps: { now: () => 1_000_000 } });
    const before = (await h.items("t")).find((i) => i.path === "/t/a.bin")!.id;
    const st = await p.stat("t/a.bin");
    await p.copy("t/x.bin", "t/a.bin");
    // The same fileid, other bytes: a readfile by the noted id would answer them.
    expect((await h.items("t")).find((i) => i.path === "/t/a.bin")!.id).toBe(before);
    const n = h.seen.length;
    expect(await failure(p.read("t/a.bin", undefined, { ifMatch: st!.validator! }))).toBeInstanceOf(PreconditionFailed);
    expect(since(h, n)).toEqual(["stat"]);
  });

  it("a stat in flight while this instance changes a path notes nothing: the read after it stats", async () => {
    const { h, p } = await noted();
    await h.seed("t/x.bin", testBytes(1000, 91));
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname !== "/stat" || !first) return null;
      first = false;
      const res = await h.fake.handle(req); // pCloud answers the stat now; the answer comes back later
      await held;
      return res;
    });
    const pending = p.stat("t/a.bin");
    await Promise.resolve();
    // A change of this instance's own, answered before the stat's answer arrives.
    await p.delete("t/x.bin");
    release();
    const st = await pending;
    h.setHook(null);
    const n = h.seen.length;
    await collect(await p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
    expect(since(h, n)).toEqual(["stat", "readfile"]);
  });

  it("(audit L1) a stat that starts while this instance's own copy onto the path is in flight notes nothing that outlives the copy: the read after it stats and refuses (copyOntoKeepsFileId: the same fileid, new bytes)", async () => {
    const h = harness({ fake: { copyOntoKeepsFileId: true } });
    await h.seed("t/a.bin", testBytes(1000, 80));
    await h.seed("t/x.bin", testBytes(1000, 92));
    const p = h.make({ deps: { now: () => 1_000_000 } });
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.setHook(async (req) => {
      if (new URL(req.url).pathname !== "/copyfile") return null;
      await held; // the copy lands only after the stat below has its answer
      return null;
    });
    const copying = p.copy("t/x.bin", "t/a.bin");
    // Let the copy reach its copyfile request (its target's stat comes first).
    while (h.calls("copyfile").length === 0) await new Promise((r) => setTimeout(r, 1));
    const st = await p.stat("t/a.bin"); // pCloud still answers the old file
    release();
    await copying;
    h.setHook(null);
    const n = h.seen.length;
    expect(await failure(p.read("t/a.bin", undefined, { ifMatch: st!.validator! }))).toBeInstanceOf(PreconditionFailed);
    expect(since(h, n)).toEqual(["stat"]);
  });

  it("the note has an age: at STAT_NOTE_MS (5,000) it is taken; at 5,001 the read stats", async () => {
    expect(STAT_NOTE_MS).toBe(5000);
    for (const [age, calls] of [
      [5000, ["readfile"]],
      [5001, ["stat", "readfile"]],
    ] as const) {
      const { h, p, c } = await noted();
      const st = await p.stat("t/a.bin");
      c.move(age);
      const n = h.seen.length;
      await collect(await p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
      expect(since(h, n), String(age)).toEqual(calls);
    }
  });

  it("a noted fileid pCloud no longer has (the file replaced by a new one between the two calls) falls back to the full way once and ends as today: PreconditionFailed, or NotFound when nothing is there", async () => {
    for (const [label, after, expected] of [
      ["replaced", "replace", PreconditionFailed],
      ["gone", "delete", NotFound],
    ] as const) {
      const { h, p } = await noted();
      const st = await p.stat("t/a.bin");
      // Not through this instance: another client replaces or deletes the file (a new fileid).
      await h.ctl("__delete", { path: "/t/a.bin", kind: "file" });
      if (after === "replace") await h.seed("t/a.bin", testBytes(1000, 87));
      const n = h.seen.length;
      const e = await failure(p.read("t/a.bin", undefined, { ifMatch: st!.validator! }));
      expect(e, label).toBeInstanceOf(expected);
      expect(since(h, n), label).toEqual(["readfile", "stat"]);
    }
  });

  it("a read of more than one call still ends with its closing stat", async () => {
    const h = harness({ readCallBytes: CALL });
    await h.seed("t/f.bin", testBytes(FILE_SIZE, 88));
    const p = h.make({ deps: { readCallBytes: CALL } });
    const st = await p.stat("t/f.bin");
    const n = h.seen.length;
    await collect(await p.read("t/f.bin", undefined, { ifMatch: st!.validator! }));
    expect(since(h, n)).toEqual(["readfile", "readfile", "readfile", "stat"]);
  });

  it("the notes are bounded: the 257th drops the oldest", async () => {
    expect(STAT_NOTES_MAX).toBe(256);
    const h = harness();
    const p = h.make({ deps: { now: clock().now } });
    for (let i = 0; i <= STAT_NOTES_MAX; i++) await h.seed(`t/f${i}.bin`, testBytes(3, 89 + (i % 7)));
    const validators: string[] = [];
    for (let i = 0; i <= STAT_NOTES_MAX; i++) validators.push((await p.stat(`t/f${i}.bin`))!.validator!);
    let n = h.seen.length;
    await collect(await p.read("t/f0.bin", undefined, { ifMatch: validators[0]! }));
    expect(since(h, n)).toEqual(["stat", "readfile"]);
    n = h.seen.length;
    await collect(await p.read("t/f1.bin", undefined, { ifMatch: validators[1]! }));
    expect(since(h, n)).toEqual(["readfile"]);
  });
});

describe("a refused token's code in the log (10.14; R4, the plan's 10.R point 7)", () => {
  /** The console.warn lines written while `fn` runs. */
  async function warned(fn: () => Promise<unknown>): Promise<string[]> {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await fn().catch(() => {});
      return spy.mock.calls.map((args) => args.map(String).join(" "));
    } finally {
      spy.mockRestore();
    }
  }
  /** None of the remote's own values, the path asked for, or pCloud's text. */
  function expectNothingOf(line: string): void {
    const cfg = config();
    for (const v of [TOKEN, TOKEN_B, cfg.clientId, cfg.clientSecret, cfg.userId, cfg.account, "t/a.bin", "a.bin", "api.pcloud.com", "pcloud stat"]) {
      expect(line, v).not.toContain(v);
    }
  }

  it("a call answered with 1000, 2000, 2094 or 2095 logs exactly one line: the fixed text and that number, nothing of the remote, the path or pCloud's text", async () => {
    for (const code of [1000, 2000, 2094, 2095]) {
      const h = harness();
      await h.seed("t/a.bin", testBytes(10, 1));
      await h.fault({ pathPrefix: "/stat:", result: code });
      const lines = await warned(() => h.provider.stat("t/a.bin"));
      expect(lines, String(code)).toEqual([`pcloud: token refused ${code}`]);
      for (const line of lines) expectNothingOf(line);
    }
  });

  it("an HTTP 401 logs 'pcloud: token refused http401'; a readfile refusal with X-Error and a refused upload log their number too", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    await h.fault({ pathPrefix: "/stat:", status: 401 });
    expect(await warned(() => h.provider.stat("t/a.bin"))).toEqual(["pcloud: token refused http401"]);
    const st = await h.provider.stat("t/a.bin");
    await h.fault({ method: "GET", pathPrefix: "/readfile:", result: 2094 });
    const read = await warned(async () => collect(await h.provider.read("t/a.bin", undefined, { ifMatch: st!.validator! })));
    expect(read).toEqual(["pcloud: token refused 2094"]);
    await h.fault({ method: "PUT", pathPrefix: "/uploadfile:", result: 2095 });
    const up = await warned(() => put(h.provider, `t/${TEMP}`, testBytes(5, 2)));
    expect(up).toEqual(["pcloud: token refused 2095"]);
    for (const line of [...read, ...up]) expectNothingOf(line);
  });

  it("any other non-zero result (2009, 2003, 5000) logs no such line, and a call that succeeds logs nothing", async () => {
    for (const code of [2009, 2003, 5000]) {
      const h = harness({ attempts: 1 });
      await h.seed("t/a.bin", testBytes(10, 1));
      await h.fault({ pathPrefix: "/stat:", result: code });
      expect(await warned(() => h.provider.stat("t/a.bin")), String(code)).toEqual([]);
    }
    const h = harness();
    await h.seed("t/a.bin", testBytes(10, 1));
    expect(await warned(async () => [await h.provider.stat("t/a.bin"), await h.provider.list("t")])).toEqual([]);
  });
});

describe("an app without write access (R14; support 2026-12-08: 2003 on writes while reads work)", () => {
  it("a write to a temp name, a write that must first make a folder, mkdirs, a move, a copy and a delete: Fatal access_denied, one request each, no retry; list, stat and read work", async () => {
    const h = harness({ fake: { writeAccess: false } });
    const bytes = testBytes(10, 30);
    await h.seed("t/a.bin", bytes);
    await h.folder("t/d");
    const ops: [string, (p: Provider) => Promise<unknown>][] = [
      ["write to a temp name", (p) => put(p, `t/${TEMP}`, bytes)],
      ["write to a temp name at the root", (p) => put(p, TEMP, bytes)],
      ["write that makes a folder", (p) => put(p, "t/new/a.bin", bytes)],
      ["mkdirs of a folder that is there", (p) => p.mkdirs("t/d")],
      ["move", (p) => p.move("t/a.bin", "t/b.bin")],
      ["copy", (p) => p.copy("t/a.bin", "t/b.bin")],
      ["delete", (p) => p.delete("t/a.bin")],
    ];
    for (const [what, op] of ops) {
      const n = h.seen.length;
      const e = await failure(op(h.make()));
      expect(e, what).toBeInstanceOf(Fatal);
      expect((e as Fatal).code, what).toBe("access_denied");
      // A move and a copy look at their target first (R7): a stat, a read, which works.
      expect(h.seen.length - n, what).toBe(what === "move" || what === "copy" ? 2 : 1);
      await expectClean(e, h);
    }
    expect(h.sleeps).toEqual([]);
    expect((await h.provider.list("t")).entries.map((x) => x.path).sort()).toEqual(["t/a.bin", "t/d"]);
    expect((await h.provider.stat("t/a.bin"))?.size).toBe(10);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
  });
});

describe("Task 5 review, fix round 1", () => {
  it("I1: a move by paths into a folder that is gone (2005): the folder made again, the move sent once more; requests stat (the target, R7), renamefile, createfolderifnotexists, stat, renamefile", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/v");
    await h.ctl("__delete", { path: "/t/v", kind: "folder" });
    const bytes = testBytes(15, 40);
    await h.seed("t/a.bin", bytes);
    const n = h.seen.length;
    await h.provider.move("t/a.bin", "t/v/a.bin");
    expect(since(h, n)).toEqual(["stat", "renamefile", "createfolderifnotexists", "stat", "renamefile"]);
    await expectSameBytes(await collect(await h.provider.read("t/v/a.bin")), bytes);
    expect(await h.provider.stat("t/a.bin")).toBeNull();
  });

  it("I1: the same for a copy; and a copy whose source is missing is NotFound after the target's stat and one request (2009 makes no folder)", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/v");
    await h.ctl("__delete", { path: "/t/v", kind: "folder" });
    const bytes = testBytes(15, 41);
    await h.seed("t/a.bin", bytes);
    const n = h.seen.length;
    await h.provider.copy("t/a.bin", "t/v/a.bin");
    expect(since(h, n)).toEqual(["stat", "copyfile", "createfolderifnotexists", "stat", "copyfile"]);
    await expectSameBytes(await collect(await h.provider.read("t/v/a.bin")), bytes);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
    const m = h.seen.length;
    expect(await failure(h.provider.copy("t/none.bin", "t/v/b.bin"))).toBeInstanceOf(NotFound);
    expect(since(h, m)).toEqual(["stat", "copyfile"]);
  });

  it("I1: a move by paths into a folder missing with its parent (2002) makes both, then lands; a missing source (2009) is NotFound after the target's stat and one request", async () => {
    const h = harness();
    await h.seed("t/a.bin", testBytes(5, 42));
    await h.provider.move("t/a.bin", "t/p/q/a.bin");
    await expectSameBytes(await collect(await h.provider.read("t/p/q/a.bin")), testBytes(5, 42));
    const n = h.seen.length;
    const e = await failure(h.provider.move("t/none.bin", "t/r/a.bin"));
    expect(e).toBeInstanceOf(NotFound);
    // The fake answers the missing source first (2009): no folder is made for the target.
    expect(since(h, n)).toEqual(["stat", "renamefile"]);
  });

  it("I2: the rename onto the final name lands with its answer lost and its repeats fail: the final name holds the new bytes, never nothing, and no temp is left", async () => {
    const h = harness();
    const old = testBytes(100, 43);
    const next = testBytes(60, 44);
    await h.seed("t/a.bin", old);
    await h.fault({ pathPrefix: "/renamefile:/t/", lost: true });
    await h.fault({ pathPrefix: "/renamefile:/t/", result: 5000, count: 10 });
    const e = await failure(put(h.provider, "t/a.bin", next));
    expect(e).toBeInstanceOf(Transient);
    // The temp is deleted by its path (gone already: 2009), never by its id, now the final name's.
    const del = h.calls("deletefile").at(-1)!;
    expect(formOfSeen(del).has("fileid")).toBe(false);
    expect(formOfSeen(del).get("path")).toMatch(/^\/t\/\.ecs-tmp-/);
    await expectSameBytes(await collect(await h.provider.read("t/a.bin")), next);
    expect(await temps(h)).toEqual([]);
  });

  it("m2: a pair check whose stat answers neither a file nor a folder is Fatal and deletes nothing", async () => {
    const h = harness();
    await h.folder("t");
    h.setAfter(async (res, req) => {
      if (new URL(req.url).pathname !== "/stat") return res;
      const text = (await res.text()).replace(/"isfolder": (true|false)/, '"isfolder": "maybe"');
      return new Response(text, { status: res.status, headers: res.headers });
    });
    const e = await failure(h.provider.mkdirs("t/d"));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBeNull();
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat"]);
  });

  it("m3: a pair check that did not pass (its stat failed) runs again in the same instance although the folder now answers created: false; another instance does not", async () => {
    const h = harness();
    await h.folder("t");
    await h.fault({ pathPrefix: "/stat:/t/d/", result: 5000, count: 4 });
    expect(await failure(h.provider.mkdirs("t/d"))).toBeInstanceOf(Transient);
    const n = h.seen.length;
    await h.provider.mkdirs("t/d");
    expect(since(h, n)).toEqual(["createfolderifnotexists", "stat"]);
    const m = h.seen.length;
    await h.make().mkdirs("t/d");
    expect(since(h, m)).toEqual(["createfolderifnotexists"]);
  });

  it("m3: after a deletefolder the fake refused, a second write under x/ looks again and fails not_a_folder too (never writes beside the file); that folder, now answered created: false, is not deleted (the owner's ruling)", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 45));
    await h.fault({ pathPrefix: "/deletefolder:/t/x/", result: 2003 });
    expect(((await failure(put(h.provider, "t/x/a.bin", testBytes(3, 46)))) as Fatal).code).toBe("not_a_folder");
    const n = h.seen.length;
    expect(((await failure(put(h.provider, "t/x/b.bin", testBytes(3, 47)))) as Fatal).code).toBe("not_a_folder");
    expect(since(h, n)).toEqual(["createfolderifnotexists", "stat"]);
    expect(h.calls("uploadfile")).toHaveLength(0);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind).sort()).toEqual(["file", "folder"]);
  });

  it("m7: createfolderifnotexists whose answer was lost (made, then created: false on the repeat): the pair check runs; with no file of the name the folder is kept", async () => {
    const h = harness();
    await h.folder("t");
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/d/", lost: true });
    await h.provider.mkdirs("t/d");
    expect(h.paths()).toEqual(["createfolderifnotexists", "createfolderifnotexists", "stat"]);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/d").map((i) => i.kind)).toEqual(["folder"]);
  });

  it("m7: the same with a file of the name: Fatal not_a_folder; the folder the lost call made is left beside the file, since the repeat answered created: false (the owner's ruling: only a folder a call's answer says it made is removed)", async () => {
    const h = harness();
    await h.seed("t/d", testBytes(5, 48));
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/d/", lost: true });
    const e = await failure(h.provider.mkdirs("t/d"));
    expect((e as Fatal).code).toBe("not_a_folder");
    expect(h.paths()).toEqual(["createfolderifnotexists", "createfolderifnotexists", "stat"]);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/d").map((i) => i.kind).sort()).toEqual(["file", "folder"]);
  });
});

// ------------------------------------------------------------------------------- upload sessions (Task 6)

const DAY = 24 * 60 * 60 * 1000;
const HINT = { partSize: 10, totalSize: 25 };

/** The session as the engine persists it (through JSON) between steps. */
async function begun(p: Provider, path: string, hint: { partSize: number; totalSize: number }): Promise<UploadSession> {
  return JSON.parse(JSON.stringify(await p.beginUpload(path, hint))) as UploadSession;
}

/** Part `n` (1-based) of `bytes` in parts of `partSize`. */
const partOf = (bytes: Uint8Array, partSize: number, n: number) => bytes.subarray((n - 1) * partSize, Math.min(n * partSize, bytes.length));

/** Sends part `n` of `bytes` as the engine does. */
function sendPart(p: Provider, s: UploadSession, bytes: Uint8Array, partSize: number, n: number): Promise<PartReceipt> {
  const part = partOf(bytes, partSize, n);
  return p.uploadPart(s, n, streamOf(part), part.length);
}

/** Begins an upload of `bytes` at `path` and sends every part; the receipts as the engine persists them. */
async function allParts(p: Provider, path: string, bytes: Uint8Array, partSize: number): Promise<{ s: UploadSession; receipts: PartReceipt[] }> {
  const s = await begun(p, path, { partSize, totalSize: bytes.length });
  const receipts: PartReceipt[] = [];
  for (let n = 1; (n - 1) * partSize < bytes.length; n++) receipts.push(await sendPart(p, s, bytes, partSize, n));
  return { s, receipts: JSON.parse(JSON.stringify(receipts)) as PartReceipt[] };
}

/** A harness whose fake runs on a clock the test moves (`clock.now`, in ms). */
function clocked(o: HarnessOptions = {}) {
  const clock = { now: Date.UTC(2026, 11, 9) };
  return { h: harness({ ...o, fake: { now: () => clock.now, ...o.fake } }), clock };
}

/** The offsets and lengths of the `upload_write` requests since `from`. */
const writesOf = (h: Harness, from = 0) =>
  h.seen
    .slice(from)
    .filter((s) => s.url.pathname === "/upload_write")
    .map((s) => [Number(s.url.searchParams.get("uploadoffset")), Number(s.contentLength)]);

/** A NotFound for a session pCloud no longer has: its text, its code, no status, and no upload id in it. */
function expectSessionGone(e: unknown, s: UploadSession): void {
  expect(e).toBeInstanceOf(NotFound);
  expect((e as NotFound).message).toBe(PCLOUD_SESSION_GONE);
  expect((e as NotFound).code).toBe("r2067");
  expect((e as NotFound).status).toBeNull();
  expect(textOf(e)).not.toContain(String(s["id"]));
}

describe("upload sessions (Task 6; R14, R15)", () => {
  it("three parts and a save: the folder, then one session; a probe before each write; nothing at the path until the save, by folderid and name; the session is not deleted", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 60);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", HINT);
    expect(s).toMatchObject({ kind: "pcloud", path: "t/a.bin", total: 25, partSize: 10 });
    expect(String(s["id"])).toMatch(/^[0-9]{19,20}$/);
    // The folder, the name's stat (no folder there: R7, re-review M-b), the session.
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "upload_create"]);
    expect(new URLSearchParams(h.calls("upload_create")[0]!.body).get("filesize")).toBe("25");
    const receipts: PartReceipt[] = [];
    for (const n of [1, 2, 3]) receipts.push(await sendPart(p, s, bytes, 10, n));
    expect(receipts).toEqual([
      { partNumber: 1, etag: "pc-1-10" },
      { partNumber: 2, etag: "pc-2-10" },
      { partNumber: 3, etag: "pc-3-5" },
    ]);
    expect(writesOf(h)).toEqual([
      [0, 10],
      [10, 10],
      [20, 5],
    ]);
    for (const w of h.calls("upload_write")) expect(w.url.searchParams.get("uploadid")).toBe(s["id"]);
    expect(await p.stat("t/a.bin")).toBeNull();
    const n = h.seen.length;
    await p.finishUpload(s, receipts);
    // The probe, the name's stat (no folder there, R7), the save.
    expect(since(h, n)).toEqual(["upload_info", "stat", "upload_save"]);
    const save = new URLSearchParams(h.calls("upload_save")[0]!.body);
    expect(save.get("uploadid")).toBe(s["id"]);
    expect(save.get("folderid")).toMatch(/^[0-9]+$/);
    expect(save.get("name")).toBe("a.bin");
    expect(save.has("path")).toBe(false);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
    expect(h.calls("upload_delete")).toHaveLength(0);
    expect(h.fake.pendingSessions()).toBe(0);
    expect(h.paths().filter((m) => m === "uploadfile")).toEqual([]);
  });

  it("a part retried after its answer was lost: the probe says done, no second write, the body read to its end; the fake holds each byte once", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(2500, 61);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 1000, totalSize: 2500 });
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", lost: true });
    expect(await failure(sendPart(p, s, bytes, 1000, 1))).toBeInstanceOf(Transient);
    let pulled = 0;
    const counting = streamOf(partOf(bytes, 1000, 1), 100).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(c, ctl) {
          pulled += c.length;
          ctl.enqueue(c);
        },
      }),
    );
    expect(await p.uploadPart(s, 1, counting, 1000)).toEqual({ partNumber: 1, etag: "pc-1-1000" });
    expect(pulled).toBe(1000);
    const receipts = [{ partNumber: 1, etag: "pc-1-1000" }, await sendPart(p, s, bytes, 1000, 2), await sendPart(p, s, bytes, 1000, 3)];
    expect(writesOf(h)).toEqual([
      [0, 1000],
      [1000, 1000],
      [2000, 500],
    ]);
    await p.finishUpload(s, receipts);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  it("a part retried after nothing arrived (a network failure, a 503): the probe says start and the whole part goes again at the same offset", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(20, 62);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 10, totalSize: 20 });
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", status: 0 });
    expect(await failure(sendPart(p, s, bytes, 10, 1))).toBeInstanceOf(Transient);
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", status: 503 });
    expect(await failure(sendPart(p, s, bytes, 10, 1))).toBeInstanceOf(Transient);
    const r1 = await sendPart(p, s, bytes, 10, 1);
    const r2 = await sendPart(p, s, bytes, 10, 2);
    expect(writesOf(h)).toEqual([
      [0, 10],
      [0, 10],
      [0, 10],
      [10, 10],
    ]);
    // Never retried inside the adapter: each failed write was one request.
    expect(h.sleeps).toEqual([]);
    await p.finishUpload(s, [r1, r2]);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  it("a write that broke after a part of its body was kept (kept: 400): the probe answers an offset inside the part, only the rest is sent at it; the saved file's digest is the source's", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(2500, 63);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 1000, totalSize: 2500 });
    const r1 = await sendPart(p, s, bytes, 1000, 1);
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", kept: 400 });
    expect(await failure(sendPart(p, s, bytes, 1000, 2))).toBeInstanceOf(Transient);
    const r2 = await sendPart(p, s, bytes, 1000, 2);
    const r3 = await sendPart(p, s, bytes, 1000, 3);
    expect(writesOf(h)).toEqual([
      [0, 1000],
      [1000, 1000],
      [1400, 600],
      [2000, 500],
    ]);
    expect([r1, r2, r3].map((r) => r.etag)).toEqual(["pc-1-1000", "pc-2-1000", "pc-3-500"]);
    await p.finishUpload(s, [r1, r2, r3]);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  it("behind and beyond: Fatal, no write, nothing saved", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 64);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", HINT);
    const behind = await failure(sendPart(p, s, bytes, 10, 2));
    expect(behind).toBeInstanceOf(Fatal);
    expect((behind as Fatal).message).toMatch(/behind/);
    await sendPart(p, s, bytes, 10, 1);
    await sendPart(p, s, bytes, 10, 2);
    const beyond = await failure(sendPart(p, s, bytes, 10, 1));
    expect(beyond).toBeInstanceOf(Fatal);
    expect((beyond as Fatal).message).toMatch(/beyond/);
    expect(writesOf(h)).toEqual([
      [0, 10],
      [10, 10],
    ]);
    await expectClean(behind, h);
    await expectClean(beyond, h);
    expect(textOf(behind)).not.toContain(String(s["id"]));
  });

  it("a part that does not fit, a carry, part 0, a session that is not one of ours, and a part of MAX_REQUEST_BODY + 1 bytes: Fatal before any request, the body cancelled", async () => {
    const h = harness();
    await h.folder("t");
    const p = h.provider;
    const s = await begun(p, "t/a.bin", HINT);
    const big = await begun(p, "t/big.bin", { partSize: MAX_REQUEST_BODY + 1, totalSize: 2 * (MAX_REQUEST_BODY + 1) });
    const cases: [string, (body: ReadableStream<Uint8Array>) => Promise<unknown>][] = [
      ["a short part that is not the last", (b) => p.uploadPart(s, 1, b, 9)],
      ["a last part past the total", (b) => p.uploadPart(s, 3, b, 6)],
      ["a carry", (b) => p.uploadPart(s, 1, b, 10, new Uint8Array(1))],
      ["part 0", (b) => p.uploadPart(s, 0, b, 10)],
      ["an empty part", (b) => p.uploadPart(s, 3, b, 0)],
      ["another kind", (b) => p.uploadPart({ ...s, kind: "dropbox" }, 1, b, 10)],
      ["an id that is not digits", (b) => p.uploadPart({ ...s, id: "12a" }, 1, b, 10)],
      ["a part over the request cap", (b) => p.uploadPart(big, 1, b, MAX_REQUEST_BODY + 1)],
    ];
    const n = h.seen.length;
    for (const [what, op] of cases) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull: (c) => c.enqueue(new Uint8Array(1)),
        cancel: () => {
          cancelled = true;
        },
      });
      expect(await failure(op(body)), what).toBeInstanceOf(Fatal);
      expect(cancelled, what).toBe(true);
    }
    expect(h.seen.length).toBe(n);
    expect(h.calls("upload_write")).toHaveLength(0);
  });

  it("the longest write deadline (a part of MAX_REQUEST_BODY at 1 Mbit/s) is about 13.4 minutes; with the probe's retries it stays far below the Workflow step's hour", () => {
    expect(STEP_CONFIG.timeout).toBe("1 hour");
    const write = uploadHeadersMs(MAX_REQUEST_BODY);
    expect(write).toBe(Math.ceil((MAX_REQUEST_BODY / 125_000) * 1000));
    expect(write).toBeGreaterThan(BODY_HEADERS_TIMEOUT_MS);
    expect(write).toBeLessThan(14 * 60_000);
    // The probe: withRetry's 4 tries of HEADERS_TIMEOUT_MS and 3 waits of at most 30 s; then the write.
    expect(4 * HEADERS_TIMEOUT_MS + 3 * 30_000 + write).toBeLessThan(30 * 60_000);
    // A small part waits the floor.
    expect(uploadHeadersMs(10)).toBe(BODY_HEADERS_TIMEOUT_MS);
    expect(uploadHeadersMs(10, 50)).toBe(50);
  });

  it("(10.7, R26) the write deadline is the declared uploadDeadline, through the one function: 300,000 ms up to 37,500,000 bytes, 805,320 for MAX_REQUEST_BODY", () => {
    const declared = harness().provider.capabilities.uploadDeadline;
    expect(declared).toEqual({ bytesPerSecond: 125_000, floorMs: BODY_HEADERS_TIMEOUT_MS });
    for (const [size, ms] of [
      [1, 300_000],
      [16 * MiB, 300_000],
      [37_500_000, 300_000],
      [MAX_REQUEST_BODY, 805_320],
    ] as const) {
      expect(uploadHeadersMs(size), String(size)).toBe(ms);
      expect(uploadDeadlineMs(declared!, size), String(size)).toBe(ms);
    }
  });

  it("a missing session at the probe, at the write and at the save: NotFound with the session text and no status, never retried; nothing at the path", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 65);
    const p = h.provider;
    // At the probe: the session removed after the first part.
    const s = await begun(p, "t/a.bin", HINT);
    await sendPart(p, s, bytes, 10, 1);
    await h.ctl("__expire-session", { uploadid: s["id"] });
    let n = h.seen.length;
    expectSessionGone(await failure(sendPart(p, s, bytes, 10, 2)), s);
    expect(since(h, n)).toEqual(["upload_info"]);
    // At the write: pCloud answers 2067 to upload_write itself.
    const w = await begun(p, "t/w.bin", HINT);
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", result: 2067 });
    n = h.seen.length;
    expectSessionGone(await failure(sendPart(p, w, bytes, 10, 1)), w);
    expect(since(h, n)).toEqual(["upload_info", "upload_write"]);
    // At the save: the session removed after the last part (the size check meets it), and a 2067 from upload_save itself.
    const f = await allParts(p, "t/f.bin", bytes, 10);
    await h.ctl("__expire-session", { uploadid: f.s["id"] });
    n = h.seen.length;
    expectSessionGone(await failure(p.finishUpload(f.s, f.receipts)), f.s);
    expect(since(h, n)).toEqual(["upload_info"]);
    const g = await allParts(p, "t/g.bin", bytes, 10);
    await h.fault({ pathPrefix: "/upload_save:/t/g.bin/", result: 2067 });
    n = h.seen.length;
    expectSessionGone(await failure(p.finishUpload(g.s, g.receipts)), g.s);
    expect(since(h, n)).toEqual(["upload_info", "stat", "upload_save"]);
    for (const path of ["t/a.bin", "t/w.bin", "t/f.bin", "t/g.bin"]) expect(await p.stat(path), path).toBeNull();
    expect(h.sleeps).toEqual([]);
  });

  for (const model of ["again", "gone"] as const) {
    for (const replaced of [false, true]) {
      for (const calls of [1, 2] as const) {
        it(`a save whose answer was lost (saveRepeat "${model}", ${replaced ? "a replaced file" : "a new file"}, ${calls === 1 ? "in one call" : "across two finishUpload calls"}): done or NotFound, never another error; the path holds exactly our bytes and nothing else changed`, async () => {
          const h = harness({ fake: { saveRepeat: model } });
          await h.folder("t");
          if (replaced) await h.seed("t/a.bin", testBytes(7, 66));
          const before = await h.dump("t");
          const bytes = testBytes(25, 67);
          const { s, receipts } = await allParts(h.provider, "t/a.bin", bytes, 10);
          await h.fault({ pathPrefix: "/upload_save:/t/a.bin/", lost: true });
          if (calls === 2) {
            // The in-call retries meet 503s: the step fails, and is retried.
            await h.fault({ pathPrefix: "/upload_save:/t/a.bin/", status: 503, count: 3 });
            expect(await failure(h.provider.finishUpload(s, receipts))).toBeInstanceOf(Transient);
          }
          let outcome: unknown = "done";
          try {
            await h.provider.finishUpload(s, receipts);
          } catch (e) {
            outcome = e;
          }
          if (model === "again") {
            // As measured (G12): a second save of a saved session answers the same file.
            expect(outcome).toBe("done");
          } else {
            expectSessionGone(outcome, s);
          }
          await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
          const after = await h.dump("t");
          expect(after.items.map((i) => [i.path, i.kind])).toEqual([
            ["/t", "folder"],
            ["/t/a.bin", "file"],
          ]);
          expect(after.trash).toEqual(before.trash);
          if (replaced) expect(after.items[1]!.id).toBe(before.items.find((i) => i.path === "/t/a.bin")!.id);
          expect(h.calls("upload_delete")).toHaveLength(0);
        });
      }
    }
  }

  it("a session that holds fewer bytes than the total, or more, is never saved: Fatal session_size, no upload_save; receipts out of order or short of the total: Fatal before any request", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(20, 68);
    const p = h.provider;
    const receipts = [
      { partNumber: 1, etag: "pc-1-10" },
      { partNumber: 2, etag: "pc-2-10" },
    ];
    // Fewer: only the first part was written, the receipts claim both.
    const short = await begun(p, "t/short.bin", { partSize: 10, totalSize: 20 });
    await sendPart(p, short, bytes, 10, 1);
    const e1 = await failure(p.finishUpload(short, receipts));
    expect(e1).toBeInstanceOf(Fatal);
    expect((e1 as Fatal).code).toBe("session_size");
    // More: both parts, then 3 bytes more written to the session behind the adapter's back.
    const long = await begun(p, "t/long.bin", { partSize: 10, totalSize: 20 });
    await sendPart(p, long, bytes, 10, 1);
    await sendPart(p, long, bytes, 10, 2);
    const extra = await h.fake.handle(
      new Request(`https://${HOSTS.us}/upload_write?uploadid=${String(long["id"])}&uploadoffset=20`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/octet-stream", "content-length": "3" },
        body: new Uint8Array([1, 2, 3]),
      }),
    );
    expect(((await extra.json()) as { result: number }).result).toBe(0);
    const e2 = await failure(p.finishUpload(long, receipts));
    expect((e2 as Fatal).code).toBe("session_size");
    expect(h.calls("upload_save")).toHaveLength(0);
    expect(await p.stat("t/short.bin")).toBeNull();
    expect(await p.stat("t/long.bin")).toBeNull();
    // Receipts that do not make the file: nothing is asked.
    const n = h.seen.length;
    for (const bad of [[], [receipts[1]!, receipts[0]!], [receipts[0]!], [{ partNumber: 1, etag: "dbx-1-10" }, receipts[1]!]]) {
      expect(await failure(p.finishUpload(long, bad))).toBeInstanceOf(Fatal);
    }
    expect(await failure(p.finishUpload(long, receipts, new Uint8Array(1)))).toBeInstanceOf(Fatal);
    expect(h.seen.length).toBe(n);
  });

  it("a second write to a session while the first is still being received: refused (2068, Transient); after the first ends the retry finds the part done; the saved file's digest is right", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(20, 69);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 10, totalSize: 20 });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let step = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (step === 0) {
          step = 1;
          c.enqueue(bytes.slice(0, 5));
        } else if (step === 1) {
          step = 2;
          await gate;
          c.enqueue(bytes.slice(5, 10));
        } else {
          c.close();
        }
      },
    });
    // The first write's body reaches the fake through a stream that says when the fake first reads it:
    // the fake marks the session as receiving before it reads a byte, so from then on the first write
    // is in flight there (no timer decides it).
    let fakeReading = () => {};
    const reading = new Promise<void>((resolve) => {
      fakeReading = resolve;
    });
    let hooked = 0;
    h.setHook((req) => {
      if (new URL(req.url).pathname !== "/upload_write" || hooked++ > 0 || req.body === null) return null;
      const src = req.body.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(c) {
            fakeReading();
            const r = await src.read();
            if (r.done) c.close();
            else c.enqueue(r.value);
          },
        },
        { highWaterMark: 0 },
      );
      return h.fake.handle(new Request(req.url, { method: "PUT", headers: req.headers, body }));
    });
    const first = p.uploadPart(s, 1, slow, 10);
    await reading;
    expect(step).toBeGreaterThanOrEqual(1);
    const second = await failure(sendPart(p, s, bytes, 10, 1));
    expect(second).toBeInstanceOf(Transient);
    expect((second as Transient).code).toBe("r2068");
    release();
    expect(await first).toEqual({ partNumber: 1, etag: "pc-1-10" });
    h.setHook(null);
    expect(await sendPart(p, s, bytes, 10, 1)).toEqual({ partNumber: 1, etag: "pc-1-10" });
    const r2 = await sendPart(p, s, bytes, 10, 2);
    expect(writesOf(h)).toEqual([
      [0, 10],
      [0, 10],
      [10, 10],
    ]);
    await p.finishUpload(s, [{ partNumber: 1, etag: "pc-1-10" }, r2]);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  for (const n of [1, 2, 3]) {
    it(`a stale size after the save (staleSizeAfterSave ${n}): ${n < 3 ? `${n + 1} stat calls a second apart, then done` : "three stat calls a second apart, then Fatal size_differs (the file is saved all the same)"}`, async () => {
      const h = harness({ fake: { staleSizeAfterSave: n } });
      await h.folder("t");
      const bytes = testBytes(25, 70);
      const { s, receipts } = await allParts(h.provider, "t/a.bin", bytes, 10);
      const from = h.seen.length;
      const e = await failure(h.provider.finishUpload(s, receipts)).catch(() => null);
      const stats = Math.min(n + 1, 3);
      expect(since(h, from)).toEqual(["upload_info", "stat", "upload_save", ...Array<string>(stats).fill("stat")]);
      expect(h.sleeps).toEqual(Array<number>(stats).fill(1000));
      if (n < 3) {
        expect(e).toBeNull();
      } else {
        expect(e).toBeInstanceOf(Fatal);
        expect((e as Fatal).code).toBe("size_differs");
      }
      await expectSameBytes(await collect(await h.provider.read("t/a.bin")), bytes);
    });
  }

  it("abortUpload: the session is gone (pendingSessions 0; its probe answers 2067); a second abort, and an abort of a session pCloud removed, succeed", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 71);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", HINT);
    await sendPart(p, s, bytes, 10, 1);
    expect(h.fake.pendingSessions()).toBe(1);
    await p.abortUpload(s);
    expect(h.fake.pendingSessions()).toBe(0);
    expect(new URLSearchParams(h.calls("upload_delete")[0]!.body).get("uploadid")).toBe(s["id"]);
    await p.abortUpload(s);
    expectSessionGone(await failure(sendPart(p, s, bytes, 10, 2)), s);
    const other = await begun(p, "t/b.bin", HINT);
    await h.ctl("__expire-session", { uploadid: other["id"] });
    await p.abortUpload(other);
    expect(h.calls("upload_delete")).toHaveLength(3);
    expect(await p.stat("t/a.bin")).toBeNull();
    // A handle that is not one of ours: Fatal before any request.
    const n = h.seen.length;
    expect(await failure(p.abortUpload({ kind: "pcloud", path: "t/a.bin" }))).toBeInstanceOf(Fatal);
    expect(h.seen.length).toBe(n);
  });

  it("an abort that pCloud answers 5000 on every try: Transient after the retries (the engine keeps the session for the janitor)", async () => {
    const h = harness();
    await h.folder("t");
    const s = await begun(h.provider, "t/a.bin", HINT);
    await h.fault({ pathPrefix: "/upload_delete:", result: 5000, count: 4 });
    const e = await failure(h.provider.abortUpload(s));
    expect(e).toBeInstanceOf(Transient);
    expect(h.calls("upload_delete")).toHaveLength(4);
    expect(h.fake.pendingSessions()).toBe(1);
  });

  it("a session belongs to the token that made it: another token's probe answers 2067 (a reconnect's new token included)", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 72);
    const s = await begun(h.provider, "t/a.bin", HINT);
    const other = h.make({ tokens: staticTokens(TOKEN_B) });
    expectSessionGone(await failure(sendPart(other, s, bytes, 10, 1)), s);
    expect(await sendPart(h.provider, s, bytes, 10, 1)).toEqual({ partNumber: 1, etag: "pc-1-10" });
  });

  it("upload_save with a cached folder id answering 2005 (the folder went): the id evicted, the folder made again, the save sent once more", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 73);
    const p = h.provider;
    const { s, receipts } = await allParts(p, "t/d/a.bin", bytes, 10);
    await h.ctl("__delete", { path: "/t/d", kind: "folder" });
    const n = h.seen.length;
    await p.finishUpload(s, receipts);
    expect(since(h, n)).toEqual(["upload_info", "stat", "upload_save", "createfolderifnotexists", "stat", "upload_save"]);
    await expectSameBytes(await collect(await p.read("t/d/a.bin")), bytes);
  });

  it("a save onto a temp name keeps the file's id: the engine's move then goes by ids; a save onto any other name keeps none", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 74);
    const p = h.provider;
    const temp = await allParts(p, `t/${TEMP}`, bytes, 10);
    await p.finishUpload(temp.s, temp.receipts);
    await p.move(`t/${TEMP}`, "t/final.bin");
    const byIds = new URLSearchParams(h.calls("renamefile")[0]!.body);
    expect(byIds.has("fileid")).toBe(true);
    expect(byIds.get("toname")).toBe("final.bin");
    expect(byIds.has("path")).toBe(false);
    const plain = await allParts(p, "t/plain.bin", bytes, 10);
    await p.finishUpload(plain.s, plain.receipts);
    await p.move("t/plain.bin", "t/other.bin");
    expect(new URLSearchParams(h.calls("renamefile")[1]!.body).get("path")).toBe("/t/plain.bin");
    await expectSameBytes(await collect(await p.read("t/final.bin")), bytes);
    await expectSameBytes(await collect(await p.read("t/other.bin")), bytes);
  });
});

describe("upload sessions and write access (R14; support 2026-12-08: 2003 on write calls)", () => {
  it("an app without write access: beginUpload is Fatal access_denied at its first write call, not retried, and no session was made (under a folder: createfolderifnotexists answers first; at the root: the name's stat, a read that works, then upload_create)", async () => {
    const h = harness({ fake: { writeAccess: false } });
    await h.folder("t");
    const hint = { partSize: 10, totalSize: 25 };
    for (const [path, methods] of [
      ["t/a.bin", ["createfolderifnotexists"]],
      ["a.bin", ["stat", "upload_create"]],
    ] as const) {
      const n = h.seen.length;
      const e = await failure(h.make().beginUpload(path, hint));
      expect(e, path).toBeInstanceOf(Fatal);
      expect((e as Fatal).code, path).toBe("access_denied");
      expect(since(h, n), path).toEqual(methods);
      await expectClean(e, h);
    }
    expect(h.fake.pendingSessions()).toBe(0);
    expect(h.sleeps).toEqual([]);
  });

  it("2003 forced on upload_create, on a part's upload_write and on upload_save: Fatal access_denied each, one request for that call, the file at the path untouched", async () => {
    const h = harness();
    const old = testBytes(9, 75);
    await h.seed("t/a.bin", old);
    const bytes = testBytes(25, 76);
    const p = h.provider;
    const denied = async (op: Promise<unknown>, method: string) => {
      const before = h.calls(method).length;
      const e = await failure(op);
      expect(e, method).toBeInstanceOf(Fatal);
      expect((e as Fatal).code, method).toBe("access_denied");
      expect(h.calls(method).length - before, method).toBe(1);
      await expectSameBytes(await collect(await p.read("t/a.bin")), old);
    };
    await h.fault({ pathPrefix: "/upload_create:", result: 2003 });
    await denied(p.beginUpload("t/a.bin", HINT), "upload_create");
    const s = await begun(p, "t/a.bin", HINT);
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", result: 2003 });
    await denied(sendPart(p, s, bytes, 10, 1), "upload_write");
    const f = await allParts(p, "t/a.bin", bytes, 10);
    await h.fault({ pathPrefix: "/upload_save:/t/a.bin/", result: 2003 });
    await denied(p.finishUpload(f.s, f.receipts), "upload_save");
    expect(h.sleeps).toEqual([]);
  });
});

describe("upload sessions and ten idle days (support 2026-12-08: a session lives 10 days from its last use; the fake's clock)", () => {
  it("two parts, then 10 days and a minute: the third part is NotFound, and a new session sends the whole file", async () => {
    const { h, clock } = clocked();
    await h.folder("t");
    const bytes = testBytes(30, 77);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 10, totalSize: 30 });
    await sendPart(p, s, bytes, 10, 1);
    await sendPart(p, s, bytes, 10, 2);
    clock.now += 10 * DAY + 60_000;
    expectSessionGone(await failure(sendPart(p, s, bytes, 10, 3)), s);
    const again = await allParts(p, "t/a.bin", bytes, 10);
    expect(again.s["id"]).not.toBe(s["id"]);
    await p.finishUpload(again.s, again.receipts);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  it("9 days between parts, and exactly 10 days before the last: the upload goes on (every call is a use)", async () => {
    const { h, clock } = clocked();
    await h.folder("t");
    const bytes = testBytes(30, 78);
    const p = h.provider;
    const s = await begun(p, "t/a.bin", { partSize: 10, totalSize: 30 });
    const r1 = await sendPart(p, s, bytes, 10, 1);
    clock.now += 9 * DAY;
    const r2 = await sendPart(p, s, bytes, 10, 2);
    clock.now += 10 * DAY;
    const r3 = await sendPart(p, s, bytes, 10, 3);
    clock.now += 9 * DAY;
    await p.finishUpload(s, [r1, r2, r3]);
    await expectSameBytes(await collect(await p.read("t/a.bin")), bytes);
  });

  it("10 days and a minute between the last part and the save: NotFound from finishUpload, nothing at the path", async () => {
    const { h, clock } = clocked();
    await h.folder("t");
    const bytes = testBytes(30, 79);
    const p = h.provider;
    const { s, receipts } = await allParts(p, "t/a.bin", bytes, 10);
    clock.now += 10 * DAY + 60_000;
    expectSessionGone(await failure(p.finishUpload(s, receipts)), s);
    expect(await p.stat("t/a.bin")).toBeNull();
    expect(h.calls("upload_save")).toHaveLength(0);
  });
});

describe("Task 6 review, fix round 1", () => {
  it("I-1: the write deadline (bodyHeadersMs 30) aborts the upload_write request: Transient 'timed out', its signal aborted, one write, never retried; the same for uploadfile", async () => {
    const h = harness();
    await h.folder("t");
    const held: { path: string; signal: AbortSignal | null }[] = [];
    // A server that takes the request and never answers: only the adapter's deadline ends it.
    const stalling = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (path !== "/upload_write" && path !== "/uploadfile") return h.fetch(input, init);
      const signal = init?.signal ?? null;
      held.push({ path, signal });
      return new Promise<Response>((_, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as typeof fetch;
    const p = h.make({ deps: { fetch: stalling, timeouts: { bodyHeadersMs: 30 } } });
    const s = await begun(p, "t/a.bin", HINT);
    const e = await failure(sendPart(p, s, testBytes(25, 80), 10, 1));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).message).toMatch(/timed out/);
    expect(held.map((x) => x.path)).toEqual(["/upload_write"]);
    expect(held[0]!.signal?.aborted).toBe(true);
    expect(h.calls("upload_info")).toHaveLength(1);
    const w = await failure(put(p, `t/${TEMP}`, testBytes(10, 81)));
    expect(w).toBeInstanceOf(Transient);
    expect((w as Transient).message).toMatch(/timed out/);
    expect(held.map((x) => x.path)).toEqual(["/upload_write", "/uploadfile"]);
    expect(held[1]!.signal?.aborted).toBe(true);
    expect(h.sleeps).toEqual([]);
  });

  it("I-2: a refused token (2094) at a part's upload_write: rejected; with a token source that answers the same token, the AuthExpired itself; with a reconnect's token in the store, Transient (the step sends the part again), nothing marked; one write each", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 82);
    const s = await begun(h.provider, "t/a.bin", HINT);
    await h.fault({ method: "PUT", pathPrefix: "/upload_write:", result: 2094 });
    const e = await failure(sendPart(h.provider, s, bytes, 10, 1));
    expect(e).toBeInstanceOf(AuthExpired);
    expect(h.tokens.rejected).toEqual([TOKEN]);
    expect(h.calls("upload_write")).toHaveLength(1);
    await expectClean(e, h);

    const store = memoryTokenStore(await pcloudSet(TOKEN));
    const h2 = harness({ tokens: fixedAccessTokens(TOKEN, store) });
    await h2.folder("t");
    const s2 = await begun(h2.provider, "t/a.bin", HINT);
    store.force(await pcloudSet(TOKEN_B));
    await h2.fault({ method: "PUT", pathPrefix: "/upload_write:", result: 2094 });
    const t = await failure(sendPart(h2.provider, s2, bytes, 10, 1));
    expect(t).toBeInstanceOf(Transient);
    expect(h2.tokens.rejected).toEqual([TOKEN]);
    expect(h2.calls("upload_write")).toHaveLength(1);
    expect(store.marks).toEqual([]);
  });

  it("M-1: beginUpload without a usable hint, or for a name whose save form would be over MAX_FORM_BYTES: Fatal before any request (path_too_long for the second), no session", async () => {
    const h = harness();
    const p = h.provider;
    const hints = [undefined, { partSize: 0, totalSize: 10 }, { partSize: 10, totalSize: 0 }, { partSize: 1.5, totalSize: 10 }, { partSize: 10, totalSize: -1 }];
    for (const hint of hints) expect(await failure(p.beginUpload("t/a.bin", hint)), JSON.stringify(hint)).toBeInstanceOf(Fatal);
    // A path of 4,001 bytes (with MAX_FORM_BYTES at 12,288, E1, no path of 4,000 bytes is over a form).
    const name = `${String.fromCodePoint(0xe9).repeat(1999)}a`;
    const e = await failure(p.beginUpload(`t/${name}`, HINT));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("path_too_long");
    expect(h.seen).toHaveLength(0);
    expect(h.fake.pendingSessions()).toBe(0);
  });

  it("M-2: a save whose folder is gone again (a second 2005, or 2002 while the folder is made again) is Transient folder_gone, never NotFound; the session stays and the step's next try saves", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 83);
    const p = h.provider;
    const { s, receipts } = await allParts(p, "t/d/a.bin", bytes, 10);
    // A second 2005.
    await h.fault({ pathPrefix: "/upload_save:", result: 2005, count: 2 });
    let n = h.seen.length;
    const e1 = await failure(p.finishUpload(s, receipts));
    expect(e1).toBeInstanceOf(Transient);
    expect((e1 as Transient).code).toBe("folder_gone");
    expect(since(h, n)).toEqual(["upload_info", "stat", "upload_save", "createfolderifnotexists", "upload_save"]);
    // A 2005, then the folder cannot be made again (2002 twice: R13 makes the parent and asks once more).
    // The second 2005 above evicted the folder's id (Task 7, N-1), so this try resolves it first
    // (the first createfolderifnotexists, not faulted: `nth: 2`).
    await h.fault({ pathPrefix: "/upload_save:", result: 2005 });
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/d/", result: 2002, count: 2, nth: 2 });
    n = h.seen.length;
    const e2 = await failure(p.finishUpload(s, receipts));
    expect(e2).toBeInstanceOf(Transient);
    expect((e2 as Transient).code).toBe("folder_gone");
    expect(since(h, n)).toEqual([
      "upload_info",
      "stat",
      "createfolderifnotexists",
      "upload_save",
      "createfolderifnotexists",
      "createfolderifnotexists",
      "createfolderifnotexists",
    ]);
    await expectClean(e1, h);
    await expectClean(e2, h);
    // The session was never touched: the next try saves.
    await p.finishUpload(s, receipts);
    await expectSameBytes(await collect(await p.read("t/d/a.bin")), bytes);
  });

  it("(Task 7, N-1) a save whose folder is gone again evicts the id pCloud refused: the step's next try resolves the folder afresh before its save, and saves", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 84);
    const p = h.provider;
    const { s, receipts } = await allParts(p, "t/d/a.bin", bytes, 10);
    await h.fault({ pathPrefix: "/upload_save:", result: 2005, count: 2 });
    const e = await failure(p.finishUpload(s, receipts));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("folder_gone");
    await expectClean(e, h);
    // Without the eviction the cached id would be sent again (upload_save first).
    const n = h.seen.length;
    await p.finishUpload(s, receipts);
    expect(since(h, n)).toEqual(["upload_info", "stat", "createfolderifnotexists", "upload_save"]);
    await expectSameBytes(await collect(await p.read("t/d/a.bin")), bytes);
  });
});

describe("Task 9 review: no file at a folder's name (I-1, R7), and a pair check that could not look leaves no folder (I-2)", () => {
  it("I-1: a move (by ids and by paths) and a copy onto a name a folder holds: Fatal not_a_file after one stat, no renamefile or copyfile; the folder, the source and the temp untouched", async () => {
    const h = harness();
    await h.folder("t/x");
    await h.seed("t/src.bin", testBytes(10, 90));
    await put(h.provider, `t/${TEMP}`, testBytes(12, 91));
    const ops: [string, () => Promise<void>][] = [
      ["move by ids", () => h.provider.move(`t/${TEMP}`, "t/x")],
      ["move by paths", () => h.provider.move("t/src.bin", "t/x")],
      ["copy", () => h.provider.copy("t/src.bin", "t/x")],
    ];
    for (const [what, op] of ops) {
      const n = h.seen.length;
      const e = await failure(op());
      expect(e, what).toBeInstanceOf(Fatal);
      expect((e as Fatal).code, what).toBe("not_a_file");
      expect(since(h, n), what).toEqual(["stat"]);
    }
    const items = (await h.dump("t")).items.map((i) => [i.path, i.kind]);
    expect(items).toContainEqual(["/t/x", "folder"]);
    expect(items).not.toContainEqual(["/t/x", "file"]);
    expect(items).toContainEqual(["/t/src.bin", "file"]);
    expect(items).toContainEqual([`/t/${TEMP}`, "file"]);
  });

  it("I-1: a write of a name a folder holds: Fatal not_a_file before any upload, the body cancelled; a file at the name is replaced; nothing there: written", async () => {
    const h = harness();
    await h.folder("t/x");
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (c) => c.enqueue(testBytes(5, 92)),
        cancel: () => {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const e = await failure(h.provider.write("t/x", body, 5));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_file");
    expect(cancelled).toBe(true);
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat"]);
    expect(h.calls("uploadfile")).toHaveLength(0);
    await h.seed("t/f.bin", testBytes(7, 93));
    await put(h.provider, "t/f.bin", testBytes(8, 94));
    await expectSameBytes(await collect(await h.provider.read("t/f.bin")), testBytes(8, 94));
    await put(h.provider, "t/g.bin", testBytes(9, 95));
    await expectSameBytes(await collect(await h.provider.read("t/g.bin")), testBytes(9, 95));
    expect(await temps(h)).toEqual([]);
  });

  it("I-1: finishUpload onto a name a folder holds: Fatal not_a_file after the probe and one stat, no upload_save; the session stays (the engine aborts it)", async () => {
    const h = harness();
    await h.folder("t");
    const bytes = testBytes(25, 96);
    const { s, receipts } = await allParts(h.provider, "t/x", bytes, 10);
    await h.folder("t/x");
    const n = h.seen.length;
    const e = await failure(h.provider.finishUpload(s, receipts));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_file");
    expect(since(h, n)).toEqual(["upload_info", "stat"]);
    expect(h.calls("upload_save")).toHaveLength(0);
    expect(h.fake.pendingSessions()).toBe(1);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind)).toEqual(["folder"]);
  });

  it("I-1: a folder this instance holds (mkdirs) at the target: not_a_file with no request at all", async () => {
    const h = harness();
    await h.folder("t");
    await h.provider.mkdirs("t/d");
    await put(h.provider, `t/${TEMP}`, testBytes(4, 97));
    const n = h.seen.length;
    const e = await failure(h.provider.move(`t/${TEMP}`, "t/d"));
    expect((e as Fatal).code).toBe("not_a_file");
    expect(h.seen).toHaveLength(n);
  });

  it("I-2: a pair check whose stat fails retryably removes the empty folder it just made; another instance (a retried step) makes it anew, looks, and with a file of the name fails not_a_folder; no folder is left", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 98));
    await h.fault({ pathPrefix: "/stat:/t/x/", result: 5000, count: 4 });
    const e = await failure(h.provider.mkdirs("t/x"));
    expect(e).toBeInstanceOf(Transient);
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat", "stat", "stat", "stat", "deletefolder"]);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind)).toEqual(["file"]);
    const n = h.seen.length;
    const again = await failure(h.make().mkdirs("t/x"));
    expect((again as Fatal).code).toBe("not_a_folder");
    expect(since(h, n)).toEqual(["createfolderifnotexists", "stat", "deletefolder"]);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind)).toEqual(["file"]);
  });
  it("re-review M-c: a folder that was already there (the create's answer lost: created: false on the repeat) whose pair check fails retryably is never removed", async () => {
    const h = harness();
    await h.folder("t/d");
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/d/", lost: true });
    await h.fault({ pathPrefix: "/stat:/t/d/", result: 5000, count: 4 });
    const e = await failure(h.provider.mkdirs("t/d"));
    expect(e).toBeInstanceOf(Transient);
    expect(h.paths()).toEqual(["createfolderifnotexists", "createfolderifnotexists", "stat", "stat", "stat", "stat"]);
    expect(h.calls("deletefolder")).toHaveLength(0);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/d").map((i) => i.kind)).toEqual(["folder"]);
  });

  it("re-review M-a: a create of folder x still pending (about to fail not_a_folder: a file x is there) does not refuse a replace of that file: the replace waits for it, then looks; the file is replaced and no folder x comes to exist", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 99));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let held = false;
    // The pair check's stat of the new folder x waits at the gate: the create stays pending.
    h.setHook(async (req) => {
      if (!held && new URL(req.url).pathname === "/stat" && new URLSearchParams(await req.clone().text()).get("path") === "/t/x") {
        held = true;
        await gate;
      }
      return null;
    });
    const p = h.provider;
    const made = p.mkdirs("t/x");
    const replaced = put(p, "t/x", testBytes(8, 100)).then(
      () => "done",
      (e: unknown) => e,
    );
    setTimeout(release, 100);
    expect(((await failure(made)) as Fatal).code).toBe("not_a_folder");
    expect(await replaced).toBe("done");
    h.setHook(null);
    await expectSameBytes(await collect(await p.read("t/x")), testBytes(8, 100));
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind)).toEqual(["file"]);
    expect(await temps(h)).toEqual([]);
  });

  it("re-review M-b: beginUpload of a name a folder holds fails not_a_file before any session (no upload_create, no part); a path whose stat form is over MAX_FORM_BYTES is path_too_long before any request; a temp name is not looked at", async () => {
    const h = harness();
    await h.folder("t/x");
    const e = await failure(h.provider.beginUpload("t/x", HINT));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBe("not_a_file");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat"]);
    expect(h.calls("upload_create")).toHaveLength(0);
    expect(h.fake.pendingSessions()).toBe(0);
    // A path of 4,002 bytes (with MAX_FORM_BYTES at 12,288, E1, no path of 4,000 bytes is over a form).
    const n = h.seen.length;
    const long = await failure(h.provider.beginUpload(`t/${String.fromCharCode(0xe9).repeat(1997)}/a.bin`, HINT));
    expect((long as Fatal).code).toBe("path_too_long");
    expect(h.seen).toHaveLength(n);
    const m = h.seen.length;
    await begun(h.provider, `t/${TEMP}`, HINT);
    expect(since(h, m)).toEqual(["upload_create"]);
  });

  it("re-review M-d: a target whose stat answers neither a file nor a folder is the plain Fatal (no code), not not_a_file; nothing is uploaded", async () => {
    const h = harness();
    await h.seed("t/b.bin", testBytes(5, 101));
    h.setAfter(async (res, req) => {
      if (new URL(req.url).pathname !== "/stat") return res;
      const text = (await res.text()).replace(/"isfolder": (true|false)/, '"isfolder": "maybe"');
      return new Response(text, { status: res.status, headers: res.headers });
    });
    const e = await failure(put(h.provider, "t/b.bin", testBytes(6, 102)));
    h.setAfter(null);
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Fatal).code).toBeNull();
    expect((e as Error).message).toContain("neither a file nor a folder");
    expect(h.paths()).toEqual(["createfolderifnotexists", "stat"]);
    expect(h.calls("uploadfile")).toHaveLength(0);
  });
  it("the owner's ruling: an empty folder that was already there beside a file of its name (created: false on a repeated create) is never deleted; the write under it fails not_a_folder and nothing is uploaded", async () => {
    const h = harness();
    await h.seed("t/x", testBytes(5, 103));
    await h.folder("t/x");
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind).sort()).toEqual(["file", "folder"]);
    // A repeated create (the first answer lost) makes the adapter look; the folder answers created: false.
    await h.fault({ pathPrefix: "/createfolderifnotexists:/t/x/", lost: true });
    const e = await failure(put(h.provider, "t/x/a.bin", testBytes(3, 104)));
    expect((e as Fatal).code).toBe("not_a_folder");
    expect(h.paths()).toEqual(["createfolderifnotexists", "createfolderifnotexists", "stat"]);
    expect(h.calls("deletefolder")).toHaveLength(0);
    expect(h.calls("uploadfile")).toHaveLength(0);
    expect((await h.dump("t")).items.filter((i) => i.path === "/t/x").map((i) => i.kind).sort()).toEqual(["file", "folder"]);
  });
});
