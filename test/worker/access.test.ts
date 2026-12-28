import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { SignJWT, generateKeyPair, type CryptoKey, type JWTVerifyGetKey } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { accessMiddleware, verifyAccessJwt, type AccessConfig } from "../../src/auth/access.js";
import { normalizeEmail } from "../../src/auth/allowed-emails.js";
import { OAUTH_CALLBACK, csrfGuard, securityHeaders } from "../../src/auth/security.js";
import { auditRefusedAccess } from "../../src/db/audit.js";
import type { AppEnv, Env } from "../../src/env.js";
import { ApiError, jsonError } from "../../src/http/errors.js";
import { app as workerApp } from "../../src/index.js";
import { uiSeam } from "../../src/ui/serve.js";
import wranglerSource from "../../wrangler.jsonc?raw";
import { UI_FIXTURE, UI_FIXTURE_TEXT } from "../fakes/ui-fixture.js";
import { accessToken, authedRequest } from "./access-token.js";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

/** JSONC to JSON: drops comments (outside strings) and trailing commas, then parses. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      const startAt = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(startAt, i + 1);
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
      if (i === 0) throw new SyntaxError("unterminated comment");
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** Every object key anywhere in a parsed JSON value. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysDeep);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => [k, ...keysDeep(v)]);
  }
  return [];
}

/** Every response from the Worker must carry these, whatever its status. */
function expectSecurityHeaders(res: Response): void {
  expect(res.headers.get("content-security-policy")).toBe(CSP);
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  // Web audit M2.
  expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000");
  expect(res.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(res.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
}

async function expectJsonError(res: Response, status: number, code: string): Promise<void> {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await res.json()).toEqual({ error: { code, message: expect.any(String) } });
}

async function expectHtml(res: Response, status: number): Promise<string> {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toMatch(/^text\/html/);
  return res.text();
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

// ---------------------------------------------------------------------------------------------
// verifyAccessJwt, with a key pair generated here.

const TEAM = "team.example.cloudflareaccess.com";
const AUD = "aud-under-test";
const CFG: AccessConfig = { teamDomain: TEAM, aud: AUD };

let localKey: CryptoKey;
let localKeys: JWTVerifyGetKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  localKey = pair.privateKey;
  localKeys = async () => pair.publicKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
});

const now = () => Math.floor(Date.now() / 1000);

function localToken(opts: { iss?: string; aud?: string; exp?: number; email?: string | null } = {}) {
  const claims = opts.email === null ? {} : { email: opts.email ?? "bob@example.com" };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(opts.iss ?? `https://${TEAM}`)
    .setAudience(opts.aud ?? AUD)
    .setIssuedAt(now() - 60)
    .setExpirationTime(opts.exp ?? now() + 600)
    .sign(localKey);
}

async function expectAccessDenied(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(401);
  expect((err as ApiError).code).toBe("access_denied");
  expect((err as ApiError).message).toBe("Cloudflare Access token is missing or invalid");
}

describe("verifyAccessJwt", () => {
  it("returns the email of a valid token", async () => {
    await expect(verifyAccessJwt(await localToken(), CFG, localKeys)).resolves.toEqual({
      email: "bob@example.com",
    });
  });

  it("rejects a token for another audience", async () => {
    await expectAccessDenied(verifyAccessJwt(await localToken({ aud: "other-aud" }), CFG, localKeys));
  });

  it("rejects an expired token", async () => {
    await expectAccessDenied(verifyAccessJwt(await localToken({ exp: now() - 120 }), CFG, localKeys));
  });

  it("rejects a token from another issuer", async () => {
    const token = await localToken({ iss: "https://evil.cloudflareaccess.com" });
    await expectAccessDenied(verifyAccessJwt(token, CFG, localKeys));
  });

  it("rejects a token signed by a key that is not the team's", async () => {
    const token = await new SignJWT({ email: "mallory@example.com" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime(now() + 600)
      .sign(otherKey);
    await expectAccessDenied(verifyAccessJwt(token, CFG, localKeys));
  });

  it("rejects an HS256 token (only RS256 is accepted)", async () => {
    const token = await new SignJWT({ email: "mallory@example.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime(now() + 600)
      .sign(new Uint8Array(32));
    await expectAccessDenied(verifyAccessJwt(token, CFG, async () => new Uint8Array(32)));
  });

  it("rejects a token without exp", async () => {
    const token = await new SignJWT({ email: "bob@example.com" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .sign(localKey);
    await expectAccessDenied(verifyAccessJwt(token, CFG, localKeys));
  });

  it("rejects a token without an email", async () => {
    await expectAccessDenied(verifyAccessJwt(await localToken({ email: null }), CFG, localKeys));
  });

  it("rejects garbage and an empty token", async () => {
    await expectAccessDenied(verifyAccessJwt("not.a.jwt", CFG, localKeys));
    await expectAccessDenied(verifyAccessJwt("", CFG, localKeys));
  });

  it("rejects when the key lookup fails (e.g. JWKS unreachable)", async () => {
    const failing: JWTVerifyGetKey = async () => {
      throw new Error("network down");
    };
    await expectAccessDenied(verifyAccessJwt(await localToken(), CFG, failing));
  });
});

// ---------------------------------------------------------------------------------------------
// The middleware stack on a test app, with keys injected.

function testApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", securityHeaders());
  app.use("*", accessMiddleware({ keys: () => localKeys }));
  app.use("/api/*", csrfGuard());
  app.get("/api/whoami", (c) => c.json({ actor: c.var.actor }));
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/api/remotes", (c) => c.json({ ok: true }));
  app.notFound((c) =>
    c.req.path.startsWith("/api/")
      ? jsonError(new ApiError(404, "not_found", "Not found"))
      : c.text("spa asset"),
  );
  app.onError((err) => jsonError(err));
  return app;
}

// ALLOWED_EMAILS names localToken's default address, so this file never reads the shared binding
// (vitest.worker.config.ts) through the test app; a test that signs in as another allowed address
// overrides it.
const testEnv = (overrides: Partial<Record<keyof Env, string | undefined>> = {}) =>
  envWith({ ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, DEV_BYPASS_ACCESS: "false", ALLOWED_EMAILS: "bob@example.com", ...overrides });

async function call(
  url: string,
  init: RequestInit & { token?: string } = {},
  envOverrides: Partial<Record<keyof Env, string | undefined>> = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.token !== undefined) headers.set("Cf-Access-Jwt-Assertion", init.token);
  const res = await testApp().fetch(new Request(url, { ...init, headers }), testEnv(envOverrides));
  expectSecurityHeaders(res);
  return res;
}

describe("accessMiddleware", () => {
  it("lets a valid token through and sets actor to its email", async () => {
    const res = await call("https://app.example.com/api/whoami", { token: await localToken() });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actor: "bob@example.com" });
  });

  it("accepts the token from the CF_Authorization cookie", async () => {
    const token = await localToken({ email: "carol@example.com" });
    const res = await call(
      "https://app.example.com/api/whoami",
      { headers: { cookie: `other=1; CF_Authorization=${token}` } },
      { ALLOWED_EMAILS: "carol@example.com" },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actor: "carol@example.com" });
  });

  it("serves SPA paths only with a valid token", async () => {
    const res = await call("https://app.example.com/assets/x.js", { token: await localToken() });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("spa asset");
  });

  it("without a token: 401 JSON on /api, 401 HTML on / and /assets/x.js", async () => {
    await expectJsonError(await call("https://app.example.com/api/whoami"), 401, "access_denied");
    for (const path of ["/", "/assets/x.js"]) {
      const body = await expectHtml(await call(`https://app.example.com${path}`), 401);
      expect(body).not.toContain("spa asset");
      expect(body).toMatch(/Cloudflare Access/);
    }
  });

  it.each([
    ["wrong aud", { aud: "other-aud" }],
    ["expired", { exp: Math.floor(Date.now() / 1000) - 120 }],
    ["wrong iss", { iss: "https://evil.cloudflareaccess.com" }],
  ])("rejects a token with %s with 401", async (_name, opts) => {
    const token = await localToken(opts);
    await expectJsonError(await call("https://app.example.com/api/whoami", { token }), 401, "access_denied");
    await expectHtml(await call("https://app.example.com/", { token }), 401);
  });

  it("the 401 page does not reflect anything from the request", async () => {
    const res = await call("https://app.example.com/%3Cscript%3Ex%3C/script%3E?q=%3Cb%3Ereflected", {
      token: "<i>tok</i>",
    });
    const body = await expectHtml(res, 401);
    expect(body).not.toMatch(/script|reflected|<i>|tok</);
  });

  it.each(["ACCESS_AUD", "ACCESS_TEAM_DOMAIN", "ALLOWED_EMAILS", "MASTER_KEY", "APP_SECRET"] as const)(
    "with %s unset: 503 setup_required, even with a valid token",
    async (name) => {
      const token = await localToken();
      await expectJsonError(
        await call("https://app.example.com/api/whoami", { token }, { [name]: undefined }),
        503,
        "setup_required",
      );
      const page = await expectHtml(await call("https://app.example.com/", { token }, { [name]: undefined }), 503);
      expect(page).toContain(name);
    },
  );

  it("the 503 setup_required JSON message is generic: it names no variable and no setting", async () => {
    const res = await call("https://app.example.com/api/whoami", { token: await localToken() }, { ALLOWED_EMAILS: undefined });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: { code: "setup_required", message: "This app is not set up yet: see the setup page" },
    });
  });

  it("the setup page lists the Access steps and what is set, never a value", async () => {
    const res = await call("https://app.example.com/?x=%3Cscript%3E", {}, { ACCESS_AUD: undefined });
    const page = await expectHtml(res, 503);
    for (const name of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "ALLOWED_EMAILS", "MASTER_KEY", "APP_SECRET"]) {
      expect(page).toContain(name);
    }
    expect(page).toMatch(/Cloudflare Access/);
    expect(page).toMatch(/AUD/);
    expect(page).toMatch(/team domain/i);
    expect(page).toContain("<h2>Turn on Cloudflare Access</h2>");
    expect(page).toContain("<strong>Enable access</strong>");
    // ✓ for what is set, ✗ for what is missing.
    expect(page).toMatch(/✗[^\n]*ACCESS_AUD|ACCESS_AUD[^\n]*✗/);
    expect(page).toMatch(/✓[^\n]*MASTER_KEY|MASTER_KEY[^\n]*✓/);
    // No values: neither secret nor the team domain var.
    expect(page).not.toContain(env.MASTER_KEY);
    expect(page).not.toContain(env.APP_SECRET);
    expect(page).not.toContain(TEAM);
    expect(page).not.toContain("<script");
  });

  it("an ACCESS_TEAM_DOMAIN that is not a bare hostname counts as not set", async () => {
    const token = await localToken();
    for (const bad of ["https://team.example.cloudflareaccess.com", "evil.com/x", "a b"]) {
      await expectJsonError(
        await call("https://app.example.com/api/whoami", { token }, { ACCESS_TEAM_DOMAIN: bad }),
        503,
        "setup_required",
      );
    }
  });

  it.each(["TEAM.Example.CloudflareAccess.com", "  team.example.cloudflareaccess.com  "])(
    "ACCESS_TEAM_DOMAIN %j is normalized (trimmed, lowercased) before issuer and JWKS use",
    async (domain) => {
      const seen: string[] = [];
      const app = new Hono<AppEnv>();
      app.use(
        "*",
        accessMiddleware({
          keys: (cfg) => {
            seen.push(cfg.teamDomain);
            return localKeys;
          },
        }),
      );
      app.get("/api/whoami", (c) => c.json({ actor: c.var.actor }));
      const res = await app.fetch(
        new Request("https://app.example.com/api/whoami", {
          headers: { "Cf-Access-Jwt-Assertion": await localToken() },
        }),
        testEnv({ ACCESS_TEAM_DOMAIN: domain }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ actor: "bob@example.com" });
      expect(seen).toEqual([TEAM]);
    },
  );

  describe("ALLOWED_EMAILS", () => {
    const STRANGER = "stranger@example.com";
    const refusedRows = async (actor: string) =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'access.refused' AND actor = ?")
        .bind(actor)
        .first<{ n: number }>())!.n;
    const allRefusedRows = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'access.refused'").first<{ n: number }>())!.n;

    it("the allowed address gets in; actor is the token's email as it is", async () => {
      const res = await call("https://app.example.com/api/whoami", { token: await localToken({ email: "bob@example.com" }) });
      expect(await res.json()).toEqual({ actor: "bob@example.com" });
    });

    it("an email claim in another case, or with spaces around it, than the allowed address gets in", async () => {
      for (const [claim, allowed] of [
        ["Bob.Builder@Example.COM", "bob.builder@example.com"],
        ["bob@example.com", "BOB@Example.com"],
        [" bob@example.com ", "bob@example.com"],
      ] as const) {
        const res = await call(
          "https://app.example.com/api/whoami",
          { token: await localToken({ email: claim }) },
          { ALLOWED_EMAILS: allowed },
        );
        expect(res.status, claim).toBe(200);
        expect(await res.json()).toEqual({ actor: claim });
      }
    });

    it("the allowed address with spaces around it gets in; the same address written twice is Setup required", async () => {
      const token = await localToken();
      const spaced = await call("https://app.example.com/api/whoami", { token }, { ALLOWED_EMAILS: " bob@example.com " });
      expect(spaced.status).toBe(200);
      await expectJsonError(
        await call("https://app.example.com/api/whoami", { token }, { ALLOWED_EMAILS: "bob@example.com,bob@example.com" }),
        503,
        "setup_required",
      );
    });

    it("signed in as another address: 403 not_allowed JSON on /api, 403 page elsewhere, with the email and a sign-out link", async () => {
      const token = await localToken({ email: STRANGER });
      const api = await call("https://app.example.com/api/whoami", { token });
      expect(api.status).toBe(403);
      const body = await api.text();
      expect(JSON.parse(body)).toEqual({
        error: { code: "not_allowed", message: "This account is not the one allowed to use this app" },
      });
      // Neither the visitor's address nor the allowed one: no address at all.
      expect(body).not.toContain("@");
      for (const path of ["/", "/assets/x.js", "/api-docs"]) {
        const page = await expectHtml(await call(`https://app.example.com${path}`, { token }), 403);
        expect(page).toContain("<h1>Not allowed</h1>");
        expect(page).toContain("This app has one user");
        // The handover phrase, the same as Settings → Access and docs/deploy.md ("One user").
        expect(page).toContain("the Worker's Variables and Secrets");
        expect(page).toContain(STRANGER);
        expect(page).toContain('href="/cdn-cgi/access/logout"');
        expect(page).not.toContain("spa asset");
        // Never the allowed address (testEnv's bob@example.com), nor the old list wording.
        expect(page).not.toMatch(/alice@example\.com|bob@example\.com/);
        expect(page).not.toContain("add your address");
        expect(page).not.toContain("list of people");
      }
    });

    it("a write by a person signed in as another address is refused before it runs", async () => {
      const res = await call("https://app.example.com/api/remotes", {
        method: "POST",
        token: await localToken({ email: STRANGER }),
        headers: { origin: "https://app.example.com", "content-type": "application/json" },
        body: "{}",
      });
      await expectJsonError(res, 403, "not_allowed");
    });

    // Final review: only ASCII A-Z is folded, and an email with an invisible or non-ASCII space
    // character is refused like any address other than the allowed one (403 not_allowed, audited
    // as today).
    it.each([
      ["a Kelvin sign (U+212A) for the K", "\u212Aate@example.com"],
      ["an NBSP before it", "\u00A0kate@example.com"],
      ["an NBSP after it", "kate@example.com\u00A0"],
      ["a U+FEFF before it", "\uFEFFkate@example.com"],
      ["a U+FEFF after it", "kate@example.com\uFEFF"],
      ["a zero-width space inside", "ka\u200Bte@example.com"],
      ["a tab after it", "kate@example.com\t"],
    ])("a token email with %s is refused when the allowed address is kate@example.com: 403, audited", async (_name, email) => {
      const token = await localToken({ email });
      const allowed = { ALLOWED_EMAILS: "kate@example.com" };
      await expectJsonError(await call("https://app.example.com/api/whoami", { token }, allowed), 403, "not_allowed");
      const page = await expectHtml(await call("https://app.example.com/", { token }, allowed), 403);
      expect(page).toContain("<h1>Not allowed</h1>");
      expect(await refusedRows(normalizeEmail(email))).toBe(1);
      // The plain address still gets in with the same value.
      const plain = await call("https://app.example.com/api/whoami", { token: await localToken({ email: "kate@example.com" }) }, allowed);
      expect(plain.status).toBe(200);
    });

    it("a similar address is not a match: a sub-address, another domain, a longer domain", async () => {
      for (const email of ["bob+x@example.com", "bob@example.org", "bob@example.com.evil.example", "xbob@example.com"]) {
        const res = await call(
          "https://app.example.com/api/whoami",
          { token: await localToken({ email }) },
          { ALLOWED_EMAILS: "bob@example.com" },
        );
        expect(res.status, email).toBe(403);
      }
    });

    it.each([
      ["a trailing comma", "alice@example.com,", "empty entry"],
      ["a wildcard", "*@example.com", "contains *"],
      ["a domain alone", "example.com", "not a whole email address"],
      ["two addresses separated by a semicolon", "alice@example.com; bob@example.com", "a space, a line break or an invisible character"],
      ["only spaces", "   ", "missing"],
      ["two addresses", "alice@example.com, bob@example.com", "it lists 2 addresses"],
      ["three addresses", "a@example.com,b@example.com,c@example.com", "it lists 3 addresses"],
    ])("a malformed value (%s) keeps the app on Setup required for everyone, with a hint and no entry shown", async (_n, value, hint) => {
      const token = await localToken();
      const api = await call("https://app.example.com/api/whoami", { token }, { ALLOWED_EMAILS: value });
      await expectJsonError(api.clone(), 503, "setup_required");
      expect(await api.text()).not.toContain("@");
      const page = await expectHtml(await call("https://app.example.com/", { token }, { ALLOWED_EMAILS: value }), 503);
      expect(page).toMatch(/✗[^\n]*ALLOWED_EMAILS/);
      expect(page).toContain(hint);
      expect(page).not.toContain("alice@example.com");
      expect(page).not.toContain("example.com,");
      // The setup page holds no address of its own, so no entry of the value is on it in any form.
      expect(page).not.toMatch(/@example\.com/);
    });

    it("with two addresses neither gets in, on /api or on the SPA, and nothing is audited", async () => {
      const value = { ALLOWED_EMAILS: "alice@example.com, bob@example.com" };
      const before = await allRefusedRows();
      for (const email of ["alice@example.com", "bob@example.com"]) {
        const token = await localToken({ email });
        await expectJsonError(await call("https://app.example.com/api/whoami", { token }, value), 503, "setup_required");
        const page = await expectHtml(await call("https://app.example.com/", { token }, value), 503);
        expect(page).toContain("<h1>Setup required</h1>");
        expect(page).toContain("it lists 2 addresses");
      }
      // The 503 is answered before any token is read: without one, the same count page.
      const anonymous = await expectHtml(await call("https://app.example.com/", {}, value), 503);
      expect(anonymous).toContain("it lists 2 addresses");
      await expectJsonError(await call("https://app.example.com/api/whoami", {}, value), 503, "setup_required");
      expect(await allRefusedRows()).toBe(before);
    });

    // A handover is editing the variable (R8): the same database, the address changed. The two
    // addresses are used by no other test, so the once-per-hour audit rule cannot hide or add a row.
    it("a handover: changing the address lets the new one in and refuses the old one", async () => {
      const first = await localToken({ email: "first-owner@example.com" });
      const next = await localToken({ email: "next-owner@example.com" });
      const before = { ALLOWED_EMAILS: "first-owner@example.com" };
      const after = { ALLOWED_EMAILS: "next-owner@example.com" };
      const whoami = "https://app.example.com/api/whoami";

      const firstBefore = await call(whoami, { token: first }, before);
      expect(firstBefore.status).toBe(200);
      expect(await firstBefore.json()).toEqual({ actor: "first-owner@example.com" });
      await expectJsonError(await call(whoami, { token: next }, before), 403, "not_allowed");

      const nextAfter = await call(whoami, { token: next }, after);
      expect(nextAfter.status).toBe(200);
      expect(await nextAfter.json()).toEqual({ actor: "next-owner@example.com" });
      await expectJsonError(await call(whoami, { token: first }, after), 403, "not_allowed");

      expect(await refusedRows("first-owner@example.com")).toBe(1);
    });

    it("upgrading without the variable: the page shows ALLOWED_EMAILS missing and the other four set", async () => {
      const page = await expectHtml(
        await call("https://app.example.com/", { token: await localToken() }, { ALLOWED_EMAILS: undefined }),
        503,
      );
      expect(page).toMatch(/✗[^\n]*ALLOWED_EMAILS[^\n]*missing/);
      for (const name of ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "MASTER_KEY", "APP_SECRET"]) {
        expect(page).toMatch(new RegExp(`✓[^\\n]*${name}`));
      }
      // The rows stay token mode's: the two variables are set, so they are what counts.
      expect(page).not.toContain("for this address");
      expect(page).toContain("add a secret named <code>ALLOWED_EMAILS</code>");
      expect(page).toContain("the one email address");
      expect(page).not.toContain("separated by commas");
      expect(page).not.toContain("address(es)");
    });

    it("without a token the answer is still 401, whatever the address: it is compared only after sign-in", async () => {
      await expectJsonError(await call("https://app.example.com/api/whoami"), 401, "access_denied");
    });

    it("the 403 page escapes the email and cuts it to 254 characters", async () => {
      const evil = `"><img src=x onerror=alert(1)>@evil.example`;
      const page = await expectHtml(await call("https://app.example.com/", { token: await localToken({ email: evil }) }), 403);
      expect(page).not.toContain("<img");
      expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;@evil.example");
      const long = `${"a".repeat(5000)}@example.com`;
      const page2 = await expectHtml(await call("https://app.example.com/", { token: await localToken({ email: long }) }), 403);
      expect(page2).not.toContain("a".repeat(255));
      expect(page2).toContain(`${"a".repeat(254)}…`);
    });

    it("records access.refused once per email per hour, lowercased, whatever the case of the claim", async () => {
      const t0 = 1_800_000_000_000;
      await auditRefusedAccess(env.DB, "Hourly@Example.com", t0);
      await auditRefusedAccess(env.DB, "hourly@example.com", t0 + 59 * 60_000);
      expect(await refusedRows("hourly@example.com")).toBe(1);
      await auditRefusedAccess(env.DB, " HOURLY@example.com ", t0 + 61 * 60_000);
      expect(await refusedRows("hourly@example.com")).toBe(2);
      await auditRefusedAccess(env.DB, "other@example.com", t0 + 61 * 60_000);
      expect(await refusedRows("other@example.com")).toBe(1);
    });

    it("five refused requests in a row by one person leave one audit row; an allowed request leaves none", async () => {
      const token = await localToken({ email: "Flood@example.com" });
      for (let i = 0; i < 5; i++) expect((await call("https://app.example.com/api/whoami", { token })).status).toBe(403);
      expect(await refusedRows("flood@example.com")).toBe(1);
      const before = await allRefusedRows();
      expect((await call("https://app.example.com/api/whoami", { token: await localToken() })).status).toBe(200);
      expect(await allRefusedRows()).toBe(before);
    });

    it("a failing audit write still answers 403, never 500", async () => {
      const broken = {
        prepare: () => {
          throw new Error("D1 is down");
        },
      } as unknown as D1Database;
      const res = await testApp().fetch(
        new Request("https://app.example.com/api/whoami", {
          headers: { "Cf-Access-Jwt-Assertion": await localToken({ email: STRANGER }) },
        }),
        { ...testEnv(), DB: broken },
      );
      await expectJsonError(res, 403, "not_allowed");
    });
  });

  describe("dev bypass", () => {
    const bypassOn = { DEV_BYPASS_ACCESS: "true" } as const;

    // The bypass logs a one-time warning; keep it out of the test output (asserted below).
    let warn: MockInstance<typeof console.warn>;
    beforeEach(() => {
      warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => warn.mockRestore());
    const loopback = (ip = "127.0.0.1") => ({ "cf-connecting-ip": ip });

    it.each([
      ["http://localhost:8787/api/whoami", "127.0.0.1"],
      ["http://127.0.0.1:8787/api/whoami", "127.0.0.1"],
      ["http://localhost:8787/api/whoami", "::1"],
      ["http://localhost:8787/api/whoami", "::ffff:127.0.0.1"],
    ])("DEV_BYPASS_ACCESS=true, %s from peer %s → 200 as dev@localhost", async (url, ip) => {
      const res = await call(url, { headers: loopback(ip) }, bypassOn);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ actor: "dev@localhost" });
    });

    it("the real `wrangler dev` request shape (cf set by Miniflare, loopback peer, no CF-Ray) → 200", async () => {
      const req = new Request("http://localhost:8787/api/whoami", {
        cf: { colo: "SIN" },
        headers: loopback("::1"),
      });
      expect(req.cf).toBeDefined();
      const res = await testApp().fetch(req, testEnv(bypassOn));
      expectSecurityHeaders(res);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ actor: "dev@localhost" });
    });

    it("the dev bypass is unchanged: it needs no ALLOWED_EMAILS", async () => {
      const res = await call(
        "http://localhost:8787/api/whoami",
        { headers: loopback("127.0.0.1") },
        { ...bypassOn, ALLOWED_EMAILS: undefined },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ actor: "dev@localhost" });
    });

    it("the dev bypass is unchanged: an allowed address other than dev@localhost does not refuse it", async () => {
      const res = await call(
        "http://localhost:8787/api/whoami",
        { headers: loopback("127.0.0.1") },
        { ...bypassOn, ALLOWED_EMAILS: "someone@example.com" },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ actor: "dev@localhost" });
    });

    it.each([
      ["CF-Ray present (the Cloudflare edge)", { ...loopback(), "cf-ray": "8f00000000000000-SIN" }],
      ["a non-loopback peer", loopback("203.0.113.7")],
      ["a private, non-loopback peer", loopback("10.0.0.1")],
      ["127.0.0.2 as peer", loopback("127.0.0.2")],
      ["no CF-Connecting-IP", {}],
      ["an empty CF-Connecting-IP", loopback("")],
    ])("DEV_BYPASS_ACCESS=true on localhost with %s → 401", async (_name, headers) => {
      await expectJsonError(
        await call("http://localhost:8787/api/whoami", { headers }, bypassOn),
        401,
        "access_denied",
      );
    });

    it.each([
      "https://example.com/api/whoami",
      "http://evil.localhost:8787/api/whoami",
      "http://localhost.evil.com/api/whoami",
      "http://[::1]:8787/api/whoami",
      "http://127.0.0.2/api/whoami",
    ])("DEV_BYPASS_ACCESS=true from a loopback peer to host %s → 401", async (url) => {
      await expectJsonError(await call(url, { headers: loopback() }, bypassOn), 401, "access_denied");
    });

    it.each(["false", "TRUE", "1", undefined])("DEV_BYPASS_ACCESS=%s from localhost → 401", async (value) => {
      await expectJsonError(
        await call("http://localhost:8787/api/whoami", { headers: loopback() }, { DEV_BYPASS_ACCESS: value }),
        401,
        "access_denied",
      );
    });

    describe("warning while the bypass is in use", () => {
      const WARNING =
        "StorageRelay: DEV_BYPASS_ACCESS is active — Cloudflare Access is NOT enforced for local requests. " +
        "Never expose `wrangler dev` on a non-loopback interface with this setting.";

      it("warns once per isolate across two bypassed requests, with no request data", async () => {
        // One app instance stands for one isolate: the Worker builds its middleware once.
        const app = testApp();
        for (const ip of ["127.0.0.1", "::1"]) {
          const res = await app.fetch(
            new Request("http://localhost:8787/api/whoami?q=secret-query", { headers: loopback(ip) }),
            testEnv(bypassOn),
          );
          expect(res.status).toBe(200);
        }
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(WARNING);
      });

      it("never warns for a normal authenticated request, even with the bypass var set", async () => {
        const app = testApp();
        for (const envOverrides of [{}, bypassOn]) {
          const req = new Request("https://app.example.com/api/whoami", {
            headers: { "Cf-Access-Jwt-Assertion": await localToken() },
          });
          expect((await app.fetch(req, testEnv(envOverrides))).status).toBe(200);
        }
        expect(warn).not.toHaveBeenCalled();
      });

      it("never warns when a bypass attempt is refused", async () => {
        const app = testApp();
        const req = new Request("https://example.com/api/whoami", { headers: loopback() });
        expect((await app.fetch(req, testEnv(bypassOn))).status).toBe(401);
        expect(warn).not.toHaveBeenCalled();
      });
    });

    it("wrangler.jsonc never sets DEV_BYPASS_ACCESS (top level, vars or any env block)", () => {
      const config = parseJsonc(wranglerSource) as unknown;
      expect(keysDeep(config)).not.toContain("DEV_BYPASS_ACCESS");
      // Guard the parser itself: it really read the config.
      expect(keysDeep(config)).toEqual(expect.arrayContaining(["compatibility_date", "d1_databases"]));
    });
  });
});

describe("csrfGuard", () => {
  const url = "https://app.example.com/api/remotes";
  const good = { origin: "https://app.example.com", "content-type": "application/json" };

  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s with same origin and JSON → 200", async (method) => {
    const res = await call(url, { method, token: await localToken(), headers: good, body: "{}" });
    expect(res.status).toBe(200);
  });

  it("a POST with Content-Type 'application/json; charset=utf-8' is accepted", async () => {
    const headers = { ...good, "content-type": "application/json; charset=utf-8" };
    const res = await call(url, { method: "POST", token: await localToken(), headers, body: "{}" });
    expect(res.status).toBe(200);
  });

  it.each(["Application/JSON", "application/json ;charset=utf-8", " application/json "])(
    "a POST with Content-Type %j is accepted",
    async (contentType) => {
      const headers = { ...good, "content-type": contentType };
      const res = await call(url, { method: "POST", token: await localToken(), headers, body: "{}" });
      expect(res.status).toBe(200);
    },
  );

  it("a POST with Content-Type application/jsonp is refused (csrf)", async () => {
    const headers = { ...good, "content-type": "application/jsonp" };
    const res = await call(url, { method: "POST", token: await localToken(), headers, body: "{}" });
    await expectJsonError(res, 403, "csrf");
  });

  it.each(["application/json-seq", "application/jsonx; charset=utf-8", "application/json+x"])(
    "a POST with Content-Type %j is refused (csrf)",
    async (contentType) => {
      const headers = { ...good, "content-type": contentType };
      const res = await call(url, { method: "POST", token: await localToken(), headers, body: "{}" });
      await expectJsonError(res, 403, "csrf");
    },
  );

  it.each([
    ["a foreign Origin", { ...good, origin: "https://evil.example" }],
    ["no Origin", { "content-type": "application/json" }],
    ["Origin null", { ...good, origin: "null" }],
    ["same host, other scheme", { ...good, origin: "http://app.example.com" }],
    ["same host, other port", { ...good, origin: "https://app.example.com:8443" }],
    ["Content-Type text/plain", { ...good, "content-type": "text/plain" }],
    ["form content type", { ...good, "content-type": "application/x-www-form-urlencoded" }],
    ["no Content-Type", { origin: "https://app.example.com" }],
    // GHSA-46wx: Chromium's hyperlink auditing (<a ping>) sends a cross-origin POST as text/ping.
    ["hyperlink auditing (text/ping, foreign Origin)", { origin: "https://evil.example", "content-type": "text/ping" }],
    ["hyperlink auditing (text/ping, same Origin)", { ...good, "content-type": "text/ping" }],
  ])("POST with %s → 403 csrf", async (_name, headers) => {
    const res = await call(url, { method: "POST", token: await localToken(), headers, body: "{}" });
    await expectJsonError(res, 403, "csrf");
  });

  it.each(["PUT", "PATCH", "DELETE"])("%s with a foreign Origin → 403 csrf", async (method) => {
    const headers = { ...good, origin: "https://evil.example" };
    const res = await call(url, { method, token: await localToken(), headers, body: "{}" });
    await expectJsonError(res, 403, "csrf");
  });

  it("GET needs neither Origin nor a JSON content type", async () => {
    const res = await call("https://app.example.com/api/whoami", { token: await localToken() });
    expect(res.status).toBe(200);
  });

  it.each(["GET", "HEAD"])("(web M3) %s marked Sec-Fetch-Site: cross-site → 403 cross_site", async (method) => {
    const res = await call("https://app.example.com/api/whoami", {
      method,
      token: await localToken(),
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
    if (method === "GET") await expectJsonError(res, 403, "cross_site");
  });

  it.each([["same-origin"], ["none"], ["Same-Origin"], [null]])(
    "(web M3) GET with Sec-Fetch-Site %s passes",
    async (site) => {
      const headers: Record<string, string> = site === null ? {} : { "sec-fetch-site": site };
      const res = await call("https://app.example.com/api/whoami", { token: await localToken(), headers });
      expect(res.status).toBe(200);
    },
  );

  it("(B L2) GET and HEAD marked Sec-Fetch-Site same-site, Same-Site, ' same-site ' or an unknown value → 403 cross_site", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const site of ["same-site", "Same-Site", " same-site ", "sibling", "same-origin, same-site"]) {
        const res = await call("https://app.example.com/api/whoami", {
          method,
          token: await localToken(),
          headers: { "sec-fetch-site": site },
        });
        expect(res.status, `${method} ${JSON.stringify(site)}`).toBe(403);
        if (method === "GET") await expectJsonError(res, 403, "cross_site");
      }
    }
    // The same request with a value the rule allows still passes (the refusal is the header's doing).
    for (const method of ["GET", "HEAD"]) {
      const res = await call("https://app.example.com/api/whoami", {
        method,
        token: await localToken(),
        headers: { "sec-fetch-site": " same-origin " },
      });
      expect(res.status, method).toBe(200);
    }
  });

  it("(final review) GET and HEAD with a present but empty Sec-Fetch-Site (or only spaces) → 403 cross_site", async () => {
    // The header arrives present and empty (Headers keeps an empty value; a blank one is trimmed
    // to empty), not absent: absent passes, empty is refused.
    expect(new Headers({ "sec-fetch-site": "" }).get("sec-fetch-site")).toBe("");
    expect(new Headers({ "sec-fetch-site": "   " }).get("sec-fetch-site")).toBe("");
    for (const method of ["GET", "HEAD"]) {
      for (const site of ["", "   "]) {
        const res = await call("https://app.example.com/api/whoami", {
          method,
          token: await localToken(),
          headers: { "sec-fetch-site": site },
        });
        expect(res.status, `${method} ${JSON.stringify(site)}`).toBe(403);
        if (method === "GET") await expectJsonError(res, 403, "cross_site");
      }
    }
  });

  it("(B L2) the OAuth-callback navigation still passes the guard with Sec-Fetch-Site same-site or cross-site", async () => {
    // Past the guard: the test app has no such route, so 404 (the guard would answer 403).
    for (const type of ["gdrive", "onedrive"]) {
      for (const site of ["same-site", "cross-site"]) {
        for (const mode of [{ "sec-fetch-mode": "navigate" }, {}]) {
          const res = await call(`https://app.example.com/api/oauth/callback/${type}?state=s&code=c`, {
            token: await localToken(),
            headers: { "sec-fetch-site": site, ...mode },
          });
          await expectJsonError(res, 404, "not_found");
        }
      }
    }
    // Not a navigation: refused as any other same-site read.
    const fetched = await call("https://app.example.com/api/oauth/callback/gdrive?state=s&code=c", {
      token: await localToken(),
      headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" },
    });
    await expectJsonError(fetched, 403, "cross_site");
  });

  it("(B L2) a write from the app's origin with JSON is unchanged by the read rule", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      for (const site of ["same-origin", "same-site", "sibling"]) {
        const res = await call(url, {
          method,
          token: await localToken(),
          headers: { ...good, "sec-fetch-site": site },
          body: "{}",
        });
        expect(res.status, `${method} ${site}`).toBe(200);
      }
    }
    // A write from a sibling host still meets the Origin rule (csrf), not the read rule.
    const sibling = await call(url, {
      method: "POST",
      token: await localToken(),
      headers: { ...good, origin: "https://other.example.com", "sec-fetch-site": "same-site" },
      body: "{}",
    });
    await expectJsonError(sibling, 403, "csrf");
  });

  it("(web M3) a cross-site GET outside /api (the SPA, assets) is not refused by the guard", async () => {
    const res = await call("https://app.example.com/index.html", {
      token: await localToken(),
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(200);
  });

  it("(3C; Dropbox plan Task 7; pCloud plan Task 7) a cross-site GET navigation to exactly the four OAuth callback paths passes the guard; HEAD, POST, other fetch modes and look-alikes do not", async () => {
    const crossSite = { "sec-fetch-site": "cross-site" };
    // Past the guard: the test app has no such route, so 404 (the guard would answer 403).
    for (const type of ["gdrive", "onedrive", "dropbox", "pcloud"]) {
      const res = await call(`https://app.example.com/api/oauth/callback/${type}?state=s&code=c`, { token: await localToken(), headers: crossSite });
      await expectJsonError(res, 404, "not_found");
    }
    for (const path of [
      "/api/oauth/callback/ftpx",
      "/api/oauth/callback/PCLOUD",
      "/api/oauth/callback/pcloud/",
      "/api/oauth/callback/DROPBOX",
      "/api/oauth/callback/dropbox/",
      "/api/oauth/callback/gdrive/",
      "/api/oauth/callback/gdrive/x",
      "/api/oauth/callback/GDRIVE",
      "/api/oauth/callbackgdrive",
      "/api/oauth/start",
      "/api/whoami",
    ]) {
      const res = await call(`https://app.example.com${path}`, { token: await localToken(), headers: crossSite });
      await expectJsonError(res, 403, "cross_site");
    }
    // (Final review A M2) Only a navigation: Sec-Fetch-Mode navigate (any case) or no such header passes.
    for (const mode of ["navigate", "Navigate"]) {
      const res = await call("https://app.example.com/api/oauth/callback/gdrive?state=s&code=c", {
        token: await localToken(),
        headers: { ...crossSite, "sec-fetch-mode": mode },
      });
      await expectJsonError(res, 404, "not_found");
    }
    for (const mode of ["no-cors", "cors", "same-origin", "websocket", ""]) {
      const res = await call("https://app.example.com/api/oauth/callback/onedrive?state=s&code=c", {
        token: await localToken(),
        headers: { ...crossSite, "sec-fetch-mode": mode },
      });
      await expectJsonError(res, 403, "cross_site");
    }
    const head = await call("https://app.example.com/api/oauth/callback/gdrive", { method: "HEAD", token: await localToken(), headers: crossSite });
    expect(head.status).toBe(403);
    // A POST to a callback path keeps every mutating rule.
    for (const [type, origin] of [["gdrive", "https://accounts.google.com"], ["dropbox", "https://www.dropbox.com"], ["pcloud", "https://my.pcloud.com"]] as const) {
      const post = await call(`https://app.example.com/api/oauth/callback/${type}`, {
        method: "POST",
        token: await localToken(),
        headers: { ...crossSite, origin, "content-type": "application/json" },
        body: "{}",
      });
      await expectJsonError(post, 403, "csrf");
    }
    const dropboxHead = await call("https://app.example.com/api/oauth/callback/dropbox", { method: "HEAD", token: await localToken(), headers: crossSite });
    expect(dropboxHead.status).toBe(403);
    const pcloudHead = await call("https://app.example.com/api/oauth/callback/pcloud", { method: "HEAD", token: await localToken(), headers: crossSite });
    expect(pcloudHead.status).toBe(403);
    // A pCloud callback that is not a navigation is refused as any cross-site read.
    const pcloudFetched = await call("https://app.example.com/api/oauth/callback/pcloud?state=s&code=c&hostname=api.pcloud.com&locationid=1", {
      token: await localToken(),
      headers: { ...crossSite, "sec-fetch-mode": "no-cors" },
    });
    await expectJsonError(pcloudFetched, 403, "cross_site");
    expect(OAUTH_CALLBACK.test("/api/oauth/callback/gdrive")).toBe(true);
    expect(OAUTH_CALLBACK.test("/api/oauth/callback/onedrive")).toBe(true);
    expect(OAUTH_CALLBACK.test("/api/oauth/callback/dropbox")).toBe(true);
    expect(OAUTH_CALLBACK.test("/api/oauth/callback/pcloud")).toBe(true);
    expect(OAUTH_CALLBACK.test("/api/oauth/callback/ftpx")).toBe(false);
    expect(OAUTH_CALLBACK.test("/x/api/oauth/callback/gdrive")).toBe(false);
  });

  it("Access runs first: a forged POST without a token is a 401, not a 403", async () => {
    const headers = { ...good, origin: "https://evil.example" };
    await expectJsonError(await call(url, { method: "POST", headers, body: "{}" }), 401, "access_denied");
  });
});

describe("securityHeaders", () => {
  it("sets Cache-Control: no-store on /api responses only", async () => {
    const api = await call("https://app.example.com/api/whoami", { token: await localToken() });
    expect(api.headers.get("cache-control")).toBe("no-store");
    const apiDenied = await call("https://app.example.com/api/whoami");
    expect(apiDenied.headers.get("cache-control")).toBe("no-store");
    const spa = await call("https://app.example.com/index.html", { token: await localToken() });
    expect(spa.headers.get("cache-control")).not.toBe("no-store");
  });
});

// ---------------------------------------------------------------------------------------------
// The real Worker, end to end: tokens from the fake Access team, JWKS fetched from
// https://access.fake.test/cdn-cgi/access/certs (vitest.worker.config.ts).

async function worker(req: Request): Promise<Response> {
  const res = await exports.default.fetch(req);
  expectSecurityHeaders(res);
  return res;
}

describe("Worker end to end", () => {
  it("serves /api/health with a valid Access token", async () => {
    const res = await worker(await authedRequest("https://app.example.com/api/health"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, version: expect.any(String) });
  });

  it("without a token: 401 JSON on /api/health, 401 HTML on / and /assets/x.js", async () => {
    await expectJsonError(await worker(new Request("https://app.example.com/api/health")), 401, "access_denied");
    for (const path of ["/", "/assets/x.js", "/index.html"]) {
      await expectHtml(await worker(new Request(`https://app.example.com${path}`)), 401);
    }
  });

  it.each([
    ["wrong aud", { aud: "other-aud" }],
    ["expired", { exp: Math.floor(Date.now() / 1000) - 120 }],
    ["wrong iss", { iss: "https://evil.cloudflareaccess.com" }],
  ])("rejects a token with %s", async (_name, opts) => {
    const req = new Request("https://app.example.com/api/health", {
      headers: { "Cf-Access-Jwt-Assertion": await accessToken(opts) },
    });
    await expectJsonError(await worker(req), 401, "access_denied");
  });

  it("rejects a token signed by a key the team does not publish", async () => {
    const req = new Request("https://app.example.com/api/health", {
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ key: otherKey }) },
    });
    await expectJsonError(await worker(req), 401, "access_denied");
  });

  // GHSA-h7mg: hono's RegExpRouter skipped wildcard middleware for a path holding an encoded
  // line terminator (fixed in hono 4.13.16). Access and the CSRF guard must still run on them.
  const TERMINATORS = ["%0A", "%0D", "%E2%80%A8", "%E2%80%A9"];

  it.each(TERMINATORS)("(GHSA-h7mg) a path holding %s still needs Access: 401 on /api and on the SPA", async (t) => {
    for (const path of [`/api/health${t}`, `/api/health/${t}`, `/api/jobs/${t}`, `/api/remotes${t}x`]) {
      await expectJsonError(await worker(new Request(`https://app.example.com${path}`)), 401, "access_denied");
    }
    for (const path of [`/${t}`, `/assets/x.js${t}`, `/index.html${t}`]) {
      await expectHtml(await worker(new Request(`https://app.example.com${path}`)), 401);
    }
  });

  it.each(TERMINATORS)("(GHSA-h7mg) a cross-site POST to an /api path holding %s still meets the CSRF guard", async (t) => {
    for (const path of [`/api/jobs/${t}`, `/api/remotes${t}`]) {
      const req = await authedRequest(`https://app.example.com${path}`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      });
      await expectJsonError(await worker(req), 403, "csrf");
    }
  });

  // The deployed entrypoint has one user (the binding's alice@example.com): a second address gets
  // in only through test/worker/second-user.ts, which changes the address for its request.
  it("a valid token for another address through the deployed entrypoint → 403 not_allowed", async () => {
    const req = new Request("https://app.example.com/api/health", {
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ email: "mallory@example.com" }) },
    });
    await expectJsonError(await worker(req), 403, "not_allowed");
  });

  it("DEV_BYPASS_ACCESS is off in the test bindings, so localhost is denied too", async () => {
    await expectJsonError(await worker(new Request("http://localhost:8787/api/health")), 401, "access_denied");
  });

  it("POST /api/remotes with a valid token but a foreign Origin → 403 csrf", async () => {
    const req = await authedRequest("https://app.example.com/api/remotes", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: "{}",
    });
    await expectJsonError(await worker(req), 403, "csrf");
  });

  it("POST /api/remotes with a valid token but Content-Type text/plain → 403 csrf", async () => {
    const req = await authedRequest("https://app.example.com/api/remotes", {
      method: "POST",
      headers: { origin: "https://app.example.com", "content-type": "text/plain" },
      body: "{}",
    });
    await expectJsonError(await worker(req), 403, "csrf");
  });

  it("(3C) the callback without a valid Access token is refused like every route", async () => {
    const url = "https://app.example.com/api/oauth/callback/gdrive?state=s&code=c";
    await expectJsonError(await worker(new Request(url)), 401, "access_denied");
    await expectJsonError(await worker(new Request(url, { headers: { "sec-fetch-site": "cross-site" } })), 401, "access_denied");
    const expired = new Request(url, {
      headers: { "Cf-Access-Jwt-Assertion": await accessToken({ exp: Math.floor(Date.now() / 1000) - 120 }), "sec-fetch-site": "cross-site" },
    });
    await expectJsonError(await worker(expired), 401, "access_denied");
  });

  it("(web M3) GET /api/remotes with a valid token but Sec-Fetch-Site: cross-site → 403 cross_site", async () => {
    const req = await authedRequest("https://app.example.com/api/remotes", { headers: { "sec-fetch-site": "cross-site" } });
    await expectJsonError(await worker(req), 403, "cross_site");
    const same = await authedRequest("https://app.example.com/api/remotes", { headers: { "sec-fetch-site": "same-origin" } });
    expect((await worker(same)).status).toBe(200);
  });

  it("(web M2) the security headers are on the 401 page, a JSON error and an asset response alike", async () => {
    // expectSecurityHeaders (inside worker()) checks HSTS, CORP, COOP and X-Frame-Options too.
    await worker(new Request("https://app.example.com/"));
    await worker(new Request("https://app.example.com/api/health"));
    await worker(await authedRequest("https://app.example.com/api/health"));
  });

  it("fetches the team JWKS once per isolate, not per request", async () => {
    const certsRequests = async () =>
      ((await (await fetch("https://access.fake.test/__test/certs-requests")).json()) as { count: number }).count;
    // Warm the cache, then count.
    await worker(await authedRequest("https://app.example.com/api/health"));
    const before = await certsRequests();
    for (let i = 0; i < 3; i++) {
      expect((await worker(await authedRequest("https://app.example.com/api/health"))).status).toBe(200);
    }
    expect(await certsRequests()).toBe(before);
  });
});

describe("Worker wiring (the real app with a different env)", () => {

  // The bypass logs a one-time warning; keep it out of the test output.
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    uiSeam.table = { files: UI_FIXTURE, built: true };
  });
  afterEach(() => {
    warn.mockRestore();
    uiSeam.reset();
  });

  async function real(req: Request, overrides: Partial<Record<keyof Env, string | undefined>> = {}) {
    const res = await workerApp.fetch(req, envWith(overrides));
    expectSecurityHeaders(res);
    return res;
  }

  it("a UI file gets every security header, without no-store; an API response gets them with no-store", async () => {
    // expectSecurityHeaders (inside real()) checks each of these, the 304, the 404 and the 405 included.
    const js = "https://app.example.com/assets/app-abc123.js";
    const file = await real(await authedRequest(js));
    expect(file.status).toBe(200);
    expect(file.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    const etag = file.headers.get("etag") ?? "";
    expect(etag).not.toBe("");

    const unchanged = await real(await authedRequest(js, { headers: { "if-none-match": etag } }));
    expect(unchanged.status).toBe(304);
    const page = await real(await authedRequest("https://app.example.com/"));
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toBe("private, no-cache");
    expect((await real(await authedRequest("https://app.example.com/assets/missing.js"))).status).toBe(404);
    const posted = await real(await authedRequest("https://app.example.com/", { method: "POST" }));
    expect(posted.status).toBe(405);
    expect(posted.headers.get("allow")).toBe("GET, HEAD");

    const api = await real(await authedRequest("https://app.example.com/api/health"));
    expect(api.status).toBe(200);
    expect(api.headers.get("cache-control")).toBe("no-store");
    expect(await api.json()).toEqual({ ok: true, version: expect.any(String) });
  });

  it("a response with immutable headers gets every security header through a copy, without no-store", async () => {
    // Nothing the app serves has them today; a fetch() result and a Response.redirect do in workerd.
    const app = new Hono<AppEnv>();
    app.use("*", securityHeaders());
    app.get("/fetched", () => fetch("https://access.fake.test/__test/certs-requests"));
    app.get("/redirected", () => Response.redirect("https://app.example.com/index.html", 302));
    const probe = Response.redirect("https://app.example.com/index.html", 302);
    expect(() => probe.headers.set("x-probe", "1")).toThrow();

    const fetched = await app.fetch(new Request("https://app.example.com/fetched"), envWith({}));
    expectSecurityHeaders(fetched);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("cache-control")).not.toBe("no-store");
    expect(await fetched.json()).toEqual({ count: expect.any(Number) });

    const redirected = await app.fetch(new Request("https://app.example.com/redirected"), envWith({}));
    expectSecurityHeaders(redirected);
    expect(redirected.status).toBe(302);
    expect(redirected.headers.get("location")).toBe("https://app.example.com/index.html");
    expect(redirected.headers.get("cache-control")).not.toBe("no-store");
  });

  it("non-/api paths are served from the UI table after Access", async () => {
    const page = await real(await authedRequest("https://app.example.com/jobs"));
    expect(await expectHtml(page, 200)).toBe(UI_FIXTURE_TEXT.html);
    const js = await real(await authedRequest("https://app.example.com/assets/app-abc123.js"));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(await js.text()).toBe(UI_FIXTURE_TEXT.js);
    const head = await real(await authedRequest("https://app.example.com/assets/app-abc123.js", { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(UI_FIXTURE_TEXT.js.length));
    expect(await head.text()).toBe("");
  });

  it("no UI file but /setup.css is served without a token, before setup or after", async () => {
    const others = UI_FIXTURE.map((file) => file.path).filter((path) => path !== "/setup.css");
    expect(others).toHaveLength(4);
    const conditions: Record<string, string>[] = [{}, { "if-none-match": "*" }];
    for (const [overrides, status] of [
      [{}, 401],
      [{ ACCESS_AUD: undefined }, 503],
    ] as const) {
      for (const path of ["/", "/jobs", "/assets/missing.js", ...others]) {
        for (const headers of conditions) {
          const body = await expectHtml(await real(new Request(`https://app.example.com${path}`, { headers }), overrides), status);
          for (const text of Object.values(UI_FIXTURE_TEXT)) expect(body, path).not.toContain(text);
        }
      }
    }
  });

  it("a build without the web UI says so after Access, and the API still answers", async () => {
    uiSeam.table = { files: [], built: false };
    const page = await real(await authedRequest("https://app.example.com/"));
    expect(page.status).toBe(503);
    expect(await page.text()).toContain("this build has no web UI");
    expect((await real(new Request("https://app.example.com/"))).status).toBe(401);
    expect((await real(await authedRequest("https://app.example.com/api/health"))).status).toBe(200);
  });

  it("an unknown /api route is a JSON 404, not an asset", async () => {
    await expectJsonError(await real(await authedRequest("https://app.example.com/api/nope")), 404, "not_found");
  });

  it("ACCESS_AUD unset → 503 setup_required on /api and the setup page on /", async () => {
    await expectJsonError(
      await real(await authedRequest("https://app.example.com/api/health"), { ACCESS_AUD: undefined }),
      503,
      "setup_required",
    );
    const page = await expectHtml(await real(new Request("https://app.example.com/"), { ACCESS_AUD: undefined }), 503);
    expect(page).toContain("ACCESS_AUD");
    expect(page).not.toContain(env.MASTER_KEY);
    expect(page).not.toContain(env.APP_SECRET);
  });

  it("an upper-case ACCESS_TEAM_DOMAIN still accepts valid tokens (JWKS from access.fake.test)", async () => {
    const res = await real(await authedRequest("https://app.example.com/api/health"), {
      ACCESS_TEAM_DOMAIN: "Access.Fake.Test",
    });
    expect(res.status).toBe(200);
  });

  it("DEV_BYPASS_ACCESS=true on localhost from a loopback peer but with CF-Ray (the edge) → 401", async () => {
    const req = new Request("http://localhost:8787/api/health", {
      cf: { colo: "SIN" },
      headers: { "cf-connecting-ip": "127.0.0.1", "cf-ray": "8f00000000000000-SIN" },
    });
    await expectJsonError(await real(req, { DEV_BYPASS_ACCESS: "true" }), 401, "access_denied");
  });

  it("DEV_BYPASS_ACCESS=true: wrangler-dev-shaped localhost request → 200, example.com → 401", async () => {
    const local = new Request("http://localhost:8787/api/health", {
      cf: { colo: "SIN" },
      headers: { "cf-connecting-ip": "::1" },
    });
    const ok = await real(local, { DEV_BYPASS_ACCESS: "true" });
    expect(ok.status).toBe(200);
    const remote = new Request("https://example.com/api/health", { headers: { "cf-connecting-ip": "127.0.0.1" } });
    await expectJsonError(
      await real(remote, { DEV_BYPASS_ACCESS: "true" }),
      401,
      "access_denied",
    );
  });
});
