// The one path answered before the Access check (R6): GET or HEAD of exactly /setup.css, always
// the same fixed request to ASSETS, and only a text/css answer is handed out.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { SETUP_CSS_PATH } from "../../src/auth/access.js";
import { accessDeniedPage, setupPage } from "../../src/auth/pages.js";
import type { Env } from "../../src/env.js";
import { app as workerApp } from "../../src/index.js";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const CSS = "body { color: black; }";
const LINK = '<link rel="stylesheet" href="/setup.css">';

/** Every response from the Worker must carry these, whatever its status. */
function expectSecurityHeaders(res: Response): void {
  expect(res.headers.get("content-security-policy")).toBe(CSP);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
}

/** The env the Worker gets in tests, with some vars replaced or removed (`undefined`). */
function envWith(overrides: Partial<Record<keyof Env, string | undefined>>): Env {
  const out: Record<string, unknown> = { ...env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out as unknown as Env;
}

const BEFORE_SETUP = { ACCESS_AUD: undefined } as const;
const AFTER_SETUP = {} as const;

/** An ASSETS stub that records every request it gets and answers with `answer`. */
function assetsStub(answer: () => Response | Promise<Response> = cssAnswer) {
  const seen: Request[] = [];
  const fetcher = {
    fetch: async (input: Request | string) => {
      seen.push(typeof input === "string" ? new Request(input) : input);
      return answer();
    },
  } as unknown as Fetcher;
  return { seen, fetcher };
}

function cssAnswer(): Response {
  return new Response(CSS, { headers: { "content-type": "text/css; charset=utf-8" } });
}

async function real(
  req: Request,
  assets: Fetcher,
  overrides: Partial<Record<keyof Env, string | undefined>> = AFTER_SETUP,
): Promise<Response> {
  const res = await workerApp.fetch(req, { ...envWith(overrides), ASSETS: assets });
  expectSecurityHeaders(res);
  return res;
}

/** The forwarded request is the fixed one: the path, the method, nothing else. */
function expectFixedRequest(req: Request | undefined, method: string): void {
  expect(req).toBeDefined();
  if (req === undefined) return;
  const url = new URL(req.url);
  expect(url.pathname).toBe(SETUP_CSS_PATH);
  expect(url.search).toBe("");
  expect(req.method).toBe(method);
  expect(req.headers.get("cookie")).toBeNull();
  expect([...req.headers.keys()]).toEqual([]);
  expect(req.body).toBeNull();
}

async function expectPlain404(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toBe("text/plain");
  expect(await res.text()).toBe("not found");
}

describe("GET /setup.css before Access", () => {
  it("GET /setup.css is answered without a token, before setup and after, with the security headers", async () => {
    expect(SETUP_CSS_PATH).toBe("/setup.css");
    for (const overrides of [BEFORE_SETUP, AFTER_SETUP]) {
      const { seen, fetcher } = assetsStub();
      const res = await real(new Request("https://app.example.com/setup.css"), fetcher, overrides);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/css/);
      expect(res.headers.get("cache-control")).not.toBe("no-store");
      expect(await res.text()).toBe(CSS);
      expect(seen).toHaveLength(1);
      expectFixedRequest(seen[0], "GET");
    }
  });

  it("GET /setup.css is still answered without a token when ALLOWED_EMAILS is missing or malformed", async () => {
    for (const overrides of [
      { ALLOWED_EMAILS: undefined },
      { ALLOWED_EMAILS: "*" },
      { ALLOWED_EMAILS: "a@example.com, b@example.com" },
    ]) {
      const { seen, fetcher } = assetsStub();
      const res = await real(new Request("https://app.example.com/setup.css"), fetcher, overrides);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(CSS);
      expect(seen).toHaveLength(1);
    }
  });

  it("HEAD /setup.css is answered the same way", async () => {
    for (const overrides of [BEFORE_SETUP, AFTER_SETUP]) {
      const { seen, fetcher } = assetsStub();
      const res = await real(new Request("https://app.example.com/setup.css", { method: "HEAD" }), fetcher, overrides);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/^text\/css/);
      expect(await res.text()).toBe("");
      expect(seen).toHaveLength(1);
      expectFixedRequest(seen[0], "HEAD");
    }
  });

  it("the request forwarded to ASSETS is fixed: a query, a cookie, an Authorization header and a body never reach it", async () => {
    // workerd refuses to build a GET or HEAD Request with a body, so the body half is checked on
    // the forwarded request itself: it has none, and no header at all.
    for (const method of ["GET", "HEAD"]) {
      const { seen, fetcher } = assetsStub();
      const req = new Request("https://app.example.com/setup.css?v=1&next=%2Fapi%2Fjobs", {
        method,
        headers: {
          cookie: "CF_Authorization=not-a-token; other=1",
          authorization: "Bearer secret-value",
          "cf-access-jwt-assertion": "not-a-token",
          "content-type": "text/plain",
          "x-forwarded-host": "evil.example",
        },
      });
      const res = await real(req, fetcher);
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expectFixedRequest(seen[0], method);
    }
  });

  it.each([
    "/setup.cssx",
    "/SETUP.CSS",
    "/setup.css/",
    "//setup.css",
    "/%73etup.css",
    "/setup.css;x",
    "/assets/setup.css",
    "/setup.css%0a",
    "/setup.css%0d",
    "/setup.css%E2%80%A8",
    "/setup.css%00",
    "/setup.css.",
    "/api/setup.css",
  ])("only the exact path: %s gets the Access answer (401, or 503 before setup) and ASSETS is not called", async (path) => {
    const url = `https://app.example.com${path}`;
    // Guard the test itself: the URL parser keeps this path as written.
    expect(new URL(url).pathname).not.toBe(SETUP_CSS_PATH);
    for (const method of ["GET", "HEAD"]) {
      for (const [overrides, status] of [
        [AFTER_SETUP, 401],
        [BEFORE_SETUP, 503],
      ] as const) {
        const { seen, fetcher } = assetsStub();
        const res = await real(new Request(url, { method }), fetcher, overrides);
        expect(res.status).toBe(status);
        expect(res.headers.get("content-type")).not.toMatch(/^text\/css/);
        expect(await res.text()).not.toContain(CSS);
        expect(seen).toHaveLength(0);
      }
    }
  });

  it("`/./setup.css` is the same path once the URL is parsed, and gets the same fixed asset", async () => {
    const { seen, fetcher } = assetsStub();
    const req = new Request("https://app.example.com/./setup.css");
    expect(new URL(req.url).pathname).toBe(SETUP_CSS_PATH);
    const res = await real(req, fetcher);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(CSS);
    expect(seen).toHaveLength(1);
    expectFixedRequest(seen[0], "GET");
  });

  it.each(["/x/%2e%2e/setup.css", "/x/%2E%2E/setup.css", "/x/../setup.css", "/%2e/setup.css"])(
    "the normalised variant %s answers the stylesheet, and ASSETS sees only the fixed request",
    async (path) => {
      const { seen, fetcher } = assetsStub();
      const req = new Request(`https://app.example.com${path}?v=1`, {
        headers: { cookie: "CF_Authorization=not-a-token", authorization: "Bearer secret-value" },
      });
      expect(new URL(req.url).pathname).toBe(SETUP_CSS_PATH);
      const res = await real(req, fetcher);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(CSS);
      expect(seen).toHaveLength(1);
      expectFixedRequest(seen[0], "GET");
    },
  );

  it("POST /setup.css is not answered before Access", async () => {
    for (const [overrides, status] of [
      [AFTER_SETUP, 401],
      [BEFORE_SETUP, 503],
    ] as const) {
      const { seen, fetcher } = assetsStub();
      const req = new Request("https://app.example.com/setup.css", {
        method: "POST",
        headers: { origin: "https://app.example.com", "content-type": "application/json" },
        body: "{}",
      });
      const res = await real(req, fetcher, overrides);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(seen).toHaveLength(0);
    }
  });

  it.each(["PUT", "DELETE", "OPTIONS"])("%s /setup.css falls through to Access (401 without a token, 503 before setup)", async (method) => {
    for (const [overrides, status] of [
      [AFTER_SETUP, 401],
      [BEFORE_SETUP, 503],
    ] as const) {
      const { seen, fetcher } = assetsStub();
      const res = await real(new Request("https://app.example.com/setup.css", { method }), fetcher, overrides);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
      expect(seen).toHaveLength(0);
    }
  });

  it("when ASSETS answers with HTML (the SPA fallback) or an error status, or throws, the answer is a plain-text 404, never a JSON 500", async () => {
    const answers: Array<[string, () => Response]> = [
      ["the SPA fallback", () => new Response("<!doctype html><div id=root></div>", { headers: { "content-type": "text/html; charset=utf-8" } })],
      ["a 404 with a CSS type", () => new Response(CSS, { status: 404, headers: { "content-type": "text/css" } })],
      ["a 500", () => new Response("boom", { status: 500, headers: { "content-type": "text/plain" } })],
      ["no content type", () => new Response(CSS)],
      ["a look-alike type", () => new Response(CSS, { headers: { "content-type": "application/text/css" } })],
      ["text/cssx", () => new Response(CSS, { headers: { "content-type": "text/cssx" } })],
      ["text/css-foo", () => new Response(CSS, { headers: { "content-type": "text/css-foo; charset=utf-8" } })],
      [
        "a throw",
        () => {
          throw new Error("assets unavailable");
        },
      ],
    ];
    for (const [, answer] of answers) {
      for (const method of ["GET", "HEAD"]) {
        const { seen, fetcher } = assetsStub(answer);
        const res = await real(new Request("https://app.example.com/setup.css", { method }), fetcher);
        if (method === "GET") await expectPlain404(res);
        else expect(res.status).toBe(404);
        expect(seen).toHaveLength(1);
      }
    }
  });

  it.each(["text/css", "text/css; charset=utf-8", "Text/CSS;charset=UTF-8", "text/css ; charset=utf-8"])(
    "an ASSETS answer of type %j is handed out",
    async (type) => {
      const { fetcher } = assetsStub(() => new Response(CSS, { headers: { "content-type": type } }));
      const res = await real(new Request("https://app.example.com/setup.css"), fetcher);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(CSS);
    },
  );

  it("the setup page and the sign-in page link /setup.css and carry no inline style", async () => {
    const pages = [setupPage([{ name: "ACCESS_AUD", ok: false }]), accessDeniedPage()];
    // And as the Worker serves them: the setup page before setup, the sign-in page after.
    for (const overrides of [BEFORE_SETUP, AFTER_SETUP]) {
      const { fetcher } = assetsStub();
      pages.push(await (await real(new Request("https://app.example.com/"), fetcher, overrides)).text());
    }
    for (const page of pages) {
      expect(page).toContain(LINK);
      expect(page).toContain('<meta name="color-scheme" content="light dark">');
      expect(page).not.toContain("<style");
      expect(page).not.toContain("style=");
    }
    expect(pages[0]).toContain("Nothing but this page and its stylesheet is reachable until then.");
  });

  it("more_than_one without a usable count still names the problem, with no number", () => {
    for (const check of [
      { name: "ALLOWED_EMAILS", ok: false, problem: "more_than_one" },
      { name: "ALLOWED_EMAILS", ok: false, problem: "more_than_one", count: 2.5 },
    ] as const) {
      const page = setupPage([check]);
      expect(page).toContain("it lists more than one address, and this app has exactly one user");
      expect(page).not.toContain("2.5");
    }
  });
});
