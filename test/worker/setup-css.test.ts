// The one path answered before the Access check: GET or HEAD of exactly /setup.css, always the same
// file of the embedded web UI, and only a stylesheet is handed out.
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SETUP_CSS_PATH } from "../../src/auth/access.js";
import { accessDeniedPage, setupPage } from "../../src/auth/pages.js";
import type { Env } from "../../src/env.js";
import { app as workerApp } from "../../src/index.js";
import { type UiFile, uiSeam } from "../../src/ui/serve.js";
import { UI_FIXTURE, UI_FIXTURE_TEXT } from "../fakes/ui-fixture.js";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const CSS = UI_FIXTURE_TEXT.setupCss;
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

/** The paths whose text was made, in order: a file nobody asked for never appears here. */
let sent: string[] = [];

/** Puts `files` in place of the generated web UI, and records each text that is made. */
function serveFrom(files: readonly UiFile[], built = true): void {
  uiSeam.table = {
    built,
    files: files.map((file) => ({
      ...file,
      body: () => {
        sent.push(file.path);
        return file.body();
      },
    })),
  };
}

beforeEach(() => {
  sent = [];
  serveFrom(UI_FIXTURE);
});
afterEach(() => uiSeam.reset());

async function real(
  req: Request,
  overrides: Partial<Record<keyof Env, string | undefined>> = AFTER_SETUP,
): Promise<Response> {
  const res = await workerApp.fetch(req, envWith(overrides));
  expectSecurityHeaders(res);
  return res;
}

/** The stylesheet, whole, with the headers it always has. */
async function expectStylesheet(res: Response, method = "GET"): Promise<void> {
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(res.headers.get("content-length")).toBe(String(CSS.length));
  expect(await res.text()).toBe(method === "HEAD" ? "" : CSS);
}

async function expectPlain404(res: Response): Promise<void> {
  expect(res.status).toBe(404);
  expect(res.headers.get("content-type")).toBe("text/plain");
  expect(await res.text()).toBe("not found");
}

describe("GET /setup.css before Access", () => {
  it("GET and HEAD of /setup.css are answered without a token, before setup and after, with the security headers", async () => {
    expect(SETUP_CSS_PATH).toBe("/setup.css");
    for (const overrides of [
      BEFORE_SETUP,
      AFTER_SETUP,
      { ALLOWED_EMAILS: undefined },
      { ALLOWED_EMAILS: "*" },
      { ALLOWED_EMAILS: "a@example.com, b@example.com" },
      { MASTER_KEY: undefined, APP_SECRET: undefined },
    ]) {
      for (const method of ["GET", "HEAD"]) {
        await expectStylesheet(await real(new Request("https://app.example.com/setup.css", { method }), overrides), method);
      }
    }
    expect(new Set(sent)).toEqual(new Set(["/setup.css"]));
  });

  it("the answer ignores the query, every header and the cookies", async () => {
    // workerd refuses to build a GET or HEAD Request with a body, so there is no body case.
    for (const method of ["GET", "HEAD"]) {
      const bare = await real(new Request("https://app.example.com/setup.css", { method }));
      const loaded = await real(
        new Request("https://app.example.com/setup.css?v=1&next=%2Fapi%2Fjobs", {
          method,
          headers: {
            cookie: "CF_Authorization=not-a-token; other=1",
            authorization: "Bearer secret-value",
            "cf-access-jwt-assertion": "not-a-token",
            "content-type": "text/plain",
            "x-forwarded-host": "evil.example",
            "if-none-match": "*",
            range: "bytes=0-3",
          },
        }),
      );
      expect(Object.fromEntries(loaded.headers)).toEqual(Object.fromEntries(bare.headers));
      await expectStylesheet(loaded, method);
      await expectStylesheet(bare, method);
    }
  });

  it.each([
    "/setup.cssx",
    "/SETUP.CSS",
    "/Setup.css",
    "/setup.css/",
    "//setup.css",
    "/%73etup.css",
    "/setup.css;x",
    "/assets/setup.css",
    "/setup.css%0a",
    "/setup.css%0d",
    "/setup.css%20",
    "/setup.css%E2%80%A8",
    "/setup.css%00",
    "/setup.css.",
    "/api/setup.css",
  ])("only the exact path: %s gets the Access answer (401, or 503 before setup), never a file", async (path) => {
    const url = `https://app.example.com${path}`;
    // Guard the test itself: the URL parser keeps this path as written.
    expect(new URL(url).pathname).not.toBe(SETUP_CSS_PATH);
    for (const method of ["GET", "HEAD"]) {
      for (const [overrides, status] of [
        [AFTER_SETUP, 401],
        [BEFORE_SETUP, 503],
      ] as const) {
        const res = await real(new Request(url, { method }), overrides);
        expect(res.status).toBe(status);
        expect(res.headers.get("content-type")).not.toMatch(/^text\/css/);
        expect(await res.text()).not.toContain(CSS);
      }
    }
    expect(sent).toEqual([]);
  });

  it.each(["/./setup.css", "/x/%2e%2e/setup.css", "/x/%2E%2E/setup.css", "/x/../setup.css", "/%2e/setup.css"])(
    "%s is the same path once the URL is parsed, and answers the same stylesheet",
    async (path) => {
      const req = new Request(`https://app.example.com${path}?v=1`, {
        headers: { cookie: "CF_Authorization=not-a-token", authorization: "Bearer secret-value" },
      });
      expect(new URL(req.url).pathname).toBe(SETUP_CSS_PATH);
      await expectStylesheet(await real(req));
      expect(sent).toEqual(["/setup.css"]);
    },
  );

  it("POST /setup.css is not answered before Access", async () => {
    for (const [overrides, status] of [
      [AFTER_SETUP, 401],
      [BEFORE_SETUP, 503],
    ] as const) {
      const req = new Request("https://app.example.com/setup.css", {
        method: "POST",
        headers: { origin: "https://app.example.com", "content-type": "application/json" },
        body: "{}",
      });
      const res = await real(req, overrides);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    }
    expect(sent).toEqual([]);
  });

  it.each(["PUT", "DELETE", "OPTIONS"])("%s /setup.css falls through to Access (401 without a token, 503 before setup)", async (method) => {
    for (const [overrides, status] of [
      [AFTER_SETUP, 401],
      [BEFORE_SETUP, 503],
    ] as const) {
      const res = await real(new Request("https://app.example.com/setup.css", { method }), overrides);
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toMatch(/^text\/html/);
    }
    expect(sent).toEqual([]);
  });

  it("a build without the stylesheet, or with another type for it, answers a plain-text 404", async () => {
    const withType = (type: string) => UI_FIXTURE.map((file) => (file.path === SETUP_CSS_PATH ? { ...file, type } : file));
    const tables: Array<[readonly UiFile[], boolean]> = [
      [[], false],
      [UI_FIXTURE.filter((file) => file.path !== SETUP_CSS_PATH), true],
      [withType("text/html; charset=utf-8"), true],
      [withType("text/cssx"), true],
      [withType("application/text/css"), true],
      [withType(""), true],
    ];
    for (const [files, built] of tables) {
      serveFrom(files, built);
      await expectPlain404(await real(new Request("https://app.example.com/setup.css")));
      expect((await real(new Request("https://app.example.com/setup.css", { method: "HEAD" }))).status).toBe(404);
    }
    expect(sent).toEqual([]);
  });

  it("the setup page and the sign-in page link /setup.css and carry no inline style", async () => {
    const pages = [setupPage([{ name: "ACCESS_AUD", ok: false }]), accessDeniedPage()];
    // And as the Worker serves them: the setup page before setup, the sign-in page after.
    for (const overrides of [BEFORE_SETUP, AFTER_SETUP]) {
      pages.push(await (await real(new Request("https://app.example.com/"), overrides)).text());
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
