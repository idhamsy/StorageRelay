// Shared helpers for the OAuth connect flow in the workerd tests (Plan 3C Task 9): start, the
// fake token endpoint's code registration, and the callback, all through the Worker's real fetch
// handler (Access JWT, CSRF guard) and the routed fakes (vitest.worker.config.ts):
// oauth2.googleapis.com, login.microsoftonline.com and api.dropboxapi.com/oauth2/token → fakeOAuth,
// www.googleapis.com → the Drive fake, graph.microsoft.com / data.graph.fake.test → the Graph fake,
// the rest of api.dropboxapi.com and content.dropboxapi.com → the Dropbox fake, api.pcloud.com and
// eapi.pcloud.com /oauth2_token → fakeOAuth and the rest of both → the pCloud fake (one account per
// region; `userinfo` answers the userid the token's code was registered with). The fakes are shared
// with every test file: each test uses its own OAuth client id (`newClient`) and resets only that;
// a pCloud test uses its own userid (`newPcloudUserid`), and resets the faults and answer changes it
// set on one token (`pcloudFake.reset`).
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { d1TokenStore } from "../../../src/oauth/store.js";
import type { StoredTokens } from "../../../src/oauth/tokens.js";
import { getAppKeys } from "../../../src/secrets.js";
import { accessToken } from "../access-token.js";
import { TEST_USER, workerFetch } from "../second-user.js";

export const APP = "https://app.example.com";
export const ACTOR = TEST_USER;
export const GOOGLE_SCOPE = "https://www.googleapis.com/auth/drive";
/** As Microsoft answers it: each Graph scope fully qualified, offline_access bare. */
export const MICROSOFT_GRANTED = "https://graph.microsoft.com/Files.ReadWrite offline_access";
/** The routed fakes' accounts (test/fakes/fake-gdrive.ts and fake-graph.ts defaults). */
export const DRIVE_EMAIL = "fake.user@example.com";
export const DRIVE_PERMISSION_ID = "00000000000000000001";
export const GRAPH_DRIVE_ID = "f00dfacade123456";
export const GRAPH_OWNER = "Fake User";
/** Control endpoints of the fake token endpoint (host-independent paths). */
export const OAUTH_CONTROL = "https://oauth2.googleapis.com";
export const DRIVE = "https://www.googleapis.com";
export const GRAPH = "https://graph.microsoft.com";

/** The scopes the Dropbox app asks for (src/oauth/providers.ts DROPBOX_SCOPE), as Dropbox answers them. */
export const DROPBOX_GRANTED = "account_info.read files.metadata.read files.content.read files.content.write";
/** The routed Dropbox fake's account (test/fakes/fake-dropbox.ts defaults). */
export const DROPBOX_ACCOUNT_ID = "dbid:AAFakeDropboxAccountId0123456789abcdefg";
export const DROPBOX_EMAIL = "dropbox.user@example.com";
/** The Dropbox API host: the routed data fake, and (path /oauth2/token only) the token fake. */
export const DROPBOX_API = "https://api.dropboxapi.com";

export type OAuthKind = "gdrive" | "onedrive" | "dropbox";

/** pCloud's two regions and their API origins (src/oauth/pcloud.ts PCLOUD_API_ORIGIN; the routed fake's two accounts). */
export type PcloudKind = "us" | "eu";
export const PCLOUD_ORIGIN: Readonly<Record<PcloudKind, string>> = { us: "https://api.pcloud.com", eu: "https://eapi.pcloud.com" };
/** What the routed pCloud fake's `userinfo` answers as `email` in each region (test/fakes/fake-pcloud.ts default). */
export const PCLOUD_EMAIL: Readonly<Record<PcloudKind, string>> = { us: "pcloud.user.us@example.com", eu: "pcloud.user.eu@example.com" };
/** The region parameters pCloud adds to its callback (R1; measured at Gate 0, G3). */
export const PCLOUD_REGION_QUERY: Readonly<Record<PcloudKind, Readonly<Record<string, string>>>> = {
  us: { hostname: "api.pcloud.com", locationid: "1" },
  eu: { hostname: "eapi.pcloud.com", locationid: "2" },
};

export interface Result<T = unknown> {
  status: number;
  text: string;
  json: T;
  headers: Headers;
}

let seq = 0;
const runTag = crypto.randomUUID().slice(0, 8);
export const unique = (label: string) => `${label}-${runTag}-${Date.now().toString(36)}-${++seq}`;

let pcloudSeq = 0;
/**
 * A pCloud account id of the test's own: 20 decimal digits (over 2^53, so a reader that goes
 * through a JavaScript number loses digits), unique in this run.
 */
export function newPcloudUserid(): string {
  return `7${String(Date.now()).padStart(13, "0").slice(-13)}${String(++pcloudSeq).padStart(6, "0")}`;
}

/** Every client id handed out here; `resetClients` drops their codes, grants and tokens. */
const clients = new Set<string>();

/** A fresh OAuth client: its own id at the fake token endpoint, and a distinctive secret. */
export function newClient(label: string): { clientId: string; clientSecret: string } {
  const clientId = `t9-${unique(label)}.apps.example`;
  clients.add(clientId);
  return { clientId, clientSecret: `t9-client-secret-${unique("s")}-NeverLeak` };
}

async function control(origin: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${origin}${path}: ${text}`).toBe(204);
}

export const oauthFake = {
  code: (b: { code: string; clientId: string; clientSecret: string; redirectUri: string; challenge: string; scope?: string }) =>
    control(OAUTH_CONTROL, "/__code", b),
  revoke: (refreshToken: string) => control(OAUTH_CONTROL, "/__revoke", { refreshToken }),
  expire: (accessToken: string) => control(OAUTH_CONTROL, "/__expire", { accessToken }),
  dump: async () =>
    (await (await fetch(`${OAUTH_CONTROL}/__dump`)).json()) as {
      grants: { clientId: string; refreshTokens: string[]; revoked: boolean }[];
      requests: { authorization_code: number; refresh_token: number };
    },
};

/**
 * The pCloud side of the fakes. A code is registered at the OAuth fake with the test's own userid;
 * the routed `userinfo` of a token can be changed (`/__mutate`) or made to fail (`/__fault`) only
 * for that one token (`pathPrefix: "/userinfo:"` with its `accessToken`), on the host of its region,
 * and `reset` clears that token's faults and changes there (call it in a `finally`).
 */
export const pcloudFake = {
  code: (b: { code: string; clientId: string; clientSecret: string; region: PcloudKind; userid: string }) => control(OAUTH_CONTROL, "/__pcloud_code", b),
  mutateUserinfo: (region: PcloudKind, accessToken: string, add: Record<string, unknown>) =>
    control(PCLOUD_ORIGIN[region], "/__mutate", { pathPrefix: "/userinfo:", accessToken, add }),
  faultUserinfo: (region: PcloudKind, accessToken: string, kind: Record<string, unknown>) =>
    control(PCLOUD_ORIGIN[region], "/__fault", { method: "*", pathPrefix: "/userinfo:", accessToken, count: 1, ...kind }),
  reset: (region: PcloudKind, accessToken: string) => control(PCLOUD_ORIGIN[region], "/__reset", { accessToken }),
};

export async function resetClients(): Promise<void> {
  for (const clientId of clients) await control(OAUTH_CONTROL, "/__reset", { clientId }).catch(() => undefined);
  clients.clear();
}

/**
 * A request to the Worker signed in as `email` (default ACTOR): the deployed entrypoint for ACTOR,
 * the same app with ALLOWED_EMAILS naming `email` for anyone else (test/worker/second-user.ts).
 */
export async function call<T = unknown>(
  method: string,
  url: string,
  opts: { body?: unknown; email?: string; headers?: Record<string, string>; origin?: string } = {},
): Promise<Result<T>> {
  const headers = new Headers(opts.headers);
  headers.set("Cf-Access-Jwt-Assertion", await accessToken(opts.email === undefined ? {} : { email: opts.email }));
  // "manual": a Worker entrypoint's fetch follows redirects by default, and the callback's 303 to
  // /remotes would be followed to the web UI (in tests, usually the stub that has none).
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (method !== "GET" && method !== "HEAD") {
    if (!headers.has("origin")) headers.set("origin", opts.origin ?? new URL(url).origin);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    init.body = JSON.stringify(opts.body ?? {});
  }
  const res = await workerFetch(new Request(url, init), opts.email);
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json: json as T, headers: res.headers };
}

export const api = <T = unknown>(method: string, path: string, body?: unknown) => call<T>(method, `${APP}${path}`, { body });

export interface Authorize {
  url: URL;
  state: string;
  challenge: string;
  redirectUri: string;
  clientId: string;
}

export function parseAuthorize(raw: string): Authorize {
  const url = new URL(raw);
  const q = url.searchParams;
  return {
    url,
    state: q.get("state") ?? "",
    challenge: q.get("code_challenge") ?? "",
    redirectUri: q.get("redirect_uri") ?? "",
    clientId: q.get("client_id") ?? "",
  };
}

/** POST /api/oauth/start on `origin` (default APP); expects 200. */
export async function start(body: Record<string, unknown>, origin = APP, email?: string): Promise<Authorize> {
  const res = await call<{ authorizeUrl: string }>("POST", `${origin}/api/oauth/start`, { body, ...(email === undefined ? {} : { email }) });
  expect(res.status, res.text).toBe(200);
  return parseAuthorize(res.json.authorizeUrl);
}

/** GET of the callback; the outcome is the 303's query. */
export async function callback(
  type: string,
  query: Record<string, string>,
  opts: { origin?: string; email?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; location: string | null; body: string; connected: string | null; error: string | null }> {
  const url = `${opts.origin ?? APP}/api/oauth/callback/${type}?${new URLSearchParams(query)}`;
  const res = await call("GET", url, opts);
  const location = res.headers.get("location");
  const params = location === null ? null : new URL(location, APP).searchParams;
  return {
    status: res.status,
    location,
    body: res.text,
    connected: params?.get("connected") ?? null,
    error: params?.get("oauth_error") ?? null,
  };
}

/** The scope the fake grants for `type` when nothing else is asked. */
export function grantedScope(type: OAuthKind): string {
  switch (type) {
    case "gdrive":
      return GOOGLE_SCOPE;
    case "onedrive":
      return MICROSOFT_GRANTED;
    case "dropbox":
      return DROPBOX_GRANTED;
  }
}

/**
 * Registers the authorization code the provider would have issued for `a` (a code bound to its
 * client, redirect URI and PKCE challenge), and calls the callback with it.
 */
export async function finish(
  type: OAuthKind,
  a: Authorize,
  client: { clientSecret: string },
  opts: { scope?: string; origin?: string; email?: string; headers?: Record<string, string> } = {},
) {
  const code = `code-${unique("c")}`;
  await oauthFake.code({
    code,
    clientId: a.clientId,
    clientSecret: client.clientSecret,
    redirectUri: a.redirectUri,
    challenge: a.challenge,
    scope: opts.scope ?? grantedScope(type),
  });
  const rest: { origin?: string; email?: string; headers?: Record<string, string> } = {};
  if (opts.origin !== undefined) rest.origin = opts.origin;
  if (opts.email !== undefined) rest.email = opts.email;
  if (opts.headers !== undefined) rest.headers = opts.headers;
  return callback(type, { state: a.state, code }, rest);
}

/** A connected remote through the whole flow: its id and client. */
export async function connect(
  type: OAuthKind,
  label: string,
  extra: { tenant?: string; name?: string } = {},
): Promise<{ id: string; name: string; clientId: string; clientSecret: string }> {
  const client = newClient(label);
  const name = extra.name ?? `t9 ${unique(label)}`;
  const config: Record<string, unknown> = { ...client };
  if (extra.tenant !== undefined) config.tenant = extra.tenant;
  const a = await start({ type, name, config });
  const r = await finish(type, a, client);
  expect(r.status).toBe(303);
  expect(r.error, r.location ?? "").toBeNull();
  expect(r.connected).not.toBeNull();
  return { id: r.connected!, name, ...client };
}

/**
 * Registers a pCloud code for `a` (its client, `region`, `userid`) at the OAuth fake and calls the
 * pCloud callback with it and the region's parameters (`query` replaces them; `{}` sends neither).
 */
export async function finishPcloud(
  a: Authorize,
  client: { clientSecret: string },
  opts: { region?: PcloudKind; userid?: string; query?: Record<string, string>; origin?: string; email?: string; headers?: Record<string, string> } = {},
) {
  const region = opts.region ?? "us";
  const code = `code-${unique("pc")}`;
  await pcloudFake.code({ code, clientId: a.clientId, clientSecret: client.clientSecret, region, userid: opts.userid ?? newPcloudUserid() });
  const rest: { origin?: string; email?: string; headers?: Record<string, string> } = {};
  if (opts.origin !== undefined) rest.origin = opts.origin;
  if (opts.email !== undefined) rest.email = opts.email;
  if (opts.headers !== undefined) rest.headers = opts.headers;
  return callback("pcloud", { state: a.state, code, ...(opts.query ?? PCLOUD_REGION_QUERY[region]) }, rest);
}

/** A pCloud remote connected through the whole flow, in `region` (default "us") with `userid` (default a new one). */
export async function connectPcloud(
  label: string,
  extra: { region?: PcloudKind; userid?: string; name?: string; client?: { clientId: string; clientSecret: string } } = {},
): Promise<{ id: string; name: string; clientId: string; clientSecret: string; region: PcloudKind; userid: string }> {
  const client = extra.client ?? newClient(label);
  const name = extra.name ?? `t9 ${unique(label)}`;
  const region = extra.region ?? "us";
  const userid = extra.userid ?? newPcloudUserid();
  const a = await start({ type: "pcloud", name, config: client });
  const r = await finishPcloud(a, client, { region, userid });
  expect(r.status).toBe(303);
  expect(r.error, r.location ?? "").toBeNull();
  expect(r.connected).not.toBeNull();
  return { id: r.connected!, name, ...client, region, userid };
}

/** The remote's cached token set (opened from oauth_tokens). */
export async function storedTokens(remoteId: string): Promise<StoredTokens | null> {
  return d1TokenStore(env.DB, await getAppKeys(env), remoteId).load();
}
