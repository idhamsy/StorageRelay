// Platform mode of the Access check: ACCESS_TEAM_DOMAIN and ACCESS_AUD both unset, and Cloudflare's
// `ctx.access` is the only proof of sign-in. One test per cell of the behaviour matrix, each on an
// API path and on a page, through the real app.
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ACCESS_IDENTITY_TIMEOUT_MS, accessMiddleware, accessMode } from "../../src/auth/access.js";
import { accessDeniedPage, notAllowedPage, setupPage } from "../../src/auth/pages.js";
import type { AppEnv, Env } from "../../src/env.js";
import { app as workerApp } from "../../src/index.js";
import { uiSeam } from "../../src/ui/serve.js";
import { UI_FIXTURE, UI_FIXTURE_TEXT } from "../fakes/ui-fixture.js";
import { contextWith, IDENTITY_AUD, IDENTITY_FIELDS, signedInContext } from "./access-context.js";
import { accessToken } from "./access-token.js";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const ORIGIN = "https://app.example.com";
/** The address the test binding ALLOWED_EMAILS names (vitest.worker.config.ts). */
const ALLOWED = "alice@example.com";

type Overrides = Partial<Record<keyof Env, string | undefined>>;
const PLATFORM = { ACCESS_TEAM_DOMAIN: undefined, ACCESS_AUD: undefined } as const;
const TOKEN = {} as const;

/** The env the Worker gets in tests, with some vars replaced or removed (`undefined`). */
function envWith(overrides: Overrides): Env {
  const out: Record<string, unknown> = { ...env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out as unknown as Env;
}

interface Ask {
  overrides?: Overrides;
  ctx?: ExecutionContext | undefined;
  headers?: Record<string, string>;
  method?: string;
}

async function ask(path: string, { overrides = PLATFORM, ctx, headers = {}, method = "GET" }: Ask = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : `${ORIGIN}${path}`;
  const res = await workerApp.fetch(new Request(url, { method, headers }), envWith(overrides), ctx);
  expect(res.headers.get("content-security-policy")).toBe(CSP);
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  return res;
}

const API_BODY = {
  setup_required: "This app is not set up yet: see the setup page",
  access_denied: "Cloudflare Access token is missing or invalid",
  not_allowed: "This account is not the one allowed to use this app",
} as const;
/** Platform mode's refusal, on the page and in the API's answer. */
const NO_PERSON =
  "Cloudflare Access did not confirm a signed-in person with an email address. Reload the page to sign in again. If you are not asked to sign in, remove any Bypass rule for this app.";
const PAIR = "ACCESS_TEAM_DOMAIN and ACCESS_AUD are optional and go together: set both or delete both.";
/** The API's message for a refusal: token mode keeps its own words for a 401. */
const messageOf = (code: keyof typeof API_BODY, overrides: Overrides = PLATFORM): string =>
  code === "access_denied" && accessMode(envWith(overrides)) === "platform" ? NO_PERSON : API_BODY[code];
const HEADING = { setup_required: "Setup required", access_denied: "Sign-in required", not_allowed: "Not allowed" } as const;
const STATUS = { setup_required: 503, access_denied: 401, not_allowed: 403 } as const;

/** Refused on the API and on a page, with that code's answer; returns the page. */
async function expectRefused(code: keyof typeof STATUS, opts: Ask): Promise<string> {
  const api = await ask("/api/health", opts);
  expect(api.status).toBe(STATUS[code]);
  expect(await api.json()).toEqual({ error: { code, message: messageOf(code, opts.overrides) } });
  const res = await ask("/", opts);
  expect(res.status).toBe(STATUS[code]);
  expect(res.headers.get("content-type")).toMatch(/^text\/html/);
  const page = await res.text();
  expect(page).toContain(`<h1>${HEADING[code]}</h1>`);
  expect(page).not.toContain(UI_FIXTURE_TEXT.html);
  return page;
}

async function expectIn(opts: Ask): Promise<void> {
  expect((await ask("/api/health", opts)).status).toBe(200);
  const page = await ask("/", opts);
  expect(page.status).toBe(200);
  expect(await page.text()).toBe(UI_FIXTURE_TEXT.html);
}

/** A page's visible text: tags dropped, the entities these pages use decoded, spaces collapsed. */
function textOf(page: string): string {
  return page
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

const ACCESS_ON = "✓ Cloudflare Access is on for this address";
const ACCESS_OFF =
  "✗ Cloudflare Access is not on for this address (turn it on with the scope All traffic: steps below)";

const refusedRows = async (actor: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'access.refused' AND actor = ?")
    .bind(actor)
    .first<{ n: number }>())!.n;

/** Everything a client can send to look signed in: a valid token twice, and the email header. */
async function forgedHeaders(): Promise<Record<string, string>> {
  const token = await accessToken();
  return {
    "cf-access-jwt-assertion": token,
    cookie: `CF_Authorization=${token}`,
    "cf-access-authenticated-user-email": ALLOWED,
  };
}

beforeEach(() => {
  uiSeam.table = { files: UI_FIXTURE, built: true };
});
afterEach(() => uiSeam.reset());

describe("the mode (R1)", () => {
  const unset = [undefined, "", "  "];

  it("both variables unset, empty or only spaces: platform mode", async () => {
    for (const domain of unset) {
      for (const aud of unset) {
        const overrides = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: aud };
        expect(accessMode(envWith(overrides))).toBe("platform");
        await expectIn({ overrides, ctx: signedInContext(ALLOWED).ctx });
        await expectRefused("setup_required", { overrides });
      }
    }
  });

  it("a bare hostname (any case, spaces around) and an audience: token mode", () => {
    for (const domain of ["access.fake.test", "Access.Fake.Test", "  access.fake.test "]) {
      expect(accessMode(envWith({ ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: "test-aud" }))).toBe("token");
    }
  });

  it.each([
    ["only the team domain", "access.fake.test", undefined, "ACCESS_AUD"],
    ["only the team domain, the audience spaces", "access.fake.test", "  ", "ACCESS_AUD"],
    ["only the audience", undefined, "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["only the audience, the team domain empty", "", "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["only the audience, the team domain spaces", "  ", "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["a team domain with a scheme", "https://access.fake.test", "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["a team domain with a path", "access.fake.test/x", "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["a team domain of one label", "access", "test-aud", "ACCESS_TEAM_DOMAIN"],
    ["a malformed team domain and no audience", "https://access.fake.test", undefined, "ACCESS_TEAM_DOMAIN"],
  ])("broken: %s is Setup required for everyone, the allowed address included", async (_name, domain, aud, missing) => {
    const overrides = { ACCESS_TEAM_DOMAIN: domain, ACCESS_AUD: aud };
    expect(accessMode(envWith(overrides))).toBe("broken");
    const { ctx, getIdentity } = signedInContext(ALLOWED);
    const page = await expectRefused("setup_required", { overrides, ctx, headers: await forgedHeaders() });
    expect(page).toContain(`✗ <code>${missing}</code> missing`);
    // Right after the rows: what to do about the pair.
    expect(textOf(page)).toContain(`${PAIR} Turn on Cloudflare Access`);
    expect(page).toContain("<code>ACCESS_TEAM_DOMAIN</code> and <code>ACCESS_AUD</code> are optional");
    // The rows are the variables', not platform mode's.
    expect(textOf(page)).not.toContain("for this address");
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe("row 2: a missing or malformed setting is Setup required, whoever asks", () => {
  it.each([
    ["ALLOWED_EMAILS", undefined],
    ["ALLOWED_EMAILS", "*@example.com"],
    ["ALLOWED_EMAILS", "alice@example.com,bob@example.com"],
    ["MASTER_KEY", undefined],
    ["APP_SECRET", undefined],
    ["ALLOWED_EMAILS", ""],
    ["ALLOWED_EMAILS", "  "],
    ["MASTER_KEY", ""],
    ["MASTER_KEY", "  "],
    ["APP_SECRET", ""],
    ["APP_SECRET", "  "],
  ] as const)("%s = %j with ctx.access present: its row is ✗, the Access row ✓, getIdentity not called", async (name, value) => {
    const { ctx, getIdentity } = signedInContext(ALLOWED);
    const page = await expectRefused("setup_required", { overrides: { ...PLATFORM, [name]: value }, ctx });
    expect(textOf(page)).toContain(ACCESS_ON);
    expect(page).toContain(`✗ <code>${name}</code>`);
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it("ALLOWED_EMAILS missing and ctx.access absent: both rows are ✗", async () => {
    const page = await expectRefused("setup_required", { overrides: { ...PLATFORM, ALLOWED_EMAILS: undefined }, ctx: contextWith() });
    expect(textOf(page)).toContain(ACCESS_OFF);
    expect(page).toContain("✗ <code>ALLOWED_EMAILS</code> missing");
  });

  it("the sentence about the pair of variables is on no page but a broken pair's", async () => {
    for (const mode of [PLATFORM, TOKEN]) {
      const page = await expectRefused("setup_required", { overrides: { ...mode, ALLOWED_EMAILS: undefined }, ctx: contextWith() });
      expect(textOf(page)).not.toContain("go together");
    }
  });
});

describe("row 2 with ctx.access absent", () => {
  it.each(["MASTER_KEY", "APP_SECRET"] as const)("%s missing, empty or only spaces: its row and the Access row are ✗", async (name) => {
    for (const value of [undefined, "", "  "]) {
      const page = await expectRefused("setup_required", {
        overrides: { ...PLATFORM, [name]: value },
        ctx: contextWith(),
        headers: await forgedHeaders(),
      });
      expect(textOf(page)).toContain(ACCESS_OFF);
      expect(page).toContain(`✗ <code>${name}</code> missing`);
      expect(page).toContain("✓ <code>ALLOWED_EMAILS</code> set");
    }
  });
});

describe("row 3: ctx.access absent is Setup required", () => {
  const absent: [string, () => ExecutionContext | undefined][] = [
    ["no context at all", () => undefined],
    ["a context without access", () => contextWith()],
    ["access: undefined", () => contextWith({ access: undefined })],
    ["access: null", () => contextWith({ access: null })],
    [
      "an access property that throws",
      () =>
        Object.defineProperty(contextWith(), "access", {
          get: () => {
            throw new Error("no access here");
          },
        }),
    ],
  ];

  it.each(absent)("%s: 503, the Access row ✗ and the other rows ✓", async (_name, make) => {
    const page = await expectRefused("setup_required", { ctx: make() });
    expect(textOf(page)).toContain(ACCESS_OFF);
    for (const name of ["ALLOWED_EMAILS", "MASTER_KEY", "APP_SECRET"]) expect(page).toContain(`✓ <code>${name}</code> set`);
    // Four rows: the two old variables are not asked for.
    expect(page).not.toContain("ACCESS_TEAM_DOMAIN");
    expect(page).not.toContain("ACCESS_AUD");
  });

  it.each(absent)("%s: a valid token, cookie and email header, each alone or together, sign nobody in", async (_name, make) => {
    const all = await forgedHeaders();
    const cases: Record<string, string>[] = [...Object.entries(all).map(([name, value]) => ({ [name]: value })), all];
    expect(cases).toHaveLength(4);
    for (const headers of cases) {
      const page = await expectRefused("setup_required", { ctx: make(), headers });
      expect(textOf(page)).toContain(ACCESS_OFF);
      expect(page).not.toContain(ALLOWED);
    }
  });

  it("the same headers do sign in with the two variables set: they were good ones", async () => {
    const { "cf-access-jwt-assertion": token } = await forgedHeaders();
    await expectIn({ overrides: TOKEN, headers: { "cf-access-jwt-assertion": token! } });
  });
});

describe("rows 4 and 5: Access let it through, but there is no person", () => {
  const person = { ...IDENTITY_FIELDS, email: ALLOWED };
  const access = (getIdentity: unknown, aud: unknown = IDENTITY_AUD) => ({ aud, getIdentity });

  it.each<[string, unknown]>([
    ["aud empty", access(async () => person, "")],
    ["aud a number", access(async () => person, 7)],
    ["aud an array", access(async () => person, [IDENTITY_AUD])],
    ["aud missing", { getIdentity: async () => person }],
    ["getIdentity missing", { aud: IDENTITY_AUD }],
    ["getIdentity not a function", access(person)],
    [
      "getIdentity throwing",
      access(() => {
        throw new Error("secret-detail");
      }),
    ],
    ["getIdentity rejecting", access(() => Promise.reject(new Error("secret-detail")))],
    ["identity undefined", access(async () => undefined)],
    ["identity null", access(async () => null)],
    ["identity a string", access(async () => ALLOWED)],
    ["identity an array", access(async () => [person])],
    ["identity an array that has an email", access(async () => Object.assign([], person))],
    ["identity a function", access(async () => Object.assign(() => undefined, person))],
    [
      "identity whose email throws",
      access(async () => ({
        get email() {
          throw new Error("secret-detail");
        },
      })),
    ],
    ["a service token, even with the allowed address", access(async () => ({ ...person, service_token_status: true }))],
    ["a service_token_status of \"true\"", access(async () => ({ ...person, service_token_status: "true" }))],
    ["a service_token_status of 1", access(async () => ({ ...person, service_token_status: 1 }))],
    ["a service_token_status of {}", access(async () => ({ ...person, service_token_status: {} }))],
    ["a service_token_status of 0", access(async () => ({ ...person, service_token_status: 0 }))],
    ["a service_token_status of an empty string", access(async () => ({ ...person, service_token_status: "" }))],
    ["a common_name and no email", access(async () => ({ ...IDENTITY_FIELDS, common_name: ALLOWED }))],
    ["email empty", access(async () => ({ ...person, email: "" }))],
    ["email null", access(async () => ({ ...person, email: null }))],
    ["email a number", access(async () => ({ ...person, email: 1 }))],
    ["email an array", access(async () => ({ ...person, email: [ALLOWED] }))],
    ["email an object that prints as the address", access(async () => ({ ...person, email: { toString: () => ALLOWED } }))],
    ["access a string", "yes"],
    ["access true", true],
  ])("%s: 401, whatever the headers say", async (_name, value) => {
    const sent: Record<string, string>[] = [{}, await forgedHeaders()];
    for (const headers of sent) {
      const page = await expectRefused("access_denied", { ctx: contextWith({ access: value }), headers });
      expect(textOf(page)).toContain(`Sign-in required ${NO_PERSON}`);
      expect(page).not.toContain("service token");
      expect(page).not.toMatch(/ACCESS_AUD|secret-detail/);
      expect(page).not.toContain(ALLOWED);
    }
  });

  describe("a slow getIdentity()", () => {
    // Bracket access: the lint rule for React hooks reads a call named use… as one.
    beforeEach(() => {
      vi["useFakeTimers"]({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi["useRealTimers"]();
    });

    it("is refused after 5 s, not before; a late answer or rejection changes nothing and does not surface", async () => {
      expect(ACCESS_IDENTITY_TIMEOUT_MS).toBe(5000);
      const unhandled: unknown[] = [];
      const listener = (event: PromiseRejectionEvent) => {
        unhandled.push(event.reason);
      };
      addEventListener("unhandledrejection", listener);
      try {
        for (const path of ["/api/health", "/"]) {
          for (const late of ["answer", "rejection"] as const) {
            const { promise, resolve, reject } = Promise.withResolvers<unknown>();
            let settled = false;
            const response = ask(path, { ctx: contextWith({ access: access(() => promise) }) }).finally(() => {
              settled = true;
            });
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(4999);
            expect(settled).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            const res = await response;
            expect(res.status).toBe(401);
            const body = await res.text();
            if (path === "/") {
              expect(body).toContain("<h1>Sign-in required</h1>");
              expect(textOf(body)).toContain(NO_PERSON);
            } else {
              expect(JSON.parse(body)).toEqual({ error: { code: "access_denied", message: NO_PERSON } });
            }
            expect(body).not.toContain(ALLOWED);
            expect(body).not.toContain(UI_FIXTURE_TEXT.html);
            if (late === "answer") resolve(person);
            else reject(new Error("too late"));
          }
        }
        vi["useRealTimers"]();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).toEqual([]);
      } finally {
        removeEventListener("unhandledrejection", listener);
      }
    });

    it("an answer in time leaves no timer behind, nor does a refusal", async () => {
      expect((await ask("/api/health", { ctx: signedInContext(ALLOWED).ctx })).status).toBe(200);
      expect((await ask("/api/health", { ctx: signedInContext("").ctx })).status).toBe(401);
      expect((await ask("/api/health", { ctx: contextWith({ access: access(() => Promise.reject(new Error("x"))) }) })).status).toBe(401);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe("row 6: a person who is not the allowed one", () => {
  it.each([
    ["another address", "platform-stranger@example.com"],
    ["a zero-width space inside", "al\u200Bice@example.com"],
    ["an NBSP after it", "alice@example.com\u00A0"],
    ["a control character inside", "alice\u0000@example.com"],
    ["a line break after it", "alice@example.com\n"],
    ["a CRLF after it", "alice@example.com\r\n"],
    ["a CRLF before it", "\r\nalice@example.com"],
    ["a tab before it", "\talice@example.com"],
    ["a tab after it", "alice@example.com\t"],
    ["only spaces", "   "],
    ["a dotless i, a look-alike", "al\u0131ce@example.com"],
    ["a sub-address", "alice+x@example.com"],
    ["a longer domain", "alice@example.com.evil.example"],
    ["two addresses in one string", "alice@example.com,mallory@example.com"],
  ])("%s: 403, whatever the headers say", async (_name, email) => {
    await expectRefused("not_allowed", { ctx: signedInContext(email).ctx, headers: await forgedHeaders() });
  });

  it("the page shows the visitor's address, never the allowed one; one audit row an hour", async () => {
    const { ctx } = signedInContext("Platform-Flood@example.com");
    for (let i = 0; i < 3; i++) {
      const page = await expectRefused("not_allowed", { ctx });
      expect(page).toContain("<strong>Platform-Flood@example.com</strong>");
      expect(page).toContain('href="/cdn-cgi/access/logout"');
      expect(page).not.toContain(ALLOWED);
    }
    expect(await refusedRows("platform-flood@example.com")).toBe(1);
  });

  it("the page escapes the address and cuts it to 254 characters", async () => {
    const evil = await expectRefused("not_allowed", { ctx: signedInContext('"><img src=x>@evil.example').ctx });
    expect(evil).not.toContain("<img");
    expect(evil).toContain("&lt;img src=x&gt;@evil.example");
    const long = await expectRefused("not_allowed", { ctx: signedInContext(`${"b".repeat(5000)}@example.com`).ctx });
    expect(long).toContain(`${"b".repeat(254)}…`);
    expect(long).not.toContain("b".repeat(255));
  });

  it("a failing audit write still answers 403, on the API and on a page", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1 is down");
      },
    } as unknown as D1Database;
    const refused = async (path: string) => {
      const res = await workerApp.fetch(
        new Request(`${ORIGIN}${path}`),
        { ...envWith(PLATFORM), DB: broken },
        signedInContext("platform-broken@example.com").ctx,
      );
      expect(res.status).toBe(403);
      return res.text();
    };
    expect(JSON.parse(await refused("/api/health"))).toEqual({ error: { code: "not_allowed", message: API_BODY.not_allowed } });
    const page = await refused("/");
    expect(page).toContain("<h1>Not allowed</h1>");
    expect(page).not.toContain("D1 is down");
  });
});

describe("row 7: the allowed person", () => {
  /** What the middleware sets, read back by a route of a test app. */
  async function seen(ctx: ExecutionContext, headers: Record<string, string> = {}): Promise<unknown> {
    const app = new Hono<AppEnv>();
    app.use("*", accessMiddleware());
    app.get("/api/whoami", (c) => c.json({ actor: c.var.actor, identity: c.var.identity }));
    const res = await app.fetch(new Request(`${ORIGIN}/api/whoami`, { headers }), envWith(PLATFORM), ctx);
    expect(res.status).toBe(200);
    return res.json();
  }

  it("gets in, on the API and on a page", async () => {
    await expectIn({ ctx: signedInContext(ALLOWED).ctx });
  });

  it("in another case or with spaces around: in, and actor and identity hold the email as given", async () => {
    for (const email of [ALLOWED, "Alice@Example.COM", " alice@example.com "]) {
      const { ctx, getIdentity } = signedInContext(email);
      expect(await seen(ctx)).toEqual({ actor: email, identity: { mode: "access", email, teamDomain: null } });
      expect(getIdentity).toHaveBeenCalledTimes(1);
    }
  });

  it("service_token_status false, undefined, null or absent: in", async () => {
    for (const value of [false, undefined, null]) {
      await expectIn({ ctx: signedInContext(ALLOWED, { service_token_status: value }).ctx });
    }
    const getIdentity = async () => ({ email: ALLOWED });
    await expectIn({ ctx: contextWith({ access: { aud: IDENTITY_AUD, getIdentity } }) });
  });

  it("the headers and the cookie are not read: garbage or another person's change nothing", async () => {
    const other = await accessToken({ email: "mallory@example.com" });
    const sent: Record<string, string>[] = [
      { "cf-access-jwt-assertion": "garbage", cookie: "CF_Authorization=garbage" },
      { "cf-access-jwt-assertion": other, cookie: `CF_Authorization=${other}`, "cf-access-authenticated-user-email": "mallory@example.com" },
    ];
    for (const headers of sent) {
      expect(await seen(signedInContext(ALLOWED).ctx, headers)).toEqual({
        actor: ALLOWED,
        identity: { mode: "access", email: ALLOWED, teamDomain: null },
      });
    }
  });

  it("nothing is kept from one request to the next: each is judged by its own identity", async () => {
    const headers = await forgedHeaders();
    const first = signedInContext(ALLOWED);
    expect((await ask("/api/health", { ctx: first.ctx, headers })).status).toBe(200);
    expect((await ask("/api/health", { ctx: signedInContext("platform-next@example.com").ctx, headers })).status).toBe(403);
    expect((await ask("/api/health", { ctx: contextWith(), headers })).status).toBe(503);
    expect((await ask("/api/health", { ctx: first.ctx, headers })).status).toBe(200);
    expect(first.getIdentity).toHaveBeenCalledTimes(2);
  });
});

describe("rows 3 to 7 on every method and kind of path", () => {
  const METHODS = ["GET", "HEAD", "POST", "PUT", "DELETE", "OPTIONS"];
  const API_PATHS = ["/api/health", "/api/jobs", "/api/settings", "/api/nope"];
  const UI_PATHS = ["/", "/jobs", "/index.html", "/assets/app-abc123.js", "/assets/app-def456.css", "/favicon.svg"];
  // What the CSRF guard asks of a write, so that a refusal here is the Access check's own.
  const WRITE = { origin: ORIGIN, "content-type": "application/json" };

  const refusals: [string, keyof typeof STATUS, () => ExecutionContext][] = [
    ["row 3, ctx.access absent", "setup_required", () => contextWith()],
    ["row 4, no identity", "access_denied", () => contextWith({ access: { aud: IDENTITY_AUD, getIdentity: async () => null } })],
    ["row 5, a service token", "access_denied", () => signedInContext(ALLOWED, { service_token_status: true }).ctx],
    ["row 6, another address", "not_allowed", () => signedInContext("platform-methods@example.com").ctx],
  ];

  describe.each(refusals)("%s", (_name, code, make) => {
    it.each(METHODS)("%s: no API answer and no UI file", async (method) => {
      const headers = { ...(await forgedHeaders()), ...WRITE };
      for (const path of [...API_PATHS, ...UI_PATHS]) {
        const res = await ask(path, { ctx: make(), method, headers });
        expect(res.status, path).toBe(STATUS[code]);
        expect(res.headers.get("cache-control"), path).toBe("no-store");
        expect(res.headers.get("etag"), path).toBeNull();
        const api = path.startsWith("/api/");
        expect(res.headers.get("content-type"), path).toMatch(api ? /^application\/json/ : /^text\/html/);
        const body = await res.text();
        for (const text of Object.values(UI_FIXTURE_TEXT)) expect(body, path).not.toContain(text);
        if (method === "HEAD") expect(body, path).toBe("");
        else if (api) expect(JSON.parse(body), path).toEqual({ error: { code, message: messageOf(code) } });
        else expect(body, path).toContain(`<h1>${HEADING[code]}</h1>`);
      }
    });
  });

  it("row 7, the allowed person: the same requests get past the check", async () => {
    for (const method of METHODS) {
      const read = method === "GET" || method === "HEAD";
      for (const path of ["/api/health", ...UI_PATHS]) {
        const { ctx, getIdentity } = signedInContext(ALLOWED);
        const res = await ask(path, { ctx, method, headers: WRITE });
        const past = path === "/api/health" ? 404 : 405;
        expect(res.status, `${method} ${path}`).toBe(read ? 200 : past);
        expect(getIdentity, `${method} ${path}`).toHaveBeenCalledTimes(1);
        const file = UI_FIXTURE.find((one) => one.path === path);
        if (read && file !== undefined) {
          expect(res.headers.get("etag")).toBe(file.etag);
          expect(await res.text()).toBe(method === "HEAD" ? "" : file.body());
        }
      }
    }
  });
});

describe("rows 8 to 10: token mode never looks at ctx.access (R2)", () => {
  it("no token, ctx.access naming the allowed address: 401 with token mode's page", async () => {
    const { ctx, getIdentity } = signedInContext(ALLOWED);
    const page = await expectRefused("access_denied", { overrides: TOKEN, ctx });
    expect(page).toContain("valid Cloudflare Access token");
    expect(page).not.toContain(NO_PERSON);
    expect(page).toContain("<code>ACCESS_AUD</code>");
    await expectRefused("access_denied", { overrides: TOKEN, ctx, headers: { "cf-access-authenticated-user-email": ALLOWED } });
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it("a valid token of another address, ctx.access naming the allowed one: 403", async () => {
    const { ctx, getIdentity } = signedInContext(ALLOWED);
    const headers = { "cf-access-jwt-assertion": await accessToken({ email: "platform-token@example.com" }) };
    await expectRefused("not_allowed", { overrides: TOKEN, ctx, headers });
    expect(await refusedRows("platform-token@example.com")).toBe(1);
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it("a valid token of the allowed address: in, whatever ctx.access is", async () => {
    const { ctx, getIdentity } = signedInContext("mallory@example.com");
    const headers = { "cf-access-jwt-assertion": await accessToken() };
    for (const context of [ctx, contextWith(), undefined]) await expectIn({ overrides: TOKEN, ctx: context, headers });
    expect(getIdentity).not.toHaveBeenCalled();
  });
});

describe("rows 0 and 1", () => {
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const LOCAL = "http://localhost:8787/api/health";
  const loopback = { "cf-connecting-ip": "127.0.0.1" };

  it("/setup.css is answered without asking who it is", async () => {
    const { ctx, getIdentity } = signedInContext(ALLOWED);
    for (const context of [ctx, contextWith(), undefined]) {
      const res = await ask("/setup.css", { ctx: context });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(UI_FIXTURE_TEXT.setupCss);
    }
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it("the dev bypass works in every mode and never calls getIdentity", async () => {
    const { ctx, getIdentity } = signedInContext("mallory@example.com");
    const modes: Overrides[] = [PLATFORM, TOKEN, { ACCESS_AUD: undefined }];
    for (const mode of modes) {
      const res = await ask(LOCAL, { overrides: { ...mode, DEV_BYPASS_ACCESS: "true" }, ctx, headers: loopback });
      expect(res.status).toBe(200);
    }
    expect(getIdentity).not.toHaveBeenCalled();
  });

  it("no request switches the bypass on: without the variable, or from elsewhere, the matrix decides", async () => {
    const asking = { ...loopback, "dev-bypass-access": "true", cookie: "DEV_BYPASS_ACCESS=true" };
    for (const value of [undefined, "false", "TRUE", "1"]) {
      const res = await ask(`${LOCAL}?DEV_BYPASS_ACCESS=true`, { overrides: { ...PLATFORM, DEV_BYPASS_ACCESS: value }, headers: asking });
      expect(res.status, String(value)).toBe(503);
    }
    const on = { ...PLATFORM, DEV_BYPASS_ACCESS: "true" };
    expect((await ask("/api/health", { overrides: on, headers: asking })).status).toBe(503);
    expect((await ask(LOCAL, { overrides: on, headers: { ...loopback, "cf-ray": "8f00000000000000-SIN" } })).status).toBe(503);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("what the answers say", () => {
  it("no page and no JSON holds a configured value or an identity field but the visitor's own email", async () => {
    const secrets = [
      env.MASTER_KEY,
      env.APP_SECRET,
      ALLOWED,
      IDENTITY_AUD,
      "acct-0f1e2d3c",
      "uuid-4b5a6978",
      "idp-8796a5b4",
      "group-c3d2e1f0",
      "group-name-1a2b",
      "203.0.113.77",
    ];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    try {
      const cases: Ask[] = [
        { ctx: contextWith() },
        { ctx: signedInContext(ALLOWED).ctx, overrides: { ...PLATFORM, MASTER_KEY: undefined } },
        { ctx: signedInContext(ALLOWED, { service_token_status: true }).ctx },
        { ctx: signedInContext("platform-leak@example.com").ctx },
      ];
      for (const [i, opts] of cases.entries()) {
        for (const path of ["/api/health", "/"]) {
          const res = await ask(path, opts);
          expect(res.status).toBeGreaterThanOrEqual(401);
          const text = `${JSON.stringify([...res.headers])}${await res.text()}`;
          for (const secret of secrets) expect(text, `case ${i} ${path}`).not.toContain(secret);
        }
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("the setup page's steps, word for word", () => {
    const text = textOf(setupPage([{ name: "ACCESS", ok: false }, { name: "ALLOWED_EMAILS", ok: false }]));
    for (const part of [
      ACCESS_OFF,
      "✗ ALLOWED_EMAILS missing (secret or variable: the one email address that may use this app, the address you sign in to Cloudflare with (a whole address: no wildcards, no domains, no second address))",
      "Turn on Cloudflare Access",
      "In the Cloudflare dashboard, open Workers & Pages and select this Worker. (If Zero Trust is not set up on your account yet, the dashboard first walks you through it; the free plan is enough.)",
      "Open the Security tab and click Enable access.",
      'In Manage Worker access, set Scope to All traffic. Not "Previews only": that leaves the app itself without Access, so it stays on this page.',
      "Under Authentication policy, choose Cloudflare account, then click Apply Access. Never choose Email domain with a public mail domain such as gmail.com or outlook.com: it lets in everyone with an address there.",
      "If ALLOWED_EMAILS is missing above: open Settings > Variables and Secrets, add a secret named ALLOWED_EMAILS with the email address you sign in to Cloudflare with, and click Deploy. Only that address gets in, whatever the Access policy allows. If MASTER_KEY or APP_SECRET is missing, add it as a secret too.",
      "Open this page again in a private browser window. Access asks you to sign in, and then the app's Setup checklist appears.",
      "Access turned on this way covers every address that serves this Worker: its workers.dev address, routes and custom domains.",
    ]) {
      expect(text).toContain(part);
    }
  });

  it("the Not allowed page's second paragraph, and token mode's sign-in page by default", () => {
    expect(textOf(notAllowedPage("x@example.org"))).toContain(
      "If this deployment is yours, check the address in ALLOWED_EMAILS (the Worker's Variables and Secrets): it holds exactly one, the address you sign in with. To use another account, sign out and sign in again.",
    );
    expect(accessDeniedPage()).toBe(accessDeniedPage("token"));
    expect(accessDeniedPage("platform")).not.toBe(accessDeniedPage("token"));
  });
});
