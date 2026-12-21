// The Dropbox adapter (API v2), Dropbox plan Task 4: errors, the argument header, listing, stat,
// ranged and conditional reads, readWithEntry, the connection test. It runs against private
// instances of the fake Dropbox (test/fakes/fake-dropbox.ts), whose `handle` is injected as fetch
// behind a recorder; `classifyDropbox` and `errorTags` are also driven directly with built
// responses. Task 5: small writes, mkdirs, delete, move, copy, the case rule, the write lock and
// lost answers, and the shared provider contract for every case that needs no parts. Upload
// sessions are Task 6's.
import { describe, expect, it } from "vitest";
import { MAX_REQUEST_BODY } from "../../../shared/request-limit.js";
import { staticTokens, type AccessTokens } from "../../../src/oauth/tokens.js";
import { BODY_HEADERS_TIMEOUT_MS, uploadDeadlineMs } from "../../../src/providers/http.js";
import {
  appendHeadersMs,
  classifyDropbox,
  createDropboxProvider,
  DROPBOX_CASE_SENSITIVE_NAMES,
  DropboxOffsetMismatch,
  errorTags,
  headerJson,
  SESSION_GONE,
  SIMPLE_UPLOAD_MAX,
  type DropboxConfig,
  type DropboxDeps,
} from "../../../src/providers/dropbox.js";
import {
  AuthExpired,
  Fatal,
  NotFound,
  PreconditionFailed,
  ProviderError,
  RateLimited,
  Transient,
  type Entry,
  type PartReceipt,
  type Provider,
  type UploadSession,
} from "../../../src/providers/types.js";
import { dropboxContentHash } from "../../fakes/dropbox-helpers.js";
import { createFakeDropbox, type FakeDropboxOptions } from "../../fakes/fake-dropbox.js";
import { collect, streamOf, testBytes } from "./contract.js";

const TOKEN = "sl.fake-dropbox-access-token-NeverLeak";
const ACCOUNT_ID = "dbid:AAFakeAdapterAccount00000000000000000";
const API = "https://api.dropboxapi.com";
const CONTENT = "https://content.dropboxapi.com";
/** A code as the engine and the item texts accept it (src/engine/provider-errors.ts CODE). */
const CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** The backslash that opens a JSON escape, built without typing one. */
const BS = String.fromCharCode(92);

function config(over: Partial<DropboxConfig> = {}): DropboxConfig {
  return {
    clientId: "dbxappkey0000001",
    clientSecret: "dropbox-app-secret-NeverLeak",
    refreshToken: "dropbox-refresh-NeverLeak",
    accountId: ACCOUNT_ID,
    account: "someone@example.com",
    ...over,
  };
}

interface Seen {
  method: string;
  url: URL;
  auth: string | null;
  redirect: string;
  contentType: string | null;
  arg: string | null;
  range: string | null;
  body: string;
  /** The body's length in bytes. */
  bytes: number;
  status: number;
  /** The cache mode the adapter asked for (bug 2026-11-30: never Cloudflare's cache). */
  cache: string | undefined;
}

/** The cache mode a fetch call asked for: its init's, else its Request's (the adapter's own arguments). */
const cacheOf = (input: RequestInfo | URL, init?: RequestInit): string | undefined =>
  init?.cache ?? (input instanceof Request ? input.cache : undefined);

/** Answers a request instead of the fake (null: let the fake answer). */
type Hook = (req: Request) => Promise<Response | null> | Response | null;
/** Rewrites the fake's answer. */
type After = (res: Response, req: Request) => Response;

interface HarnessOptions {
  fake?: FakeDropboxOptions;
  tokens?: AccessTokens;
  timeouts?: DropboxDeps["timeouts"];
  attempts?: number;
  /** The retry waits really wait (1 ms each, whatever was asked), so a request in flight can end meanwhile. */
  realSleep?: boolean;
}

function b64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A private fake Dropbox, a recording fetch, and a provider over it. */
function harness(o: HarnessOptions = {}) {
  const fake = createFakeDropbox({ ...o.fake, account: { accountId: ACCOUNT_ID, ...o.fake?.account } });
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  let hook: Hook | null = null;
  let after: After | null = null;

  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const raw = new Uint8Array(await req.clone().arrayBuffer());
    const entry: Seen = {
      method: req.method,
      url: new URL(req.url),
      auth: req.headers.get("authorization"),
      redirect: req.redirect,
      contentType: req.headers.get("content-type"),
      arg: req.headers.get("dropbox-api-arg"),
      range: req.headers.get("range"),
      // Only small bodies (the JSON of an RPC call) are kept as text: decoding megabytes of data
      // appends is slow and nothing reads them.
      body: raw.length <= 64 * 1024 ? new TextDecoder().decode(raw) : "",
      bytes: raw.length,
      status: 0,
      cache: cacheOf(input, init),
    };
    seen.push(entry);
    const h = hook;
    const hooked = h === null ? null : await h(req);
    let res = hooked ?? (await fake.handle(req));
    if (hooked === null && after !== null) res = after(res, req);
    entry.status = res.status;
    return res;
  }) as typeof fetch;

  const make = (extra: { tokens?: AccessTokens; cfg?: Partial<DropboxConfig> } = {}): Provider => {
    const deps: DropboxDeps = {
      fetch: fetchFn,
      tokens: extra.tokens ?? o.tokens ?? staticTokens(TOKEN),
      retry: {
        sleep: async (ms: number) => {
          sleeps.push(ms);
          if (o.realSleep === true) await new Promise((resolve) => setTimeout(resolve, 1));
        },
        ...(o.attempts === undefined ? {} : { attempts: o.attempts }),
      },
    };
    if (o.timeouts !== undefined) deps.timeouts = o.timeouts;
    return createDropboxProvider(config(extra.cfg), deps);
  };

  const ctl = async (name: string, body: unknown): Promise<void> => {
    const r = await fake.handle(
      new Request(`${API}/${name}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    );
    await r.body?.cancel();
    expect(r.status, name).toBe(204);
  };

  return {
    fake,
    seen,
    sleeps,
    make,
    provider: make(),
    ctl,
    setHook(h: Hook | null) {
      hook = h;
    },
    setAfter(a: After | null) {
      after = a;
    },
    /** Creates or replaces the file `/<path>` out of band (parents created). */
    async seed(path: string, bytes: Uint8Array, extra: Record<string, unknown> = {}) {
      await ctl("__seed", { path: `/${path}`, bytes: b64(bytes), ...extra });
    },
    async folder(path: string) {
      await ctl("__seed", { path: `/${path}`, kind: "folder" });
    },
    /** The fake's items under `/<prefix>/` (folded), as `/__dump` lists them. */
    async items(prefix: string): Promise<DumpItem[]> {
      const r = await fake.handle(new Request(`${API}/__dump?prefix=${encodeURIComponent(`/${prefix}/`)}`));
      return ((await r.json()) as { items: DumpItem[] }).items;
    },
    /** Requests sent to `route` ("files/upload"). */
    sent(route: string): Seen[] {
      return seen.filter((s) => s.url.pathname === `/2/${route}`);
    },
  };
}

interface DumpItem {
  path: string;
  kind: string;
  id: string;
  rev: string | null;
  size: number | null;
}

/**
 * Megabytes compared by length and SHA-256: vitest's toEqual walks a typed array element by
 * element (millions of keys for a few MiB), seconds per file.
 */
async function expectSameBytes(actual: Uint8Array, expected: Uint8Array): Promise<void> {
  const sha = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
  expect(actual.length).toBe(expected.length);
  expect(await sha(actual)).toBe(await sha(expected));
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

async function listAll(p: Provider, dir: string): Promise<{ entries: Entry[]; pages: number; unsupported: { path: string; reason?: string }[] }> {
  const entries: Entry[] = [];
  const unsupported: { path: string; reason?: string }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await p.list(dir, cursor);
    entries.push(...page.entries);
    unsupported.push(...(page.unsupported ?? []));
    cursor = page.cursor;
    pages++;
    if (pages > 1000) throw new Error("list did not terminate");
  } while (cursor !== undefined);
  return { entries, pages, unsupported };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** An endpoint error as Dropbox writes it, with a user_message that names a path (never passed on). */
const endpoint = (error: unknown, summary = "x/..") =>
  json(409, { error_summary: summary, error, user_message: { locale: "en", text: "/private/Secret-NeverLeak.txt" } });

// ------------------------------------------------------------------------------- headerJson

describe("headerJson (the Dropbox-API-Arg header)", () => {
  it("leaves ASCII alone and escapes every character above 0x7E, 0x7F included, as backslash-u and four hex digits", () => {
    expect(headerJson({ path: "/plain/a b~!.txt" })).toBe('{"path":"/plain/a b~!.txt"}');
    expect(headerJson({ path: "/é" })).toBe(`{"path":"/${BS}u00e9"}`);
    // An emoji outside the BMP: its two surrogates, each escaped.
    expect(headerJson({ path: "/🚀" })).toBe(`{"path":"/${BS}ud83d${BS}ude80"}`);
    expect(headerJson({ path: `/a${String.fromCharCode(0x7f)}b` })).toBe(`{"path":"/a${BS}u007fb"}`);
    // JSON.stringify's own escapes stay (a quote, a backslash, a control character).
    expect(headerJson({ path: `"${BS}${String.fromCharCode(1)}` })).toBe(`{"path":"${BS}"${BS}${BS}${BS}u0001"}`);
    // The result is printable ASCII only and parses back to the same value.
    const odd = { path: "/ünïcödé 🚀/日本語", mode: { ".tag": "update", update: "0123456789abcdef" } };
    const h = headerJson(odd);
    for (let i = 0; i < h.length; i++) expect(h.charCodeAt(i)).toBeLessThanOrEqual(0x7e);
    expect(JSON.parse(h)).toEqual(odd);
  });
});

// ------------------------------------------------------------------------------- errorTags

describe("errorTags (the tag walker)", () => {
  it("takes the tag of a member object and follows it; stops at a null member; stops at a void tag with no member", () => {
    // A member object: followed.
    expect(errorTags({ ".tag": "path", path: { ".tag": "conflict", conflict: { ".tag": "file" } } })).toEqual(["path", "conflict", "file"]);
    // A nullable member without a value (Gate 0 1b): the tag is taken, the walk stops.
    expect(errorTags({ ".tag": "path", path: { ".tag": "malformed_path", malformed_path: null } })).toEqual(["path", "malformed_path"]);
    // A void tag with no member at all (Gate 0 2h): the tag is taken, the walk stops.
    expect(errorTags({ ".tag": "closed" })).toEqual(["closed"]);
    expect(errorTags({ ".tag": "lookup_failed", lookup_failed: { ".tag": "not_found" } })).toEqual(["lookup_failed", "not_found"]);
    // A struct member's fields stand beside ".tag": a plain value ends the walk ...
    expect(errorTags({ ".tag": "incorrect_offset", correct_offset: 5_000_000 })).toEqual(["incorrect_offset"]);
    // ... a union among them is followed (upload's UploadWriteFailed).
    expect(
      errorTags({ ".tag": "path", reason: { ".tag": "conflict", conflict: { ".tag": "file" } }, upload_session_id: "pid_upload_session:x" }),
    ).toEqual(["path", "conflict", "file"]);
  });

  it("never throws and never takes a tag that is not a short identifier; a cycle stops at the depth bound", () => {
    for (const v of [null, undefined, 7, "path", [], [{ ".tag": "x" }], {}, { ".tag": 5 }, { ".tag": "" }, { ".tag": "a b" }, { ".tag": "a.b" }]) {
      expect(errorTags(v)).toEqual([]);
    }
    expect(errorTags({ ".tag": "path", path: { ".tag": "../etc" } })).toEqual(["path"]);
    expect(errorTags({ ".tag": "path", path: "not a union" })).toEqual(["path"]);
    const cyclic: Record<string, unknown> = { ".tag": "loop" };
    cyclic["loop"] = cyclic;
    expect(errorTags(cyclic)).toEqual(Array(8).fill("loop"));
  });
});

// ------------------------------------------------------------------------------- classifyDropbox

describe("classifyDropbox (R17)", () => {
  const op = "dropbox test";
  const classify = (res: Response, route?: string) => classifyDropbox(res, op, route);

  it("2xx is success; 3xx, 400, 404 and 413 are Fatal with their status and no body text", async () => {
    expect(await classify(new Response("ok", { status: 200 }))).toBeNull();
    expect(await classify(new Response(null, { status: 206 }))).toBeNull();
    for (const status of [302, 400, 404, 413, 416]) {
      const e = await classify(new Response(`Error in call to API function "files/x": /private/Secret-NeverLeak.txt`, { status }));
      expect(e, String(status)).toBeInstanceOf(Fatal);
      expect(e!.status).toBe(status);
      expect(e!.code).toBeNull();
      expect(e!.message).not.toContain("NeverLeak");
    }
  });

  it("401: invalid or expired token → AuthExpired with the tag; missing_scope and user_suspended → Fatal", async () => {
    for (const tag of ["invalid_access_token", "expired_access_token"]) {
      const e = await classify(json(401, { error_summary: `${tag}/..`, error: { ".tag": tag } }));
      expect(e).toBeInstanceOf(AuthExpired);
      expect(e).toMatchObject({ status: 401, code: tag });
    }
    const scope = await classify(json(401, { error_summary: "missing_scope/", error: { ".tag": "missing_scope", required_scope: "files.content.write" } }));
    expect(scope).toBeInstanceOf(Fatal);
    expect(scope).toMatchObject({ status: 401, code: "missing_scope" });
    const suspended = await classify(json(401, { error: { ".tag": "user_suspended" } }));
    expect(suspended).toBeInstanceOf(Fatal);
    expect(suspended).toMatchObject({ status: 401, code: "user_suspended" });
    // A 401 without a usable body is still AuthExpired.
    const bare = await classify(new Response("nope", { status: 401 }));
    expect(bare).toBeInstanceOf(AuthExpired);
    expect(bare!.code).toBeNull();
  });

  it("403 → Fatal with its tags (an access refusal, never 'reconnect')", async () => {
    const e = await classify(json(403, { error_summary: "invalid_account_type/endpoint/", error: { ".tag": "invalid_account_type", invalid_account_type: { ".tag": "endpoint" } } }));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).not.toBeInstanceOf(AuthExpired);
    expect(e).toMatchObject({ status: 403, code: "invalid_account_type_endpoint" });
  });

  it("429 → RateLimited after Retry-After, else the body's retry_after; 408 and 5xx → Transient with Retry-After", async () => {
    const header = await classify(json(429, { error: { reason: { ".tag": "too_many_requests" }, retry_after: 9 } }, { "retry-after": "3" }));
    expect(header).toBeInstanceOf(RateLimited);
    expect(header).toMatchObject({ status: 429, code: "too_many_requests", retryAfterMs: 3000 });
    const body = await classify(json(429, { error: { reason: { ".tag": "too_many_write_operations" }, retry_after: 2 } }));
    expect(body).toMatchObject({ status: 429, code: "too_many_write_operations", retryAfterMs: 2000 });
    const zero = await classify(json(429, { error: { reason: { ".tag": "too_many_write_operations" }, retry_after: 0 } }, { "retry-after": "0" }));
    expect(zero!.retryAfterMs).toBe(0);
    for (const status of [408, 500, 502, 503]) {
      const e = await classify(new Response("busy", { status, headers: { "retry-after": "4" } }));
      expect(e, String(status)).toBeInstanceOf(Transient);
      expect(e).toMatchObject({ status, retryAfterMs: 4000 });
    }
  });

  it("409 not_found under path, path_lookup or from_lookup → NotFound without a status; user_message is never passed on", async () => {
    for (const outer of ["path", "path_lookup", "from_lookup"]) {
      const e = await classify(endpoint({ ".tag": outer, [outer]: { ".tag": "not_found" } }));
      expect(e, outer).toBeInstanceOf(NotFound);
      expect(e).toMatchObject({ status: null, code: `${outer}_not_found` });
      expect(e!.message).not.toContain("NeverLeak");
      expect(e!.message).not.toContain("/private");
    }
  });

  it("409 with a conflict tag carries status 409 (CONFLICT_AT_DESTINATION); every other 409 has no status, only its code", async () => {
    const conflict = await classify(endpoint({ ".tag": "path", path: { ".tag": "conflict", conflict: { ".tag": "file" } } }, "path/conflict/file/..."));
    expect(conflict).toBeInstanceOf(Fatal);
    expect(conflict).toMatchObject({ status: 409, code: "path_conflict_file" });
    // Upload's shape: the write error under `reason`, beside the session id.
    const upload = await classify(
      endpoint({ ".tag": "path", reason: { ".tag": "conflict", conflict: { ".tag": "folder" } }, upload_session_id: "pid_upload_session:NeverLeak" }),
    );
    expect(upload).toMatchObject({ status: 409, code: "path_conflict_folder" });
    expect(upload!.message).not.toContain("NeverLeak");
    const moved = await classify(endpoint({ ".tag": "to", to: { ".tag": "conflict", conflict: { ".tag": "file" } } }));
    expect(moved).toMatchObject({ status: 409, code: "to_conflict_file" });

    const perm = await classify(endpoint({ ".tag": "path", path: { ".tag": "no_write_permission" } }));
    expect(perm).toBeInstanceOf(Fatal);
    expect(perm).toMatchObject({ status: null, code: "no_write_permission" });
  });

  it("409 rows: quota, rate limit, internal error, reset, refused names, bare codes, everything else", async () => {
    const cases: [unknown, new (...a: never[]) => ProviderError, string][] = [
      [{ ".tag": "path", path: { ".tag": "insufficient_space" } }, Fatal, "quota"],
      [{ ".tag": "path", reason: { ".tag": "insufficient_space" }, upload_session_id: "x" }, Fatal, "quota"],
      [{ ".tag": "insufficient_quota" }, Fatal, "quota"],
      [{ ".tag": "path", path: { ".tag": "team_folder_insufficient_space" } }, Fatal, "quota"],
      [{ ".tag": "path", path: { ".tag": "member_folder_insufficient_space" } }, Fatal, "quota"],
      [{ ".tag": "path", reason: { ".tag": "too_many_write_operations" }, upload_session_id: "x" }, RateLimited, "path_too_many_write_operations"],
      [{ ".tag": "too_many_write_operations" }, RateLimited, "too_many_write_operations"],
      [{ ".tag": "internal_error" }, Transient, "internal_error"],
      [{ ".tag": "reset" }, Fatal, "cursor_reset"],
      [{ ".tag": "path", path: { ".tag": "malformed_path", malformed_path: null } }, Fatal, "name_refused"],
      [{ ".tag": "path", reason: { ".tag": "disallowed_name" }, upload_session_id: "x" }, Fatal, "name_refused"],
      [{ ".tag": "path", path: { ".tag": "no_write_permission" } }, Fatal, "no_write_permission"],
      [{ ".tag": "access_restricted" }, Fatal, "access_restricted"],
      [{ ".tag": "path", path: { ".tag": "locked" } }, Fatal, "locked"],
      [{ ".tag": "unsupported_file" }, Fatal, "unsupported_file"],
      [{ ".tag": "path", path: { ".tag": "restricted_content" } }, Fatal, "path_restricted_content"],
      [{ ".tag": "path", path: { ".tag": "not_file" } }, Fatal, "path_not_file"],
      [{ ".tag": "path", path: { ".tag": "not_folder" } }, Fatal, "path_not_folder"],
      [{ ".tag": "path", path: { ".tag": "team_folder" } }, Fatal, "path_team_folder"],
      [{ ".tag": "too_many_files" }, Fatal, "too_many_files"],
      [{ ".tag": "operation_suppressed" }, Fatal, "operation_suppressed"],
      [{ ".tag": "injected_fault" }, Fatal, "injected_fault"],
      // Outside an upload-session route the session shapes are ordinary codes.
      [{ ".tag": "not_found" }, Fatal, "not_found"],
      [{ ".tag": "incorrect_offset", correct_offset: 5 }, Fatal, "incorrect_offset"],
    ];
    for (const [error, cls, code] of cases) {
      const e = await classify(endpoint(error));
      const label = JSON.stringify(error);
      expect(e, label).toBeInstanceOf(cls);
      expect(e!.code, label).toBe(code);
      expect(e!.status, label).toBeNull();
      expect(e!.message, label).not.toContain("NeverLeak");
      if (cls === RateLimited) expect(e!.retryAfterMs, label).toBeNull();
    }
    // A 409 whose body is not JSON, or has no error: Fatal without a code.
    for (const res of [new Response("conflict", { status: 409 }), json(409, { error_summary: "path/not_found/" })]) {
      const e = await classify(res);
      expect(e).toBeInstanceOf(Fatal);
      expect(e).toMatchObject({ status: null, code: null });
    }
  });

  it("upload-session routes: an expired session on append_v2 and on finish is NotFound without a status; closed at the top level is Fatal, under lookup_failed NotFound; incorrect_offset carries Dropbox's offset in both shapes", async () => {
    const append = "files/upload_session/append_v2";
    const finish = "files/upload_session/finish";
    const gone1 = await classify(json(409, { error_summary: "not_found/", error: { ".tag": "not_found" }, user_message: { locale: "en", text: "not_found" } }), append);
    expect(gone1).toBeInstanceOf(NotFound);
    expect(gone1).toMatchObject({ message: SESSION_GONE, status: null, code: "not_found" });
    const gone2 = await classify(endpoint({ ".tag": "lookup_failed", lookup_failed: { ".tag": "not_found" } }, "lookup_failed/not_found/"), finish);
    expect(gone2).toBeInstanceOf(NotFound);
    expect(gone2).toMatchObject({ message: SESSION_GONE, status: null, code: "lookup_failed_not_found" });

    const closedTop = await classify(json(409, { error_summary: "closed/", error: { ".tag": "closed" } }), append);
    expect(closedTop).toBeInstanceOf(Fatal);
    expect(closedTop).toMatchObject({ status: null, code: "closed" });
    const closedFinish = await classify(endpoint({ ".tag": "lookup_failed", lookup_failed: { ".tag": "closed" } }), finish);
    expect(closedFinish).toBeInstanceOf(NotFound);
    expect(closedFinish).toMatchObject({ message: SESSION_GONE, status: null, code: "lookup_failed_closed" });

    const offTop = await classify(json(409, { error_summary: "incorrect_offset/", error: { ".tag": "incorrect_offset", correct_offset: 5_000_000 } }), append);
    expect(offTop).toBeInstanceOf(DropboxOffsetMismatch);
    expect(offTop).toBeInstanceOf(Transient);
    expect(offTop!.retryable).toBe(true);
    expect((offTop as DropboxOffsetMismatch).correctOffset).toBe(5_000_000);
    expect(offTop).toMatchObject({ status: null, code: "incorrect_offset" });
    const offNested = await classify(endpoint({ ".tag": "lookup_failed", lookup_failed: { ".tag": "incorrect_offset", correct_offset: 7 } }), finish);
    expect((offNested as DropboxOffsetMismatch).correctOffset).toBe(7);
    expect(offNested).toMatchObject({ code: "lookup_failed_incorrect_offset" });
    // An offset that is not a whole non-negative number is not trusted.
    const badOffset = await classify(json(409, { error: { ".tag": "incorrect_offset", correct_offset: -1 } }), append);
    expect(badOffset).toBeInstanceOf(Fatal);
    // Other session errors: everything else.
    const other = await classify(endpoint({ ".tag": "lookup_failed", lookup_failed: { ".tag": "payload_too_large" } }), finish);
    expect(other).toBeInstanceOf(Fatal);
    expect(other).toMatchObject({ status: null, code: "lookup_failed_payload_too_large" });
    const enc = await classify(endpoint({ ".tag": "encryption_not_supported" }), finish);
    expect(enc).toMatchObject({ status: null, code: "encryption_not_supported" });
  });

  it("no code holds a dot or a slash, whatever error_summary says; a long chain is cut to 64 characters", async () => {
    const long = { ".tag": "aaaaaaaaaaaaaaaaaaaa", aaaaaaaaaaaaaaaaaaaa: { ".tag": "bbbbbbbbbbbbbbbbbbbb", bbbbbbbbbbbbbbbbbbbb: { ".tag": "cccccccccccccccccccc", cccccccccccccccccccc: { ".tag": "dddddddddddddddddddd" } } } };
    const e = await classify(endpoint(long, "a/b/c/d/..."));
    expect(e!.code!.length).toBe(64);
    expect(e!.code).toMatch(CODE);
    for (const error of [{ ".tag": "path", path: { ".tag": "conflict", conflict: { ".tag": "file" } } }, { ".tag": "reset" }, { ".tag": "closed" }]) {
      const c = (await classify(endpoint(error, "path/conflict/file/...")))!.code!;
      expect(c).toMatch(CODE);
      expect(c).not.toContain(".");
      expect(c).not.toContain("/");
    }
  });
});

// ------------------------------------------------------------------------------- requests

describe("requests", () => {
  it("RPC calls go to the API origin with a JSON body; downloads to the content origin with the argument header, no body and no Content-Type; every request is a POST with the bearer token and redirect manual", async () => {
    const h = harness();
    await h.seed("req/ünï 🚀.txt", testBytes(10));
    const p = h.provider;
    expect(await p.testConnection()).toEqual({ ok: true });
    expect(await p.stat("req/ünï 🚀.txt")).toMatchObject({ size: 10 });
    expect((await collect(await p.read("req/ünï 🚀.txt"))).length).toBe(10);

    const [account, root, meta, download] = h.seen;
    expect(account!.url.href).toBe(`${API}/2/users/get_current_account`);
    expect(account!.body).toBe("null");
    expect(account!.contentType).toBe("application/json");
    expect(root!.url.href).toBe(`${API}/2/files/list_folder`);
    expect(JSON.parse(root!.body)).toMatchObject({ path: "", limit: 1 });
    expect(meta!.url.href).toBe(`${API}/2/files/get_metadata`);
    expect(JSON.parse(meta!.body)).toEqual({ path: "/req/ünï 🚀.txt" });
    expect(meta!.arg).toBeNull();
    expect(download!.url.href).toBe(`${CONTENT}/2/files/download`);
    expect(download!.body).toBe("");
    expect(download!.contentType).toBeNull();
    expect(download!.arg).toBe(headerJson({ path: "/req/ünï 🚀.txt" }));
    for (const s of h.seen) {
      expect(s.method).toBe("POST");
      expect(s.redirect).toBe("manual");
      expect(s.auth).toBe(`Bearer ${TOKEN}`);
      expect([API, CONTENT]).toContain(s.url.origin);
      expect(s.status).toBeLessThan(300);
      // Every Dropbox call is a POST, which Cloudflare's cache never keeps: no cache mode (review 2026-12-01, I1).
      expect(s.cache, s.url.href).toBeUndefined();
    }
  });

  it("a 401 rejects the token and the request is sent once more with a new one", async () => {
    const tokens = ["at-old-NeverLeak", "at-new-NeverLeak"];
    const rejected: string[] = [];
    const rotating: AccessTokens = {
      get: async () => tokens[rejected.length]!,
      reject: (t) => {
        rejected.push(t);
      },
    };
    const h = harness({ tokens: rotating });
    await h.seed("auth/a.txt", testBytes(3));
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:/auth/a.txt/", status: 401, count: 1 });
    expect(await h.provider.stat("auth/a.txt")).toMatchObject({ size: 3 });
    expect(rejected).toEqual(["at-old-NeverLeak"]);
    expect(h.seen.map((s) => s.auth)).toEqual(["Bearer at-old-NeverLeak", "Bearer at-new-NeverLeak"]);
  });

  it("two 401s are AuthExpired; neither the token nor the path is in the error", async () => {
    const h = harness();
    await h.seed("auth/Secret-NeverLeak.txt", testBytes(3));
    await h.ctl("__expire", { accessToken: TOKEN });
    const e = await failure(h.provider.stat("auth/Secret-NeverLeak.txt"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBe("expired_access_token");
    expect(String((e as Error).message)).not.toContain("NeverLeak");
    expect(h.seen.length).toBe(2);
    expect(await h.provider.testConnection()).toEqual({ ok: false, detail: "Dropbox access was revoked or expired — reconnect" });
  });

  it("a 401 missing_scope or user_suspended neither rejects the token nor sends a second request: Fatal at once", async () => {
    const rejected: string[] = [];
    const counting: AccessTokens = {
      get: async () => TOKEN,
      reject: (t) => {
        rejected.push(t);
      },
    };
    const scoped = harness({ tokens: counting, fake: { scopes: ["account_info.read"] } });
    const scope = await failure(scoped.provider.stat("sc/a.txt"));
    expect(scope).toBeInstanceOf(Fatal);
    expect(scope).toMatchObject({ status: 401, code: "missing_scope" });
    expect(scoped.seen.length).toBe(1);

    const suspended = harness({ tokens: counting });
    suspended.setHook(() => json(401, { error_summary: "user_suspended/", error: { ".tag": "user_suspended" } }));
    const susp = await failure(suspended.provider.stat("sc/a.txt"));
    expect(susp).toBeInstanceOf(Fatal);
    expect(susp).toMatchObject({ status: 401, code: "user_suspended" });
    expect(suspended.seen.length).toBe(1);
    expect(rejected).toEqual([]);
  });

  it("a 401 without a readable tag (an edge's bodiless 401) rejects the token and is sent once more, as OneDrive's adapter does; two are AuthExpired", async () => {
    const tokens = ["at-1-NeverLeak", "at-2-NeverLeak", "at-3-NeverLeak"];
    const rejected: string[] = [];
    const rotating: AccessTokens = {
      get: async () => tokens[rejected.length]!,
      reject: (t) => {
        rejected.push(t);
      },
    };
    const h = harness({ tokens: rotating });
    await h.seed("bare/a.txt", testBytes(2));
    let bare = 1;
    h.setHook(() => (bare-- > 0 ? new Response("Unauthorized", { status: 401 }) : null));
    expect(await h.provider.stat("bare/a.txt")).toMatchObject({ size: 2 });
    expect(rejected).toEqual(["at-1-NeverLeak"]);
    expect(h.seen.map((s) => s.auth)).toEqual(["Bearer at-1-NeverLeak", "Bearer at-2-NeverLeak"]);

    h.setHook(() => new Response(null, { status: 401 }));
    const e = await failure(h.provider.stat("bare/a.txt"));
    expect(e).toBeInstanceOf(AuthExpired);
    expect((e as AuthExpired).code).toBeNull();
    expect(h.seen.length).toBe(4);
    expect(rejected).toEqual(["at-1-NeverLeak", "at-2-NeverLeak", "at-3-NeverLeak"]);
  });

  it("a redirect is never followed: a 302 to another host is Fatal after one request", async () => {
    const h = harness();
    h.setHook(() => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/steal" } }));
    const e = await failure(h.provider.stat("rd/a.txt"));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).toMatchObject({ status: 302 });
    expect((e as Error).message).not.toContain("elsewhere");
    expect(h.seen.length).toBe(1);
    expect(h.seen[0]!.redirect).toBe("manual");
    expect(h.seen[0]!.url.origin).toBe(API);
  });

  it("a 429 is waited out (Retry-After) and retried; a 5xx is retried", async () => {
    const h = harness();
    await h.seed("busy/a.txt", testBytes(4));
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/get_metadata:/busy/a.txt/", status: 429, count: 1, retryAfter: 2 });
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/download:/busy/a.txt/", status: 503, count: 1 });
    expect(await h.provider.stat("busy/a.txt")).toMatchObject({ size: 4 });
    expect(h.sleeps[0]).toBe(2000);
    expect((await collect(await h.provider.read("busy/a.txt"))).length).toBe(4);
    expect(h.seen.map((s) => s.status)).toEqual([429, 200, 503, 200]);
  });

  it("response headers that never arrive end as Transient 'timed out' after the retries", async () => {
    const h = harness({ timeouts: { headersMs: 5 }, attempts: 2 });
    h.setHook(() => new Promise<Response>(() => {}));
    const e = await failure(h.provider.stat("slow/a.txt"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Error).message).toBe("dropbox stat failed: timed out");
    expect(h.seen.length).toBe(2);
  });

  it("a path with an empty, '.' or '..' segment is Fatal before any request", async () => {
    const h = harness();
    for (const path of ["a//b", "a/./b", "a/../b", "/a", "a/"]) {
      expect(await failure(h.provider.stat(path)), path).toBeInstanceOf(Fatal);
      expect(await failure(h.provider.list(path)), path).toBeInstanceOf(Fatal);
      expect(await failure(h.provider.read(path)), path).toBeInstanceOf(Fatal);
    }
    expect(h.seen).toEqual([]);
  });

  it("a session that is not one of ours, a missing hint, a carry, a part that does not fit: Fatal before any request, the body cancelled", async () => {
    const h = harness();
    const p = h.provider;
    const good = { kind: "dropbox", path: "w/a.txt", id: "pid_upload_session:AbC-_x", total: 10, partSize: 4, rev: "" };
    let cancels = 0;
    const body = () =>
      new ReadableStream<Uint8Array>({
        cancel() {
          cancels++;
        },
      });
    for (const s of [
      { ...good, kind: "s3" },
      { ...good, id: "" },
      { ...good, id: "with space" },
      { ...good, total: 0 },
      { ...good, partSize: -1 },
      { ...good, rev: "not a rev" },
      { kind: "dropbox", path: "w/a.txt" },
    ]) {
      expect(await failure(p.uploadPart(s, 1, body(), 4)), JSON.stringify(s)).toBeInstanceOf(Fatal);
      expect(await failure(p.finishUpload(s, [{ partNumber: 1, etag: "dbx-1-10" }])), JSON.stringify(s)).toBeInstanceOf(Fatal);
    }
    expect(cancels).toBe(7);
    // Not partSize long and not the last; past the end (twice); part 0; empty.
    for (const [n, size] of [[1, 3], [3, 3], [2, 7], [0, 4], [1, 0]] as const) {
      expect(await failure(p.uploadPart(good, n, body(), size)), `${n} ${size}`).toBeInstanceOf(Fatal);
    }
    expect(await failure(p.uploadPart(good, 1, body(), 4, new Uint8Array(1)))).toBeInstanceOf(Fatal);
    expect(cancels).toBe(13);
    for (const hint of [undefined, { partSize: 0, totalSize: 10 }, { partSize: 4, totalSize: 2 ** 41 }]) {
      expect(await failure(p.beginUpload("w/a.txt", hint)), JSON.stringify(hint)).toBeInstanceOf(Fatal);
    }
    // Receipts out of order, or that do not make the whole file.
    for (const parts of [[], [{ partNumber: 2, etag: "dbx-2-4" }], [{ partNumber: 1, etag: "dbx-1-4" }], [{ partNumber: 1, etag: "x" }]]) {
      expect(await failure(p.finishUpload(good, parts)), JSON.stringify(parts)).toBeInstanceOf(Fatal);
    }
    expect(h.seen).toEqual([]);
    await p.abortUpload(good); // R14: nothing to send
    expect(h.seen).toEqual([]);
  });
});

// ------------------------------------------------------------------------------- capabilities

describe("capabilities (R11, R12)", () => {
  it("declares the plan's values", () => {
    const h = harness();
    expect(h.provider.capabilities).toEqual({
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: false,
      minPartSize: 1,
      maxParts: 10_000,
      maxSingleUpload: 150 * 1024 * 1024,
      maxRequestBody: MAX_REQUEST_BODY,
      maxNameBytes: 255,
      maxPathBytes: 3936,
      atomicMove: false,
      backslashInNames: false,
      caseSensitiveNames: false,
      uploadCarryBytes: 0,
      secretSession: false,
      restrictedNames: false,
      scanConcurrency: 4,
      smallReads: 4,
      smallWrites: 1,
      // Plan 2026-11-29-pcloud-api, 10.7 (R26): the data append's own deadline, as plain data.
      uploadDeadline: { bytesPerSecond: 125_000, floorMs: 300_000 },
    });
    expect(DROPBOX_CASE_SENSITIVE_NAMES).toBe(false);
    expect(h.provider.capabilities.atomicConditionalRead).toBeUndefined();
    expect(h.provider.names).toBeUndefined();
  });

  it("(10.7) the time a streamed append is given is the declared uploadDeadline, through the one function: 300,000 ms up to 37,500,000 bytes, 805,320 for MAX_REQUEST_BODY", () => {
    const declared = harness().provider.capabilities.uploadDeadline;
    expect(declared).toEqual({ bytesPerSecond: 125_000, floorMs: BODY_HEADERS_TIMEOUT_MS });
    for (const [size, ms] of [
      [1, 300_000],
      [16 * 1024 * 1024, 300_000],
      [37_500_000, 300_000],
      [MAX_REQUEST_BODY, 805_320],
    ] as const) {
      expect(appendHeadersMs(size), String(size)).toBe(ms);
      expect(uploadDeadlineMs(declared!, size), String(size)).toBe(ms);
    }
    // The floor stays a test seam of the adapter's own timer (`timeouts.bodyHeadersMs`).
    expect(appendHeadersMs(4, 20)).toBe(20);
    expect(appendHeadersMs(4 * 1024 * 1024 + 1, 20)).toBe(Math.ceil(((4 * 1024 * 1024 + 1) / 125_000) * 1000));
  });
});

// ------------------------------------------------------------------------------- listing

describe("list (R10)", () => {
  it("lists one folder: files with their validator and mtime, folders, paths built from the folder asked and each name", async () => {
    const h = harness();
    const bytes = testBytes(100, 3);
    await h.seed("ls/One.TXT", bytes, { clientModified: Date.UTC(2026, 0, 2, 3, 4, 5, 678) });
    await h.folder("ls/Sub");
    await h.seed("ls/Sub/deep.txt", testBytes(5));
    await h.seed("ls/ünï 🚀.bin", testBytes(7));
    const page = await h.provider.list("ls");
    expect(page.cursor).toBeUndefined();
    expect(page.unsupported).toBeUndefined();
    const byPath = new Map(page.entries.map((e) => [e.path, e]));
    expect([...byPath.keys()].sort()).toEqual(["ls/One.TXT", "ls/Sub", "ls/ünï 🚀.bin"].sort());
    expect(byPath.get("ls/One.TXT")).toEqual({
      path: "ls/One.TXT",
      size: 100,
      mtime: Date.UTC(2026, 0, 2, 3, 4, 5),
      isDir: false,
      validator: `dbx:${await dropboxContentHash(bytes)}`,
    });
    expect(byPath.get("ls/Sub")).toEqual({ path: "ls/Sub", size: 0, mtime: null, isDir: true, validator: null });
    const sent = JSON.parse(h.seen[0]!.body) as Record<string, unknown>;
    expect(sent).toEqual({ path: "/ls", recursive: false, limit: 1000, include_deleted: false, include_non_downloadable_files: true });
    // The root: names without a prefix.
    expect((await h.provider.list("")).entries.map((e) => e.path)).toEqual(["ls"]);
  });

  it("pages with Dropbox's cursor (a short page size); the cursor is sent only in a JSON body to the API origin", async () => {
    const h = harness({ fake: { maxPage: 2 } });
    for (let i = 0; i < 5; i++) await h.seed(`pg/f${i}.bin`, testBytes(i + 1));
    const all = await listAll(h.provider, "pg");
    expect(all.entries.map((e) => e.path).sort()).toEqual(["pg/f0.bin", "pg/f1.bin", "pg/f2.bin", "pg/f3.bin", "pg/f4.bin"]);
    expect(all.pages).toBe(3);
    const continued = h.seen.filter((s) => s.url.pathname === "/2/files/list_folder/continue");
    expect(continued.length).toBe(2);
    for (const s of continued) {
      expect(s.url.origin).toBe(API);
      expect(Object.keys(JSON.parse(s.body) as object)).toEqual(["cursor"]);
    }
  });

  it("a deletion between pages: the deleted file is not served and no 'deleted' entry reaches the engine", async () => {
    const h = harness({ fake: { maxPage: 2 } });
    for (const n of ["a", "b", "c", "d"]) await h.seed(`del/${n}.txt`, testBytes(3));
    const first = await h.provider.list("del");
    expect(first.entries.map((e) => e.path)).toEqual(["del/a.txt", "del/b.txt"]);
    await h.ctl("__delete", { path: "/del/c.txt" });
    await h.ctl("__delete", { path: "/del/a.txt" }); // already served: its deletion arrives as a change
    // The raw pages Dropbox answered, to prove the deletions were really served.
    const raw: Promise<unknown>[] = [];
    h.setAfter((res, req) => {
      if (new URL(req.url).pathname === "/2/files/list_folder/continue") raw.push(res.clone().json());
      return res;
    });
    const rest: Entry[] = [];
    let cursor = first.cursor;
    while (cursor !== undefined) {
      const page = await h.provider.list("del", cursor);
      // A deleted entry is dropped, never an unsupported name (which the engine would fail).
      expect(page.unsupported).toBeUndefined();
      rest.push(...page.entries);
      cursor = page.cursor;
    }
    expect(rest.map((e) => e.path)).toEqual(["del/d.txt"]);
    for (const e of rest) expect(e.size).toBe(3);
    const served = (await Promise.all(raw)).flatMap((p) => (p as { entries: { ".tag": string; name: string }[] }).entries);
    const deleted = served.filter((e) => e[".tag"] === "deleted").map((e) => e.name);
    expect(deleted.sort()).toEqual(["a.txt", "c.txt"]);
  });

  it("a file changed between pages arrives again with its new size and validator (the scan keeps its first sight)", async () => {
    const h = harness({ fake: { maxPage: 2 } });
    for (const n of ["a", "b", "c", "d"]) await h.seed(`chg/${n}.txt`, testBytes(3));
    const first = await h.provider.list("chg");
    const newer = testBytes(9, 42);
    await h.seed("chg/a.txt", newer);
    const all: Entry[] = [...first.entries];
    let cursor = first.cursor;
    while (cursor !== undefined) {
      const page = await h.provider.list("chg", cursor);
      all.push(...page.entries);
      cursor = page.cursor;
    }
    const a = all.filter((e) => e.path === "chg/a.txt");
    expect(a.length).toBe(2);
    expect(a[0]!.size).toBe(3);
    expect(a[1]).toMatchObject({ size: 9, validator: `dbx:${await dropboxContentHash(newer)}` });
  });

  it("a file that cannot be downloaded is unsupported 'native'; a symlink 'link'; a file without content_hash has a null validator", async () => {
    const h = harness();
    await h.seed("odd/paper.paper", testBytes(10));
    await h.ctl("__mutate", { path: "/odd/paper.paper", downloadable: false, exportAs: "html" });
    await h.seed("odd/link", testBytes(4));
    await h.ctl("__mutate", { path: "/odd/link", symlink: "/elsewhere" });
    await h.seed("odd/nohash.txt", testBytes(4));
    await h.ctl("__mutate", { path: "/odd/nohash.txt", contentHash: false });
    const page = await h.provider.list("odd");
    expect(page.entries).toEqual([{ path: "odd/nohash.txt", size: 4, mtime: expect.any(Number), isDir: false, validator: null }]);
    expect(page.unsupported).toEqual([
      { path: "odd/link", isDir: false, reason: "link" },
      { path: "odd/paper.paper", isDir: false, reason: "native" },
    ]);
  });

  it("a cursor Dropbox reset is Fatal cursor_reset (no status); a folder that is a file is Fatal path_not_folder; a missing one NotFound", async () => {
    const h = harness({ fake: { maxPage: 1 } });
    await h.seed("rs/a.txt", testBytes(1));
    await h.seed("rs/b.txt", testBytes(1));
    const first = await h.provider.list("rs");
    expect(first.cursor).toBeDefined();
    await h.ctl("__reset-cursors", { pathPrefix: "/rs/" });
    const reset = await failure(h.provider.list("rs", first.cursor));
    expect(reset).toBeInstanceOf(Fatal);
    expect(reset).toMatchObject({ code: "cursor_reset", status: null });

    const notFolder = await failure(h.provider.list("rs/a.txt"));
    expect(notFolder).toBeInstanceOf(Fatal);
    expect(notFolder).toMatchObject({ code: "path_not_folder", status: null });
    const missing = await failure(h.provider.list("rs/none"));
    expect(missing).toBeInstanceOf(NotFound);
    expect(missing).toMatchObject({ code: "path_not_found", status: null });
  });

  it("a cursor that is too long or not printable ASCII is Fatal before any request; one that looks like a URL is only ever a JSON value", async () => {
    const h = harness();
    for (const bad of ["", "A".repeat(16 * 1024 + 1), "é-cursor", "with space"]) {
      expect(await failure(h.provider.list("x", bad)), bad.slice(0, 10)).toBeInstanceOf(Fatal);
    }
    expect(h.seen).toEqual([]);
    const url = await failure(h.provider.list("x", "https://other.example/next?cursor=1"));
    expect(url).toBeInstanceOf(Fatal); // the fake does not know it: 400
    expect(h.seen.map((s) => s.url.href)).toEqual([`${API}/2/files/list_folder/continue`]);
  });

  it("a malformed listing answer is Fatal: entries not an array, has_more missing, has_more without a usable cursor", async () => {
    const h = harness();
    await h.folder("mf");
    const answers: [unknown, string][] = [
      [{ entries: 5, has_more: false }, "dropbox list response has no entries"],
      [{ entries: [], cursor: "AAFcursor" }, "dropbox list response does not say whether more entries follow"],
      [{ entries: [], has_more: "yes", cursor: "AAFcursor" }, "dropbox list response does not say whether more entries follow"],
      [{ entries: [], has_more: true }, "dropbox list response has no usable cursor"],
      [{ entries: [], has_more: true, cursor: "A".repeat(16 * 1024 + 1) }, "dropbox list response has no usable cursor"],
      [{ entries: [], has_more: true, cursor: "é" }, "dropbox list response has no usable cursor"],
      [{ entries: [{ ".tag": "file", size: 1 }], has_more: false }, "dropbox list: an entry has no name"],
    ];
    for (const [answer, message] of answers) {
      h.setAfter((res, req) => (new URL(req.url).pathname === "/2/files/list_folder" ? json(200, answer) : res));
      const e = await failure(h.provider.list("mf"));
      expect(e, message).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe(message);
    }
  });

  it("a page longer than the limit asked (Dropbox calls the limit approximate) is taken whole", async () => {
    const h = harness({ fake: { maxPage: 2, pageOverrun: 2 } });
    for (let i = 0; i < 6; i++) await h.seed(`ov/f${i}.bin`, testBytes(i + 1));
    const first = await h.provider.list("ov");
    expect(first.entries.length).toBe(4);
    const all = await listAll(h.provider, "ov");
    expect(all.entries.map((e) => e.path).sort()).toEqual(["ov/f0.bin", "ov/f1.bin", "ov/f2.bin", "ov/f3.bin", "ov/f4.bin", "ov/f5.bin"]);
    expect(all.pages).toBe(2);
  });

  it("two folders listed at once both answer; a listing that meets Dropbox's 429 (as for identical lists in flight) waits Retry-After and is sent again", async () => {
    const h = harness();
    await h.seed("two/f1/a.txt", testBytes(1));
    await h.seed("two/f2/b.txt", testBytes(1));
    const [one, two] = await Promise.all([h.provider.list("two/f1"), h.provider.list("two/f2")]);
    expect(one.entries.map((e) => e.path)).toEqual(["two/f1/a.txt"]);
    expect(two.entries.map((e) => e.path)).toEqual(["two/f2/b.txt"]);
    // The fake's own answer to two identical list calls in flight, made certain with a fault.
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/list_folder:/two/f1/", status: 429, count: 1, retryAfter: 1 });
    expect((await h.provider.list("two/f1")).entries.map((e) => e.path)).toEqual(["two/f1/a.txt"]);
    expect(h.seen.slice(-2).map((s) => s.status)).toEqual([429, 200]);
    expect(h.sleeps).toEqual([1000]);
  });
});

// ------------------------------------------------------------------------------- stat

describe("stat", () => {
  it("a file, a folder, the root (no request), nothing, a file on the way", async () => {
    const h = harness();
    const bytes = testBytes(20);
    await h.seed("st/f.txt", bytes, { clientModified: Date.UTC(2025, 5, 6, 7, 8, 9) });
    await h.folder("st/dir");
    expect(await h.provider.stat("st/f.txt")).toEqual({
      path: "st/f.txt",
      size: 20,
      mtime: Date.UTC(2025, 5, 6, 7, 8, 9),
      isDir: false,
      validator: `dbx:${await dropboxContentHash(bytes)}`,
    });
    expect(await h.provider.stat("st/dir")).toEqual({ path: "st/dir", size: 0, mtime: null, isDir: true, validator: null });
    const before = h.seen.length;
    expect(await h.provider.stat("")).toEqual({ path: "", size: 0, mtime: null, isDir: true, validator: null });
    expect(h.seen.length).toBe(before);
    expect(await h.provider.stat("st/none.txt")).toBeNull();
    expect(await h.provider.stat("st/f.txt/under")).toBeNull();
    // Case-insensitive: the entry keeps the path asked for (Task 5's case rule is for writes).
    expect(await h.provider.stat("ST/F.TXT")).toMatchObject({ path: "ST/F.TXT", size: 20 });
  });

  it("names in NFC (Gate 0 1e): a name written decomposed is listed composed, and stat and read find it by either form", async () => {
    const h = harness();
    const decomposed = `cafe${String.fromCharCode(0x301)}.txt`;
    const composed = decomposed.normalize("NFC");
    expect(composed).not.toBe(decomposed);
    const bytes = testBytes(15, 8);
    await h.seed(`nfc/${decomposed}`, bytes);
    expect((await h.provider.list("nfc")).entries.map((e) => e.path)).toEqual([`nfc/${composed}`]);
    for (const name of [composed, decomposed]) {
      expect(await h.provider.stat(`nfc/${name}`), name.length.toString()).toMatchObject({ path: `nfc/${name}`, size: 15 });
      expect(await collect(await h.provider.read(`nfc/${name}`))).toEqual(bytes);
    }
  });

  it("a file on the way answered path/not_folder (the documentation does not say which of the two) is nothing there too; other refusals are thrown", async () => {
    const h = harness();
    h.setHook(() => endpoint({ ".tag": "path", path: { ".tag": "not_folder" } }, "path/not_folder/"));
    expect(await h.provider.stat("st/f.txt/under")).toBeNull();
    h.setHook(() => endpoint({ ".tag": "path", path: { ".tag": "restricted_content" } }));
    const e = await failure(h.provider.stat("st/x.txt"));
    expect(e).toBeInstanceOf(Fatal);
    expect(e).toMatchObject({ code: "path_restricted_content", status: null });
  });
});

// ------------------------------------------------------------------------------- reads

describe("read (R8)", () => {
  it("whole, ranged (exactly the range asked, Range: bytes=start-(end − 1)), an empty range without a request, an empty file", async () => {
    const h = harness();
    const bytes = testBytes(1000, 5);
    await h.seed("rd/a.bin", bytes);
    await h.seed("rd/empty.bin", new Uint8Array(0));
    expect(await collect(await h.provider.read("rd/a.bin"))).toEqual(bytes);
    expect(await collect(await h.provider.read("rd/a.bin", { start: 10, end: 250 }))).toEqual(bytes.slice(10, 250));
    expect(h.seen.at(-1)!.range).toBe("bytes=10-249");
    expect(h.seen.at(-1)!.status).toBe(206);
    const before = h.seen.length;
    expect((await collect(await h.provider.read("rd/a.bin", { start: 7, end: 7 }))).length).toBe(0);
    expect(h.seen.length).toBe(before);
    expect((await collect(await h.provider.read("rd/empty.bin"))).length).toBe(0);
  });

  it("a server that ignores Range (200, everything): the body is cut to the range", async () => {
    const h = harness({ fake: { ignoreRange: true } });
    const bytes = testBytes(500, 9);
    await h.seed("ig/a.bin", bytes);
    expect(await collect(await h.provider.read("ig/a.bin", { start: 100, end: 300 }))).toEqual(bytes.slice(100, 300));
    expect(h.seen.at(-1)!.status).toBe(200);
  });

  it("a 206 for another range than asked is Fatal; a range past the end is 416 Fatal; an invalid range is Fatal before any request", async () => {
    const h = harness();
    await h.seed("bad/a.bin", testBytes(100));
    h.setAfter((res) => {
      const headers = new Headers(res.headers);
      if (res.status === 206) headers.set("content-range", "bytes 0-9/100");
      return new Response(res.body, { status: res.status, headers });
    });
    const wrong = await failure(h.provider.read("bad/a.bin", { start: 10, end: 20 }));
    expect(wrong).toBeInstanceOf(Fatal);
    expect((wrong as Error).message).toBe("dropbox read returned a different range than requested");
    h.setAfter(null);
    const past = await failure(h.provider.read("bad/a.bin", { start: 200, end: 300 }));
    expect(past).toBeInstanceOf(Fatal);
    expect(past).toMatchObject({ status: 416 });
    const before = h.seen.length;
    for (const range of [{ start: -1, end: 3 }, { start: 5, end: 2 }, { start: 0.5, end: 2 }]) {
      expect(await failure(h.provider.read("bad/a.bin", range))).toBeInstanceOf(Fatal);
    }
    expect(h.seen.length).toBe(before);
  });

  it("ifMatch: the download's own content hash must match (one request); otherwise PreconditionFailed; also for an empty range", async () => {
    const h = harness();
    const bytes = testBytes(64, 11);
    await h.seed("im/a.bin", bytes);
    const v = (await h.provider.stat("im/a.bin"))!.validator!;
    expect(v).toMatch(/^dbx:[0-9a-f]{64}$/);
    const before = h.seen.length;
    expect(await collect(await h.provider.read("im/a.bin", { start: 4, end: 20 }, { ifMatch: v }))).toEqual(bytes.slice(4, 20));
    expect(h.seen.length).toBe(before + 1);
    await h.seed("im/a.bin", testBytes(64, 12)); // changed meanwhile
    expect(await failure(h.provider.read("im/a.bin", { start: 4, end: 20 }, { ifMatch: v }))).toBeInstanceOf(PreconditionFailed);
    expect(await failure(h.provider.read("im/a.bin", undefined, { ifMatch: v }))).toBeInstanceOf(PreconditionFailed);
    expect(await failure(h.provider.read("im/a.bin", { start: 3, end: 3 }, { ifMatch: v }))).toBeInstanceOf(PreconditionFailed);
    expect(await failure(h.provider.read("im/none.bin", { start: 3, end: 3 }, { ifMatch: v }))).toBeInstanceOf(NotFound);
  });

  it("a missing or unparsable result header: without ifMatch the body is still answered; with ifMatch it is Fatal", async () => {
    const h = harness();
    const bytes = testBytes(30);
    await h.seed("rh/a.bin", bytes);
    const v = (await h.provider.stat("rh/a.bin"))!.validator!;
    for (const value of [null, "not json", "[1,2]"]) {
      h.setAfter((res) => {
        const headers = new Headers(res.headers);
        if (value === null) headers.delete("dropbox-api-result");
        else headers.set("dropbox-api-result", value);
        return new Response(res.body, { status: res.status, headers });
      });
      expect(await collect(await h.provider.read("rh/a.bin"))).toEqual(bytes);
      const e = await failure(h.provider.read("rh/a.bin", undefined, { ifMatch: v }));
      expect(e, String(value)).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe("dropbox read: the answer did not describe the file");
    }
  });

  it("refusals: missing → NotFound, a folder → path_not_file, restricted → path_restricted_content, not downloadable → unsupported_file; none has a status or names the path", async () => {
    const h = harness();
    await h.folder("rf/Secret-NeverLeak-dir");
    await h.seed("rf/Secret-NeverLeak-restricted.mp3", testBytes(5));
    await h.ctl("__restrict", { path: "/rf/Secret-NeverLeak-restricted.mp3" });
    await h.seed("rf/Secret-NeverLeak.paper", testBytes(5));
    await h.ctl("__mutate", { path: "/rf/Secret-NeverLeak.paper", downloadable: false });
    const rows: [string, new (...a: never[]) => ProviderError, string][] = [
      ["rf/Secret-NeverLeak-none.txt", NotFound, "path_not_found"],
      ["rf/Secret-NeverLeak-dir", Fatal, "path_not_file"],
      ["rf/Secret-NeverLeak-restricted.mp3", Fatal, "path_restricted_content"],
      ["rf/Secret-NeverLeak.paper", Fatal, "unsupported_file"],
    ];
    for (const [path, cls, code] of rows) {
      const e = await failure(h.provider.read(path));
      expect(e, path).toBeInstanceOf(cls);
      expect(e, path).toMatchObject({ code, status: null });
      expect((e as Error).message).not.toContain("NeverLeak");
      expect((e as Error).message).not.toContain(TOKEN);
    }
  });
});

describe("readWithEntry (R9)", () => {
  it("one request: the result header is the entry (as stat answers it) and the body the file", async () => {
    const h = harness();
    const bytes = testBytes(77, 4);
    await h.seed("we/a.bin", bytes, { clientModified: Date.UTC(2024, 1, 2, 3, 4, 5) });
    const before = h.seen.length;
    const got = await h.provider.readWithEntry!("we/a.bin");
    expect(h.seen.length).toBe(before + 1);
    expect(got.entry).toEqual(await h.provider.stat("we/a.bin"));
    expect(await collect(got.body)).toEqual(bytes);
  });

  it("a folder answers its entry and an empty body; nothing there is NotFound; a missing result header gives entry null", async () => {
    const h = harness();
    await h.folder("we/dir");
    const dir = await h.provider.readWithEntry!("we/dir");
    expect(dir.entry).toEqual({ path: "we/dir", size: 0, mtime: null, isDir: true, validator: null });
    expect((await collect(dir.body)).length).toBe(0);
    expect(await failure(h.provider.readWithEntry!("we/none"))).toBeInstanceOf(NotFound);
    await h.seed("we/b.bin", testBytes(8));
    h.setAfter((res) => {
      const headers = new Headers(res.headers);
      headers.delete("dropbox-api-result");
      return new Response(res.body, { status: res.status, headers });
    });
    const bare = await h.provider.readWithEntry!("we/b.bin");
    expect(bare.entry).toBeNull();
    expect((await collect(bare.body)).length).toBe(8);
  });
});

// ------------------------------------------------------------------------------- testConnection

describe("testConnection", () => {
  it("an account whose root holds nothing (a new App-folder app): stat(''), list('') and the test all succeed", async () => {
    const h = harness();
    expect(await h.provider.stat("")).toEqual({ path: "", size: 0, mtime: null, isDir: true, validator: null });
    const page = await h.provider.list("");
    expect(page).toEqual({ entries: [] });
    expect(await h.provider.testConnection()).toEqual({ ok: true });
  });

  it("another account than the one connected → ok false; a team account gets the note; a missing permission says which tab to fix", async () => {
    const h = harness();
    expect(await h.make({ cfg: { accountId: "dbid:AAAnotherAccount" } }).testConnection()).toEqual({
      ok: false,
      detail: "Dropbox answered with another account than the one this remote was connected to — reconnect",
    });
    const team = harness({ fake: { account: { team: true } } });
    const result = await team.provider.testConnection();
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ note: expect.stringContaining("team") });
    const scoped = harness({ fake: { scopes: ["account_info.read"] } });
    const r = await scoped.provider.testConnection();
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ detail: expect.stringContaining("Permissions tab") });
  });
});

// ------------------------------------------------------------------------------- checkAccess

// Task 10 round 2: every run's access check (src/workflows/transfer-run.ts `checkDestination`).
describe("checkAccess", () => {
  it("one users/get_current_account, nothing else; it resolves with nothing to answer", async () => {
    const h = harness();
    await expect(h.provider.checkAccess()).resolves.toBeUndefined();
    expect(h.seen.map((s) => s.url.href)).toEqual([`${API}/2/users/get_current_account`]);
    expect(h.seen[0]!.body).toBe("null");
    // Another account is not its business (testConnection says so): it reads no field.
    await expect(h.make({ cfg: { accountId: "dbid:AAAnotherAccount" } }).checkAccess()).resolves.toBeUndefined();
  });

  it("errors as they are: a dead token is AuthExpired after the token was tried once more; a 503 is retried, then Transient; a 429 is RateLimited", async () => {
    const dead = harness();
    await dead.ctl("__expire", { accessToken: TOKEN });
    const e = await failure(dead.provider.checkAccess());
    expect(e).toBeInstanceOf(AuthExpired);
    expect(dead.seen.length).toBe(2);

    const down = harness();
    await down.ctl("__fault", { method: "POST", pathPrefix: "/2/users/get_current_account:", status: 503, count: 100 });
    const t = await failure(down.provider.checkAccess());
    expect(t).toMatchObject({ name: "Transient", retryable: true });
    expect(down.seen.length).toBeGreaterThan(1);

    const limited = harness();
    await limited.ctl("__fault", { method: "POST", pathPrefix: "/2/users/get_current_account:", status: 429, count: 100, retryAfter: 0 });
    const r = await failure(limited.provider.checkAccess());
    expect(r).toMatchObject({ name: "RateLimited", retryable: true });
  });
});

// ------------------------------------------------------------------------------- hosts and secrets

describe("hosts and secrets", () => {
  it("across every call of this task no request leaves for another host, and no error text holds a path, the token or the app secret", async () => {
    const h = harness({ fake: { maxPage: 1 } });
    const name = "hs/Secret-NeverLeak 🚀.txt";
    await h.seed(name, testBytes(12));
    const p = h.provider;
    const errors: unknown[] = [];
    const tryIt = async (f: () => Promise<unknown>) => {
      try {
        const r = await f();
        if (r instanceof ReadableStream) await collect(r);
      } catch (e) {
        errors.push(e);
      }
    };
    await tryIt(() => p.testConnection());
    await tryIt(() => listAll(p, "hs"));
    await tryIt(() => p.stat(name));
    await tryIt(() => p.read(name, { start: 1, end: 5 }));
    await tryIt(() => p.read(name, undefined, { ifMatch: "dbx:0000" }));
    await tryIt(() => p.read("hs/Secret-NeverLeak-missing.txt"));
    await tryIt(() => p.list("hs/Secret-NeverLeak 🚀.txt"));
    await tryIt(() => p.list("hs", "Secret-NeverLeak-cursor"));
    await tryIt(async () => (await p.readWithEntry!(name)).body);
    expect(errors.length).toBeGreaterThanOrEqual(4);
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      const text = `${(e as Error).message} ${(e as ProviderError).code ?? ""}`;
      expect(text).not.toContain("NeverLeak");
      expect(text).not.toContain(TOKEN);
      if ((e as ProviderError).code !== null) expect((e as ProviderError).code).toMatch(CODE);
    }
    for (const s of h.seen) expect([API, CONTENT]).toContain(s.url.origin);
  });
});

// =============================================================================== Task 5: writes

const argOf = (s: Seen) => JSON.parse(s.arg!) as Record<string, unknown>;
const bodyOf = (s: Seen) => JSON.parse(s.body) as Record<string, unknown>;

async function put(p: Provider, path: string, bytes: Uint8Array): Promise<void> {
  await p.write(path, streamOf(bytes), bytes.length);
}

/** The error `p` rejects with, which must be a Fatal with `code` and no status. */
async function fatalCode(p: Promise<unknown>, code: string): Promise<Fatal> {
  const e = await failure(p);
  expect(e, code).toBeInstanceOf(Fatal);
  expect((e as Fatal).code, code).toBe(code);
  return e as Fatal;
}

describe("write (R5, R6)", () => {
  it("a new file (its folder missing): one get_metadata of the folder, one upload with add, mute, strict_conflict false; the folder is created", async () => {
    const h = harness();
    const bytes = testBytes(1000, 2);
    await put(h.provider, "wr/new/a.txt", bytes);
    expect(await collect(await h.provider.read("wr/new/a.txt"))).toEqual(bytes);
    const uploads = h.sent("files/upload");
    expect(uploads.length).toBe(1);
    expect(uploads[0]!.url.origin).toBe(CONTENT);
    expect(uploads[0]!.contentType).toBe("application/octet-stream");
    expect(argOf(uploads[0]!)).toEqual({ path: "/wr/new/a.txt", mode: "add", autorename: false, mute: true, strict_conflict: false });
    // The top folder was looked at (missing): nothing below it is asked for.
    expect(h.sent("files/get_metadata").map((s) => bodyOf(s)["path"])).toEqual(["/wr"]);
    expect((await h.items("wr")).map((i) => [i.path, i.kind])).toEqual([
      ["/wr", "folder"],
      ["/wr/new", "folder"],
      ["/wr/new/a.txt", "file"],
    ]);
  });

  it("an empty file and a file of exactly 4 MiB go up in one upload", async () => {
    const h = harness();
    await put(h.provider, "wr/empty.bin", new Uint8Array(0));
    await put(h.provider, "wr/four.bin", testBytes(SIMPLE_UPLOAD_MAX, 3));
    expect(await h.provider.stat("wr/empty.bin")).toMatchObject({ size: 0 });
    expect(await h.provider.stat("wr/four.bin")).toMatchObject({ size: SIMPLE_UPLOAD_MAX });
    expect(h.sent("files/upload").length).toBe(2);
  });

  it("a replace: update with the file's rev; the stored name and id are kept, the rev is new", async () => {
    const h = harness();
    await h.seed("rp/Report.txt", testBytes(10, 1));
    const [before] = (await h.items("rp")).filter((i) => i.kind === "file");
    const next = testBytes(30, 9);
    await put(h.provider, "rp/Report.txt", next);
    const upload = h.sent("files/upload")[0]!;
    expect(argOf(upload)["mode"]).toEqual({ ".tag": "update", update: before!.rev });
    const [after] = (await h.items("rp")).filter((i) => i.kind === "file");
    expect(after).toMatchObject({ path: "/rp/Report.txt", id: before!.id, size: 30 });
    expect(after!.rev).not.toBe(before!.rev);
    expect(await collect(await h.provider.read("rp/Report.txt"))).toEqual(next);
  });

  it("a replace that lost a race (the file changed after it was looked at): one more look, one more update, our bytes win", async () => {
    const h = harness();
    await h.seed("race/a.txt", testBytes(10, 1));
    let raced = false;
    h.setHook(async (req) => {
      if (!raced && new URL(req.url).pathname === "/2/files/upload") {
        raced = true;
        await h.seed("race/a.txt", testBytes(12, 7)); // another client replaces it now
      }
      return null;
    });
    const ours = testBytes(20, 5);
    await put(h.provider, "race/a.txt", ours);
    const uploads = h.sent("files/upload");
    expect(uploads.map((s) => s.status)).toEqual([409, 200]);
    expect(argOf(uploads[0]!)["mode"]).not.toEqual(argOf(uploads[1]!)["mode"]);
    expect(await collect(await h.provider.read("race/a.txt"))).toEqual(ours);
  });

  it("an add that meets a file of identical bytes (created in between) answers that file: done in one upload", async () => {
    const h = harness();
    const bytes = testBytes(40, 4);
    let raced = false;
    h.setHook(async (req) => {
      if (!raced && new URL(req.url).pathname === "/2/files/upload") {
        raced = true;
        await h.seed("same/a.txt", bytes);
      }
      return null;
    });
    await put(h.provider, "same/a.txt", bytes);
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([200]);
    expect(argOf(h.sent("files/upload")[0]!)["mode"]).toBe("add");
  });

  it("the case rule: a file of another case, a folder of another case on the way, a new file under a folder spelt otherwise — name_case_conflict, nothing sent", async () => {
    const h = harness();
    await h.seed("cs/Case.txt", testBytes(5));
    await h.folder("cs/Docs");
    await h.seed("cs/Deep/sub/x.txt", testBytes(5));
    for (const path of ["cs/case.txt", "cs/CASE.TXT", "cs/docs/new.txt", "cs/deep/sub/y.txt", "CS/Case.txt"]) {
      const e = await fatalCode(put(h.provider, path, testBytes(3)), "name_case_conflict");
      expect(e.message, path).toContain("Dropbox ignores case");
      expect(e.status).toBeNull();
    }
    expect(h.sent("files/upload")).toEqual([]);
    // The exact spellings still work.
    await put(h.provider, "cs/Docs/new.txt", testBytes(3));
    await put(h.provider, "cs/Case.txt", testBytes(6));
    expect((await h.items("cs")).filter((i) => i.kind === "file").map((i) => i.path).sort()).toEqual(["/cs/Case.txt", "/cs/Deep/sub/x.txt", "/cs/Docs/new.txt"]);
  });

  it("a name sent decomposed matches the stored composed name: not a case clash", async () => {
    const h = harness();
    const decomposed = `cafe${String.fromCharCode(0x301)}`;
    await h.seed(`nf/${decomposed}/a.txt`, testBytes(5));
    await put(h.provider, `nf/${decomposed}/a.txt`, testBytes(9, 2));
    await put(h.provider, `nf/${decomposed.normalize("NFC")}/b.txt`, testBytes(9, 3));
    expect((await h.provider.list(`nf/${decomposed.normalize("NFC")}`)).entries.length).toBe(2);
  });

  it("a folder where a file is written is not_a_file; a file where a folder is needed is not_a_folder; nothing sent", async () => {
    const h = harness();
    await h.folder("iw/dir");
    await h.seed("iw/f", testBytes(2));
    await fatalCode(put(h.provider, "iw/dir", testBytes(3)), "not_a_file");
    await fatalCode(put(h.provider, "iw/f/x.txt", testBytes(3)), "not_a_folder");
    await fatalCode(h.provider.mkdirs("iw/f/sub"), "not_a_folder");
    expect(h.sent("files/upload")).toEqual([]);
    expect(h.sent("files/create_folder_v2")).toEqual([]);
  });

  it("Dropbox's own refusals: desktop.ini and a name ending in a space are name_refused; a full account is quota; none has a status", async () => {
    const h = harness({ fake: { quotaBytes: 50 } });
    await fatalCode(put(h.provider, "nr/desktop.ini", testBytes(3)), "name_refused");
    await fatalCode(put(h.provider, "nr/Thumbs.DB", testBytes(3)), "name_refused");
    await fatalCode(put(h.provider, "nr/trailing ", testBytes(3)), "name_refused");
    await fatalCode(put(h.provider, "nr/big.bin", testBytes(60)), "quota");
    for (const s of h.sent("files/upload")) expect(s.status).toBe(409);
  });

  it("the request cap: a write over MAX_REQUEST_BODY is Fatal before any request, the body cancelled", async () => {
    const h = harness();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const e = await failure(h.provider.write("cap/a.bin", body, MAX_REQUEST_BODY + 1));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toContain(`over the ${MAX_REQUEST_BODY}-byte limit`);
    expect(cancelled).toBe(true);
    expect(h.seen).toEqual([]);
  });

  it("a body that is not the size said is Fatal SIZE_CHANGED and nothing is uploaded", async () => {
    const h = harness();
    for (const [actual, said] of [[10, 11], [12, 11]] as const) {
      const e = await failure(h.provider.write(`sz/a${actual}.bin`, streamOf(testBytes(actual)), said));
      expect(e).toBeInstanceOf(Fatal);
      expect((e as Error).message).toBe("source size changed during upload");
    }
    expect(h.sent("files/upload")).toEqual([]);
  });

  it("an answer that does not describe the bytes sent (another size, another name) is Fatal: the engine records nothing", async () => {
    const h = harness();
    h.setAfter((res, req) => {
      if (new URL(req.url).pathname !== "/2/files/upload" || res.status !== 200) return res;
      return json(200, { name: "a.txt", size: 999, rev: "0123456789abc", content_hash: "0".repeat(64) });
    });
    const e = await failure(put(h.provider, "an/a.txt", testBytes(5)));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("dropbox write: Dropbox answered another size than was sent");
    h.setAfter((res, req) => {
      if (new URL(req.url).pathname !== "/2/files/upload" || res.status !== 200) return res;
      return json(200, { name: "B.txt", size: 5, rev: "0123456789abc" });
    });
    await fatalCode(put(h.provider, "an/b.txt", testBytes(5)), "name_case_conflict");
  });

  it("a 429 with Retry-After 0 on the upload is sent again after a jittered wait, and succeeds", async () => {
    const h = harness();
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/rl/a.txt/", status: 429, count: 1, retryAfter: 0 });
    await put(h.provider, "rl/a.txt", testBytes(8));
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([429, 200]);
    expect(h.sleeps.length).toBe(1);
    expect(h.sleeps[0]).toBeGreaterThanOrEqual(0);
    expect(h.sleeps[0]).toBeLessThan(250);
  });

  it("the 409 too_many_write_operations of every write route is sent again", async () => {
    const h = harness();
    await h.seed("tw/src.txt", testBytes(7, 1));
    await h.seed("tw/del.txt", testBytes(7, 2));
    const answer = (route: string, path: string) =>
      h.ctl("__fault", { method: "POST", pathPrefix: `/2/${route}:/tw/${path}/`, status: 409, count: 1, answer: "too_many_write_operations" });
    await answer("files/upload", "up.txt");
    await answer("files/create_folder_v2", "dir");
    await answer("files/delete_v2", "del.txt");
    await answer("files/copy_v2", "src.txt");
    await put(h.provider, "tw/up.txt", testBytes(4));
    await h.provider.mkdirs("tw/dir");
    await h.provider.delete("tw/del.txt");
    await h.provider.copy("tw/src.txt", "tw/copy.txt");
    await answer("files/move_v2", "src.txt");
    await h.provider.move("tw/src.txt", "tw/moved.txt");
    for (const route of ["files/upload", "files/create_folder_v2", "files/delete_v2", "files/copy_v2", "files/move_v2"]) {
      expect(h.sent(route).map((s) => s.status), route).toEqual([409, 200]);
    }
    expect((await h.items("tw")).map((i) => i.path).sort()).toEqual(["/tw", "/tw/copy.txt", "/tw/dir", "/tw/moved.txt", "/tw/up.txt"]);
  });

  it("the account's write lock: four writes at once all land (the last needs four tries or more)", async () => {
    const h = harness({ fake: { writeLock: true }, realSleep: true });
    await h.provider.mkdirs("wl");
    // The first four uploads are held until all four have arrived, so the fake sees them together.
    let arrived = 0;
    let release: () => void = () => {};
    const together = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === "/2/files/upload" && arrived < 4) {
        arrived++;
        if (arrived === 4) release();
        await together;
      }
      return null;
    });
    const files = [0, 1, 2, 3].map((i) => ({ path: `wl/f${i}.bin`, bytes: testBytes(100 + i, i + 1) }));
    await Promise.all(files.map((f) => put(h.provider, f.path, f.bytes)));
    for (const f of files) expect(await collect(await h.provider.read(f.path))).toEqual(f.bytes);
    // The first round: one passes, three meet the lock (429, Retry-After 0).
    expect(h.sent("files/upload").filter((s) => s.status === 429).length).toBeGreaterThanOrEqual(3);
    expect(h.sent("files/upload").filter((s) => s.status === 200).length).toBe(4);
  });

  it("an upload whose answer was lost after it landed is sent again and meets its own file: done", async () => {
    const h = harness();
    await h.seed("lost/b.txt", testBytes(3, 1));
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/lost/a.txt/", status: 200, count: 1, lost: true });
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/lost/b.txt/", status: 200, count: 1, lost: true });
    await put(h.provider, "lost/a.txt", testBytes(9, 2)); // add, then add onto identical bytes
    await put(h.provider, "lost/b.txt", testBytes(9, 3)); // update, then update with a stale rev onto identical bytes
    expect(h.sent("files/upload").length).toBe(4);
    expect(await collect(await h.provider.read("lost/a.txt"))).toEqual(testBytes(9, 2));
    expect(await collect(await h.provider.read("lost/b.txt"))).toEqual(testBytes(9, 3));
  });
});

/** `write` with the engine's hint that the file has no index entry (PlaceOptions, plan 2026-12-18 Task 2). */
async function putNew(p: Provider, path: string, bytes: Uint8Array): Promise<void> {
  await p.write(path, streamOf(bytes), bytes.length, { expectNew: true });
}

/** The paths `get_metadata` was asked for, in order. */
const looks = (h: ReturnType<typeof harness>) => h.sent("files/get_metadata").map((s) => bodyOf(s)["path"]);

describe("write with expectNew: a new small file is committed with add, without its own look (plan 2026-12-18 Task 2, S2)", () => {
  it("(1) nothing at the path, its folder there: one look at the folder (none for a second file of it), one upload with add; without the hint the path is looked at first, as before", async () => {
    const h = harness();
    await h.folder("en");
    const a = testBytes(300, 11);
    const b = testBytes(301, 12);
    await putNew(h.provider, "en/a.txt", a);
    await putNew(h.provider, "en/b.txt", b);
    expect(looks(h)).toEqual(["/en"]);
    const uploads = h.sent("files/upload");
    expect(uploads.map((s) => s.status)).toEqual([200, 200]);
    for (const u of uploads) expect(argOf(u)).toMatchObject({ mode: "add", autorename: false, mute: true, strict_conflict: false });
    expect(await collect(await h.provider.read("en/a.txt"))).toEqual(a);
    expect(await collect(await h.provider.read("en/b.txt"))).toEqual(b);

    // The same write without options: today's sequence (the folder, then the path, then the upload).
    const t = harness();
    await t.folder("en");
    await put(t.provider, "en/a.txt", a);
    expect(looks(t)).toEqual(["/en", "/en/a.txt"]);
    expect(t.seen.map((s) => s.url.pathname)).toEqual(["/2/files/get_metadata", "/2/files/get_metadata", "/2/files/upload"]);
  });

  it("(2) a file of other bytes at the path: add refused (conflict), the path looked at, update with its rev; the new bytes, one rev newer", async () => {
    const h = harness();
    await h.seed("en2/a.txt", testBytes(50, 1));
    const [before] = (await h.items("en2")).filter((i) => i.kind === "file");
    const next = testBytes(70, 2);
    await putNew(h.provider, "en2/a.txt", next);
    const uploads = h.sent("files/upload");
    expect(uploads.map((s) => s.status)).toEqual([409, 200]);
    expect(argOf(uploads[0]!)["mode"]).toBe("add");
    expect(argOf(uploads[1]!)["mode"]).toEqual({ ".tag": "update", update: before!.rev });
    expect(looks(h)).toEqual(["/en2", "/en2/a.txt"]);
    const [after] = (await h.items("en2")).filter((i) => i.kind === "file");
    expect(after).toMatchObject({ path: "/en2/a.txt", id: before!.id, size: 70 });
    expect(after!.rev).not.toBe(before!.rev);
    expect(await collect(await h.provider.read("en2/a.txt"))).toEqual(next);
  });

  it("(3) the very same bytes at the path: one upload, answered by that file; its rev unchanged; no error", async () => {
    const h = harness();
    const bytes = testBytes(80, 3);
    await h.seed("en3/a.txt", bytes);
    const [before] = (await h.items("en3")).filter((i) => i.kind === "file");
    await putNew(h.provider, "en3/a.txt", bytes);
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([200]);
    expect(argOf(h.sent("files/upload")[0]!)["mode"]).toBe("add");
    expect(looks(h)).toEqual(["/en3"]);
    const [after] = (await h.items("en3")).filter((i) => i.kind === "file");
    expect(after).toEqual(before);
  });

  it("(4) a file spelt in another case: other bytes → name_case_conflict after the refused add; the very same bytes → name_case_conflict from the answered name; the file unchanged both times", async () => {
    const h = harness();
    const theirs = testBytes(90, 4);
    await h.seed("en4/Case.txt", theirs);
    const before = await h.items("en4");
    const e = await fatalCode(putNew(h.provider, "en4/case.txt", testBytes(91, 5)), "name_case_conflict");
    expect(e.status).toBeNull();
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([409]);
    expect(looks(h)).toEqual(["/en4", "/en4/case.txt"]);
    expect(await h.items("en4")).toEqual(before);
    // The same bytes: Dropbox answers the existing file under its own name (the fake's ASSUMED
    // rule, to be confirmed at G2 step 5), which is not the path's: the check after every upload.
    await fatalCode(putNew(h.provider, "en4/case.txt", theirs), "name_case_conflict");
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([409, 200]);
    expect(await h.items("en4")).toEqual(before);
    expect(await collect(await h.provider.read("en4/Case.txt"))).toEqual(theirs);
  });

  it("(5) a folder at the path: add refused (conflict), the look finds the folder → not_a_file; the folder and its file intact", async () => {
    const h = harness();
    await h.seed("en5/dir/x.txt", testBytes(20, 6));
    const before = await h.items("en5");
    await fatalCode(putNew(h.provider, "en5/dir", testBytes(21, 7)), "not_a_file");
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([409]);
    expect(looks(h)).toEqual(["/en5", "/en5/dir"]);
    expect(await h.items("en5")).toEqual(before);
    expect(await collect(await h.provider.read("en5/dir/x.txt"))).toEqual(testBytes(20, 6));
  });

  it("(6) a file on the way, a parent folder spelt in another case: not_a_folder and name_case_conflict from the folder walk; no upload", async () => {
    const h = harness();
    await h.seed("en6/f", testBytes(2, 8));
    await h.folder("en6/Docs");
    await fatalCode(putNew(h.provider, "en6/f/x.txt", testBytes(3, 9)), "not_a_folder");
    await fatalCode(putNew(h.provider, "en6/docs/new.txt", testBytes(3, 10)), "name_case_conflict");
    expect(h.sent("files/upload")).toEqual([]);
    expect((await h.items("en6")).map((i) => i.path).sort()).toEqual(["/en6", "/en6/Docs", "/en6/f"]);
  });

  it("(7) the first upload landed and its answer was lost: the resend meets its own file: done, one file, the bytes sent", async () => {
    const h = harness();
    await h.folder("en7");
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/en7/a.txt/", status: 200, count: 1, lost: true });
    const bytes = testBytes(40, 13);
    await putNew(h.provider, "en7/a.txt", bytes);
    expect(h.sent("files/upload").length).toBe(2);
    for (const u of h.sent("files/upload")) expect(argOf(u)["mode"]).toBe("add");
    expect(looks(h)).toEqual(["/en7"]);
    expect((await h.items("en7")).map((i) => i.path)).toEqual(["/en7", "/en7/a.txt"]);
    expect(await collect(await h.provider.read("en7/a.txt"))).toEqual(bytes);
  });

  it("(8) a 429 and a too_many_write_operations on the upload are retried as before, with no look added", async () => {
    const h = harness();
    await h.folder("en8");
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/en8/a.txt/", status: 429, count: 1, retryAfter: 0 });
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/en8/b.txt/", status: 409, count: 1, answer: "too_many_write_operations" });
    await putNew(h.provider, "en8/a.txt", testBytes(5, 14));
    await putNew(h.provider, "en8/b.txt", testBytes(6, 15));
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([429, 200, 409, 200]);
    expect(looks(h)).toEqual(["/en8"]);
    expect(await collect(await h.provider.read("en8/b.txt"))).toEqual(testBytes(6, 15));
  });

  it("(9) over SIMPLE_UPLOAD_MAX the hint changes nothing: the path is looked at before the session; 0 bytes are as (1)", async () => {
    const h = harness();
    await h.folder("en9");
    const big = testBytes(SIMPLE_UPLOAD_MAX + 1, 16);
    await putNew(h.provider, "en9/big.bin", big);
    expect(looks(h)).toEqual(["/en9", "/en9/big.bin"]);
    expect(h.seen[1]!.url.pathname).toBe("/2/files/get_metadata");
    expect(h.sent("files/upload")).toEqual([]);
    expect(h.sent("files/upload_session/start").length).toBe(1);
    await expectSameBytes(await collect(await h.provider.read("en9/big.bin")), big);

    const z = harness();
    await z.folder("en9");
    await putNew(z.provider, "en9/empty.bin", new Uint8Array(0));
    expect(looks(z)).toEqual(["/en9"]);
    expect(z.sent("files/upload").map((s) => [s.status, argOf(s)["mode"]])).toEqual([[200, "add"]]);
    expect(await z.provider.stat("en9/empty.bin")).toMatchObject({ size: 0 });
  });

  it("(10) six writes at once into one new folder under an existing one: every file there with its bytes; each folder looked at once, the missing one's look shared", async () => {
    const h = harness();
    await h.folder("en10");
    const files = [0, 1, 2, 3, 4, 5].map((i) => ({ path: `en10/new/f${i}.bin`, bytes: testBytes(60 + i, 20 + i) }));
    await Promise.all(files.map((f) => putNew(h.provider, f.path, f.bytes)));
    expect(looks(h)).toEqual(["/en10", "/en10/new"]);
    expect(h.sent("files/upload").map((s) => argOf(s)["mode"])).toEqual(["add", "add", "add", "add", "add", "add"]);
    for (const f of files) expect(await collect(await h.provider.read(f.path))).toEqual(f.bytes);
    expect((await h.items("en10")).filter((i) => i.kind === "file").length).toBe(6);
  });
});

describe("mkdirs", () => {
  it("creates each missing level from the top; a second call sends nothing; a third level under them needs no look at the first two", async () => {
    const h = harness();
    await h.provider.mkdirs("mk/a/b");
    expect(h.sent("files/create_folder_v2").map((s) => bodyOf(s)["path"])).toEqual(["/mk", "/mk/a", "/mk/a/b"]);
    // Only the top was looked at: the levels below a missing one cannot exist.
    expect(h.sent("files/get_metadata").map((s) => bodyOf(s)["path"])).toEqual(["/mk"]);
    const before = h.seen.length;
    await h.provider.mkdirs("mk/a/b");
    await h.provider.mkdirs("mk/a");
    expect(h.seen.length).toBe(before);
    await h.provider.mkdirs("mk/a/b/c");
    expect(h.seen.slice(before).map((s) => s.url.pathname)).toEqual(["/2/files/get_metadata", "/2/files/create_folder_v2"]);
    await h.provider.mkdirs("");
  });

  it("concurrent calls for one folder share their requests", async () => {
    const h = harness();
    await Promise.all([h.provider.mkdirs("mc/x/y"), h.provider.mkdirs("mc/x/y"), h.provider.mkdirs("mc/x")]);
    expect(h.sent("files/create_folder_v2").map((s) => bodyOf(s)["path"]).sort()).toEqual(["/mc", "/mc/x", "/mc/x/y"]);
    expect((await h.items("mc")).map((i) => i.path)).toEqual(["/mc", "/mc/x", "/mc/x/y"]);
  });

  it("a folder of another case is name_case_conflict, also for two concurrent spellings; nothing is created twice", async () => {
    const h = harness();
    await h.folder("mcase/Other");
    await fatalCode(h.provider.mkdirs("mcase/other/z"), "name_case_conflict");
    const results = await Promise.allSettled([h.provider.mkdirs("mcase/New"), h.provider.mkdirs("mcase/new")]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: "name_case_conflict" });
    expect((await h.items("mcase")).map((i) => i.path)).toEqual(["/mcase", "/mcase/New", "/mcase/Other"]);
  });

  it("a folder made meanwhile (path/conflict/folder) is looked at again; its answer lost after it landed, too", async () => {
    const h = harness();
    let raced = false;
    h.setHook(async (req) => {
      if (!raced && new URL(req.url).pathname === "/2/files/create_folder_v2") {
        raced = true;
        await h.folder("mr");
      }
      return null;
    });
    await h.provider.mkdirs("mr");
    expect(h.sent("files/create_folder_v2").map((s) => s.status)).toEqual([409]);
    h.setHook(null);
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/create_folder_v2:/ml/", status: 200, count: 1, lost: true });
    await h.provider.mkdirs("ml");
    expect(h.sent("files/create_folder_v2").slice(1).map((s) => s.status)).toEqual([0, 409]);
    expect((await h.items("ml")).map((i) => i.path)).toEqual(["/ml"]);
  });
});

describe("delete", () => {
  it("a file: delete_v2 with its rev as parent_rev; missing, or under a file, is success without a delete", async () => {
    const h = harness();
    await h.seed("dl/a.txt", testBytes(5));
    const [file] = (await h.items("dl")).filter((i) => i.kind === "file");
    await h.provider.delete("dl/a.txt");
    expect(await h.provider.stat("dl/a.txt")).toBeNull();
    expect(bodyOf(h.sent("files/delete_v2")[0]!)).toEqual({ path: "/dl/a.txt", parent_rev: file!.rev });
    await h.provider.delete("dl/a.txt");
    await h.provider.delete("dl/none/deeper.txt");
    await h.seed("dl/f", testBytes(1));
    await h.provider.delete("dl/f/under.txt");
    expect(h.sent("files/delete_v2").length).toBe(1);
  });

  it("a folder is not_a_file; another case is name_case_conflict; both leave everything as it was", async () => {
    const h = harness();
    await h.folder("dc/dir");
    await h.seed("dc/Name.txt", testBytes(5));
    await h.seed("dc/Folder/x.txt", testBytes(5));
    await fatalCode(h.provider.delete("dc/dir"), "not_a_file");
    await fatalCode(h.provider.delete("dc/name.txt"), "name_case_conflict");
    await fatalCode(h.provider.delete("dc/folder/x.txt"), "name_case_conflict");
    expect(h.sent("files/delete_v2")).toEqual([]);
    expect((await h.items("dc")).map((i) => i.path).sort()).toEqual(["/dc", "/dc/Folder", "/dc/Folder/x.txt", "/dc/Name.txt", "/dc/dir"]);
  });

  it("a file changed in between (another rev) is Transient and not deleted; a delete whose answer was lost is success", async () => {
    const h = harness();
    await h.seed("dx/a.txt", testBytes(5));
    let raced = false;
    h.setHook(async (req) => {
      if (!raced && new URL(req.url).pathname === "/2/files/delete_v2") {
        raced = true;
        await h.seed("dx/a.txt", testBytes(6, 2));
      }
      return null;
    });
    const e = await failure(h.provider.delete("dx/a.txt"));
    expect(e).toBeInstanceOf(Transient);
    expect((e as Transient).code).toBe("path_write_conflict_file");
    expect(await h.provider.stat("dx/a.txt")).toMatchObject({ size: 6 });
    h.setHook(null);
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/delete_v2:/dx/a.txt/", status: 200, count: 1, lost: true });
    await h.provider.delete("dx/a.txt");
    expect(await h.provider.stat("dx/a.txt")).toBeNull();
  });
});

describe("move", () => {
  it("without a target; with a file at the target (deleted by its rev, then the move once more); the source is gone", async () => {
    const h = harness();
    const src = testBytes(30, 1);
    await h.seed("mv/a.txt", src);
    await h.provider.move("mv/a.txt", "mv/sub/b.txt");
    expect(await h.provider.stat("mv/a.txt")).toBeNull();
    expect(await collect(await h.provider.read("mv/sub/b.txt"))).toEqual(src);
    await h.seed("mv/c.txt", testBytes(10, 2));
    await h.provider.move("mv/sub/b.txt", "mv/c.txt");
    expect(await h.provider.stat("mv/sub/b.txt")).toBeNull();
    expect(await collect(await h.provider.read("mv/c.txt"))).toEqual(src);
    expect(h.sent("files/move_v2").map((s) => s.status)).toEqual([200, 409, 200]);
    expect(h.sent("files/delete_v2").length).toBe(1);
  });

  it("a target that is the source in another case is name_case_conflict: the source is never deleted", async () => {
    const h = harness();
    await h.seed("mvc/a.txt", testBytes(8));
    await fatalCode(h.provider.move("mvc/a.txt", "mvc/A.txt"), "name_case_conflict");
    await h.seed("mvc/Other.txt", testBytes(9));
    await fatalCode(h.provider.move("mvc/a.txt", "mvc/other.txt"), "name_case_conflict");
    expect(h.sent("files/move_v2")).toEqual([]);
    expect(h.sent("files/delete_v2")).toEqual([]);
    expect((await h.items("mvc")).map((i) => i.path).sort()).toEqual(["/mvc", "/mvc/Other.txt", "/mvc/a.txt"]);
  });

  it("a move whose answer was lost after it landed is done (the source is gone and the target holds its bytes); a missing source is NotFound", async () => {
    const h = harness();
    const src = testBytes(20, 5);
    await h.seed("ml2/a.txt", src);
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/move_v2:/ml2/a.txt/", status: 200, count: 1, lost: true });
    await h.provider.move("ml2/a.txt", "ml2/b.txt");
    expect(await h.provider.stat("ml2/a.txt")).toBeNull();
    expect(await collect(await h.provider.read("ml2/b.txt"))).toEqual(src);
    expect(h.sent("files/delete_v2")).toEqual([]);
    expect(await failure(h.provider.move("ml2/none.txt", "ml2/c.txt"))).toBeInstanceOf(NotFound);
  });

  it("a folder as the source or the target is not_a_file", async () => {
    const h = harness();
    await h.folder("mf/dir");
    await h.seed("mf/a.txt", testBytes(3));
    await fatalCode(h.provider.move("mf/dir", "mf/x"), "not_a_file");
    await fatalCode(h.provider.move("mf/a.txt", "mf/dir"), "not_a_file");
    expect(h.sent("files/move_v2")).toEqual([]);
  });
});

describe("copy", () => {
  it("without a target; with another file at the target (deleted by its rev first); the source stays", async () => {
    const h = harness();
    const src = testBytes(30, 1);
    await h.seed("cp/a.txt", src);
    await h.provider.copy("cp/a.txt", "cp/v/b.txt");
    expect(await collect(await h.provider.read("cp/v/b.txt"))).toEqual(src);
    await h.seed("cp/c.txt", testBytes(10, 2));
    const [old] = (await h.items("cp")).filter((i) => i.path === "/cp/c.txt");
    await h.provider.copy("cp/a.txt", "cp/c.txt");
    expect(await collect(await h.provider.read("cp/c.txt"))).toEqual(src);
    expect(await collect(await h.provider.read("cp/a.txt"))).toEqual(src);
    expect(bodyOf(h.sent("files/delete_v2")[0]!)).toEqual({ path: "/cp/c.txt", parent_rev: old!.rev });
    expect(h.sent("files/copy_v2").map((s) => s.status)).toEqual([200, 200]);
  });

  it("a target that already holds the source's bytes is done without a request", async () => {
    const h = harness();
    const src = testBytes(30, 1);
    await h.seed("ch/a.txt", src);
    await h.seed("ch/b.txt", src);
    await h.provider.copy("ch/a.txt", "ch/b.txt", { size: 30, validator: null });
    expect(h.sent("files/copy_v2")).toEqual([]);
    expect(h.sent("files/delete_v2")).toEqual([]);
  });

  it("a copy whose answer was lost after it landed is done; a missing source is NotFound; a full account is quota", async () => {
    const h = harness({ fake: { quotaBytes: 100 } });
    const src = testBytes(40, 7);
    await h.seed("cl/a.txt", src);
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/copy_v2:/cl/a.txt/", status: 200, count: 1, lost: true });
    await h.provider.copy("cl/a.txt", "cl/b.txt");
    expect(await collect(await h.provider.read("cl/b.txt"))).toEqual(src);
    expect(h.sent("files/copy_v2").map((s) => s.status)).toEqual([0, 409]);
    expect(h.sent("files/delete_v2")).toEqual([]);
    expect(await failure(h.provider.copy("cl/none.txt", "cl/c.txt"))).toBeInstanceOf(NotFound);
    await fatalCode(h.provider.copy("cl/a.txt", "cl/c.txt"), "quota");
  });

  it("the case rule holds for the source and the target", async () => {
    const h = harness();
    await h.seed("cc/A.txt", testBytes(5));
    await h.seed("cc/B.txt", testBytes(6));
    await fatalCode(h.provider.copy("cc/a.txt", "cc/x.txt"), "name_case_conflict");
    await fatalCode(h.provider.copy("cc/A.txt", "cc/b.txt"), "name_case_conflict");
    await fatalCode(h.provider.copy("cc/A.txt", "cc/a.txt"), "name_case_conflict");
    expect(h.sent("files/copy_v2")).toEqual([]);
    expect(h.sent("files/delete_v2")).toEqual([]);
  });
});

// ------------------------------------------------------------------------------- Task 5, fix round 1

/** A 409 as `files/upload` answers a write conflict. */
const uploadConflict = () =>
  json(409, {
    error_summary: "path/conflict/file/",
    error: { ".tag": "path", reason: { ".tag": "conflict", conflict: { ".tag": "file" } }, upload_session_id: "pid_upload_session:x" },
  });

describe("move and copy never delete the source, and read a lost second answer as done (review I-1, I-2)", () => {
  const decomposed = `cafe${String.fromCharCode(0x301)}`;
  const composed = decomposed.normalize("NFC");

  it("a move or copy from a decomposed path to its composed form (a name, and a folder on the way) is the same item: nothing is sent", async () => {
    const h = harness();
    const bytes = testBytes(12, 3);
    await h.seed(`un/${decomposed}.txt`, bytes);
    await h.seed(`un/${decomposed}/a.txt`, bytes);
    const before = h.seen.length;
    await h.provider.move(`un/${decomposed}.txt`, `un/${composed}.txt`);
    await h.provider.copy(`un/${decomposed}.txt`, `un/${composed}.txt`);
    await h.provider.move(`un/${decomposed}/a.txt`, `un/${composed}/a.txt`);
    await h.provider.copy(`un/${decomposed}/a.txt`, `un/${composed}/a.txt`);
    const sent = h.seen.slice(before).map((s) => s.url.pathname);
    for (const route of ["/2/files/move_v2", "/2/files/copy_v2", "/2/files/delete_v2"]) expect(sent).not.toContain(route);
    expect(await collect(await h.provider.read(`un/${composed}.txt`))).toEqual(bytes);
    expect(await collect(await h.provider.read(`un/${composed}/a.txt`))).toEqual(bytes);
  });

  it("a copy of a file without content_hash onto its other spelling deletes nothing", async () => {
    const h = harness();
    await h.seed(`nh/${decomposed}.bin`, testBytes(8, 4));
    await h.ctl("__mutate", { path: `/nh/${composed}.bin`, contentHash: false });
    await h.provider.copy(`nh/${decomposed}.bin`, `nh/${composed}.bin`);
    expect(h.sent("files/delete_v2")).toEqual([]);
    expect(h.sent("files/copy_v2")).toEqual([]);
    expect(await h.provider.stat(`nh/${composed}.bin`)).toMatchObject({ size: 8, validator: null });
  });

  it("a move whose second move_v2 (after the target was deleted) lands with its answer lost is done: one delete only", async () => {
    const h = harness();
    const src = testBytes(30, 6);
    await h.seed("m2/a.txt", src);
    await h.seed("m2/b.txt", testBytes(10, 7));
    let moves = 0;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === "/2/files/move_v2" && ++moves === 2) {
        await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/move_v2:/m2/a.txt/", status: 200, count: 1, lost: true });
      }
      return null;
    });
    await h.provider.move("m2/a.txt", "m2/b.txt");
    expect(h.sent("files/move_v2").map((s) => s.status)).toEqual([409, 0, 409]);
    expect(h.sent("files/delete_v2").length).toBe(1);
    expect(await h.provider.stat("m2/a.txt")).toBeNull();
    expect(await collect(await h.provider.read("m2/b.txt"))).toEqual(src);
  });

  it("a copy whose second copy_v2 (after a file appeared and was deleted) lands with its answer lost is done: one delete only", async () => {
    const h = harness();
    const src = testBytes(30, 8);
    await h.seed("c2/a.txt", src);
    let copies = 0;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname !== "/2/files/copy_v2") return null;
      copies++;
      if (copies === 1) await h.seed("c2/b.txt", testBytes(10, 9)); // another client writes the target first
      if (copies === 2) await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/copy_v2:/c2/a.txt/", status: 200, count: 1, lost: true });
      return null;
    });
    await h.provider.copy("c2/a.txt", "c2/b.txt");
    // 409 (the other file), 0 (landed, answer lost), 409 (the repeat meets our copy).
    expect(h.sent("files/copy_v2").map((s) => s.status)).toEqual([409, 0, 409]);
    expect(h.sent("files/delete_v2").length).toBe(1);
    expect(await collect(await h.provider.read("c2/b.txt"))).toEqual(src);
    expect(await collect(await h.provider.read("c2/a.txt"))).toEqual(src);
  });

  it("a second move_v2 refused for another reason is thrown, and nothing more is deleted", async () => {
    const h = harness();
    await h.seed("m3/a.txt", testBytes(30, 1));
    await h.seed("m3/b.txt", testBytes(10, 2));
    let moves = 0;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === "/2/files/move_v2" && ++moves === 2) await h.seed("m3/b.txt", testBytes(11, 3)); // written again
      return null;
    });
    const e = await failure(h.provider.move("m3/a.txt", "m3/b.txt"));
    expect(e).toMatchObject({ status: 409, code: "to_conflict_file" });
    expect(h.sent("files/delete_v2").length).toBe(1);
    expect(await h.provider.stat("m3/a.txt")).toMatchObject({ size: 30 });
  });
});

describe("the write lock's extra tries (review M-2) and the other reading of a repeated update (M-5)", () => {
  it("a long Retry-After gets no extra tries: withRetry waits (capped at 30 s) and sends once more", async () => {
    const h = harness();
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/ra/a.txt/", status: 429, count: 1, retryAfter: 120 });
    await put(h.provider, "ra/a.txt", testBytes(5));
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([429, 200]);
    expect(h.sleeps).toEqual([30_000]);
  });

  it("after the 8 extra tries a Retry-After of 0 is dropped, so withRetry backs off instead of sending at once", async () => {
    const h = harness();
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/rz/a.txt/", status: 429, count: 9, retryAfter: 0 });
    await put(h.provider, "rz/a.txt", testBytes(5));
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([...Array(9).fill(429), 200]);
    expect(h.sleeps.length).toBe(9);
    expect(h.sleeps[8]).toBeGreaterThan(0); // withRetry's jittered backoff, not a delay of 0
  });

  it("a repeated update answered path/conflict (the other reading of R6): one more look, our bytes, three uploads", async () => {
    const h = harness();
    await h.seed("ru/a.txt", testBytes(10, 1));
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload:/ru/a.txt/", status: 200, count: 1, lost: true });
    let uploads = 0;
    h.setHook((req) => (new URL(req.url).pathname === "/2/files/upload" && ++uploads === 2 ? uploadConflict() : null));
    const ours = testBytes(14, 2);
    await put(h.provider, "ru/a.txt", ours);
    expect(h.sent("files/upload").map((s) => s.status)).toEqual([0, 409, 200]);
    expect(await collect(await h.provider.read("ru/a.txt"))).toEqual(ours);
  });

  it("an upload's answer of another size carries the code size_differs", async () => {
    const h = harness();
    h.setAfter((res, req) => {
      if (new URL(req.url).pathname !== "/2/files/upload" || res.status !== 200) return res;
      return json(200, { name: "a.txt", size: 999, rev: "0123456789abc" });
    });
    await fatalCode(put(h.provider, "sd/a.txt", testBytes(5)), "size_differs");
  });
});

describe("hosts and secrets for the writes (review M-5)", () => {
  it("across the write calls and their refusals no request leaves the two origins, and no error holds a path or the token", async () => {
    const h = harness({ fake: { quotaBytes: 200 } });
    await h.seed("ws/Secret-NeverLeak.txt", testBytes(20));
    await h.folder("ws/Secret-NeverLeak-Dir");
    const p = h.provider;
    const errors: unknown[] = [];
    const tryIt = async (f: () => Promise<unknown>) => {
      try {
        await f();
      } catch (e) {
        errors.push(e);
      }
    };
    await tryIt(() => put(p, "ws/Secret-NeverLeak-new.txt", testBytes(9)));
    await tryIt(() => put(p, "ws/secret-neverleak.txt", testBytes(9))); // case clash
    await tryIt(() => put(p, "ws/Secret-NeverLeak-Dir", testBytes(9))); // a folder in the way
    await tryIt(() => put(p, "ws/desktop.ini", testBytes(9))); // name_refused
    await tryIt(() => put(p, "ws/Secret-NeverLeak-big.bin", testBytes(300))); // quota
    await tryIt(() => p.mkdirs("ws/Secret-NeverLeak.txt/sub")); // a file in the way
    await tryIt(() => p.mkdirs("ws/secret-neverleak-dir/x")); // case clash
    await tryIt(() => p.delete("ws/secret-neverleak.txt")); // case clash
    await tryIt(() => p.move("ws/Secret-NeverLeak-missing.txt", "ws/x.txt")); // NotFound
    await tryIt(() => p.copy("ws/Secret-NeverLeak.txt", "ws/SECRET-NEVERLEAK.TXT")); // case clash
    await tryIt(() => p.copy("ws/Secret-NeverLeak.txt", "ws/Secret-NeverLeak-copy.txt"));
    await tryIt(() => p.move("ws/Secret-NeverLeak-copy.txt", "ws/Secret-NeverLeak-moved.txt"));
    await tryIt(() => p.delete("ws/Secret-NeverLeak-moved.txt"));
    expect(errors.length).toBeGreaterThanOrEqual(8);
    for (const e of errors) {
      expect(e).toBeInstanceOf(ProviderError);
      const text = `${(e as Error).message} ${(e as ProviderError).code ?? ""}`;
      expect(text).not.toContain("NeverLeak");
      expect(text.toLowerCase()).not.toContain("neverleak");
      expect(text).not.toContain(TOKEN);
      if ((e as ProviderError).code !== null) expect((e as ProviderError).code).toMatch(CODE);
    }
    for (const s of h.seen) {
      expect([API, CONTENT]).toContain(s.url.origin);
      expect(s.redirect).toBe("manual");
      expect(s.auth).toBe(`Bearer ${TOKEN}`);
      expect(s.cache, s.url.href).toBeUndefined(); // a POST: no cache mode (review 2026-12-01, I1)
    }
  });
});

// =============================================================================== Task 6: upload sessions

const APPEND = "files/upload_session/append_v2";
const FINISH = "files/upload_session/finish";

/** Sends every part of `bytes` (parts of `partSize`, the last shorter) in order; the receipts. */
async function sendParts(p: Provider, s: UploadSession, bytes: Uint8Array, partSize: number, from = 1): Promise<PartReceipt[]> {
  const receipts: PartReceipt[] = [];
  for (let n = from, start = (from - 1) * partSize; start < bytes.length; n++, start += partSize) {
    const part = bytes.slice(start, Math.min(bytes.length, start + partSize));
    const { carry, ...receipt } = await p.uploadPart(s, n, streamOf(part), part.length);
    expect(carry).toBeUndefined();
    receipts.push(receipt);
  }
  return receipts;
}

const receiptsOf = (total: number, partSize: number): PartReceipt[] =>
  Array.from({ length: Math.ceil(total / partSize) }, (_, i) => ({
    partNumber: i + 1,
    etag: `dbx-${i + 1}-${Math.min(partSize, total - i * partSize)}`,
  }));

/** The fault prefix of the session's appends. */
const appendKey = (s: UploadSession) => `/2/${APPEND}:${String(s["id"])}/`;
const finishKey = (path: string) => `/2/${FINISH}:/${path}/`;
/** The change counter at the front of a fake rev (a new rev on every write). */
const revSeq = (rev: string | null) => Number.parseInt((rev ?? "").slice(0, 9), 16);

/** A 409 with an append's top-level session error, or a finish's under `lookup_failed`. */
const sessionAnswer = (nested: boolean, leaf: Record<string, unknown>) =>
  json(409, { error_summary: "x/", error: nested ? { ".tag": "lookup_failed", lookup_failed: leaf } : leaf });

describe("upload sessions (R2, R3)", () => {
  it("three parts and a commit: the session's form, one probe and one append per part, the destination absent until the finish", async () => {
    const h = harness();
    const bytes = testBytes(10, 1);
    const s = await h.provider.beginUpload("us/a.bin", { partSize: 4, totalSize: 10 });
    expect(JSON.parse(JSON.stringify(s))).toEqual({ kind: "dropbox", path: "us/a.bin", id: s["id"], total: 10, partSize: 4, rev: "" });
    expect(String(s["id"])).toMatch(/^pid_upload_session:/);
    const receipts = await sendParts(h.provider, s, bytes, 4);
    expect(receipts).toEqual(receiptsOf(10, 4));
    expect(await h.provider.stat("us/a.bin")).toBeNull();
    expect(h.fake.pendingSessions()).toBe(1);
    // Each part: the probe (empty, at its start), then the data at the same offset.
    const appends = h.sent(APPEND).map((x) => [(argOf(x)["cursor"] as { offset: number }).offset, x.bytes]);
    expect(appends).toEqual([[0, 0], [0, 4], [4, 0], [4, 4], [8, 0], [8, 2]]);
    for (const x of h.sent(APPEND)) expect(x.contentType).toBe("application/octet-stream");
    await h.provider.finishUpload(s, receipts);
    expect(await collect(await h.provider.read("us/a.bin"))).toEqual(bytes);
    expect(h.fake.pendingSessions()).toBe(0);
    const finish = h.sent(FINISH);
    expect(finish.length).toBe(1);
    expect(finish[0]!.bytes).toBe(0);
    expect(argOf(finish[0]!)).toEqual({
      cursor: { session_id: s["id"], offset: 10 },
      commit: { path: "/us/a.bin", mode: "add", autorename: false, mute: true, strict_conflict: false },
    });
    expect(h.sent("files/upload_session/start").map((x) => x.bytes)).toEqual([0]);
  });

  it("beginUpload on a file: the session keeps its rev and the finish is an update with it; a case clash fails before any session", async () => {
    const h = harness();
    await h.seed("ur/a.bin", testBytes(3, 9));
    const [old] = (await h.items("ur")).filter((i) => i.kind === "file");
    const s = await h.provider.beginUpload("ur/a.bin", { partSize: 4, totalSize: 6 });
    expect(s["rev"]).toBe(old!.rev);
    await h.provider.finishUpload(s, await sendParts(h.provider, s, testBytes(6, 2), 4));
    expect(argOf(h.sent(FINISH)[0]!)["commit"]).toMatchObject({ mode: { ".tag": "update", update: old!.rev } });
    expect(await collect(await h.provider.read("ur/a.bin"))).toEqual(testBytes(6, 2));
    await fatalCode(h.provider.beginUpload("ur/A.bin", { partSize: 4, totalSize: 6 }), "name_case_conflict");
    await fatalCode(h.provider.beginUpload("ur", { partSize: 4, totalSize: 6 }), "not_a_file");
    expect(h.sent("files/upload_session/start").length).toBe(1);
  });

  it("a part retried after its answer was lost: the probe says the session holds it, the body is read to its end, each byte is held once", async () => {
    const h = harness();
    const bytes = testBytes(10, 3);
    const s = await h.provider.beginUpload("ul/a.bin", { partSize: 4, totalSize: 10 });
    await sendParts(h.provider, s, bytes.slice(0, 4), 4);
    await h.ctl("__fault", { method: "POST", pathPrefix: appendKey(s), query: ";offset=4;bytes=4;", status: 200, count: 1, lost: true });
    const part2 = bytes.slice(4, 8);
    expect(await failure(h.provider.uploadPart(s, 2, streamOf(part2), 4))).toBeInstanceOf(Transient);
    let read = 0;
    const counted = streamOf(part2).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(c, ctl) {
          read += c.length;
          ctl.enqueue(c);
        },
      }),
    );
    expect(await h.provider.uploadPart(s, 2, counted, 4)).toEqual({ partNumber: 2, etag: "dbx-2-4" });
    expect(read).toBe(4);
    const receipts = [...receiptsOf(8, 4), ...(await sendParts(h.provider, s, bytes, 4, 3))];
    await h.provider.finishUpload(s, receipts);
    expect(await collect(await h.provider.read("ul/a.bin"))).toEqual(bytes);
    // The retried part sent only its probe.
    expect(h.sent(APPEND).map((x) => x.bytes)).toEqual([0, 4, 0, 4, 0, 0, 2]);
  });

  it("a retried part whose body is not its size is Fatal SIZE_CHANGED even when the session holds it", async () => {
    const h = harness();
    const s = await h.provider.beginUpload("uz/a.bin", { partSize: 4, totalSize: 10 });
    await sendParts(h.provider, s, testBytes(4, 1), 4);
    const e = await failure(h.provider.uploadPart(s, 1, streamOf(testBytes(3, 1)), 4));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toBe("source size changed during upload");
  });

  it("a part retried after nothing arrived (a 503 before the session took it): the probe says the session is at its start, the part goes again", async () => {
    const h = harness();
    const bytes = testBytes(10, 4);
    const s = await h.provider.beginUpload("un/a.bin", { partSize: 4, totalSize: 10 });
    await sendParts(h.provider, s, bytes.slice(0, 4), 4);
    await h.ctl("__fault", { method: "POST", pathPrefix: appendKey(s), query: ";offset=4;bytes=4;", status: 503, count: 1 });
    expect(await failure(h.provider.uploadPart(s, 2, streamOf(bytes.slice(4, 8)), 4))).toBeInstanceOf(Transient);
    const receipts = [...receiptsOf(4, 4), ...(await sendParts(h.provider, s, bytes, 4, 2))];
    await h.provider.finishUpload(s, receipts);
    expect(await collect(await h.provider.read("un/a.bin"))).toEqual(bytes);
  });

  it("the probe answers an offset inside the part: the bytes the session holds are dropped and only the rest is sent", async () => {
    const h = harness();
    const bytes = testBytes(10, 5);
    const s = await h.provider.beginUpload("ui/a.bin", { partSize: 4, totalSize: 10 });
    await sendParts(h.provider, s, bytes.slice(0, 4), 4);
    // Two bytes of part 2 reached the session out of band (an earlier attempt cut short).
    const arg = headerJson({ cursor: { session_id: s["id"], offset: 4 }, close: false });
    const r = await h.fake.handle(
      new Request(`${CONTENT}/2/${APPEND}`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "dropbox-api-arg": arg, "content-type": "application/octet-stream" },
        body: bytes.slice(4, 6),
      }),
    );
    expect(r.status).toBe(200);
    await h.provider.uploadPart(s, 2, streamOf(bytes.slice(4, 8)), 4);
    const last = h.sent(APPEND).at(-1)!;
    expect([(argOf(last)["cursor"] as { offset: number }).offset, last.bytes]).toEqual([6, 2]);
    await sendParts(h.provider, s, bytes, 4, 3);
    await h.provider.finishUpload(s, receiptsOf(10, 4));
    expect(await collect(await h.provider.read("ui/a.bin"))).toEqual(bytes);
  });

  it("a session behind or beyond the part is Fatal, nothing sent but the probe", async () => {
    const h = harness();
    const bytes = testBytes(10, 6);
    const s = await h.provider.beginUpload("ub/a.bin", { partSize: 4, totalSize: 10 });
    const behind = await failure(h.provider.uploadPart(s, 2, streamOf(bytes.slice(4, 8)), 4));
    expect(behind).toBeInstanceOf(Fatal);
    expect((behind as Error).message).toBe("dropbox upload session is behind the part");
    await sendParts(h.provider, s, bytes.slice(0, 8), 4);
    const beyond = await failure(h.provider.uploadPart(s, 1, streamOf(bytes.slice(0, 4)), 4));
    expect(beyond).toBeInstanceOf(Fatal);
    expect((beyond as Error).message).toBe("dropbox upload session is beyond the part");
    expect(h.sent(APPEND).filter((x) => x.bytes > 0).length).toBe(2);
  });

  it("an expired session: at a part (top-level not_found) and at the finish (lookup_failed/not_found) both NotFound without a status", async () => {
    const h = harness();
    const s = await h.provider.beginUpload("ue/a.bin", { partSize: 4, totalSize: 10 });
    await h.ctl("__expire-session", { sessionId: s["id"] });
    const atPart = await failure(h.provider.uploadPart(s, 1, streamOf(testBytes(4)), 4));
    expect(atPart).toBeInstanceOf(NotFound);
    expect(atPart).toMatchObject({ message: SESSION_GONE, status: null, code: "not_found" });
    const t = await h.provider.beginUpload("ue/b.bin", { partSize: 4, totalSize: 10 });
    const receipts = await sendParts(h.provider, t, testBytes(10, 7), 4);
    await h.ctl("__age-session", { sessionId: t["id"], ms: 8 * 24 * 3600 * 1000 }); // past its 7 days
    const atFinish = await failure(h.provider.finishUpload(t, receipts));
    expect(atFinish).toBeInstanceOf(NotFound);
    expect(atFinish).toMatchObject({ message: SESSION_GONE, status: null, code: "lookup_failed_not_found" });
    expect(await h.provider.stat("ue/b.bin")).toBeNull();
  });

  it("closed: a probe on a committed session is Fatal; closed at the finish is NotFound (UPLOAD_GONE)", async () => {
    const h = harness();
    const s = await h.provider.beginUpload("uc/a.bin", { partSize: 4, totalSize: 10 });
    const receipts = await sendParts(h.provider, s, testBytes(10, 8), 4);
    await h.provider.finishUpload(s, receipts);
    const probe = await failure(h.provider.uploadPart(s, 3, streamOf(testBytes(2)), 2));
    expect(probe).toBeInstanceOf(Fatal);
    expect(probe).toMatchObject({ code: "closed", status: null });
    const t = await h.provider.beginUpload("uc/b.bin", { partSize: 4, totalSize: 10 });
    const r2 = await sendParts(h.provider, t, testBytes(10, 9), 4);
    await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("uc/b.bin"), status: 409, count: 1, answer: "closed" });
    const atFinish = await failure(h.provider.finishUpload(t, r2));
    expect(atFinish).toBeInstanceOf(NotFound);
    expect(atFinish).toMatchObject({ message: SESSION_GONE, code: "lookup_failed_closed" });
  });

  it("incorrect_offset in its two shapes: on the data append (a race) Transient with the offset; at the finish Fatal (bytes are missing)", async () => {
    const h = harness();
    const s = await h.provider.beginUpload("uo/a.bin", { partSize: 4, totalSize: 10 });
    let appends = 0;
    h.setHook((req) => (new URL(req.url).pathname === `/2/${APPEND}` && ++appends === 2 ? sessionAnswer(false, { ".tag": "incorrect_offset", correct_offset: 3 }) : null));
    const race = await failure(h.provider.uploadPart(s, 1, streamOf(testBytes(4)), 4));
    expect(race).toBeInstanceOf(DropboxOffsetMismatch);
    expect(race).toBeInstanceOf(Transient);
    h.setHook(null);
    const receipts = await sendParts(h.provider, s, testBytes(10, 1), 4);
    h.setHook((req) => (new URL(req.url).pathname === `/2/${FINISH}` ? sessionAnswer(true, { ".tag": "incorrect_offset", correct_offset: 6 }) : null));
    const atFinish = await failure(h.provider.finishUpload(s, receipts));
    expect(atFinish).toBeInstanceOf(Fatal);
    expect(atFinish).toMatchObject({ code: "lookup_failed_incorrect_offset" });
    expect(h.sent(FINISH).length).toBe(1); // not retried
  });

  it("a finish refused 429 (Retry-After 0) or 409 too_many_write_operations is sent again", async () => {
    const h = harness();
    for (const [path, fault] of [
      ["uw/a.bin", { status: 429, retryAfter: 0 }],
      ["uw/b.bin", { status: 409, answer: "too_many_write_operations" }],
    ] as const) {
      const s = await h.provider.beginUpload(path, { partSize: 4, totalSize: 10 });
      const receipts = await sendParts(h.provider, s, testBytes(10, 2), 4);
      await h.ctl("__fault", { method: "POST", pathPrefix: finishKey(path), count: 1, ...fault });
      await h.provider.finishUpload(s, receipts);
      expect(await collect(await h.provider.read(path))).toEqual(testBytes(10, 2));
    }
    expect(h.sent(FINISH).map((x) => x.status)).toEqual([429, 200, 409, 200]);
  });

  it("the request cap: a part of MAX_REQUEST_BODY + 1 bytes is refused before any request; a streamed body over the cap never reaches fetch", async () => {
    const h = harness();
    const s = { kind: "dropbox", path: "cap/a.bin", id: "pid_upload_session:Cap", total: 3 * MAX_REQUEST_BODY, partSize: MAX_REQUEST_BODY + 1, rev: "" };
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const e = await failure(h.provider.uploadPart(s, 1, body, MAX_REQUEST_BODY + 1));
    expect(e).toBeInstanceOf(Fatal);
    expect((e as Error).message).toContain(`over the ${MAX_REQUEST_BODY}-byte limit`);
    expect(cancelled).toBe(true);
    // The backstop itself (a private method, reached only if a caller forgot its own check).
    const backstop = (h.provider as unknown as {
      request(op: string, origin: string, route: string, headers: Record<string, string>, body: ReadableStream<Uint8Array>, length?: number): Promise<Response>;
    }).request.bind(h.provider);
    let cut = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cut = true;
      },
    });
    const b = await failure(backstop("dropbox test", CONTENT, APPEND, {}, stream, MAX_REQUEST_BODY + 1));
    expect(b).toBeInstanceOf(Fatal);
    expect(cut).toBe(true);
    expect(await failure(backstop("dropbox test", CONTENT, APPEND, {}, new ReadableStream<Uint8Array>()))).toBeInstanceOf(Fatal); // no length
    expect(h.seen).toEqual([]);
  });

  it("write over 4 MiB: start, one append of every byte, finish; 4 MiB + 1 and 5 MiB round-trip; a replace is an update", async () => {
    const h = harness();
    for (const size of [SIMPLE_UPLOAD_MAX + 1, 5 * 1024 * 1024]) {
      const bytes = testBytes(size, size % 97);
      await put(h.provider, `ww/f${size}.bin`, bytes);
      await expectSameBytes(await collect(await h.provider.read(`ww/f${size}.bin`)), bytes);
    }
    expect(h.sent("files/upload")).toEqual([]);
    expect(h.sent("files/upload_session/start").length).toBe(2);
    expect(h.sent(APPEND).map((x) => x.bytes)).toEqual([SIMPLE_UPLOAD_MAX + 1, 5 * 1024 * 1024]);
    expect(h.sent(FINISH).map((x) => (argOf(x)["commit"] as { mode: unknown }).mode)).toEqual(["add", "add"]);
    const [old] = (await h.items("ww")).filter((i) => i.path.endsWith("f5242880.bin"));
    await put(h.provider, "ww/f5242880.bin", testBytes(5 * 1024 * 1024, 77));
    expect((argOf(h.sent(FINISH).at(-1)!)["commit"] as { mode: unknown }).mode).toEqual({ ".tag": "update", update: old!.rev });
    expect(h.fake.pendingSessions()).toBe(0);
  });

  it("names: a path of 3,936 bytes goes up in a session; a name of 256 characters is name_refused before any session", async () => {
    const h = harness();
    const segs: string[] = ["lp"];
    while (segs.join("/").length + 201 < 3936 - 10) segs.push("s".repeat(200));
    const used = segs.join("/").length + 1;
    const path = `${segs.join("/")}/${"n".repeat(3936 - used)}`;
    expect(new TextEncoder().encode(path).length).toBe(3936);
    const s = await h.provider.beginUpload(path, { partSize: 4, totalSize: 6 });
    await h.provider.finishUpload(s, await sendParts(h.provider, s, testBytes(6, 3), 4));
    expect(await collect(await h.provider.read(path))).toEqual(testBytes(6, 3));
    const starts = h.sent("files/upload_session/start").length;
    await fatalCode(h.provider.beginUpload(`lp/${"x".repeat(256)}.bin`, { partSize: 4, totalSize: 6 }), "name_refused");
    expect(h.sent("files/upload_session/start").length).toBe(starts);
  });

  it("a name sent decomposed is answered composed and still passes the name check", async () => {
    const h = harness();
    const decomposed = `ud/cafe${String.fromCharCode(0x301)}.bin`;
    const s = await h.provider.beginUpload(decomposed, { partSize: 4, totalSize: 5 });
    await h.provider.finishUpload(s, await sendParts(h.provider, s, testBytes(5, 4), 4));
    expect(await collect(await h.provider.read(decomposed.normalize("NFC")))).toEqual(testBytes(5, 4));
  });
});

describe("upload sessions: Task 6 review fixes", () => {
  it("(I-1) a data append is given time by its length: a slow answer to a 4 MiB + 1 append is waited for, the same delay on a 4-byte append times out", async () => {
    const h = harness({ timeouts: { headersMs: 2_000, bodyHeadersMs: 20 } });
    // Every data append (a body of more than 0 bytes) is answered 200 ms late.
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === `/2/${APPEND}` && h.seen.at(-1)!.bytes > 0) await new Promise((r) => setTimeout(r, 200));
      return null;
    });
    const big = testBytes(SIMPLE_UPLOAD_MAX + 1, 31);
    await put(h.provider, "tl/big.bin", big); // 4 MiB + 1 at 1 Mbit/s: 33.6 s allowed
    await expectSameBytes(await collect(await h.provider.read("tl/big.bin")), big);
    const s = await h.provider.beginUpload("tl/small.bin", { partSize: 4, totalSize: 10 });
    const e = await failure(h.provider.uploadPart(s, 1, streamOf(testBytes(4)), 4)); // 4 bytes: the 20 ms floor
    expect(e).toBeInstanceOf(Transient);
    expect((e as Error).message).toBe("dropbox uploadPart failed: timed out");
  });

  /** A token source that hands out a new token after each rejection, counting them. */
  const rotating = () => {
    const rejected: string[] = [];
    const tokens: AccessTokens = {
      get: async () => `at-${rejected.length}`,
      reject: (t) => {
        rejected.push(t);
      },
    };
    return { tokens, rejected };
  };

  it("(I-2) a 401 on a part's data append rejects the token and is Transient (not AuthExpired), sent once; the part then goes again", async () => {
    const t = rotating();
    const h = harness({ tokens: t.tokens });
    const bytes = testBytes(10, 12);
    const s = await h.provider.beginUpload("ta/a.bin", { partSize: 4, totalSize: 10 });
    await h.ctl("__fault", { method: "POST", pathPrefix: appendKey(s), query: ";offset=0;bytes=4;", status: 401, count: 1 });
    const e = await failure(h.provider.uploadPart(s, 1, streamOf(bytes.slice(0, 4)), 4));
    expect(e).toBeInstanceOf(Transient);
    expect(e).not.toBeInstanceOf(AuthExpired);
    expect(h.sent(APPEND).filter((x) => x.bytes > 0).length).toBe(1);
    expect(t.rejected).toEqual(["at-0"]);
    await h.provider.finishUpload(s, await sendParts(h.provider, s, bytes, 4));
    expect(await collect(await h.provider.read("ta/a.bin"))).toEqual(bytes);
  });

  it("(I-2) a 401 on write's own append (over 4 MiB) is Transient, sent once; the write then succeeds", async () => {
    const t = rotating();
    const h = harness({ tokens: t.tokens });
    const bytes = testBytes(SIMPLE_UPLOAD_MAX + 1, 13);
    await h.ctl("__fault", { method: "POST", pathPrefix: `/2/${APPEND}:`, status: 401, count: 1 });
    const e = await failure(put(h.provider, "tw2/a.bin", bytes));
    expect(e).toBeInstanceOf(Transient);
    expect(h.sent(APPEND).length).toBe(1);
    expect(t.rejected.length).toBe(1);
    await put(h.provider, "tw2/a.bin", bytes);
    await expectSameBytes(await collect(await h.provider.read("tw2/a.bin")), bytes);
  });

  it("(M-1) the probe's own transport failure is retried in the call: a 503 on the probe, then the probe, then the part", async () => {
    const h = harness();
    const bytes = testBytes(10, 14);
    const s = await h.provider.beginUpload("tp/a.bin", { partSize: 4, totalSize: 10 });
    await h.ctl("__fault", { method: "POST", pathPrefix: appendKey(s), query: ";offset=4;bytes=0;", status: 503, count: 1 });
    await h.provider.finishUpload(s, await sendParts(h.provider, s, bytes, 4));
    const appends = h.sent(APPEND).map((x) => [(argOf(x)["cursor"] as { offset: number }).offset, x.bytes, x.status]);
    expect(appends).toEqual([
      [0, 0, 200],
      [0, 4, 200],
      [4, 0, 503],
      [4, 0, 200],
      [4, 4, 200],
      [8, 0, 200],
      [8, 2, 200],
    ]);
    expect(await collect(await h.provider.read("tp/a.bin"))).toEqual(bytes);
  });

  it("(M-5) write over 4 MiB whose finish landed with its answer lost and whose repeat is not answered: Fatal upload_unconfirmed, not a NotFound", async () => {
    const h = harness({ fake: { finishMemory: 0 } });
    const bytes = testBytes(SIMPLE_UPLOAD_MAX + 1, 15);
    await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("tu/a.bin"), status: 200, count: 1, lost: true });
    const e = await fatalCode(put(h.provider, "tu/a.bin", bytes), "upload_unconfirmed");
    expect(e).not.toBeInstanceOf(NotFound);
    await expectSameBytes(await collect(await h.provider.read("tu/a.bin")), bytes); // it did land
  });

  it("(M-7) a start whose answer was lost leaves one more pending session (harmless: it expires); a data append longer than its declared size is SIZE_CHANGED and commits nothing", async () => {
    const h = harness();
    await h.ctl("__fault", { method: "POST", pathPrefix: "/2/files/upload_session/start:", status: 200, count: 1, lost: true });
    const s = await h.provider.beginUpload("tx/a.bin", { partSize: 4, totalSize: 10 });
    expect(h.sent("files/upload_session/start").length).toBe(2);
    expect(h.fake.pendingSessions()).toBe(2);
    const long = await failure(h.provider.uploadPart(s, 1, streamOf(testBytes(5, 16)), 4));
    expect(long).toBeInstanceOf(Fatal);
    expect((long as Error).message).toBe("source size changed during upload");
    const bytes = testBytes(10, 17);
    await h.provider.finishUpload(s, await sendParts(h.provider, s, bytes, 4));
    // The session held nothing of the refused append: the next probe at 0 was answered 200.
    expect(await collect(await h.provider.read("tx/a.bin"))).toEqual(bytes);
    expect(h.fake.pendingSessions()).toBe(1);
  });
});

describe("the finish (R4, R4.4, R6)", () => {
  it("a file replaced by someone else after beginUpload: path/conflict, one new look, one finish with its rev, done; our bytes", async () => {
    const h = harness();
    await h.seed("fr/a.bin", testBytes(3, 1));
    const s = await h.provider.beginUpload("fr/a.bin", { partSize: 4, totalSize: 10 });
    const receipts = await sendParts(h.provider, s, testBytes(10, 2), 4);
    await h.seed("fr/a.bin", testBytes(5, 3));
    const [now] = (await h.items("fr")).filter((i) => i.kind === "file");
    await h.provider.finishUpload(s, receipts);
    const finishes = h.sent(FINISH);
    expect(finishes.map((x) => x.status)).toEqual([409, 200]);
    expect((argOf(finishes[1]!)["commit"] as { mode: unknown }).mode).toEqual({ ".tag": "update", update: now!.rev });
    expect(await collect(await h.provider.read("fr/a.bin"))).toEqual(testBytes(10, 2));
  });

  it("a second path/conflict on that second finish is the classified error, with no third look", async () => {
    const h = harness();
    await h.seed("f2/a.bin", testBytes(3, 1));
    const s = await h.provider.beginUpload("f2/a.bin", { partSize: 4, totalSize: 10 });
    const receipts = await sendParts(h.provider, s, testBytes(10, 2), 4);
    await h.seed("f2/a.bin", testBytes(5, 3));
    let finishes = 0;
    h.setHook(async (req) => {
      if (new URL(req.url).pathname === `/2/${FINISH}` && ++finishes === 2) await h.seed("f2/a.bin", testBytes(6, 4));
      return null;
    });
    const e = await failure(h.provider.finishUpload(s, receipts));
    expect(e).toMatchObject({ status: 409, code: "path_conflict_file" });
    expect(h.sent(FINISH).length).toBe(2);
    expect(await collect(await h.provider.read("f2/a.bin"))).toEqual(testBytes(6, 4));
  });

  it("a file deleted after beginUpload: the update writes it (R6)", async () => {
    const h = harness();
    await h.seed("fd/a.bin", testBytes(3, 1));
    const s = await h.provider.beginUpload("fd/a.bin", { partSize: 4, totalSize: 10 });
    const receipts = await sendParts(h.provider, s, testBytes(10, 2), 4);
    await h.ctl("__delete", { path: "/fd/a.bin" });
    await h.provider.finishUpload(s, receipts);
    expect(h.sent(FINISH).map((x) => x.status)).toEqual([200]);
    expect(await collect(await h.provider.read("fd/a.bin"))).toEqual(testBytes(10, 2));
  });

  // A finish whose answer was lost (R4), under each model of a repeated finish the fake has (no
  // model is Dropbox's documented one: Gate 0 2g measured only `add` with the file unchanged).
  const MODELS: [string, FakeDropboxOptions][] = [
    ["remembered", { finishRepeat: "remembered" }],
    ["recommit, update onto identical = same", { finishRepeat: "recommit", updateOntoIdentical: "same" }],
    ["recommit, update onto identical = conflict", { finishRepeat: "recommit", updateOntoIdentical: "conflict" }],
  ];
  const HOWS = ["a network error", "a header timeout", "a 5xx", "two finishUpload calls"] as const;

  for (const [label, model] of MODELS) {
    for (const replaced of [false, true]) {
      for (const how of HOWS) {
        it(`a lost finish answer (${how}), ${replaced ? "a replaced file (update)" : "a new file (add)"}, ${label}: done or NotFound, our bytes, nothing else changed`, async () => {
          const h = harness({ fake: model, ...(how === "a header timeout" ? { timeouts: { headersMs: 250 } } : {}) });
          await h.seed("lf/other.txt", testBytes(5, 9));
          if (replaced) await h.seed("lf/a.bin", testBytes(7, 1));
          const other = (await h.items("lf")).find((i) => i.path === "/lf/other.txt")!;
          const s = await h.provider.beginUpload("lf/a.bin", { partSize: 4, totalSize: 10 });
          const bytes = testBytes(10, 2);
          const receipts = await sendParts(h.provider, s, bytes, 4);
          let finishes = 0;
          switch (how) {
            case "a network error":
              await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("lf/a.bin"), status: 200, count: 1, lost: true });
              break;
            case "a header timeout":
              h.setHook(async (req) => {
                if (new URL(req.url).pathname !== `/2/${FINISH}` || ++finishes > 1) return null;
                await (await h.fake.handle(req)).body?.cancel(); // the commit lands, the answer never comes
                return new Promise<Response>(() => {});
              });
              break;
            case "a 5xx":
              h.setAfter((res, req) => (new URL(req.url).pathname === `/2/${FINISH}` && ++finishes === 1 && res.status === 200 ? new Response("busy", { status: 503 }) : res));
              break;
            case "two finishUpload calls":
              await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("lf/a.bin"), status: 200, count: 1, lost: true });
              await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("lf/a.bin"), status: 503, count: 3 });
              expect(await failure(h.provider.finishUpload(s, receipts))).toBeInstanceOf(Transient);
              break;
          }
          let outcome: "done" | "gone";
          try {
            await h.provider.finishUpload(s, receipts);
            outcome = "done";
          } catch (e) {
            expect(e, String(e)).toBeInstanceOf(NotFound);
            outcome = "gone";
          }
          const sent = h.sent(FINISH);
          // The repeat is the same request as the first, byte for byte (R4.1).
          const repeat = how === "two finishUpload calls" ? sent[4]! : sent[1]!;
          expect(repeat.arg).toBe(sent[0]!.arg);
          expect(await collect(await h.provider.read("lf/a.bin"))).toEqual(bytes);
          const items = await h.items("lf");
          expect(items.map((i) => i.path)).toEqual(["/lf", "/lf/a.bin", "/lf/other.txt"]);
          expect(items.find((i) => i.path === "/lf/other.txt")!.rev).toBe(other.rev);
          const ours = items.find((i) => i.path === "/lf/a.bin")!;
          const commits = revSeq(ours.rev) - revSeq(other.rev) - (replaced ? 1 : 0);
          if (!replaced || label === "remembered") {
            // Measured (Gate 0 2g) for add; what the remembered model answers for update.
            expect(outcome).toBe("done");
            expect(commits).toBe(1);
          } else {
            // Under recommit an update may end done with a second identical revision, or NotFound.
            expect(commits === 1 || commits === 2 || outcome === "gone").toBe(true);
          }
        });
      }
    }
    for (const replaced of [false, true]) {
      it(`a lost finish answer with the fake's finishMemory at 0 (${replaced ? "update" : "add"}, ${label}): the repeat is lookup_failed/not_found → NotFound; the path holds our bytes`, async () => {
        const h = harness({ fake: { ...model, finishMemory: 0 } });
        if (replaced) await h.seed("fm/a.bin", testBytes(7, 1));
        const s = await h.provider.beginUpload("fm/a.bin", { partSize: 4, totalSize: 10 });
        const receipts = await sendParts(h.provider, s, testBytes(10, 2), 4);
        await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("fm/a.bin"), status: 200, count: 1, lost: true });
        const e = await failure(h.provider.finishUpload(s, receipts));
        expect(e).toBeInstanceOf(NotFound);
        expect(e).toMatchObject({ message: SESSION_GONE, code: "lookup_failed_not_found" });
        expect(await collect(await h.provider.read("fm/a.bin"))).toEqual(testBytes(10, 2));
      });
    }

    it(`the double fault (R4.4), ${label}: a conflict, the second finish lands and its answer is lost past the retries, the step runs the finish again: done or NotFound, one file, our bytes`, async () => {
      const h = harness({ fake: model });
      await h.seed("df/other.txt", testBytes(5, 9));
      await h.seed("df/a.bin", testBytes(3, 1));
      const other = (await h.items("df")).find((i) => i.path === "/df/other.txt")!;
      const s = await h.provider.beginUpload("df/a.bin", { partSize: 4, totalSize: 10 });
      const bytes = testBytes(10, 2);
      const receipts = await sendParts(h.provider, s, bytes, 4);
      await h.seed("df/a.bin", testBytes(5, 3)); // someone replaced it since beginUpload
      let finishes = 0;
      h.setHook(async (req) => {
        if (new URL(req.url).pathname === `/2/${FINISH}` && ++finishes === 2) {
          await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("df/a.bin"), status: 200, count: 1, lost: true });
          await h.ctl("__fault", { method: "POST", pathPrefix: finishKey("df/a.bin"), status: 503, count: 3 });
        }
        return null;
      });
      expect(await failure(h.provider.finishUpload(s, receipts))).toBeInstanceOf(Transient);
      h.setHook(null);
      try {
        await h.provider.finishUpload(s, receipts); // the retried step: the session's first arguments
      } catch (e) {
        expect(e, String(e)).toBeInstanceOf(NotFound);
      }
      // The retried step's first finish is the session's own (update with the rev beginUpload saw).
      const sent = h.sent(FINISH);
      expect(sent[5]!.arg).toBe(sent[0]!.arg);
      expect(await collect(await h.provider.read("df/a.bin"))).toEqual(bytes);
      const items = await h.items("df");
      expect(items.map((i) => i.path)).toEqual(["/df", "/df/a.bin", "/df/other.txt"]);
      expect(items.find((i) => i.path === "/df/other.txt")!.rev).toBe(other.rev);
    });
  }
});

// The shared provider contract runs against Dropbox in contract.test.ts (every case, the multipart
// ones included, with `abortKeepsSession`).
